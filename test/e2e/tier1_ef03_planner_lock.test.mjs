import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { Config, apply as applyHost } from '../../lib/index.js';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

test('T1-EF3-01: Stage 1 formation_plan_lock freezes Opus planner model in lock manifest and status', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '锁定 Stage 1 规划模型',
      plan: buildPlan('v1-legacy'),
      plannerModel: 'agy-link/claude-opus-5-5',
      allowedReportOutputs: ['docs/report.md'],
    });
    assert.equal(locked.ok, true);
    assert.equal(locked.planLocked, true);
    assert.match(locked.lockedPlanner?.canonicalId || '', /claude-opus-5-5/i);

    const st = await host.invokeTool('formation_status', { workspaceRoot: ws.root, runId: locked.runId });
    assert.equal(st.planLocked, true);
    assert.match(st.lockedPlanner?.canonicalId || '', /claude-opus-5-5/i);
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF3-02: Full 4-stage run records zero Opus/Astra planner invocations in Stage 2, 3, or 4', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (sys.includes('blocking_issues') || /sol/i.test(String(opts.model || ''))) {
        return { text: JSON.stringify({ verdict: 'PASS', summary: 'ok', blocking_issues: [], non_blocking: [], evidence: ['math.py'] }) };
      }
      return { text: JSON.stringify({ summary: 'ok', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));

    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '验证 Stage 2-4 无高阶规划模型',
      plan: buildPlan('v1-legacy'),
      plannerModel: 'agy-link/claude-opus-5-5',
      allowedReportOutputs: ['docs/report.md'],
    });
    const postLockCallIndex = host.llmCalls.length;

    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });
    await host.invokeTool('formation_review', { workspaceRoot: ws.root, runId: locked.runId });
    await host.invokeTool('formation_reporter', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      task: '输出 docs/report.md',
    });

    const postLockLlmCalls = host.llmCalls.slice(postLockCallIndex);
    assert.ok(postLockLlmCalls.length >= 2, 'Expected Stage 2 and Stage 3 LLM calls');
    for (const call of postLockLlmCalls) {
      assert.equal(/opus|astra/i.test(String(call.model || '')), false, `Planner model leaked post-lock: ${call.model}`);
    }
    for (const sp of host.subagentSpawns) {
      assert.equal(/opus|astra/i.test(String(sp.agentOptions?.model || '')), false, `Subagent used planner model: ${sp.agentOptions?.model}`);
    }
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF3-03: Astra planner variant also locks out gpt-6.2-astra across Stage 2/3/4 and subagents', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (sys.includes('blocking_issues') || /sol/i.test(String(opts.model || ''))) {
        return { text: JSON.stringify({ verdict: 'PASS', summary: 'ok', blocking_issues: [], non_blocking: [], evidence: ['math.py'] }) };
      }
      return { text: JSON.stringify({ summary: 'ok', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }) };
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
          hostRoles: { plan: { channel: 'dsh-native', model: 'chatgpt/gpt-6.2-astra' } },
        },
      },
    });
    assert.equal(saveRes.status, 200);

    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'Astra 规划锁定验证',
      plan: buildPlan('v1-legacy'),
      allowedReportOutputs: ['docs/report.md'],
    });
    assert.match(locked.lockedPlanner?.canonicalId || '', /gpt-6\.2-astra/i);

    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });
    await host.invokeTool('formation_review', { workspaceRoot: ws.root, runId: locked.runId });

    for (const call of host.llmCalls) {
      assert.equal(/astra/i.test(String(call.model || '')), false, `Astra planner leaked into post-lock llmCalls: ${call.model}`);
    }

    await assert.rejects(
      () => host.invokeTool('formation_scout', { task: 'try planner escalation', provider: 'chatgpt', model: 'gpt-6.2-astra' }),
      (err) => err?.code === 'EPLANNERLOCKED' || /EPLANNERLOCKED|locked/i.test(err?.message || '')
    );
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF3-04: Model audit ledger records every stage, role, and subagent invocation matching host.llmCalls', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (sys.includes('blocking_issues') || /sol/i.test(String(opts.model || ''))) {
        return { text: JSON.stringify({ verdict: 'PASS', summary: 'ok', blocking_issues: [], non_blocking: [], evidence: ['math.py'] }) };
      }
      return { text: JSON.stringify({ summary: 'ok', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '审计账本核对',
      plan: buildPlan('v1-legacy'),
      allowedReportOutputs: ['docs/report.md'],
    });
    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });
    await host.invokeTool('formation_review', { workspaceRoot: ws.root, runId: locked.runId });
    await host.invokeTool('formation_reporter', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      task: '写入报告',
    });

    const auditRaw = await fs.readFile(path.join(locked.runDir, 'model_audit.jsonl'), 'utf8');
    const entries = auditRaw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    assert.ok(entries.some((e) => e.stage === 1 && e.role === 'plan'), 'Missing stage 1 plan audit entry');
    assert.ok(entries.some((e) => e.stage === 2 && e.role === 'code' && e.status === 'completed'), 'Missing stage 2 code audit entry');
    assert.ok(entries.some((e) => e.stage === 3 && e.role === 'review' && e.status === 'completed'), 'Missing stage 3 review audit entry');
    assert.ok(entries.some((e) => e.stage === 4 && e.role === 'report'), 'Missing stage 4 report audit entry');

    // Every completed llmCall model matches an audit entry
    for (const call of host.llmCalls.filter((c) => c.status === 'completed')) {
      assert.ok(
        entries.some((e) => e.model === call.model),
        `Audit ledger missing invocation for model "${call.model}"`
      );
    }
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF3-05: Locked subagents (scout, local-verifier, gemini-reporter) cannot escalate to locked planner model', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (sys.includes('blocking_issues') || /sol/i.test(String(opts.model || ''))) {
        return { text: JSON.stringify({ verdict: 'PASS', summary: 'ok', blocking_issues: [], non_blocking: [], evidence: ['math.py'] }) };
      }
      return { text: JSON.stringify({ summary: 'ok', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '子代理越权防护',
      plan: buildPlan('v1-legacy'),
      plannerModel: 'agy-link/claude-opus-5-5',
      allowedReportOutputs: ['docs/report.md'],
    });
    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });
    await host.invokeTool('formation_review', { workspaceRoot: ws.root, runId: locked.runId });

    for (const [toolName, args] of [
      ['formation_scout', { task: 'scout', provider: 'agy-link', model: 'claude-opus-5-5' }],
      ['formation_local_verifier', { task: 'verify', provider: 'agy-link', model: 'Opus' }],
      ['formation_reporter', { workspaceRoot: ws.root, runId: locked.runId, task: 'report', provider: 'agy-link', model: 'claude-opus-5-5' }],
    ]) {
      await assert.rejects(
        () => host.invokeTool(toolName, args),
        (err) => err?.code === 'EPLANNERLOCKED' || /EPLANNERLOCKED/i.test(err?.message || ''),
        `Expected ${toolName} to reject locked planner model`
      );
    }
    assert.equal(host.subagentSpawns.length, 0, 'Blocked subagents must never spawn');
  } finally {
    dispose();
    await ws.cleanup();
  }
});
