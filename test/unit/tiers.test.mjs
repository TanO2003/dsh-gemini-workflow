import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_TIER,
  TIER_CEILINGS,
  TIER_NAMES,
  TIER_PRESETS,
  computeRuntimeExtension,
  getTierPreset,
  isValidTier,
  resolveTierForPlan,
  validateTierOverrides,
} from '../../src/core/tiers.mjs';
import { runPlan, validatePlan } from '../../mcp/core.mjs';
import { createFormationService } from '../../mcp/server.mjs';
import { createDshLlmBridge } from '../../src/host/dsh-llm-bridge.mjs';
import { createMockDshHost } from '../helpers/mock-dsh-host.mjs';

async function mkWs() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-gw-tiers-'));
  await fs.mkdir(path.join(dir, '_work'), { recursive: true });
  await fs.mkdir(path.join(dir, '_plugin_data'), { recursive: true });
  return dir;
}

test('tier presets keep per-call limits and provide sufficient default output reservations', () => {
  assert.deepEqual(TIER_NAMES, ['compact', 'standard', 'heavy', 'intensive']);
  assert.equal(DEFAULT_TIER, 'standard');
  assert.equal(isValidTier('compact'), true);
  assert.equal(isValidTier('standard'), true);
  assert.equal(isValidTier('heavy'), true);
  assert.equal(isValidTier('intensive'), true);
  assert.equal(isValidTier('mega'), false);

  assert.equal(TIER_PRESETS.compact.maxRounds, 12);
  assert.equal(TIER_PRESETS.compact.maxCalls, 16);
  assert.equal(TIER_PRESETS.compact.maxInputBytesPerCall, 131072);
  assert.equal(TIER_PRESETS.compact.maxTotalInputBytes, 1 * 1024 * 1024);
  assert.equal(TIER_PRESETS.compact.maxOutputTokensPerCall, 4096);
  assert.equal(TIER_PRESETS.compact.maxTotalReservedOutputTokens, 65536);
  assert.equal(TIER_PRESETS.compact.concurrency, 2);
  assert.equal(TIER_PRESETS.compact.supervisorMaxExtensions, 2);
  assert.equal(TIER_PRESETS.compact.hardRoundCeiling, 30);

  assert.equal(TIER_PRESETS.standard.maxRounds, 25);
  assert.equal(TIER_PRESETS.standard.maxCalls, 40);
  assert.equal(TIER_PRESETS.standard.maxInputBytesPerCall, 262144);
  assert.equal(TIER_PRESETS.standard.maxTotalInputBytes, 4 * 1024 * 1024);
  assert.equal(TIER_PRESETS.standard.maxOutputTokensPerCall, 8192);
  assert.equal(TIER_PRESETS.standard.maxTotalReservedOutputTokens, 327680);
  assert.equal(TIER_PRESETS.standard.concurrency, 4);
  assert.equal(TIER_PRESETS.standard.supervisorMaxExtensions, 3);
  assert.equal(TIER_PRESETS.standard.hardRoundCeiling, 60);

  assert.equal(TIER_PRESETS.heavy.maxRounds, 50);
  assert.equal(TIER_PRESETS.heavy.maxCalls, 80);
  assert.equal(TIER_PRESETS.heavy.maxInputBytesPerCall, 524288);
  assert.equal(TIER_PRESETS.heavy.maxTotalInputBytes, 12 * 1024 * 1024);
  assert.equal(TIER_PRESETS.heavy.maxOutputTokensPerCall, 12288);
  assert.equal(TIER_PRESETS.heavy.maxTotalReservedOutputTokens, 983040);
  assert.equal(TIER_PRESETS.heavy.concurrency, 4);
  assert.equal(TIER_PRESETS.heavy.supervisorMaxExtensions, 4);
  assert.equal(TIER_PRESETS.heavy.hardRoundCeiling, 120);

  assert.equal(TIER_PRESETS.intensive.maxRounds, 80);
  assert.equal(TIER_PRESETS.intensive.maxCalls, 140);
  assert.equal(TIER_PRESETS.intensive.maxInputBytesPerCall, 786432);
  assert.equal(TIER_PRESETS.intensive.maxTotalInputBytes, 24 * 1024 * 1024);
  assert.equal(TIER_PRESETS.intensive.maxOutputTokensPerCall, 16384);
  assert.equal(TIER_PRESETS.intensive.maxTotalReservedOutputTokens, 2293760);
  assert.equal(TIER_PRESETS.intensive.concurrency, 6);
  assert.equal(TIER_PRESETS.intensive.supervisorMaxExtensions, 5);
  assert.equal(TIER_PRESETS.intensive.hardRoundCeiling, 200);

  assert.throws(() => getTierPreset('invalid'), (e) => e.code === 'EINVALIDTIER');
});

