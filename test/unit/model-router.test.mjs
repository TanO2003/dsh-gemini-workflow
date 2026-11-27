import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ALL_ROLES,
  DSH_DEFAULT_ROLE_ROUTES,
  PREMIUM_STAGE_POLICY,
  appendModelAudit,
  assertModelAllowedForStage,
  lockPlannerModel,
  matchesPlannerModel,
  normalizeModelIdentity,
  normalizeProviderAlias,
  parseModelSpec,
  resolveRoleModel,
} from '../../src/core/model-router.mjs';
import {
  createDefaultSettings,
  normalizeAndValidateSettings,
  sanitizeSettingsForUi,
} from '../../mcp/config.mjs';
import { Config } from '../../src/host/index.mjs';

test('DSH-first default settings & ModelRouter cover all 8 roles without antigravity-native hard defaults', () => {
  const settings = createDefaultSettings({});
  assert.equal(settings.channels['antigravity-native'], undefined);
  assert.equal(settings.channels['dsh-native'].type, 'dsh-native');

  for (const role of ALL_ROLES) {
    const resolved = resolveRoleModel(settings, role);
    assert.equal(resolved.channel, 'dsh-native', `role ${role} should default to dsh-native`);
    assert.ok(resolved.provider && resolved.model, `role ${role} must resolve provider & model`);
  }

  assert.equal(resolveRoleModel(settings, 'plan').canonicalId, 'claude-opus-5-5');
  assert.equal(resolveRoleModel(settings, 'code').canonicalId, 'deepseek-v4.1-flash-1017');
  assert.equal(resolveRoleModel(settings, 'write').canonicalId, 'deepseek-v4.1-flash-1017');
  assert.equal(resolveRoleModel(settings, 'research').canonicalId, 'deepseek-v4.1-flash-1017');
  assert.equal(resolveRoleModel(settings, 'figure').canonicalId, 'deepseek-v4.1-flash-1017');
  assert.equal(resolveRoleModel(settings, 'review').canonicalId, 'gpt-6.2-sol');
  assert.equal(resolveRoleModel(settings, 'report').canonicalId, 'gemini-4-neon');
  assert.equal(resolveRoleModel(settings, 'supervisor').canonicalId, 'glm-5.3');
  assert.equal(DSH_DEFAULT_ROLE_ROUTES.supervisor.model, 'qwen-token-plan-cn/glm-5.3');
});

test('new runs protect Astra and Opus independently of the planner, while Sol can review or supervise', () => {
  const manifest = lockPlannerModel({ modelProtection: PREMIUM_STAGE_POLICY }, 'chatgpt/gpt-6.2-sol');
  for (const stage of [2, 3, 4, 'supervisor']) {
    for (const model of ['Astra', 'chatgpt/gpt-6.2-astra-ultrafast', 'chatgpt/gpt-6.1-astra',
      'Claude Opus 5.5 (High)', 'agy-link/claude-opus-5-5', 'another-provider/claude-opus-4-6']) {
      assert.throws(() => assertModelAllowedForStage({ stage, role: 'worker', resolvedModel: model, manifest }),
        error => error.code === 'EPLANNERLOCKED' && /Protected model family/.test(error.message));
    }
    assert.equal(assertModelAllowedForStage({ stage, role: 'review', resolvedModel: 'chatgpt/gpt-6.2-sol', manifest }), true);
  }
  assert.equal(assertModelAllowedForStage({ stage: 1, resolvedModel: 'Astra', manifest }), true);
  assert.equal(assertModelAllowedForStage({ stage: 4, resolvedModel: 'Astra' }), true, 'no run means no formation policy');
  assert.throws(() => assertModelAllowedForStage({ stage: 3, resolvedModel: 'Astra',
    manifest: { modelProtection: PREMIUM_STAGE_POLICY } }), { code: 'EPLANNERLOCKED' });
});

test('override precedence respects runOverrides > cordisConfig > settings.json > defaults', () => {
  const settings = normalizeAndValidateSettings({
    roles: {
      code: { channel: 'dsh-native', model: 'qwen-token-plan-cn/deepseek-v4.1-flash-1017' },
      review: { channel: 'dsh-native', model: 'chatgpt/gpt-6.2-sol' },
    },
    supervisor: { channel: 'dsh-native', model: 'antigravity/gemini-4-neon' },
  });

  // 1. Settings layer
  assert.equal(resolveRoleModel(settings, 'supervisor').canonicalId, 'gemini-4-neon');
  assert.equal(resolveRoleModel(settings, 'code').provider, 'qwen-token-plan-cn');

  // 2. Cordis Config overrides settings
  const cordisConfig = Config({
    models: {
      supervisor: 'Qwen Max',
      plan: 'Astra',
    },
  });
  const supCordis = resolveRoleModel(settings, 'supervisor', null, { cordisConfig });
  assert.equal(supCordis.canonicalId, 'qwen4-max');
  const planCordis = resolveRoleModel(settings, 'plan', null, { cordisConfig });
  assert.equal(planCordis.canonicalId, 'gpt-6.2-astra');

  // 3. Per-run override beats Cordis config and settings
  const supRun = resolveRoleModel(
    settings,
    'supervisor',
    { supervisor: 'sol' },
    { cordisConfig }
  );
  assert.equal(supRun.canonicalId, 'gpt-6.2-sol');
  assert.equal(supRun.provider, 'chatgpt');
});

