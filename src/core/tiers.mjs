// Tiered Round & I/O limit policies for dsh-gemini-workflow.
// Immutable initial tier & limits are locked into manifest/planHash, while mutable
// runtimeLimits (extensionsUsed, currentMaxRounds, currentMaxCalls, etc.) are kept
// decoupled from planHash and state.json fingerprint so Supervisor extensions never
// trigger EFINGERPRINT or ETAMPER.

export const TIER_NAMES = Object.freeze(['compact', 'standard', 'heavy', 'intensive']);
export const DEFAULT_TIER = 'standard';

// Each model request reserves its full output cap, regardless of actual usage.
// Size the default pool to the advertised call count; explicit overrides still apply.
function budgetPreset(limits) {
  return Object.freeze({
    ...limits,
    maxTotalReservedOutputTokens: limits.maxCalls * limits.maxOutputTokensPerCall,
  });
}

export const TIER_PRESETS = Object.freeze({
  compact: budgetPreset({
    maxRounds: 12,
    maxCalls: 16,
    maxInputBytesPerCall: 131072,
    maxTotalInputBytes: 1 * 1024 * 1024,
    maxOutputTokensPerCall: 4096,
    concurrency: 2,
    supervisorMaxExtensions: 2,
    hardRoundCeiling: 30,
    maxNodes: 12,
    maxArtifactBytes: 131072,
    maxTaskArtifactBytes: 262144,
    callTimeoutMs: 300000,
    runTimeoutMs: 3600000,
    maxRepairs: 3,
    maxSummaryChars: 2000,
  }),
  standard: budgetPreset({
    maxRounds: 25,
    maxCalls: 40,
    maxInputBytesPerCall: 262144,
    maxTotalInputBytes: 4 * 1024 * 1024,
    maxOutputTokensPerCall: 8192,
    concurrency: 4,
    supervisorMaxExtensions: 3,
    hardRoundCeiling: 60,
    maxNodes: 12,
    maxArtifactBytes: 131072,
    maxTaskArtifactBytes: 262144,
    callTimeoutMs: 300000,
    runTimeoutMs: 3600000,
    maxRepairs: 3,
    maxSummaryChars: 2000,
  }),
  heavy: budgetPreset({
    maxRounds: 50,
    maxCalls: 80,
    maxInputBytesPerCall: 524288,
    maxTotalInputBytes: 12 * 1024 * 1024,
    maxOutputTokensPerCall: 12288,
    concurrency: 4,
    supervisorMaxExtensions: 4,
    hardRoundCeiling: 120,
    maxNodes: 16,
    maxArtifactBytes: 262144,
    maxTaskArtifactBytes: 524288,
    callTimeoutMs: 300000,
    runTimeoutMs: 3600000,
    maxRepairs: 4,
    maxSummaryChars: 2000,
  }),
  intensive: budgetPreset({
    maxRounds: 80,
    maxCalls: 140,
    maxInputBytesPerCall: 786432,
    maxTotalInputBytes: 24 * 1024 * 1024,
    maxOutputTokensPerCall: 16384,
    concurrency: 6,
    supervisorMaxExtensions: 5,
    hardRoundCeiling: 200,
    maxNodes: 24,
    maxArtifactBytes: 524288,
    maxTaskArtifactBytes: 1048576,
    callTimeoutMs: 300000,
    runTimeoutMs: 7200000,
    maxRepairs: 5,
    maxSummaryChars: 2000,
  }),
});

export const TIER_CEILINGS = Object.freeze(
  Object.fromEntries(
    TIER_NAMES.map((name) => {
      const p = TIER_PRESETS[name];
      return [
        name,
        Object.freeze({
          hardRoundCeiling: p.hardRoundCeiling,
          maxCallsCeiling: Math.max(p.maxCalls, p.hardRoundCeiling * 2),
          maxInputBytesPerCallCeiling: Math.min(p.maxInputBytesPerCall * 2, 1048576),
          maxTotalInputBytesCeiling: p.maxTotalInputBytes * 3,
          maxOutputTokensPerCallCeiling: Math.min(p.maxOutputTokensPerCall * 2, 65536),
          maxTotalReservedOutputTokensCeiling: p.maxTotalReservedOutputTokens * 3,
          concurrencyCeiling: Math.min(8, p.concurrency * 2),
          supervisorMaxExtensions: p.supervisorMaxExtensions,
          maxNodesCeiling: Math.max(p.maxNodes, 24),
          maxArtifactBytesCeiling: p.maxArtifactBytes * 2,
          maxTaskArtifactBytesCeiling: p.maxTaskArtifactBytes * 2,
          callTimeoutMsCeiling: 600000,
          runTimeoutMsCeiling: p.runTimeoutMs * 2,
          maxRepairsCeiling: 5,
          maxSummaryCharsCeiling: 4000,
        }),
      ];
    })
  )
);