test('validateTierOverrides and resolveTierForPlan enforce bounded ceilings and reject invalid overrides', () => {
  const ok = validateTierOverrides('compact', { maxRounds: 20, maxCalls: 30, concurrency: 3 });
  assert.deepEqual(ok, { maxRounds: 20, maxCalls: 30, concurrency: 3 });

  assert.throws(
    () => validateTierOverrides('compact', { maxRounds: TIER_CEILINGS.compact.hardRoundCeiling + 1 }),
    (e) => e.code === 'EINVALIDLIMITS'
  );
  assert.throws(
    () => validateTierOverrides('compact', { maxCalls: TIER_CEILINGS.compact.maxCallsCeiling + 1 }),
    (e) => e.code === 'EINVALIDLIMITS'
  );
  assert.throws(
    () => validateTierOverrides('standard', { provider: 'paratera' }),
    (e) => e.code === 'EINVALIDLIMITS'
  );
  assert.throws(
    () => resolveTierForPlan({ tier: 'bogus-tier', tasks: [] }),
    (e) => e.code === 'EINVALIDTIER'
  );

  const resolved = resolveTierForPlan({
    tier: 'heavy',
    tierReason: '多文件仿真与可视化出图',
    workloadEstimate: { files: 8, complexity: 'high' },
    limits: { maxRounds: 60 },
  });
  assert.equal(resolved.tier, 'heavy');
  assert.equal(resolved.tierReason, '多文件仿真与可视化出图');
  assert.deepEqual(resolved.workloadEstimate, { files: 8, complexity: 'high' });
  assert.equal(resolved.initialLimits.maxRounds, 60);
  assert.equal(resolved.runtimeLimits.currentMaxRounds, 60);
  assert.equal(resolved.runtimeLimits.extensionsUsed, 0);
  assert.equal(resolved.runtimeLimits.hardRoundCeiling, 120);
});

test('computeRuntimeExtension advances runtimeLimits within ceilings and stops at max extensions', () => {
  const { runtimeLimits } = resolveTierForPlan({ tier: 'compact' });
  const ext1 = computeRuntimeExtension(runtimeLimits, { addRounds: 10, addCalls: 12 });
  assert.equal(ext1.currentMaxRounds, 22);
  assert.equal(ext1.currentMaxCalls, 28);
  assert.equal(ext1.extensionsUsed, 1);

  const ext2 = computeRuntimeExtension(ext1, { addRounds: 20, addCalls: 10 });
  assert.equal(ext2.currentMaxRounds, 30); // clamped to compact hardRoundCeiling=30
  assert.equal(ext2.extensionsUsed, 2);

  assert.throws(
    () => computeRuntimeExtension(ext2, { addRounds: 5 }),
    (e) => e.code === 'EEXTENSIONCEILING'
  );
});