test('legacy antigravity-native settings.json remains parseable and API keys remain masked', async () => {
  const legacy = {
    version: 1,
    channels: {
      'antigravity-native': { type: 'antigravity-native', label: 'Legacy Native' },
      paratera: { type: 'openai-compatible', baseUrl: 'https://llmapi.paratera.com/v1', apiKey: 'sk-1234567890abcdef' },
    },
    roles: {
      code: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' },
      write: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' },
      research: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' },
      figure: { channel: 'antigravity-native', model: 'Gemini 4 Neon (Medium)' },
      review: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' },
    },
    hostRoles: {
      plan: { channel: 'antigravity-native', model: 'Claude Opus 5.5 (Medium)' },
      report: { channel: 'antigravity-native', model: 'Gemini 4 Neon (Medium)' },
    },
  };
  const normalized = normalizeAndValidateSettings(legacy);
  assert.equal(normalized.channels['antigravity-native'].type, 'antigravity-native');
  assert.equal(normalized.hostRoles.plan.model, 'Claude Opus 5.5 (Medium)');
  assert.equal(normalized.supervisor.model, 'qwen-token-plan-cn/glm-5.3');

  const ui = await sanitizeSettingsForUi(normalized, {});
  assert.equal(ui.channels.paratera.hasApiKey, true);
  assert.equal(ui.channels.paratera.apiKeyPreview, 'sk-1••••cdef');
  assert.equal(ui.channels.paratera.apiKey, undefined);
});

test('bidirectional alias normalization & agy-link -> antigravity normalization work accurately without cross-family false positives', () => {
  assert.equal(normalizeProviderAlias('agy-link'), 'antigravity');
  assert.equal(normalizeProviderAlias('antigravity'), 'antigravity');

  const opus = parseModelSpec('Opus');
  assert.equal(opus.canonicalId, 'claude-opus-5-5');
  assert.equal(opus.provider, 'antigravity');
  const opusAgy = parseModelSpec('agy-link/claude-opus-5-5');
  assert.equal(opusAgy.provider, 'antigravity');
  assert.equal(opusAgy.canonicalId, 'claude-opus-5-5');
  const opusLabel = normalizeModelIdentity('Claude Opus 5.5 (High)');
  assert.equal(opusLabel.canonicalId, 'claude-opus-5-5');

  assert.equal(parseModelSpec('Astra').canonicalId, 'gpt-6.2-astra');
  assert.equal(parseModelSpec('chatgpt/gpt-6.2-astra').canonicalId, 'gpt-6.2-astra');
  assert.equal(parseModelSpec('sol').canonicalId, 'gpt-6.2-sol');
  assert.equal(parseModelSpec('openai-codex-cli/gpt-6.2-sol').canonicalId, 'gpt-6.2-sol');
  assert.equal(parseModelSpec('Gemini').canonicalId, 'gemini-4-neon');
  assert.equal(parseModelSpec('Neon').canonicalId, 'gemini-4-neon');
  assert.equal(parseModelSpec('GLM-5.3').canonicalId, 'glm-5.3');
  assert.equal(parseModelSpec('paratera/GLM-5.3-D07').canonicalId, 'glm-5.3');
  assert.equal(parseModelSpec('Qwen Max').canonicalId, 'qwen4-max');
  assert.equal(parseModelSpec('qwen-token-plan-cn/qwen3.8-max').canonicalId, 'qwen4-max');

  // Negative cross-family checks
  assert.notEqual(parseModelSpec('claude-sonnet-5-5').canonicalId, 'claude-opus-5-5');
  assert.notEqual(parseModelSpec('gpt-6.2-sol').canonicalId, 'gpt-6.2-astra');
});