function tierErr(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function isValidTier(tier) {
  return typeof tier === 'string' && TIER_NAMES.includes(tier);
}

export function getTierPreset(tier = DEFAULT_TIER) {
  if (!isValidTier(tier)) {
    throw tierErr('EINVALIDTIER', `unknown tier "${String(tier)}" (expected one of: ${TIER_NAMES.join(', ')})`);
  }
  return TIER_PRESETS[tier];
}

const OVERRIDE_CEILING_MAP = Object.freeze({
  maxRounds: { ceilingKey: 'hardRoundCeiling', min: 1 },
  maxCalls: { ceilingKey: 'maxCallsCeiling', min: 1 },
  maxInputBytesPerCall: { ceilingKey: 'maxInputBytesPerCallCeiling', min: 1024 },
  maxTotalInputBytes: { ceilingKey: 'maxTotalInputBytesCeiling', min: 1024 },
  maxOutputTokensPerCall: { ceilingKey: 'maxOutputTokensPerCallCeiling', min: 256 },
  maxTotalReservedOutputTokens: { ceilingKey: 'maxTotalReservedOutputTokensCeiling', min: 256 },
  concurrency: { ceilingKey: 'concurrencyCeiling', min: 1 },
  supervisorMaxExtensions: { ceilingKey: 'supervisorMaxExtensions', min: 0 },
  hardRoundCeiling: { ceilingKey: 'hardRoundCeiling', min: 1 },
  maxNodes: { ceilingKey: 'maxNodesCeiling', min: 1 },
  maxArtifactBytes: { ceilingKey: 'maxArtifactBytesCeiling', min: 1024 },
  maxTaskArtifactBytes: { ceilingKey: 'maxTaskArtifactBytesCeiling', min: 1024 },
  callTimeoutMs: { ceilingKey: 'callTimeoutMsCeiling', min: 1000 },
  runTimeoutMs: { ceilingKey: 'runTimeoutMsCeiling', min: 1000 },
  maxRepairs: { ceilingKey: 'maxRepairsCeiling', min: 0 },
  maxSummaryChars: { ceilingKey: 'maxSummaryCharsCeiling', min: 64 },
});

export function validateTierOverrides(tier = DEFAULT_TIER, overrides = null) {
  const preset = getTierPreset(tier);
  const ceiling = TIER_CEILINGS[tier];
  if (overrides === undefined || overrides === null) {
    return {};
  }
  if (!isPlainObject(overrides)) {
    throw tierErr('EINVALIDLIMITS', 'tier limit overrides must be a plain object');
  }
  const out = {};
  for (const [k, v] of Object.entries(overrides)) {
    if (k === 'provider' || k === 'model') {
      throw tierErr('EINVALIDLIMITS', `limits.${k} is forbidden`);
    }
    const spec = OVERRIDE_CEILING_MAP[k];
    if (!spec) {
      throw tierErr('EINVALIDLIMITS', `unsupported tier limit override "${k}"`);
    }
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < spec.min) {
      throw tierErr('EINVALIDLIMITS', `limits.${k} must be an integer >= ${spec.min}`);
    }
    const maxAllowed = ceiling[spec.ceilingKey];
    if (v > maxAllowed) {
      throw tierErr(
        'EINVALIDLIMITS',
        `limits.${k}=${v} exceeds tier "${tier}" ceiling (${maxAllowed})`
      );
    }
    out[k] = v;
  }
  const effectiveMaxRounds = out.maxRounds ?? preset.maxRounds;
  const effectiveHardCeiling = out.hardRoundCeiling ?? preset.hardRoundCeiling;
  if (effectiveMaxRounds > effectiveHardCeiling) {
    throw tierErr(
      'EINVALIDLIMITS',
      `limits.maxRounds (${effectiveMaxRounds}) cannot exceed hardRoundCeiling (${effectiveHardCeiling})`
    );
  }
  return out;
}

