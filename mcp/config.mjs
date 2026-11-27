// Persistent per-plugin channel & per-role model configuration for gemini-workflow.
// Stored in ${PLUGIN_DATA}/settings.json (never inside the plugin repo or workspace).
// Plans (plan.json) remain strictly forbidden from overriding provider/model/limits;
// only the user can change channels and per-role models via the settings UI or settings.json.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ALL_ROLES,
  DSH_DEFAULT_ROLE_ROUTES,
  EXECUTION_ROLES,
  HOST_ROLES,
  SUPERVISOR_PRESET_MODELS,
  SUPERVISOR_ROLE,
} from '../src/core/model-router.mjs';

export const STAGE2_ROLES = Object.freeze(['code', 'write', 'research', 'figure']);
export const ROLES = EXECUTION_ROLES;
export { ALL_ROLES, HOST_ROLES, SUPERVISOR_PRESET_MODELS, SUPERVISOR_ROLE };
export const REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

export const DEFAULT_HOST_ROLES = Object.freeze({
  plan: DSH_DEFAULT_ROLE_ROUTES.plan,
  report: DSH_DEFAULT_ROLE_ROUTES.report,
});

export const DEFAULT_SUPERVISOR_ROLE = DSH_DEFAULT_ROLE_ROUTES.supervisor;

export const ANTIGRAVITY_NATIVE_MODELS = Object.freeze([
  'Claude Opus 5.5 (High)',
  'Claude Opus 5.5 (Medium)',
  'Claude Opus 5.5 (Low)',
  'Claude Sonnet 5.5 (High)',
  'Claude Sonnet 5.5 (Medium)',
  'Claude Sonnet 5.5 (Low)',
  'Gemini 4 Neon (XHigh)',
  'Gemini 4 Neon (High)',
  'Gemini 4 Neon (Medium)',
  'Gemini 4 Neon (Low)',
  'Gemini 4 Carbon (High)',
  'Gemini 4 Carbon (Medium)',
  'Gemini 4 Carbon (Low)',
  'Gemini 4 Argon (High)',
  'Gemini 4 Argon (Medium)',
  'Gemini 4 Argon (Low)',
  'Gemini 4 Hydrogen (XHigh)',
  'Gemini 4 Hydrogen (High)',
  'Gemini 4 Hydrogen (Medium)',
  'Gemini 4 Hydrogen (Low)',
  'Gemini 3.8 Flash (High)',
  'Gemini 3.8 Flash (Medium)',
  'Gemini 3.8 Flash (Low)',
  'Orchestrator (Neon)',
  'Orchestrator (Carbon)',
  'Orchestrator (Argon)',
  'GPT-OSS 120B (Medium)',
]);

export const DEFAULT_CHANNELS = Object.freeze({
  'dsh-native': Object.freeze({
    type: 'dsh-native',
    label: 'DSH 原生渠道（复用 DSH 多模型路由）',
  }),
  paratera: Object.freeze({
    type: 'openai-compatible',
    label: 'Paratera（OpenAI 兼容）',
    baseUrl: 'https://llmapi.paratera.com/v1',
    apiKey: '',
  }),
  'openai-codex-cli': Object.freeze({
    type: 'openai-codex-cli',
    label: 'OpenAI Codex CLI（本机 ChatGPT 登录）',
    codexPath: '',
    reasoningEffort: 'high',
  }),
});

export const DEFAULT_ROLE_ASSIGNMENTS = Object.freeze({
  code: DSH_DEFAULT_ROLE_ROUTES.code,
  write: DSH_DEFAULT_ROLE_ROUTES.write,
  research: DSH_DEFAULT_ROLE_ROUTES.research,
  figure: DSH_DEFAULT_ROLE_ROUTES.figure,
  review: DSH_DEFAULT_ROLE_ROUTES.review,
});

