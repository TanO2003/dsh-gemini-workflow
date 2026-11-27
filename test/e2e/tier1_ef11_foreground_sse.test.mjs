import assert from 'node:assert/strict';
import test from 'node:test';

import { Config, apply as applyHost } from '../../lib/index.js';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

test('T1-EF11-01: Workflow stages and agent messages emit to ctx.foreground and ctx.sessions with console.* silenced', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (sys.includes('blocking_issues') || /sol/i.test(String(opts.model || ''))) {
        return { text: JSON.stringify({ verdict: 'PASS', summary: 'ok', blocking_issues: [], non_blocking: [], evidence: ['math.py'] }) };
      }
      return { text: JSON.stringify({ summary: 'done', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }, { path: 'notes.md', content: '# Notes\n' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));

    await host.withSilentConsole(async () => {
      const locked = await host.invokeTool('formation_plan_lock', {
        workspaceRoot: ws.root,
        userGoal: '前台显式消息与零控制台依赖验证',
        plan: buildPlan('full'),
      });
      await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });
      await host.invokeTool('formation_review', { workspaceRoot: ws.root, runId: locked.runId });
    });

    assert.ok(host.foregroundEvents.length >= 3, `Expected structured foreground events, got ${host.foregroundEvents.length}`);
    assert.ok(host.foregroundEvents.some((e) => e.type === 'stage-change'), 'Expected stage-change foreground event');
    assert.ok(
      host.foregroundEvents.some((e) => e.type === 'agent-progress' || e.type === 'agent-message'),
      'Expected agent-progress or agent-message foreground event'
    );
    assert.ok(host.sessionEvents.length >= 1, 'Expected foreground trace persisted to ctx.sessions');
  } finally {
    await dispose();
    await ws.cleanup();
  }
});

test('T1-EF11-02: Standard DSH tool-workflow/{run-start,agent-start,agent-end,run-end} events emitted in lifecycle order', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: () => ({
      text: JSON.stringify({ summary: 'done', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }),
    }),
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'tool-workflow 标准事件生命周期顺序验证',
      plan: buildPlan('v1-legacy'),
    });
    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });

    const types = host.workflowEvents.map((e) => e.type);
    const iRunStart = types.indexOf('tool-workflow/run-start');
    const iAgentStart = types.indexOf('tool-workflow/agent-start');
    const iAgentEnd = types.indexOf('tool-workflow/agent-end');
    const iRunEnd = types.indexOf('tool-workflow/run-end');

    assert.ok(iRunStart !== -1, 'Missing tool-workflow/run-start');
    assert.ok(iAgentStart !== -1, 'Missing tool-workflow/agent-start');
    assert.ok(iAgentEnd !== -1, 'Missing tool-workflow/agent-end');
    assert.ok(iRunEnd !== -1, 'Missing tool-workflow/run-end');
    assert.ok(iRunStart < iAgentStart && iAgentStart < iAgentEnd && iAgentEnd < iRunEnd, `Invalid workflow event order: ${types.join(' -> ')}`);

    for (const evt of host.workflowEvents) {
      assert.equal(evt.data?.runId, locked.runId);
    }
  } finally {
    await dispose();
    await ws.cleanup();
  }
});

test('T1-EF11-03: Subagent delivery=parent delivers structured foreground inbox messages to parent session', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const scoutRes = await host.invokeTool('formation_scout', {
      task: '摸底 _work/spec.md 并回传主会话',
      briefPath: '_work/scout_brief.md',
    });
    assert.equal(scoutRes.ok, true);

    assert.ok(host.subagentSpawns.length >= 1);
    assert.equal(host.subagentSpawns[0].delivery, 'parent');
    assert.ok(host.inboxMessages.length >= 1, 'Expected agent/inbox/inserted on parent session');
    assert.equal(host.inboxMessages[0].type, 'agent/inbox/inserted');
  } finally {
    await dispose();
    await ws.cleanup();
  }
});

test('T1-EF11-04: Authenticated SSE /formation/api/events streams live stage-change, blackboard-update, and supervisor-action events', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: () => ({ text: JSON.stringify({ summary: 'done', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }) }),
  });
  let stream;
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    stream = host.openSseStream({
      url: `/formation/api/events?sessionId=${host.session.id}`,
      actor: 'owner',
    });
    await stream.ready;
    assert.equal(stream.status, 200);
    assert.match(String(stream.headers['content-type'] || ''), /text\/event-stream/i);

    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'SSE 实时事件流验证',
      plan: buildPlan('v1-legacy'),
    });
    await host.invokeTool('blackboard_post', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      topic: 'findings',
      key: 'sse-check',
      payload: { ok: true },
      authorAgent: 'agent-main',
      authorRole: 'code',
      round: 1,
    });
    await host.invokeTool('supervisor_intervene', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      decision: 'INTERVENE_STALL',
      message: 'SSE supervisor check',
    });

    const events = await stream.waitForEvents({
      maxEvents: 3,
      until: (evts) =>
        evts.some((e) => e.event === 'blackboard-update' || e.data?.type === 'blackboard-update') &&
        evts.some((e) => e.event === 'supervisor-action' || e.data?.type === 'supervisor-action'),
      timeoutMs: 1500,
    });

    assert.ok(events.length >= 2, `Expected >= 2 live SSE events, got ${events.length}`);
    assert.ok(
      events.some((e) => e.event === 'stage-change' || e.data?.type === 'stage-change'),
      'Expected stage-change SSE frame'
    );
    assert.ok(
      events.some((e) => e.event === 'blackboard-update' || e.data?.type === 'blackboard-update'),
      'Expected blackboard-update SSE frame'
    );
    assert.ok(
      events.some((e) => e.event === 'supervisor-action' || e.data?.type === 'supervisor-action'),
      'Expected supervisor-action SSE frame'
    );
  } finally {
    if (stream) await stream.close();
    await dispose();
    await ws.cleanup();
  }
});

test('T1-EF11-05: /formation/api/context returns live workspace, settings, and active run summary for owner', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'Context API 活跃运行摘要验证',
      plan: buildPlan('full'),
    });

    const res = await host.dispatchHttp({
      method: 'GET',
      url: `/formation/api/context?sessionId=${host.session.id}`,
      actor: 'owner',
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.sessionCwd, ws.root);
    assert.ok(Array.isArray(res.json.dshProviders) && res.json.dshProviders.length >= 1);
    assert.ok(Array.isArray(res.json.dshModels) && res.json.dshModels.length >= 1);
    assert.ok(res.json.activeRun || res.json.activeRunId, 'Expected active run summary in /formation/api/context');
    assert.equal((res.json.activeRun?.runId || res.json.activeRunId), locked.runId);
  } finally {
    await dispose();
    await ws.cleanup();
  }
});