function sanitizeWorkloadEstimate(est) {
  if (est === undefined || est === null) return null;
  if (typeof est === 'string') {
    const trimmed = est.trim();
    if (trimmed.length > 500) {
      throw tierErr('EINVALIDPLAN', 'plan.workloadEstimate string is too long (max 500 chars)');
    }
    return trimmed || null;
  }
  if (isPlainObject(est)) {
    const keys = Object.keys(est);
    if (keys.length > 16) {
      throw tierErr('EINVALIDPLAN', 'plan.workloadEstimate has too many keys');
    }
    const clean = {};
    for (const k of keys) {
      const val = est[k];
      if (typeof val === 'string') {
        clean[k] = val.slice(0, 200);
      } else if (typeof val === 'number' && Number.isFinite(val)) {
        clean[k] = val;
      } else if (typeof val === 'boolean') {
        clean[k] = val;
      } else {
        throw tierErr('EINVALIDPLAN', `plan.workloadEstimate.${k} must be a string, finite number, or boolean`);
      }
    }
    return clean;
  }
  throw tierErr('EINVALIDPLAN', 'plan.workloadEstimate must be a string or plain object');
}

export function resolveTierForPlan(plan = null, overrides = null) {
  const tier = plan?.tier !== undefined ? plan.tier : DEFAULT_TIER;
  if (!isValidTier(tier)) {
    throw tierErr('EINVALIDTIER', `unknown plan.tier "${String(tier)}" (expected one of: ${TIER_NAMES.join(', ')})`);
  }
  let tierReason = '';
  if (plan?.tierReason !== undefined && plan.tierReason !== null) {
    if (typeof plan.tierReason !== 'string') {
      throw tierErr('EINVALIDPLAN', 'plan.tierReason must be a string');
    }
    if (plan.tierReason.length > 500) {
      throw tierErr('EINVALIDPLAN', 'plan.tierReason is too long (max 500 chars)');
    }
    tierReason = plan.tierReason.trim();
  }
  const workloadEstimate = sanitizeWorkloadEstimate(plan?.workloadEstimate);
  const effectiveOverrides = overrides ?? plan?.limits ?? null;
  const validatedOverrides = validateTierOverrides(tier, effectiveOverrides);
  const preset = TIER_PRESETS[tier];
  const ceilings = TIER_CEILINGS[tier];

  const initialLimits = {
    ...preset,
    ...validatedOverrides,
  };

  const runtimeLimits = {
    tier,
    currentMaxRounds: initialLimits.maxRounds,
    currentMaxCalls: initialLimits.maxCalls,
    currentMaxTotalInputBytes: initialLimits.maxTotalInputBytes,
    currentMaxTotalReservedOutputTokens: initialLimits.maxTotalReservedOutputTokens,
    extensionsUsed: 0,
    hardRoundCeiling: initialLimits.hardRoundCeiling,
    supervisorMaxExtensions: initialLimits.supervisorMaxExtensions,
  };

  return {
    tier,
    tierReason,
    workloadEstimate,
    initialLimits,
    runtimeLimits,
    ceilings,
  };
}

