import assert from 'node:assert/strict';
import test from 'node:test';

import { Config, apply as applyHost } from '../../lib/index.js';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

test('T1-EF6-01: blackboard_post appends entry and returns monotonic seq=1, revision=1', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '黑板消息追加测试',
      plan: buildPlan('swarm'),
    });

    const post1 = await host.invokeTool('blackboard_post', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      topic: 'findings',
      key: 'metric-baseline',
      payload: { accuracy: 94.2, unit: '%' },
      authorAgent: 'worker-beta',
      authorRole: 'research',
      round: 1,
    });
    assert.equal(post1.seq, 1);
    assert.equal(post1.revision, 1);
    assert.equal(post1.entry.topic, 'findings');
    assert.equal(post1.entry.key, 'metric-baseline');
    assert.deepEqual(post1.entry.payload, { accuracy: 94.2, unit: '%' });

    const post2 = await host.invokeTool('blackboard_post', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      topic: 'findings',
      key: 'latency',
      payload: { ms: 12.5 },
      authorAgent: 'worker-alpha',
      authorRole: 'code',
      round: 1,
    });
    assert.equal(post2.seq, 2);
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF6-02: blackboard_read supports incremental cursor sinceSeq, topic, and key filters', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '黑板增量读取测试',
      plan: buildPlan('swarm'),
    });

    await host.invokeTool('blackboard_post', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      topic: 'findings',
      key: 'k1',
      payload: { v: 1 },
      authorAgent: 'a1',
      authorRole: 'research',
      round: 1,
    });
    await host.invokeTool('blackboard_post', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      topic: 'artifacts',
      key: 'k2',
      payload: { v: 2 },
      authorAgent: 'a2',
      authorRole: 'code',
      round: 1,
    });
    await host.invokeTool('blackboard_post', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      topic: 'findings',
      key: 'k3',
      payload: { v: 3 },
      authorAgent: 'a1',
      authorRole: 'research',
      round: 2,
    });

    const delta = await host.invokeTool('blackboard_read', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      sinceSeq: 1,
    });
    assert.equal(delta.asOfSeq, 3);
    assert.equal(delta.entries.length, 2);
    assert.ok(delta.entries.every((e) => e.seq > 1));

    const filtered = await host.invokeTool('blackboard_read', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      topic: 'findings',
      key: 'k3',
    });
    assert.equal(filtered.entries.length, 1);
    assert.deepEqual(filtered.entries[0].payload, { v: 3 });
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF6-03: CAS optimistic concurrency expectedRevision increments cleanly on exact match', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '黑板 CAS 版本更新测试',
      plan: buildPlan('swarm'),
    });

    const first = await host.invokeTool('blackboard_post', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      topic: 'shared',
      key: 'api-contract',
      payload: { version: 'v1' },
      authorAgent: 'worker-alpha',
      authorRole: 'code',
      round: 1,
    });
    assert.equal(first.revision, 1);

    const second = await host.invokeTool('blackboard_post', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      topic: 'shared',
      key: 'api-contract',
      payload: { version: 'v2' },
      authorAgent: 'worker-beta',
      authorRole: 'code',
      round: 2,
      expectedRevision: 1,
    });
    assert.equal(second.revision, 2);
    assert.deepEqual(second.entry.payload, { version: 'v2' });
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF6-04: blackboard_claim and blackboard_release atomically claim and complete swarm task', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '蜂群任务认领与释放测试',
      plan: buildPlan('swarm'),
    });

    const claim = await host.invokeTool('blackboard_claim', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      taskId: 'worker-alpha',
      agentId: 'swarm-worker-1',
      role: 'code',
    });
    assert.equal(claim.ok, true);
    assert.equal(claim.status, 'claimed');
    assert.equal(claim.owner || claim.agentId, 'swarm-worker-1');

    const release = await host.invokeTool('blackboard_release', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      taskId: 'worker-alpha',
      agentId: 'swarm-worker-1',
      status: 'completed',
      summary: 'alpha.py implemented and verified',
      outputRefs: ['alpha.py'],
    });
    assert.equal(release.ok, true);
    assert.equal(release.status, 'completed');

    const snap = await host.invokeTool('blackboard_read', {
      workspaceRoot: ws.root,
      runId: locked.runId,
    });
    assert.ok(snap.entries.length >= 2, 'Expected claim and release events recorded on blackboard');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF6-05: Blackboard task claims mirror to ctx.agentTeams when available', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'AgentTeams 镜像同步测试',
      plan: buildPlan('swarm'),
    });

    await host.invokeTool('blackboard_claim', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      taskId: 'worker-beta',
      agentId: 'swarm-worker-2',
      role: 'research',
    });

    const tasks = await host.agentTeams.listTasks();
    const mirrored = tasks.find((t) => t.id === 'worker-beta' || t.metadata?.taskId === 'worker-beta');
    assert.ok(mirrored, 'Expected ctx.agentTeams to mirror blackboard claimed task');
    assert.match(String(mirrored.status || ''), /claim|progress|running/i);
    assert.equal(mirrored.owner || mirrored.assignee, 'swarm-worker-2');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF6-06: Stage 2 cooperating tasks exchange findings via Blackboard post and sinceSeq read', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const prompt = JSON.stringify(opts.messages || []);
      if (prompt.includes('core-impl') || prompt.includes('core.py')) {
        return {
          text: JSON.stringify({
            summary: 'core implemented using brief finding',
            files: [{ path: 'core.py', content: 'def run():\n    return 94.20\n' }],
          }),
        };
      }
      if (prompt.includes('doc-draft') || prompt.includes('summary.md')) {
        return {
          text: JSON.stringify({
            summary: 'doc draft done',
            files: [{ path: 'summary.md', content: '# Summary\nAccuracy 94.20%\n' }],
          }),
        };
      }
      return {
        text: JSON.stringify({
          summary: 'scout brief done',
          blackboardPosts: [{ topic: 'findings', key: 'spec-metrics', payload: { accuracy: 94.2 } }],
          files: [{ path: 'brief.json', content: JSON.stringify({ accuracy: 94.2 }) }],
        }),
      };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'Stage 2 节点间黑板信息传递',
      plan: buildPlan('teamwork'),
    });

    const runRes = await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: false,
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.stage, 'EXECUTED');

    const board = await host.invokeTool('blackboard_read', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      sinceSeq: 0,
    });
    assert.ok(board.entries.length >= 1, 'Expected Stage 2 run to publish findings/artifacts onto Blackboard');
    // Downstream Stage 2 prompt should receive upstream blackboard context
    const downstreamCall = host.llmCalls.find((c) => JSON.stringify(c.messages).includes('core.py'));
    assert.ok(downstreamCall, 'Expected downstream core-impl call');
    assert.match(JSON.stringify(downstreamCall.messages), /94\.2|blackboard|brief/i);
  } finally {
    dispose();
    await ws.cleanup();
  }
});
