import assert from 'node:assert/strict';
import test from 'node:test';

import { Config, apply as applyHost } from '../../lib/index.js';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

test('T1-EF5-01: Stage 1 compact tier enforces documented compact round and IO budget', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '验证 compact 档位预算',
      plan: buildPlan('v1-legacy', { tier: 'compact', tierReason: '轻量任务采用 compact 档位' }),
    });
    assert.equal(locked.tier, 'compact');
    assert.equal(locked.limits.maxInputBytesPerCall, 131072);
    assert.equal(locked.limits.maxTotalInputBytes, 1024 * 1024);
    assert.equal(locked.limits.maxOutputTokensPerCall, 4096);
    assert.equal(locked.limits.maxTotalReservedOutputTokens, 65536);
    assert.equal(locked.limits.concurrency, 2);
    assert.equal(locked.runtimeLimits.currentMaxRounds, 12);
    assert.equal(locked.runtimeLimits.currentMaxCalls, 16);
    assert.equal(locked.runtimeLimits.hardRoundCeiling, 30);
    assert.equal(locked.runtimeLimits.supervisorMaxExtensions, 2);

    const status = await host.invokeTool('formation_status', { workspaceRoot: ws.root, runId: locked.runId });
    assert.equal(status.tier, 'compact');
    assert.equal(status.runtimeLimits.currentMaxRounds, 12);
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF5-02: Stage 1 standard, heavy, and intensive tiers propagate distinct limits and maxTokens to ctx.llm.stream', async () => {
  const expected = [
    { tier: 'standard', maxRounds: 25, maxCalls: 40, maxOutputTokensPerCall: 8192 },
    { tier: 'heavy', maxRounds: 50, maxCalls: 80, maxOutputTokensPerCall: 12288 },
    { tier: 'intensive', maxRounds: 80, maxCalls: 140, maxOutputTokensPerCall: 16384 },
  ];

  for (const spec of expected) {
    const ws = await mkE2eWorkspace();
    const { ctx, host, dispose } = createMockDshHost({
      cwd: ws.root,
      llmScript: () => ({
        text: JSON.stringify({ summary: 'done', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }),
      }),
    });
    try {
      applyHost(ctx, Config({ dataDir: ws.dataDir }));
      const plan = buildPlan('v1-legacy', { tier: spec.tier, tierReason: `Workload requires ${spec.tier}` });
      const locked = await host.invokeTool('formation_plan_lock', {
        workspaceRoot: ws.root,
        userGoal: `测试 ${spec.tier} 档位`,
        plan,
      });
      assert.equal(locked.tier, spec.tier);
      assert.equal(locked.runtimeLimits.currentMaxRounds, spec.maxRounds);
      assert.equal(locked.runtimeLimits.currentMaxCalls, spec.maxCalls);
      assert.equal(locked.limits.maxOutputTokensPerCall, spec.maxOutputTokensPerCall);

      await host.invokeTool('formation_run', {
        workspaceRoot: ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });
      assert.ok(host.llmCalls.length >= 1);
      assert.equal(host.llmCalls[0].maxTokens, spec.maxOutputTokensPerCall);
    } finally {
      dispose();
      await ws.cleanup();
    }
  }
});

test('T1-EF5-03: formation_plan_lock produces identical planHash regardless of mutable runtime limits', async () => {
  const wsA = await mkE2eWorkspace();
  const wsB = await mkE2eWorkspace();
  const hostA = createMockDshHost({ cwd: wsA.root });
  const hostB = createMockDshHost({ cwd: wsB.root });
  try {
    applyHost(hostA.ctx, Config({ dataDir: wsA.dataDir }));
    applyHost(hostB.ctx, Config({ dataDir: wsB.dataDir }));

    const planA = buildPlan('v1-legacy', { tier: 'compact' });
    const planB = buildPlan('v1-legacy', {
      tier: 'compact',
      limits: { maxCalls: 20, maxRounds: 18 },
    });

    const lockA = await hostA.host.invokeTool('formation_plan_lock', {
      workspaceRoot: wsA.root,
      userGoal: '哈希稳定性验证',
      plan: planA,
    });
    const lockB = await hostB.host.invokeTool('formation_plan_lock', {
      workspaceRoot: wsB.root,
      userGoal: '哈希稳定性验证',
      plan: planB,
    });

    assert.equal(lockA.planHash, lockB.planHash, 'planHash must hash immutable structure, not dynamic runtime limits');
    assert.notEqual(lockA.runtimeLimits.currentMaxCalls, lockB.runtimeLimits.currentMaxCalls);
  } finally {
    hostA.dispose();
    hostB.dispose();
    await wsA.cleanup();
    await wsB.cleanup();
  }
});

test('T1-EF5-04: Tier concurrency cap bounds parallel Stage 2 tasks (compact concurrency=2)', async () => {
  const ws = await mkE2eWorkspace();
  let inFlight = 0;
  let peakInFlight = 0;

  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: async (opts) => {
      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      const prompt = JSON.stringify(opts.messages || []);
      const idxMatch = prompt.match(/t(\d+)/);
      const id = idxMatch ? idxMatch[1] : '1';
      return {
        text: JSON.stringify({
          summary: `done t${id}`,
          files: [{ path: `out_${id}.txt`, content: `output ${id}\n` }],
        }),
      };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const sixTasks = Array.from({ length: 6 }, (_, i) => ({
      id: `t${i + 1}`,
      role: 'write',
      instruction: `生成独立输出 out_${i + 1}.txt (t${i + 1})`,
      inputs: [{ from: 'workspace', path: '_work/spec.md' }],
      outputs: [{ path: `out_${i + 1}.txt`, format: 'text' }],
    }));

    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '并发上限验证',
      plan: buildPlan('v1-legacy', { tier: 'compact', tasks: sixTasks }),
    });
    assert.equal(locked.limits.concurrency, 2);

    const runRes = await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: false,
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.nodes.length, 6);
    assert.ok(peakInFlight <= 2, `Expected peak concurrent Stage 2 calls <= 2 for compact tier, got ${peakInFlight}`);
    assert.equal(peakInFlight, 2, `Expected compact concurrency=2 to run 2 tasks concurrently, got ${peakInFlight}`);
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF5-05: Planner workload-driven tier metadata (tierReason and workloadEstimate) persisted in formation_status', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '重型多节点任务档位记录',
      plan: buildPlan('v1-legacy', {
        tier: 'heavy',
        tierReason: '多模块迭代开发与多图统计验证，需要 heavy 轮次与输出上限',
        workloadEstimate: { files: 14, estimatedRounds: 42 },
      }),
    });

    const status = await host.invokeTool('formation_status', { workspaceRoot: ws.root, runId: locked.runId });
    assert.equal(status.tier, 'heavy');
    assert.equal(status.tierReason, '多模块迭代开发与多图统计验证，需要 heavy 轮次与输出上限');
    assert.equal(status.runtimeLimits.hardRoundCeiling, 120);
    assert.equal(status.runtimeLimits.supervisorMaxExtensions, 4);
  } finally {
    dispose();
    await ws.cleanup();
  }
});
