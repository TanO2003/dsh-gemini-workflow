// Unified multi-model routing, alias normalization, Planner Lock (EPLANNERLOCKED),
// and serialized audit ledger (.formation/runs/<runId>/model_audit.jsonl).

import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import path from 'node:path';

export const EXECUTION_ROLES = Object.freeze(['code', 'write', 'research', 'figure', 'review']);
export const HOST_ROLES = Object.freeze(['plan', 'report']);
export const SUPERVISOR_ROLE = 'supervisor';
export const ALL_ROLES = Object.freeze([
  'plan',
  'code',
  'write',
  'research',
  'figure',
  'review',
  'report',
  'supervisor',
]);

export const DSH_DEFAULT_ROLE_ROUTES = Object.freeze({
  plan: Object.freeze({ channel: 'dsh-native', model: 'antigravity/claude-opus-5-5' }),
  code: Object.freeze({ channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' }),
  write: Object.freeze({ channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' }),
  research: Object.freeze({ channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' }),
  figure: Object.freeze({ channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' }),
  review: Object.freeze({ channel: 'dsh-native', model: 'chatgpt/gpt-6.2-sol' }),
  report: Object.freeze({ channel: 'dsh-native', model: 'antigravity/gemini-4-neon' }),
  supervisor: Object.freeze({ channel: 'dsh-native', model: 'qwen-token-plan-cn/glm-5.3' }),
});

export const SUPERVISOR_PRESET_MODELS = Object.freeze([
  'qwen-token-plan-cn/glm-5.3',
  'antigravity/gemini-4-neon',
  'qwen-token-plan-cn/qwen4-max',
  'chatgpt/gpt-6.2-sol',
]);

export const PROVIDER_ALIASES = Object.freeze({
  'agy-link': 'antigravity',
});

export const MODEL_FAMILIES = Object.freeze({
  opus: Object.freeze({
    canonicalId: 'claude-opus-5-5',
    defaultProvider: 'antigravity',
    aliases: Object.freeze([
      'opus',
      'claude-opus-5-5',
      'claude-opus-5.5',
      'claude opus 5.5',
      'claude opus 5-5',
      'opus-5-5',
      'opus 5.5',
    ]),
  }),
  astra: Object.freeze({
    canonicalId: 'gpt-6.2-astra',
    defaultProvider: 'chatgpt',
    aliases: Object.freeze([
      'astra',
      'gpt-6.2-astra',
      'gpt-6-astra',
      'gpt-6.2-astra-ultrafast',
    ]),
  }),
  sol: Object.freeze({
    canonicalId: 'gpt-6.2-sol',
    defaultProvider: 'chatgpt',
    aliases: Object.freeze([
      'sol',
      'gpt-6.2-sol',
      'gpt-6.1-sol',
      'gpt-6-sol',
      'gpt-6.2-sol-ultrafast',
    ]),
  }),
  neon: Object.freeze({
    canonicalId: 'gemini-4-neon',
    defaultProvider: 'antigravity',
    aliases: Object.freeze([
      'gemini',
      'neon',
      'gemini-4-neon',
      'gemini 4 neon',
      'orchestrator (neon)',
      'gemini-pro-orchestrator-neon',
    ]),
  }),
  'glm-5.3': Object.freeze({
    canonicalId: 'glm-5.3',
    defaultProvider: 'qwen-token-plan-cn',
    aliases: Object.freeze([
      'glm-5.3',
      'glm5.3',
      'glm-5.3-d07',
      'glm-5.3-ev',
    ]),
  }),
  'qwen-max': Object.freeze({
    canonicalId: 'qwen4-max',
    defaultProvider: 'qwen-token-plan-cn',
    aliases: Object.freeze([
      'qwen max',
      'qwen-max',
      'qwenmax',
      'qwen4-max',
      'qwen4-max-preview',
      'qwen3.8-max',
      'qwen-3.8-max',
    ]),
  }),
  'deepseek-flash': Object.freeze({
    canonicalId: 'deepseek-v4.1-flash-1017',
    defaultProvider: 'paratera',
    aliases: Object.freeze([
      'deepseek-v4.1-flash-1017',
      'deepseek v4.1 flash',
      'deepseek-flash',
    ]),
  }),
});

export const MODEL_ALIASES = Object.freeze(
  (() => {
    const map = {};
    for (const [familyKey, fam] of Object.entries(MODEL_FAMILIES)) {
      for (const alias of fam.aliases) {
        map[alias.toLowerCase()] = Object.freeze({
          family: familyKey,
          canonicalId: fam.canonicalId,
          defaultProvider: fam.defaultProvider,
          aliases: fam.aliases,
        });
      }
    }
    return map;
  })()
);

export const stageExecutionContext = new AsyncLocalStorage();

function routerErr(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

export function normalizeProviderAlias(provider) {
  const p = String(provider || '').trim();
  if (!p) return '';
  const low = p.toLowerCase();
  return PROVIDER_ALIASES[low] || p;
}

function stripEffortAndPrefix(rawModel) {
  let s = String(rawModel || '').trim();
  if (!s) return '';
  if (/^models\//i.test(s)) {
    s = s.slice('models/'.length);
  }
  s = s.replace(/\s*\((?:low|medium|high|xhigh|max)\)\s*$/i, '').trim();
  return s;
}

export function parseModelSpec(raw) {
  if (!raw) {
    return {
      provider: '',
      rawProvider: '',
      model: '',
      canonicalId: '',
      family: null,
      familyAliases: [],
    };
  }
  if (typeof raw === 'object') {
    return normalizeModelIdentity(raw);
  }
  const str = String(raw).trim();
  let rawProvider = '';
  let rawModel = str;
  const slash = str.indexOf('/');
  if (slash > 0 && slash < str.length - 1) {
    rawProvider = str.slice(0, slash).trim();
    rawModel = str.slice(slash + 1).trim();
  }
  const normProvider = normalizeProviderAlias(rawProvider);
  const cleaned = stripEffortAndPrefix(rawModel);
  const cleanedLow = cleaned.toLowerCase();
  const hit = MODEL_ALIASES[cleanedLow] || MODEL_ALIASES[str.toLowerCase()];
  if (hit) {
    const provider = normProvider || hit.defaultProvider;
    const model =
      !rawProvider && hit.aliases.includes(cleanedLow) && cleanedLow !== hit.canonicalId
        ? hit.canonicalId
        : rawModel;
    return {
      provider,
      rawProvider: rawProvider || provider,
      model,
      canonicalId: hit.canonicalId,
      family: hit.family,
      familyAliases: [...hit.aliases],
    };
  }
  return {
    provider: normProvider,
    rawProvider,
    model: rawModel,
    canonicalId: cleanedLow,
    family: null,
    familyAliases: cleanedLow ? [cleanedLow] : [],
  };
}

export function normalizeModelIdentity(candidate) {
  if (!candidate) {
    return {
      channel: '',
      provider: '',
      rawProvider: '',
      model: '',
      canonicalId: '',
      family: null,
      familyAliases: [],
    };
  }
  if (typeof candidate === 'string') {
    const parsed = parseModelSpec(candidate);
    return { channel: '', ...parsed };
  }
  if (typeof candidate !== 'object') {
    return normalizeModelIdentity(String(candidate));
  }
  const channel = String(candidate.channel || '').trim();
  const explicitProvider = String(candidate.provider || '').trim();
  const rawModelField = String(candidate.model || '').trim();

  // Handle `{ provider: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' }`
  // or `{ channel: 'dsh-native', model: 'antigravity/claude-opus-5-5' }`
  if (
    (channel === 'dsh-native' || explicitProvider === 'dsh-native' || (!explicitProvider && rawModelField.includes('/'))) &&
    rawModelField
  ) {
    const parsed = parseModelSpec(rawModelField);
    return {
      channel: channel || (explicitProvider === 'dsh-native' ? 'dsh-native' : ''),
      ...parsed,
    };
  }

  const parsedModel = parseModelSpec(rawModelField);
  const rawProv = explicitProvider || parsedModel.rawProvider || '';
  const normProv = normalizeProviderAlias(rawProv) || parsedModel.provider;
  return {
    channel,
    provider: normProv,
    rawProvider: rawProv || normProv,
    model: parsedModel.model || rawModelField,
    canonicalId: parsedModel.canonicalId,
    family: parsedModel.family,
    familyAliases: parsedModel.familyAliases,
  };
}

export function normalizeRouterRoleKey(roleKey) {
  const k = String(roleKey || '').trim().toLowerCase();
  if (k === 'scout') return 'research';
  if (k === 'local-verifier' || k === 'verifier') return 'review';
  if (k === 'gemini-reporter' || k === 'reporter') return 'report';
  if (ALL_ROLES.includes(k)) return k;
  return k;
}

function findInDshCatalog(dshCatalog, spec) {
  const flat = Array.isArray(dshCatalog?.flatModels) ? dshCatalog.flatModels : [];
  if (!flat.length) return null;

  const targetProv = normalizeProviderAlias(spec.provider).toLowerCase();
  const targetRawProv = String(spec.rawProvider || '').toLowerCase();
  const targetModel = String(spec.model || '').toLowerCase();
  const targetCanonical = String(spec.canonicalId || '').toLowerCase();

  // Exact match first (with provider normalization)
  for (const route of flat) {
    const parsed = parseModelSpec(route);
    const rProv = parsed.provider.toLowerCase();
    const rModel = parsed.model.toLowerCase();
    if (
      (rProv === targetProv || (targetRawProv && rProv === targetRawProv)) &&
      (rModel === targetModel || (targetCanonical && parsed.canonicalId === targetCanonical))
    ) {
      return {
        provider: route.slice(0, route.indexOf('/')),
        model: route.slice(route.indexOf('/') + 1),
        route,
      };
    }
  }
  // Canonical / family fallback across catalog when bare alias was supplied
  if (!spec.rawProvider && targetCanonical) {
    for (const route of flat) {
      const parsed = parseModelSpec(route);
      if (parsed.canonicalId === targetCanonical) {
        return {
          provider: route.slice(0, route.indexOf('/')),
          model: route.slice(route.indexOf('/') + 1),
          route,
        };
      }
    }
  }
  return null;
}

function coerceOverrideEntry(overrideVal, fallbackChannel = 'dsh-native', settings = null) {
  if (!overrideVal) return null;
  if (typeof overrideVal === 'string') {
    const trimmed = overrideVal.trim();
    if (!trimmed) return null;
    const parsed = parseModelSpec(trimmed);
    // If string has provider/model and provider is a configured non-dsh channel (e.g. paratera/...)
    if (parsed.rawProvider && settings?.channels?.[parsed.rawProvider] && settings.channels[parsed.rawProvider].type !== 'dsh-native') {
      return {
        channel: parsed.rawProvider,
        model: parsed.model,
        rawSpec: trimmed,
      };
    }
    return {
      channel: fallbackChannel,
      model: parsed.rawProvider ? `${parsed.provider}/${parsed.model}` : trimmed,
      rawSpec: trimmed,
    };
  }
  if (typeof overrideVal === 'object') {
    const channel = String(overrideVal.channel || '').trim();
    const model = String(overrideVal.model || '').trim();
    const provider = String(overrideVal.provider || '').trim();
    const reasoningEffort = typeof overrideVal.reasoningEffort === 'string' ? overrideVal.reasoningEffort.trim() : undefined;
    if (!model && !provider) return null;
    if (channel && channel !== 'dsh-native') {
      return { channel, model, reasoningEffort };
    }
    if (provider && provider !== 'dsh-native') {
      if (settings?.channels?.[provider] && settings.channels[provider].type !== 'dsh-native' && !channel) {
        return { channel: provider, model, reasoningEffort };
      }
      const normP = normalizeProviderAlias(provider);
      const cleanModel = model.includes('/') ? model : `${normP}/${model}`;
      return { channel: channel || 'dsh-native', model: cleanModel, reasoningEffort };
    }
    return { channel: channel || fallbackChannel, model, reasoningEffort };
  }
  return null;
}

export function resolveRoleModel(settings, role, runOverrides = null, extra = {}) {
  const roleKey = normalizeRouterRoleKey(role);
  if (!ALL_ROLES.includes(roleKey)) {
    throw routerErr('EINVALIDROLE', `unsupported model router role "${role}"`);
  }

  const cordisConfig = extra?.cordisConfig || null;
  const dshCatalog = extra?.dshCatalog || null;
  const fallbackDef = DSH_DEFAULT_ROLE_ROUTES[roleKey];

  let chosen = null;
  // 1. Per-run overrides
  const rawRun = runOverrides?.[role] ?? runOverrides?.[roleKey];
  chosen = coerceOverrideEntry(rawRun, 'dsh-native', settings);

  // 2. Cordis plugin config overrides
  if (!chosen && cordisConfig) {
    const rawCordis =
      cordisConfig?.models?.[role] ??
      cordisConfig?.models?.[roleKey] ??
      cordisConfig?.roles?.[role] ??
      cordisConfig?.roles?.[roleKey];
    chosen = coerceOverrideEntry(rawCordis, 'dsh-native', settings);
  }

  // 3. Settings (roles / hostRoles / supervisor)
  if (!chosen && settings) {
    let fromSettings = null;
    if (roleKey === 'supervisor') {
      fromSettings = settings.supervisor || settings.roles?.supervisor || settings.hostRoles?.supervisor;
    } else if (HOST_ROLES.includes(roleKey)) {
      fromSettings = settings.hostRoles?.[roleKey] || settings.roles?.[roleKey];
    } else {
      fromSettings = settings.roles?.[roleKey];
    }
    if (fromSettings) {
      chosen = coerceOverrideEntry(fromSettings, 'dsh-native', settings);
    }
  }

  // 4. DSH-first default
  if (!chosen) {
    chosen = { ...fallbackDef };
  }

  const channelCfg = settings?.channels?.[chosen.channel];
  const channelType = channelCfg?.type || (chosen.channel === 'dsh-native' ? 'dsh-native' : '');
  const isDshNative = chosen.channel === 'dsh-native' || channelType === 'dsh-native';

  if (isDshNative) {
    const spec = parseModelSpec(chosen.model);
    const catalogHit = findInDshCatalog(dshCatalog, spec);
    const provider = catalogHit ? catalogHit.provider : (spec.provider || 'antigravity');
    const model = catalogHit ? catalogHit.model : spec.model;
    const routeModel = `${provider}/${model}`;
    const familyAliases = new Set([
      ...(spec.familyAliases || []),
      model.toLowerCase(),
      routeModel.toLowerCase(),
      `${normalizeProviderAlias(provider).toLowerCase()}/${model.toLowerCase()}`,
    ]);
    return {
      role: roleKey,
      channel: chosen.channel || 'dsh-native',
      provider,
      model,
      routeModel,
      canonicalId: spec.canonicalId || model.toLowerCase(),
      family: spec.family,
      familyAliases: [...familyAliases],
      ...(chosen.reasoningEffort ? { reasoningEffort: chosen.reasoningEffort } : {}),
    };
  }

  // Non-dsh-native channel (openai-compatible, openai-codex-cli, or legacy antigravity-native)
  const spec = parseModelSpec(chosen.model);
  const provider = chosen.channel;
  const model = chosen.model;
  const familyAliases = new Set([
    ...(spec.familyAliases || []),
    model.toLowerCase(),
    `${provider.toLowerCase()}/${model.toLowerCase()}`,
  ]);
  return {
    role: roleKey,
    channel: chosen.channel,
    provider,
    model,
    routeModel: model,
    canonicalId: spec.canonicalId || model.toLowerCase(),
    family: spec.family,
    familyAliases: [...familyAliases],
    ...(chosen.reasoningEffort ? { reasoningEffort: chosen.reasoningEffort } : {}),
  };
}

export function resolvePlannerFromSession(sessionModel, settings, extra = {}) {
  if (sessionModel) {
    const norm = normalizeModelIdentity(sessionModel);
    if (norm.model) {
      const channel = norm.channel || (norm.provider && settings?.channels?.[norm.provider] ? norm.provider : 'dsh-native');
      const provider = norm.provider || 'antigravity';
      const model = norm.model;
      const routeModel = channel === 'dsh-native' ? `${provider}/${model}` : model;
      return {
        role: 'plan',
        channel,
        provider,
        model,
        routeModel,
        canonicalId: norm.canonicalId || model.toLowerCase(),
        family: norm.family,
        familyAliases: [...new Set([
          ...(norm.familyAliases || []),
          model.toLowerCase(),
          routeModel.toLowerCase(),
        ])],
      };
    }
  }
  return resolveRoleModel(settings, 'plan', extra.runOverrides || null, extra);
}

export function lockPlannerModel(manifest, resolvedPlanner) {
  if (!manifest || typeof manifest !== 'object') {
    throw routerErr('EINVALIDARGS', 'manifest must be an object');
  }
  const norm = normalizeModelIdentity(resolvedPlanner);
  if (!norm.model) {
    throw routerErr('EINVALIDARGS', 'resolvedPlanner must specify a valid model');
  }
  const aliases = new Set([
    norm.canonicalId,
    norm.model.toLowerCase(),
    norm.provider ? `${norm.provider.toLowerCase()}/${norm.model.toLowerCase()}` : '',
    norm.rawProvider ? `${norm.rawProvider.toLowerCase()}/${norm.model.toLowerCase()}` : '',
    ...(norm.familyAliases || []),
  ]);
  aliases.delete('');

  manifest.planLocked = true;
  manifest.lockedPlanner = {
    channel: norm.channel || resolvedPlanner?.channel || 'dsh-native',
    provider: norm.provider || resolvedPlanner?.provider || '',
    model: norm.model,
    canonicalId: norm.canonicalId || norm.model.toLowerCase(),
    aliases: [...aliases],
  };
  manifest.lockedAt = new Date().toISOString();
  return manifest;
}

export function matchesPlannerModel(candidate, lockedPlanner) {
  if (!lockedPlanner || !candidate) return false;
  const cand = normalizeModelIdentity(candidate);
  if (!cand.model && !cand.canonicalId) return false;

  const lockedCanonical = String(lockedPlanner.canonicalId || '').toLowerCase();
  const lockedModel = String(lockedPlanner.model || '').toLowerCase();
  const lockedProvider = normalizeProviderAlias(lockedPlanner.provider || '').toLowerCase();
  const lockedAliases = new Set(
    (Array.isArray(lockedPlanner.aliases) ? lockedPlanner.aliases : [])
      .map((a) => String(a || '').trim().toLowerCase())
      .filter(Boolean)
  );

  if (cand.canonicalId && lockedCanonical && cand.canonicalId.toLowerCase() === lockedCanonical) {
    return true;
  }
  if (cand.canonicalId && lockedAliases.has(cand.canonicalId.toLowerCase())) {
    return true;
  }
  const candModelLow = cand.model.toLowerCase();
  if (candModelLow && (candModelLow === lockedModel || lockedAliases.has(candModelLow))) {
    return true;
  }
  const candProvLow = normalizeProviderAlias(cand.provider || '').toLowerCase();
  if (candProvLow && lockedProvider && candProvLow === lockedProvider && candModelLow === lockedModel) {
    return true;
  }
  if (candProvLow && candModelLow && lockedAliases.has(`${candProvLow}/${candModelLow}`)) {
    return true;
  }
  return false;
}

export const PREMIUM_STAGE_POLICY = 'premium-models-stage-2-4-v1';

export function protectedFormationModelFamily(candidate) {
  const identity = normalizeModelIdentity(candidate);
  if (identity.family === 'astra' || identity.family === 'opus') return identity.family;
  // Match versioned catalog IDs without depending on whichever version is the
  // default planning alias. Delimiters prevent matches on unrelated model names.
  const model = identity.canonicalId.replace(/\s+/g, '-');
  if (/^gpt-\d+(?:[.-]\d+)*-astra(?:-[a-z0-9]+)*$/.test(model)) return 'astra';
  if (/^(?:claude-)?opus(?:-\d+(?:[.-]\d+)*)?(?:-[a-z0-9]+)*$/.test(model)) return 'opus';
  return null;
}

export function assertModelAllowedForStage({ stage, role = 'unknown', resolvedModel, manifest }) {
  if (stage === 1 || stage === '1' || stage === 'STAGE_1' || (stage === 'PLANNED' && role === 'plan')) return true;
  if (manifest?.modelProtection === PREMIUM_STAGE_POLICY) {
    const family = protectedFormationModelFamily(resolvedModel);
    if (family) {
      throw routerErr('EPLANNERLOCKED', `Protected model family "${family}" is reserved for Stage 1 and excluded from Stage ${stage} (role=${role}).`);
    }
    return true;
  }
  // Preserve the lock semantics of runs created before the model/agent split.
  if (!manifest?.planLocked || !manifest?.lockedPlanner) return true;
  if (matchesPlannerModel(resolvedModel, manifest.lockedPlanner)) {
    const label = manifest.lockedPlanner.canonicalId || manifest.lockedPlanner.model;
    throw routerErr(
      'EPLANNERLOCKED',
      `Planner model "${label}" is locked after Stage 1 and excluded from Stage ${stage} (role=${role}).`
    );
  }
  return true;
}

const auditQueues = new Map();

export function appendModelAudit(runDir, record) {
  if (typeof runDir !== 'string' || !runDir.trim()) {
    return Promise.reject(routerErr('EINVALIDARGS', 'runDir is required for appendModelAudit'));
  }
  const resolvedDir = path.resolve(runDir);
  const prev = auditQueues.get(resolvedDir) || Promise.resolve();

  const next = prev
    .catch(() => undefined)
    .then(async () => {
      const dirStat = await fs.lstat(resolvedDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw routerErr('EESCAPE', `runDir is a symlink or non-directory: ${resolvedDir}`);
      }
      const auditPath = path.join(resolvedDir, 'model_audit.jsonl');
      const existingStat = await fs.lstat(auditPath).catch((e) => {
        if (e.code === 'ENOENT') return null;
        throw e;
      });
      if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
        throw routerErr('ETAMPER', `model_audit.jsonl is a symlink or non-file: ${auditPath}`);
      }
      const entry = {
        timestamp: record?.timestamp || new Date().toISOString(),
        runId: record?.runId || path.basename(resolvedDir),
        stage: record?.stage ?? null,
        role: String(record?.role || 'unknown'),
        agentId: String(record?.agentId || 'system'),
        channel: String(record?.channel || 'dsh-native'),
        provider: String(record?.provider || ''),
        model: String(record?.model || ''),
        status: String(record?.status || 'completed'),
        ...(record?.errorCode ? { errorCode: String(record.errorCode) } : {}),
      };
      await fs.appendFile(auditPath, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
      return entry;
    });

  auditQueues.set(resolvedDir, next);
  return next;
}
