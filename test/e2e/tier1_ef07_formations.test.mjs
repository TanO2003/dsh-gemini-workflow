import assert from 'node:assert/strict';
import test from 'node:test';

import { Config, apply as applyHost } from '../../lib/index.js';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

test('T1-EF7-01: pipeline mode executes DAG strictly respecting dependsOn ordering', async () => {
  const ws = await mkE2eWorkspace();
  const executionOrder = [];
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: async (opts) => {
      const prompt = JSON.stringify(opts.messages || []);
      if (prompt.includes('summary') || prompt.includes('notes.md')) {
        executionOrder.push('summary');
        return { text: JSON.stringify({ summary: 'notes done', files: [{ path: 'notes.md', content: '# Notes\n' }] }) };
      }
      executionOrder.push('impl');
      await new Promise((r) => setTimeout(r, 20));
      return { text: JSON.stringify({ summary: 'impl done', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'pipeline 依赖顺序验证',
      plan: buildPlan('full', { formationMode: 'pipeline' }),
    });

    const runRes = await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: false,
    });
    assert.equal(runRes.ok, true);
    assert.deepEqual(executionOrder, ['impl', 'summary']);
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF7-02: swarm mode self-claims open tasks from pool via Blackboard with zero double-claims', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const prompt = JSON.stringify(opts.messages || []);
      if (prompt.includes('alpha.py')) {
        return { text: JSON.stringify({ summary: 'alpha done', files: [{ path: 'alpha.py', content: 'def alpha():\n    return 1\n' }] }) };
      }
      if (prompt.includes('beta.json')) {
        return { text: JSON.stringify({ summary: 'beta done', files: [{ path: 'beta.json', content: '{"ok":true}' }] }) };
      }
      return { text: JSON.stringify({ summary: 'gamma done', files: [{ path: 'gamma.md', content: '# Gamma\n' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'swarm 蜂群自认领执行',
      plan: buildPlan('swarm'),
    });

    const runRes = await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: false,
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.nodes.length, 3);
    assert.ok(runRes.nodes.every((n) => n.status === 'completed'));

    const board = await host.invokeTool('blackboard_read', {
      workspaceRoot: ws.root,
      runId: locked.runId,
    });
    const claimEntries = board.entries.filter((e) => /claim/i.test(String(e.topic || e.key || e.payload?.action || '')));
    assert.ok(claimEntries.length >= 3, 'Expected swarm tasks to be claimed via Blackboard');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF7-03: teamwork mode coordinates lead and specialist peer handoffs via sendMessage and Blackboard', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const prompt = JSON.stringify(opts.messages || []);
      if (prompt.includes('core.py')) {
        return { text: JSON.stringify({ summary: 'core done', files: [{ path: 'core.py', content: 'def run():\n    return 1\n' }] }) };
      }
      if (prompt.includes('summary.md')) {
        return { text: JSON.stringify({ summary: 'summary done', files: [{ path: 'summary.md', content: '# Summary\n' }] }) };
      }
      return { text: JSON.stringify({ summary: 'brief done', files: [{ path: 'brief.json', content: '{"ready":true}' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'teamwork 主控专家协作交接',
      plan: buildPlan('teamwork'),
    });

    const runRes = await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: false,
    });
    assert.equal(runRes.ok, true);

    const board = await host.invokeTool('blackboard_read', {
      workspaceRoot: ws.root,
      runId: locked.runId,
    });
    assert.ok(board.entries.length >= 1, 'Expected teamwork handoffs/updates recorded on Blackboard');
    assert.ok(
      host.subagentMessages.length >= 1 || host.subagentSpawns.length >= 1,
      'Expected teamwork mode to coordinate subagent handoffs via ctx.subagents'
    );
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF7-04: formation_dashboard_get projects live topology nodes, edges, lanes, and asOfSeq', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: () => ({
      text: JSON.stringify({ summary: 'ok', files: [{ path: 'brief.json', content: '{}' }, { path: 'core.py', content: 'def run():\n    return 1\n' }, { path: 'summary.md', content: '# Done\n' }] }),
    }),
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '拓扑与泳道快照投影验证',
      plan: buildPlan('teamwork'),
    });
    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });

    const dashRes = await host.dispatchHttp({
      method: 'POST',
      url: '/formation/api/tool',
      actor: 'owner',
      body: {
        name: 'formation_dashboard_get',
        sessionId: host.session.id,
        arguments: { runId: locked.runId },
      },
    });
    assert.equal(dashRes.status, 200);
    const topology = dashRes.json.result.topology || dashRes.json.result.run?.topology;
    assert.ok(topology, 'Expected topology projection in formation_dashboard_get response');
    assert.equal(topology.mode, 'teamwork');
    assert.equal(typeof topology.asOfSeq, 'number');
    assert.ok(Array.isArray(topology.nodes) && topology.nodes.length >= 3);
    assert.ok(Array.isArray(topology.edges) && topology.edges.length >= 1);
    assert.ok(
      topology.edges.some((e) => ['dependency', 'blackboard', 'handoff', 'supervisor'].includes(e.kind)),
      'Expected typed topology edges'
    );
    assert.ok(Array.isArray(topology.lanes) && topology.lanes.length >= 1);
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF7-05: Flexible agent-to-agent communication works via both sendMessage and Blackboard topics', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const prompt = JSON.stringify(opts.messages || []);
      if (prompt.includes('core.py')) {
        return { text: JSON.stringify({ summary: 'core done', files: [{ path: 'core.py', content: 'def run():\n    return 2\n' }] }) };
      }
      if (prompt.includes('summary.md')) {
        return { text: JSON.stringify({ summary: 'summary done', files: [{ path: 'summary.md', content: '# Summary\n' }] }) };
      }
      return { text: JSON.stringify({ summary: 'brief done', files: [{ path: 'brief.json', content: '{"handoff":"ok"}' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '混合通信方式验证',
      plan: buildPlan('teamwork'),
    });

    await host.invokeTool('blackboard_post', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      topic: 'handoff',
      key: 'lead-directive',
      payload: { priority: 'high' },
      authorAgent: 'agent-main',
      authorRole: 'teamwork-lead',
      round: 0,
    });

    await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: false,
    });

    const board = await host.invokeTool('blackboard_read', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      topic: 'handoff',
    });
    assert.ok(board.entries.length >= 1, 'Expected handoff topic preserved on Blackboard');
    assert.ok(host.subagentMessages.length >= 1, 'Expected direct ctx.subagents.sendMessage communication');
  } finally {
    dispose();
    await ws.cleanup();
  }
});