export function computeRuntimeExtension(currentRuntimeLimits, delta = {}) {
  if (!isPlainObject(currentRuntimeLimits)) {
    throw tierErr('EINVALIDLIMITS', 'currentRuntimeLimits must be an object');
  }
  const tier = isValidTier(currentRuntimeLimits.tier) ? currentRuntimeLimits.tier : DEFAULT_TIER;
  const preset = TIER_PRESETS[tier];
  const ceiling = TIER_CEILINGS[tier];

  const extensionsUsed = Number.isSafeInteger(currentRuntimeLimits.extensionsUsed)
    ? currentRuntimeLimits.extensionsUsed
    : 0;
  const maxExtensions = Number.isSafeInteger(currentRuntimeLimits.supervisorMaxExtensions)
    ? currentRuntimeLimits.supervisorMaxExtensions
    : preset.supervisorMaxExtensions;
  const hardRoundCeiling = Number.isSafeInteger(currentRuntimeLimits.hardRoundCeiling)
    ? currentRuntimeLimits.hardRoundCeiling
    : preset.hardRoundCeiling;

  if (extensionsUsed >= maxExtensions) {
    throw tierErr(
      'EEXTENSIONCEILING',
      `supervisor extensions exhausted (${extensionsUsed}/${maxExtensions})`
    );
  }

  const curRounds = Number.isSafeInteger(currentRuntimeLimits.currentMaxRounds)
    ? currentRuntimeLimits.currentMaxRounds
    : preset.maxRounds;
  const curCalls = Number.isSafeInteger(currentRuntimeLimits.currentMaxCalls)
    ? currentRuntimeLimits.currentMaxCalls
    : preset.maxCalls;
  const curInputBytes = Number.isSafeInteger(currentRuntimeLimits.currentMaxTotalInputBytes)
    ? currentRuntimeLimits.currentMaxTotalInputBytes
    : preset.maxTotalInputBytes;
  const curOutputTokens = Number.isSafeInteger(currentRuntimeLimits.currentMaxTotalReservedOutputTokens)
    ? currentRuntimeLimits.currentMaxTotalReservedOutputTokens
    : preset.maxTotalReservedOutputTokens;

  let nextMaxRounds = curRounds;
  if (Number.isSafeInteger(delta.nextMaxRounds)) {
    nextMaxRounds = delta.nextMaxRounds;
  } else if (Number.isSafeInteger(delta.addRounds) && delta.addRounds > 0) {
    nextMaxRounds = curRounds + delta.addRounds;
  } else if (delta.addRounds === undefined && delta.nextMaxRounds === undefined) {
    nextMaxRounds = Math.min(hardRoundCeiling, curRounds + Math.max(5, Math.ceil(preset.maxRounds * 0.5)));
  }

  if (delta.strict === true && nextMaxRounds > hardRoundCeiling) {
    throw tierErr(
      'EEXTENSIONCEILING',
      `requested nextMaxRounds (${nextMaxRounds}) exceeds hardRoundCeiling (${hardRoundCeiling})`
    );
  }
  nextMaxRounds = Math.min(hardRoundCeiling, Math.max(curRounds, nextMaxRounds));

  if (nextMaxRounds <= curRounds && !delta.addCalls && !delta.nextMaxCalls && curRounds >= hardRoundCeiling) {
    throw tierErr(
      'EEXTENSIONCEILING',
      `runtime limits already at hardRoundCeiling (${hardRoundCeiling})`
    );
  }

  let nextMaxCalls = curCalls;
  if (Number.isSafeInteger(delta.nextMaxCalls)) {
    nextMaxCalls = delta.nextMaxCalls;
  } else if (Number.isSafeInteger(delta.addCalls) && delta.addCalls > 0) {
    nextMaxCalls = curCalls + delta.addCalls;
  } else {
    nextMaxCalls = Math.min(ceiling.maxCallsCeiling, curCalls + Math.max(8, Math.ceil(preset.maxCalls * 0.5)));
  }
  if (delta.strict === true && nextMaxCalls > ceiling.maxCallsCeiling) {
    throw tierErr(
      'EEXTENSIONCEILING',
      `requested nextMaxCalls (${nextMaxCalls}) exceeds maxCallsCeiling (${ceiling.maxCallsCeiling})`
    );
  }
  nextMaxCalls = Math.min(ceiling.maxCallsCeiling, Math.max(curCalls, nextMaxCalls));

  const nextTotalInputBytes = Number.isSafeInteger(delta.nextMaxTotalInputBytes)
    ? Math.min(ceiling.maxTotalInputBytesCeiling, Math.max(curInputBytes, delta.nextMaxTotalInputBytes))
    : Math.min(
        ceiling.maxTotalInputBytesCeiling,
        curInputBytes + (Number.isSafeInteger(delta.addTotalInputBytes) && delta.addTotalInputBytes > 0
          ? delta.addTotalInputBytes
          : Math.ceil(preset.maxTotalInputBytes * 0.5))
      );

  const nextTotalOutputTokens = Number.isSafeInteger(delta.nextMaxTotalReservedOutputTokens)
    ? Math.min(ceiling.maxTotalReservedOutputTokensCeiling, Math.max(curOutputTokens, delta.nextMaxTotalReservedOutputTokens))
    : Math.min(
        ceiling.maxTotalReservedOutputTokensCeiling,
        curOutputTokens + (Number.isSafeInteger(delta.addTotalReservedOutputTokens) && delta.addTotalReservedOutputTokens > 0
          ? delta.addTotalReservedOutputTokens
          : Math.ceil(preset.maxTotalReservedOutputTokens * 0.5))
      );

  return {
    ...currentRuntimeLimits,
    tier,
    currentMaxRounds: nextMaxRounds,
    currentMaxCalls: nextMaxCalls,
    currentMaxTotalInputBytes: nextTotalInputBytes,
    currentMaxTotalReservedOutputTokens: nextTotalOutputTokens,
    extensionsUsed: extensionsUsed + 1,
    hardRoundCeiling,
    supervisorMaxExtensions: maxExtensions,
    lastExtendedAt: new Date().toISOString(),
  };
}