test('runtimeLimits are decoupled from immutable planHash and state.json fingerprint on resume', async (t) => {
  const ws = await mkWs();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));

  const host = createMockDshHost({ cwd: ws });
  const svc = createFormationService({
    env: { ...process.env, DSH_GEMINI_WORKFLOW_DATA: path.join(ws, '_plugin_data') },
    dshLlm: createDshLlmBridge(() => host.ctx.llm),
    enableSandbox: false,
  });

  const plan = {
    version: 1,
    name: '档位指纹解耦测试',
    tier: 'compact',
    tierReason: '单节点轻量化测试',
    tasks: [
      {
        id: 't1',
        role: 'write',
        instruction: '生成 note.txt',
        outputs: [{ path: 'note.txt', format: 'text' }],
      },
      {
        id: 't2',
        role: 'write',
        dependsOn: ['t1'],
        instruction: '生成 summary.txt',
        inputs: [{ from: 'task', task: 't1', path: 'note.txt' }],
        outputs: [{ path: 'summary.txt', format: 'text' }],
      },
    ],
  };

  const locked = await svc.planLock({ workspaceRoot: ws, plan });
  assert.equal(locked.tier, 'compact');
  assert.equal(locked.limits.maxCalls, 16);
  assert.equal(locked.runtimeLimits.currentMaxRounds, 12);

  // Simulate hitting compact limit (raise runtimeLimits dynamically, e.g. Supervisor extension)
  const manifestPath = path.join(locked.runDir, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));

  // Run first via core.mjs runPlan with runtimeLimits = currentMaxCalls: 1 -> hits EMAXCALLS on t2
  let callNum = 0;
  const firstRes = await runPlan(plan, {
    root: ws,
    runDir: locked.runDir,
    roles: manifest.roles,
    limits: manifest.limits,
    runtimeLimits: { ...manifest.runtimeLimits, currentMaxCalls: 1 },
    manifest,
    generate: async ({ prompt }) => {
      callNum += 1;
      const isT1 = prompt.includes('TASK: t1');
      return {
        text: JSON.stringify({
          summary: 'ok',
          files: [{ path: isT1 ? 'note.txt' : 'summary.txt', content: `output ${callNum}\n` }],
        }),
        finishReason: 'stop',
      };
    },
  });
  assert.equal(firstRes.ok, false);
  assert.equal(firstRes.stop.code, 'EMAXCALLS');

  const stateBefore = JSON.parse(await fs.readFile(path.join(locked.runDir, 'state.json'), 'utf8'));
  const extendedRuntime = computeRuntimeExtension(manifest.runtimeLimits, { nextMaxRounds: 24, nextMaxCalls: 24 });

  // Resume with extended runtimeLimits -> MUST NOT throw EFINGERPRINT or ETAMPER!
  const resumedRes = await runPlan(plan, {
    root: ws,
    runDir: locked.runDir,
    roles: manifest.roles,
    limits: manifest.limits,
    runtimeLimits: extendedRuntime,
    manifest,
    generate: async () => ({
      text: JSON.stringify({
        summary: 'ok',
        files: [{ path: 'summary.txt', content: 'resumed summary\n' }],
      }),
      finishReason: 'stop',
    }),
  });
  assert.equal(resumedRes.ok, true);
  assert.equal(resumedRes.resumed, true);
  assert.equal(resumedRes.fingerprint, stateBefore.fingerprint);
  assert.equal(resumedRes.limits.maxCalls, 24);
  assert.equal(resumedRes.limits.maxRounds, 24);

  // Mutating immutable plan.tier MUST still throw EFINGERPRINT
  await assert.rejects(
    () =>
      runPlan(
        { ...plan, tier: 'heavy' },
        {
          root: ws,
          runDir: locked.runDir,
          roles: manifest.roles,
          limits: manifest.limits,
          runtimeLimits: extendedRuntime,
          manifest,
          generate: async () => ({ text: '{}', finishReason: 'stop' }),
        }
      ),
    (e) => e.code === 'EFINGERPRINT'
  );

  // validatePlan rejects invalid tier
  assert.throws(() => validatePlan({ ...plan, tier: 'invalid-tier' }), (e) => e.code === 'EINVALIDTIER');
});