export const STANDALONE_ROLE_ASSIGNMENTS = Object.freeze({
  code: Object.freeze({ channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' }),
  write: Object.freeze({ channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' }),
  research: Object.freeze({ channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' }),
  figure: Object.freeze({ channel: 'openai-codex-cli', model: 'gpt-6.2-sol' }),
  review: Object.freeze({ channel: 'openai-codex-cli', model: 'gpt-6.2-sol' }),
});

const CHANNEL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function cfgErr(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

export function getPluginDataDir(env = process.env) {
  if (env.DSH_GEMINI_WORKFLOW_DATA && String(env.DSH_GEMINI_WORKFLOW_DATA).trim()) {
    return String(env.DSH_GEMINI_WORKFLOW_DATA).trim();
  }
  if (env.PLUGIN_DATA && String(env.PLUGIN_DATA).trim()) {
    return String(env.PLUGIN_DATA).trim();
  }
  const dshHome =
    env.DSH_HOME && String(env.DSH_HOME).trim()
      ? String(env.DSH_HOME).trim()
      : path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'gemini-workflow');
}

export function getLegacyAntigravitySettingsPath() {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'gemini-workflow', 'settings.json');
}

export function getSettingsFilePath(env = process.env) {
  return path.join(getPluginDataDir(env), 'settings.json');
}

export function createDefaultSettings(env = process.env, { standaloneFallback = false } = {}) {
  const roleDefaults = standaloneFallback ? STANDALONE_ROLE_ASSIGNMENTS : DEFAULT_ROLE_ASSIGNMENTS;
  return {
    version: 1,
    channels: {
      'dsh-native': {
        ...DEFAULT_CHANNELS['dsh-native'],
      },
      paratera: {
        ...DEFAULT_CHANNELS.paratera,
        baseUrl: env.PARATERA_BASE_URL || DEFAULT_CHANNELS.paratera.baseUrl,
      },
      'openai-codex-cli': {
        ...DEFAULT_CHANNELS['openai-codex-cli'],
        codexPath: env.CODEX_CLI_PATH || '',
        reasoningEffort: REASONING_EFFORTS.includes(env.CODEX_REVIEW_EFFORT)
          ? env.CODEX_REVIEW_EFFORT
          : 'high',
      },
    },
    roles: {
      code: { ...roleDefaults.code },
      write: { ...roleDefaults.write },
      research: { ...roleDefaults.research },
      figure: { ...roleDefaults.figure },
      review: { ...roleDefaults.review },
    },
    hostRoles: {
      plan: { ...DEFAULT_HOST_ROLES.plan },
      report: { ...DEFAULT_HOST_ROLES.report },
    },
    supervisor: { ...DEFAULT_SUPERVISOR_ROLE },
    defaultTier: 'standard',
    defaultStages: [1, 2, 3, 4],
  };
}

export function maskSecret(secret) {
  const s = String(secret || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

export async function resolveParateraFallbackKey(env = process.env) {
  const direct = env.PARATERA_API_KEY;
  if (typeof direct === 'string' && direct.trim() && direct.trim() !== '${PARATERA_API_KEY}') {
    return { key: direct.trim(), source: 'env' };
  }

  const envFile = path.join(getPluginDataDir(env), 'paratera.env');
  try {
    const raw = await fs.readFile(envFile, 'utf8');
    const m = raw.match(/^\s*PARATERA_API_KEY\s*=\s*(.+?)\s*$/m);
    if (m) {
      const val = m[1].trim().replace(/^["']|["']$/g, '');
      if (val) return { key: val, source: 'paratera.env' };
    }
  } catch {
    /* optional */
  }

  const credFile = env.PARATERA_CREDENTIALS_FILE || path.join(os.homedir(), '.dsh', '.credentials.yaml');
  try {
    const raw = await fs.readFile(credFile, 'utf8');
    const refsIdx = raw.search(/^refs:\s*$/m);
    const section = refsIdx >= 0 ? raw.slice(refsIdx) : raw;
    const endIdx = section.slice(5).search(/^\S+:\s*$/m);
    const refsBlock = endIdx >= 0 ? section.slice(0, 5 + endIdx) : section;
    const m = refsBlock.match(/^\s+PARATERA_API_KEY:\s*(.+?)\s*$/m);
    if (m) {
      const val = m[1].trim().replace(/^["']|["']$/g, '');
      if (val) return { key: val, source: 'credentials.yaml' };
    }
  } catch {
    /* optional */
  }

  return { key: '', source: 'none' };
}

export async function resolveChannelApiKey(channelId, channelCfg, env = process.env) {
  const saved = typeof channelCfg?.apiKey === 'string' ? channelCfg.apiKey.trim() : '';
  if (saved) return { key: saved, source: 'settings' };
  if (channelId === 'paratera') {
    const curUrl = String(channelCfg?.baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
    const defaultUrl = String(env.PARATERA_BASE_URL || DEFAULT_CHANNELS.paratera.baseUrl)
      .trim()
      .replace(/\/+$/, '')
      .toLowerCase();
    if (!curUrl || curUrl === defaultUrl || curUrl.startsWith('https://llmapi.paratera.com/')) {
      return resolveParateraFallbackKey(env);
    }
  }
  return { key: '', source: 'none' };
}

export function normalizeAndValidateSettings(raw, existing = null, env = process.env) {
  const defaults = createDefaultSettings(env);
  const prev = existing || defaults;
  const input = raw && typeof raw === 'object' ? raw : {};

  const outChannels = {};
  const rawChannels = input.channels && typeof input.channels === 'object' ? input.channels : prev.channels;

  for (const [id, ch] of Object.entries(rawChannels || {})) {
    if (!CHANNEL_ID_RE.test(id)) {
      throw cfgErr('EINVALIDCONFIG', `invalid channel id "${id}" (use lowercase letters, digits, - or _)`);
    }
    if (!ch || typeof ch !== 'object') {
      throw cfgErr('EINVALIDCONFIG', `channel "${id}" must be an object`);
    }
    const type = ch.type;
    const prevCh = prev.channels?.[id];

    if (type === 'openai-compatible') {
      const baseUrl = String(ch.baseUrl || '').trim();
      if (!/^https?:\/\/\S+$/i.test(baseUrl)) {
        throw cfgErr('EINVALIDCONFIG', `channel "${id}" baseUrl must be a valid http(s) URL`);
      }
      const normUrl = baseUrl.replace(/\/+$/, '');
      const prevUrl = prevCh?.type === 'openai-compatible' ? String(prevCh.baseUrl || '').replace(/\/+$/, '') : '';
      // Never silently forward an old API key to a different baseUrl
      let apiKey = prevCh?.type === 'openai-compatible' && prevUrl === normUrl ? String(prevCh.apiKey || '') : '';
      if (ch.clearApiKey === true) {
        apiKey = '';
      } else if (typeof ch.apiKey === 'string' && ch.apiKey.trim()) {
        apiKey = ch.apiKey.trim();
      }
      outChannels[id] = {
        type: 'openai-compatible',
        label: String(ch.label || id).trim().slice(0, 64) || id,
        baseUrl: normUrl,
        apiKey,
      };
    } else if (type === 'openai-codex-cli') {
      const effort = REASONING_EFFORTS.includes(ch.reasoningEffort) ? ch.reasoningEffort : 'high';
      outChannels[id] = {
        type: 'openai-codex-cli',
        label: String(ch.label || 'OpenAI Codex CLI').trim().slice(0, 64) || 'OpenAI Codex CLI',
        codexPath: String(ch.codexPath || '').trim(),
        reasoningEffort: effort,
      };
    } else if (type === 'dsh-native') {
      outChannels[id] = {
        type: 'dsh-native',
        label: String(ch.label || DEFAULT_CHANNELS['dsh-native'].label).trim().slice(0, 64),
      };
    } else if (type === 'antigravity-native') {
      // Legacy settings.json migration compatibility: preserve parseability without forcing as default.
      outChannels[id] = {
        type: 'antigravity-native',
        label: String(ch.label || 'Antigravity 原生模型（旧版兼容）').trim().slice(0, 64),
      };
    } else {
      throw cfgErr('EINVALIDCONFIG', `channel "${id}" has unsupported type "${type}"`);
    }
  }

  // Always ensure DSH-native channel is available even when migrating older settings.json
  if (!outChannels['dsh-native']) {
    outChannels['dsh-native'] = { ...defaults.channels['dsh-native'] };
  }
  if (Object.keys(outChannels).length === 0) {
    Object.assign(outChannels, defaults.channels);
  }

  const outRoles = {};
  const rawRoles = input.roles && typeof input.roles === 'object' ? input.roles : prev.roles;
  for (const role of ROLES) {
    const r = rawRoles?.[role] || prev.roles?.[role] || defaults.roles[role];
    const channel = String(r?.channel || '').trim();
    const model = String(r?.model || '').trim();
    if (!channel || !outChannels[channel]) {
      throw cfgErr('EINVALIDCONFIG', `role "${role}" references unknown channel "${channel}"`);
    }
    if (!model || model.length > 128) {
      throw cfgErr('EINVALIDCONFIG', `role "${role}" must specify a non-empty model name`);
    }
    outRoles[role] = { channel, model };
  }

  const outHostRoles = {};
  const rawHostRoles = input.hostRoles && typeof input.hostRoles === 'object' ? input.hostRoles : prev.hostRoles;
  for (const hr of HOST_ROLES) {
    const r = rawRoles?.[hr] || rawHostRoles?.[hr] || prev.hostRoles?.[hr] || defaults.hostRoles[hr];
    const channel = String(r?.channel || '').trim() || 'dsh-native';
    if (!outChannels[channel]) {
      throw cfgErr('EINVALIDCONFIG', `hostRole "${hr}" references unknown channel "${channel}"`);
    }
    const model = String(r?.model || '').trim() || defaults.hostRoles[hr].model;
    outHostRoles[hr] = {
      channel,
      model: model.slice(0, 128),
    };
  }

  const rawSup =
    (input.supervisor && typeof input.supervisor === 'object' ? input.supervisor : null) ||
    rawRoles?.[SUPERVISOR_ROLE] ||
    rawHostRoles?.[SUPERVISOR_ROLE] ||
    prev.supervisor ||
    defaults.supervisor;
  const supChannel = String(rawSup?.channel || '').trim() || 'dsh-native';
  if (!outChannels[supChannel]) {
    throw cfgErr('EINVALIDCONFIG', `supervisor references unknown channel "${supChannel}"`);
  }
  const supModel = String(rawSup?.model || '').trim() || defaults.supervisor.model;
  if (supModel.length > 128) {
    throw cfgErr('EINVALIDCONFIG', 'supervisor model name is too long');
  }
  const outSupervisor = {
    channel: supChannel,
    model: supModel,
  };
  const defaultTier = input.defaultTier ?? prev.defaultTier ?? 'standard';
  if (!['compact', 'standard', 'heavy', 'intensive'].includes(defaultTier)) {
    throw cfgErr('EINVALIDCONFIG', 'unknown default budget tier');
  }
  const defaultStages = input.defaultStages ?? prev.defaultStages ?? [1, 2, 3, 4];
  if (!Array.isArray(defaultStages) || !defaultStages.every(Number.isInteger) ||
      !['1,2,3,4', '2,3', '4'].includes(defaultStages.join(','))) {
    throw cfgErr('EINVALIDCONFIG', 'invalid default stages');
  }

  return {
    version: 1,
    channels: outChannels,
    roles: outRoles,
    hostRoles: outHostRoles,
    supervisor: outSupervisor,
    defaultTier,
    defaultStages: [...defaultStages],
  };
}

export async function hasExplicitSettingsFile(env = process.env) {
  const filePath = getSettingsFilePath(env);
  try {
    await fs.access(filePath);
    return true;
  } catch {
    if (!env.DSH_GEMINI_WORKFLOW_DATA && !env.PLUGIN_DATA) {
      try {
        await fs.access(getLegacyAntigravitySettingsPath());
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

export async function loadSettings(env = process.env, { standaloneFallback = false } = {}) {
  const defaults = createDefaultSettings(env, { standaloneFallback });
  const filePath = getSettingsFilePath(env);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return normalizeAndValidateSettings(parsed, defaults, env);
  } catch (e) {
    if (e.code === 'ENOENT' && !env.DSH_GEMINI_WORKFLOW_DATA && !env.PLUGIN_DATA) {
      try {
        const legacyRaw = await fs.readFile(getLegacyAntigravitySettingsPath(), 'utf8');
        const legacyParsed = JSON.parse(legacyRaw);
        return normalizeAndValidateSettings(legacyParsed, defaults, env);
      } catch {
        return defaults;
      }
    }
    return defaults;
  }
}

export async function saveSettings(input, env = process.env, { baseSettings = null } = {}) {
  const existing = baseSettings || (await loadSettings(env));
  const next = normalizeAndValidateSettings(input, existing, env);
  const dir = getPluginDataDir(env);
  const filePath = getSettingsFilePath(env);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.settings-${randomUUID()}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, filePath);
  return next;
}

export function buildRoleRoutes(settings) {
  const routes = {};
  for (const role of ROLES) {
    const r = settings.roles[role];
    routes[role] = { provider: r.channel, model: r.model };
  }
  return routes;
}

export function buildAllRoleRoutes(settings) {
  const routes = buildRoleRoutes(settings);
  const hostRoles = settings.hostRoles || DEFAULT_HOST_ROLES;
  for (const hr of HOST_ROLES) {
    const r = hostRoles[hr] || DEFAULT_HOST_ROLES[hr];
    routes[hr] = { provider: r.channel, model: r.model };
  }
  const sup = settings.supervisor || DEFAULT_SUPERVISOR_ROLE;
  routes[SUPERVISOR_ROLE] = { provider: sup.channel, model: sup.model };
  return routes;
}

export async function sanitizeSettingsForUi(settings, env = process.env, extra = {}) {
  const channels = {};
  for (const [id, ch] of Object.entries(settings.channels || {})) {
    if (ch.type === 'openai-compatible') {
      const resolved = await resolveChannelApiKey(id, ch, env);
      channels[id] = {
        type: ch.type,
        label: ch.label,
        baseUrl: ch.baseUrl,
        hasApiKey: Boolean(resolved.key),
        apiKeySource: resolved.source,
        apiKeyPreview: maskSecret(resolved.key),
      };
    } else if (ch.type === 'antigravity-native' || ch.type === 'dsh-native') {
      channels[id] = {
        type: ch.type,
        label: ch.label,
      };
    } else {
      channels[id] = {
        type: ch.type,
        label: ch.label,
        codexPath: ch.codexPath || '',
        reasoningEffort: ch.reasoningEffort || 'high',
      };
    }
  }
  const defaults = createDefaultSettings(env);
  const res = {
    version: settings.version,
    settingsFile: getSettingsFilePath(env),
    channels,
    roles: settings.roles,
    hostRoles: settings.hostRoles || defaults.hostRoles,
    supervisor: settings.supervisor || defaults.supervisor,
    supervisorPresets: [...SUPERVISOR_PRESET_MODELS],
    defaultTier: settings.defaultTier ?? 'standard',
    defaultStages: settings.defaultStages ?? [1, 2, 3, 4],
    allRoles: buildAllRoleRoutes(settings),
    nativeModels: [...ANTIGRAVITY_NATIVE_MODELS],
  };
  if (Array.isArray(extra.dshModels)) res.dshModels = extra.dshModels;
  if (Array.isArray(extra.dshProviders)) res.dshProviders = extra.dshProviders;
  if (typeof extra.runtimeMode === 'string') res.runtimeMode = extra.runtimeMode;
  return res;
}
