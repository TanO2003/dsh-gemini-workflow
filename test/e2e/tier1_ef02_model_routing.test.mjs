import assert from 'node:assert/strict';
import test from 'node:test';

import { Config, apply as applyHost } from '../../lib/index.js';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

test('T1-EF2-01: Unconfigured fresh DSH workspace resolves documented default models without antigravity-native lock', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const settings = await host.invokeTool('formation_settings', {});
    assert.equal(settings.ok, true);
    assert.equal(settings.runtimeMode, 'dsh');
    assert.ok(settings.channels['dsh-native'], 'dsh-native channel missing');

    const roles = settings.allRoles;
    assert.ok(roles, 'allRoles missing from formation_settings');
    assert.equal(roles.plan.provider, 'dsh-native');
    assert.match(roles.plan.model, /opus|astra/i);

    for (const r of ['code', 'write', 'research', 'figure']) {
      assert.equal(roles[r].provider, 'dsh-native');
      assert.match(roles[r].model, /deepseek|flash/i);
    }

    assert.equal(roles.review.provider, 'dsh-native');
    assert.match(roles.review.model, /sol/i);

    assert.equal(roles.report.provider, 'dsh-native');
    assert.match(roles.report.model, /gemini/i);

    assert.equal(roles.supervisor.provider, 'dsh-native');
    assert.ok(roles.supervisor.model, 'supervisor default model missing');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF2-02: formation_settings_save overrides all roles and masks secrets', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));

    const secret = 'sk-super-secret-e2e-token-987654';
    const saveRes = await host.dispatchHttp({
      method: 'POST',
      url: '/formation/api/tool',
      actor: 'owner',
      body: {
        name: 'formation_settings_save',
        arguments: {
          channels: {
            custom_openai: {
              type: 'openai-compatible',
              label: 'Custom OpenAI',
              baseUrl: 'https://example.invalid/v1',
              apiKey: secret,
            },
          },
          roles: {
            code: { channel: 'dsh-native', model: 'paratera/Qwen3.8-Flash' },
            write: { channel: 'dsh-native', model: 'qwen-token-plan-cn/deepseek-v4.1-flash-1017' },
            research: { channel: 'dsh-native', model: 'paratera/Qwen3.8-Flash' },
            figure: { channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' },
            review: { channel: 'dsh-native', model: 'openai-codex-cli/gpt-6.2-sol' },
          },
          hostRoles: {
            plan: { channel: 'dsh-native', model: 'chatgpt/gpt-6.2-astra' },
            report: { channel: 'dsh-native', model: 'agy-link/gemini-4-carbon' },
          },
          supervisor: { channel: 'dsh-native', model: 'paratera/Qwen4-Max' },
        },
      },
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json.ok, true);

    const view = await host.invokeTool('formation_settings', {});
    assert.equal(view.allRoles.plan.model, 'chatgpt/gpt-6.2-astra');
    assert.equal(view.allRoles.code.model, 'paratera/Qwen3.8-Flash');
    assert.equal(view.allRoles.write.model, 'qwen-token-plan-cn/deepseek-v4.1-flash-1017');
    assert.equal(view.allRoles.review.model, 'openai-codex-cli/gpt-6.2-sol');
    assert.equal(view.allRoles.report.model, 'agy-link/gemini-4-carbon');
    assert.equal(view.allRoles.supervisor.model, 'paratera/Qwen4-Max');

    const serialized = JSON.stringify(view);
    assert.equal(serialized.includes(secret), false, 'Raw API secret must never leak in settings view');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF2-03: Model alias normalization routes canonical provider/model in host.llmCalls', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (sys.includes('blocking_issues') || /sol/i.test(String(opts.model || ''))) {
        return { text: JSON.stringify({ verdict: 'PASS', summary: 'ok', blocking_issues: [], non_blocking: [], evidence: ['math.py'] }) };
      }
      if (opts.tools && opts.tools.length > 0) {
        if (!host.llmCalls.some((c) => c.model === opts.model && c.tools?.length > 0 && c.callIndex < host.llmCalls.length)) {
          return { toolCalls: [{ id: 'w1', name: 'write_file', arguments: { path: 'math.py', content: 'def add(a, b):\n    return a + b\n' } }] };
        }
        return { text: JSON.stringify({ summary: 'done', files: [] }) };
      }
      return { text: JSON.stringify({ summary: 'done', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));

    const saveRes = await host.dispatchHttp({
      method: 'POST',
      url: '/formation/api/tool',
      actor: 'owner',
      body: {
        name: 'formation_settings_save',
        arguments: {
          roles: {
            code: { channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' },
            review: { channel: 'dsh-native', model: 'sol' },
          },
          hostRoles: {
            plan: { channel: 'dsh-native', model: 'Astra' },
            report: { channel: 'dsh-native', model: 'Neon' },
          },
          supervisor: { channel: 'dsh-native', model: 'Qwen Max' },
        },
      },
    });
    assert.equal(saveRes.status, 200);

    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '测试别名归一化',
      plan: buildPlan('v1-legacy'),
      plannerModel: 'Opus',
    });
    assert.match(locked.lockedPlanner.canonicalId, /claude-opus-5-5/i);

    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });
    await host.invokeTool('formation_review', { workspaceRoot: ws.root, runId: locked.runId });

    const reviewCall = host.llmCalls.find((c) => /sol/i.test(String(c.model || '')));
    assert.ok(reviewCall, 'Expected alias "sol" to resolve to canonical gpt-6.2-sol model in llmCalls');
    assert.equal(reviewCall.model, 'gpt-6.2-sol');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF2-04: Supervisor candidate switching across Neon, GLM-5.3, Qwen Max, and sol routes exact model', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));

    const candidates = [
      { input: 'Neon', expectedModelRe: /gemini-4-neon/i },
      { input: 'GLM-5.3', expectedModelRe: /glm-5\.3/i },
      { input: 'Qwen Max', expectedModelRe: /qwen4-max/i },
      { input: 'sol', expectedModelRe: /gpt-6\.2-sol/i },
    ];

    for (const c of candidates) {
      const saveRes = await host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        actor: 'owner',
        body: {
          name: 'formation_settings_save',
          arguments: {
            supervisor: { channel: 'dsh-native', model: c.input },
          },
        },
      });
      assert.equal(saveRes.status, 200);

      const settings = await host.invokeTool('formation_settings', {});
      assert.match(settings.allRoles.supervisor.model, c.expectedModelRe);

      const beforeCount = host.llmCalls.length;
      const testRes = await host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        actor: 'owner',
        body: {
          name: 'formation_settings_test',
          arguments: { channelId: 'dsh-native', model: settings.allRoles.supervisor.model },
        },
      });
      assert.equal(testRes.status, 200);
      assert.equal(testRes.json.result.ok, true);
      const latestCall = host.llmCalls[host.llmCalls.length - 1];
      assert.ok(host.llmCalls.length > beforeCount, 'Expected llmCall recorded for supervisor candidate probe');
      assert.match(latestCall.model, c.expectedModelRe);
    }
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF2-05: formation_settings_models and formation_settings_test query live ctx.llm providers and models', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));

    const modelsRes = await host.dispatchHttp({
      method: 'POST',
      url: '/formation/api/tool',
      actor: 'owner',
      body: {
        name: 'formation_settings_models',
        arguments: { channelId: 'dsh-native' },
      },
    });
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.json.ok, true);
    const models = modelsRes.json.result.models || modelsRes.json.result.dshModels || [];
    assert.ok(models.some((m) => String(m.id || m).includes('DeepSeek-V4.1-Flash-1017')));
    assert.ok(models.some((m) => String(m.id || m).includes('gpt-6.2-sol')));

    const testRes = await host.dispatchHttp({
      method: 'POST',
      url: '/formation/api/tool',
      actor: 'owner',
      body: {
        name: 'formation_settings_test',
        arguments: { channelId: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' },
      },
    });
    assert.equal(testRes.status, 200);
    assert.equal(testRes.json.result.ok, true);
    const pingCall = host.llmCalls[host.llmCalls.length - 1];
    assert.equal(pingCall.provider, 'paratera');
    assert.equal(pingCall.model, 'DeepSeek-V4.1-Flash-1017');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF2-06: Subagent tools bind explicit agentOptions provider and model (never inherited)', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (sys.includes('blocking_issues') || /sol/i.test(String(opts.model || ''))) {
        return { text: JSON.stringify({ verdict: 'PASS', summary: 'ok', blocking_issues: [], non_blocking: [], evidence: ['math.py'] }) };
      }
      return { text: JSON.stringify({ summary: 'done', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));

    const scoutOut = await host.invokeTool('formation_scout', {
      task: '摸底 _work/spec.md',
      briefPath: '_work/scout_brief.md',
    });
    assert.equal(scoutOut.ok, true);

    const verifierOut = await host.invokeTool('formation_local_verifier', {
      task: '核对 _work/spec.md 口径',
      files: ['_work/spec.md'],
    });
    assert.equal(verifierOut.ok, true);

    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '测试报告子代理显式模型',
      plan: buildPlan('v1-legacy'),
      allowedReportOutputs: ['docs/report.md'],
    });
    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });
    await host.invokeTool('formation_review', { workspaceRoot: ws.root, runId: locked.runId });

    const reporterOut = await host.invokeTool('formation_reporter', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      task: '撰写 docs/report.md',
    });
    assert.equal(reporterOut.ok, true);

    assert.equal(host.subagentSpawns.length, 3, 'Expected 3 subagent spawns');
    for (const sp of host.subagentSpawns) {
      assert.equal(sp.inheritedParentModel, false, `Subagent ${sp.label} inherited parent model instead of explicit binding`);
      assert.ok(sp.agentOptions?.provider, `Subagent ${sp.label} missing agentOptions.provider`);
      assert.ok(sp.agentOptions?.model, `Subagent ${sp.label} missing agentOptions.model`);
    }
  } finally {
    dispose();
    await ws.cleanup();
  }
});