test('lockPlannerModel and assertModelAllowedForStage enforce EPLANNERLOCKED across exact and alias matches', () => {
  // Case 1: Opus locked in Stage 1
  const manifestOpus = {};
  lockPlannerModel(manifestOpus, {
    channel: 'dsh-native',
    provider: 'agy-link',
    model: 'claude-opus-5-5',
  });
  assert.equal(manifestOpus.planLocked, true);
  assert.equal(manifestOpus.lockedPlanner.canonicalId, 'claude-opus-5-5');

  // Stage 1 allowed
  assert.equal(
    assertModelAllowedForStage({ stage: 1, role: 'plan', resolvedModel: 'Opus', manifest: manifestOpus }),
    true
  );

  // Stage 2, 3, 4, supervisor reject Opus exact & aliases
  for (const stage of [2, 3, 4, 'supervisor']) {
    for (const cand of [
      'Opus',
      'Claude Opus 5.5 (Medium)',
      'antigravity/claude-opus-5-5',
      'agy-link/claude-opus-5-5',
      { channel: 'dsh-native', model: 'antigravity/claude-opus-5-5' },
    ]) {
      assert.throws(
        () => assertModelAllowedForStage({ stage, role: 'worker', resolvedModel: cand, manifest: manifestOpus }),
        (e) => e.code === 'EPLANNERLOCKED',
        `Expected EPLANNERLOCKED for stage=${stage}, cand=${JSON.stringify(cand)}`
      );
    }
    // Non-planner models allowed
    assert.equal(
      assertModelAllowedForStage({ stage, role: 'worker', resolvedModel: 'paratera/DeepSeek-V4.1-Flash-1017', manifest: manifestOpus }),
      true
    );
    assert.equal(
      assertModelAllowedForStage({ stage, role: 'worker', resolvedModel: 'antigravity/claude-sonnet-5-5', manifest: manifestOpus }),
      true
    );
  }

  // Case 2: Astra locked in Stage 1
  const manifestAstra = {};
  lockPlannerModel(manifestAstra, { channel: 'dsh-native', provider: 'chatgpt', model: 'gpt-6.2-astra' });
  assert.equal(matchesPlannerModel('Astra', manifestAstra.lockedPlanner), true);
  assert.equal(matchesPlannerModel('gpt-6.2-sol', manifestAstra.lockedPlanner), false);
  assert.throws(
    () => assertModelAllowedForStage({ stage: 2, role: 'code', resolvedModel: 'Astra', manifest: manifestAstra }),
    (e) => e.code === 'EPLANNERLOCKED'
  );
  assert.equal(
    assertModelAllowedForStage({ stage: 3, role: 'review', resolvedModel: 'chatgpt/gpt-6.2-sol', manifest: manifestAstra }),
    true
  );
});

test('appendModelAudit serializes concurrent JSONL writes', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-gw-audit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const runDir = path.join(dir, 'run-1');
  await fs.mkdir(runDir, { recursive: true });

  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      appendModelAudit(runDir, {
        runId: 'run-1',
        stage: 2,
        role: 'code',
        agentId: `worker-${i}`,
        channel: 'dsh-native',
        provider: 'paratera',
        model: 'DeepSeek-V4.1-Flash-1017',
        status: 'completed',
      })
    )
  );

  const raw = await fs.readFile(path.join(runDir, 'model_audit.jsonl'), 'utf8');
  const lines = raw.trim().split('\n');
  assert.equal(lines.length, 20);
  for (const [idx, line] of lines.entries()) {
    const parsed = JSON.parse(line);
    assert.equal(parsed.runId, 'run-1');
    assert.equal(parsed.stage, 2);
    assert.equal(parsed.role, 'code');
    assert.equal(parsed.agentId, `worker-${idx}`);
    assert.equal(parsed.status, 'completed');
  }
});

test('appendModelAudit rejects a symlinked audit file when symlinks are available', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-gw-audit-sym-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // Symlinked audit file must be rejected fail-closed
  const symDir = path.join(dir, 'run-sym');
  await fs.mkdir(symDir, { recursive: true });
  const targetFile = path.join(dir, 'outside.jsonl');
  await fs.writeFile(targetFile, '', 'utf8');
  try {
    await fs.symlink(targetFile, path.join(symDir, 'model_audit.jsonl'));
  } catch (error) {
    if (error?.code === 'EPERM') {
      t.diagnostic('Skipped symlink fixture: this process cannot create file symlinks (EPERM).');
      return t.skip('File symlink creation is unavailable in this Windows environment (EPERM).');
    }
    throw error;
  }

  await assert.rejects(
    () =>
      appendModelAudit(symDir, {
        runId: 'run-sym',
        stage: 2,
        role: 'code',
        agentId: 'x',
        channel: 'dsh-native',
        provider: 'paratera',
        model: 'DeepSeek-V4.1-Flash-1017',
        status: 'started',
      }),
    (e) => e.code === 'ETAMPER'
  );
});
