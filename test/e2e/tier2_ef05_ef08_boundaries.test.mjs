// Tier 2 E2E Boundary & Corner Cases: EF5–EF8 (21 tests)
// Opaque-box tests strictly using public Cordis plugin, registered tools,
// createFormationService, MockDshHost, and e2e-fixtures without internal imports or `.formation/` tampering.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import * as plugin from '../../lib/index.js';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';

function makePassReviewResponse(summary = 'Review passed') {
  return {
    text: JSON.stringify({
      verdict: 'PASS',
      summary,
      blocking_issues: [],
      non_blocking: [],
      evidence: ['verified in MockDshHost'],
    }),
  };
}

function makeStage2OutputsResponse(files) {
  return {
    text: JSON.stringify({
      summary: 'Stage 2 completed',
      files,
    }),
  };
}

async function setupPluginHost(hostOptions = {}, pluginConfig = {}) {
  const ws = await mkE2eWorkspace(hostOptions.wsOptions);
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root, ...hostOptions });
  plugin.apply(ctx, { dataDir: ws.dataDir, ...pluginConfig });
  return {
    ws,
    ctx,
    host,
    async cleanup() {
      await dispose();
      await ws.cleanup();
    },
  };
}

function assertNotUnknownTool(err) {
  assert.notEqual(err?.code, 'EUNKNOWNTOOL', `Expected implemented tool, got EUNKNOWNTOOL: ${err?.message}`);
}

describe('Tier 2 Boundaries: EF5–EF8 (21 tests)', () => {
  // =========================================================================
  // EF5: Tiered Round & I/O Limits + Immutable planHash (5 tests)
  // =========================================================================

  it('T2-EF5-01: unknown tier name (tier: "mega") in formation_plan_lock is rejected with EINVALIDTIER', async () => {
    const env = await setupPluginHost();
    try {
      await assert.rejects(
        () =>
          env.host.invokeTool('formation_plan_lock', {
            workspaceRoot: env.ws.root,
            plan: buildPlan('v1-legacy', { tier: 'mega' }),
          }),
        (err) => {
          assertNotUnknownTool(err);
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /EINVALIDTIER|mega|tier/i);
          return true;
        }
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF5-02: plan explicit limits exceeding tier hard ceiling are rejected or strictly clamped to ceiling', async () => {
    const env = await setupPluginHost();
    try {
      let locked = null;
      let rejectedErr = null;
      try {
        locked = await env.host.invokeTool('formation_plan_lock', {
          workspaceRoot: env.ws.root,
          plan: buildPlan('compact', {
            limits: { maxRounds: 999, maxCalls: 999 },
          }),
        });
      } catch (err) {
        rejectedErr = err;
      }

      if (rejectedErr) {
        assertNotUnknownTool(rejectedErr);
        assert.match(`${rejectedErr.code || ''} ${rejectedErr.message || ''}`, /EINVALIDLIMITS|ceiling|exceed|limit/i);
      } else {
        assert.equal(locked.ok, true);
        assert.ok(locked.runtimeLimits.currentMaxRounds <= 30, 'maxRounds must not exceed compact hardRoundCeiling=30');
        assert.ok(locked.limits.maxCalls <= 16, 'maxCalls must not exceed compact maxCalls=16');
      }
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF5-03: per-call maxInputBytesPerCall exceeded on oversized task input fails with EINPUTLIMIT or enforces bounded truncation', async () => {
    const hugeContent = 'A'.repeat(200 * 1024); // > compact maxInputBytesPerCall (131072)
    const env = await setupPluginHost({
      wsOptions: { files: { '_work/huge.txt': hugeContent } },
      llmScript: () => makeStage2OutputsResponse([{ path: 'quick.py', content: 'def quick():\n    return 1\n' }]),
    });
    try {
      const plan = buildPlan('v1-legacy', {
        tier: 'compact',
        tasks: [
          {
            id: 'quick-task',
            role: 'code',
            instruction: 'Read huge input and produce quick.py.',
            inputs: [{ from: 'workspace', path: '_work/huge.txt' }],
            outputs: [{ path: 'quick.py', format: 'python', mustContain: ['def quick'] }],
          },
        ],
      });
      let runErr = null;
      let runRes = null;
      try {
        const locked = await env.host.invokeTool('formation_plan_lock', {
          workspaceRoot: env.ws.root,
          plan,
        });
        runRes = await env.host.invokeTool('formation_run', {
          workspaceRoot: env.ws.root,
          runId: locked.runId,
          enableSandbox: false,
        });
      } catch (err) {
        runErr = err;
      }

      if (runErr) {
        assertNotUnknownTool(runErr);
        assert.match(`${runErr.code || ''} ${runErr.message || ''}`, /EINPUTLIMIT|EINPUTTOOBIG|maxInputBytesPerCall|input|bytes|limit|超出/i);
      } else if (runRes && runRes.ok === false) {
        const nodeErr = JSON.stringify(runRes);
        assert.match(nodeErr, /EINPUTLIMIT|EINPUTTOOBIG|maxInputBytesPerCall|input|bytes|limit|超出/i);
      } else {
        assert.ok(env.host.llmCalls.length >= 1);
        for (const call of env.host.llmCalls) {
          assert.ok(
            call.inputBytes <= 131072,
            `Expected bounded truncation <= 131072 bytes for compact tier, got ${call.inputBytes}`
          );
        }
      }
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF5-04: formation_run exceeding maxCalls transitions to paused/supervisor without EFINGERPRINT error', async () => {
    const env = await setupPluginHost({
      llmScript: () =>
        makeStage2OutputsResponse([
          { path: 'math.py', content: 'def add(a, b):\n    return a + b\n' },
          { path: 'notes.md', content: '# Notes\n' },
        ]),
    });
    try {
      const plan = buildPlan('v1-legacy', {
        tier: 'compact',
        limits: { maxCalls: 1, maxRounds: 2 },
        tasks: [
          {
            id: 't1',
            role: 'code',
            instruction: 'Write math.py',
            inputs: [{ from: 'workspace', path: '_work/spec.md' }],
            outputs: [{ path: 'math.py', format: 'python', mustContain: ['def add'] }],
          },
          {
            id: 't2',
            role: 'write',
            dependsOn: ['t1'],
            instruction: 'Write notes.md',
            inputs: [{ from: 'task', task: 't1', path: 'math.py' }],
            outputs: [{ path: 'notes.md', format: 'text' }],
          },
        ],
      });

      let runErr = null;
      let runRes = null;
      try {
        const locked = await env.host.invokeTool('formation_plan_lock', {
          workspaceRoot: env.ws.root,
          plan,
        });
        runRes = await env.host.invokeTool('formation_run', {
          workspaceRoot: env.ws.root,
          runId: locked.runId,
          enableSandbox: false,
        });
      } catch (err) {
        runErr = err;
      }

      if (runErr) {
        assert.notEqual(runErr.code, 'EFINGERPRINT', 'Budget exhaustion must never raise EFINGERPRINT');
        assert.doesNotMatch(String(runErr.message || ''), /EFINGERPRINT/);
      } else {
        assert.doesNotMatch(JSON.stringify(runRes), /EFINGERPRINT/);
        assert.ok(['paused', 'failed', 'completed'].includes(runRes.status));
      }
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF5-05: mutating immutable plan tasks or formationMode on resume triggers EFINGERPRINT', async () => {
    const env = await setupPluginHost();
    const env2 = await setupPluginHost();
    try {
      const basePlan = buildPlan('v1-legacy');
      const mutatedPlan = buildPlan('v1-legacy', {
        tasks: [
          {
            id: 'tampered',
            role: 'code',
            instruction: 'Mutated task instruction',
            inputs: [],
            outputs: [{ path: 'tampered.py', format: 'python' }],
          },
        ],
      });

      const lockA = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: basePlan,
      });
      const lockB = await env2.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env2.ws.root,
        plan: mutatedPlan,
      });
      assert.notEqual(lockA.planHash, lockB.planHash, 'Mutating immutable tasks must change planHash');

      const svc = plugin.createFormationService({ dataDir: env.ws.dataDir, dshLlm: env.ctx.llm });
      await assert.rejects(
        () =>
          svc.executeRun({
            workspaceRoot: env.ws.root,
            runId: lockA.runId,
            resume: true,
            plan: mutatedPlan,
          }),
        (err) => {
          assert.equal(err?.code, 'EFINGERPRINT', `Expected EFINGERPRINT on tampered resume plan, got ${err?.code || err?.message}`);
          return true;
        }
      );
    } finally {
      await env.cleanup();
      await env2.cleanup();
    }
  });

  // =========================================================================
  // EF6: Persistent seq-Indexed Blackboard (CAS, Task Claims) (6 tests)
  // =========================================================================

  it('T2-EF6-01: blackboard_post with stale expectedRevision returns ECONFLICT and preserves prior value', async () => {
    const env = await setupPluginHost();
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });

      const post1 = await env.host.invokeTool('blackboard_post', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        topic: 'findings',
        key: 'metric-a',
        payload: { value: 1 },
        authorAgent: 'agent-1',
        authorRole: 'research',
        round: 1,
      });
      assert.equal(post1.seq, 1);
      assert.equal(post1.revision, 1);

      const post2 = await env.host.invokeTool('blackboard_post', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        topic: 'findings',
        key: 'metric-a',
        payload: { value: 2 },
        authorAgent: 'agent-1',
        authorRole: 'research',
        round: 2,
        expectedRevision: 1,
      });
      assert.equal(post2.revision, 2);

      await assert.rejects(
        () =>
          env.host.invokeTool('blackboard_post', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
            topic: 'findings',
            key: 'metric-a',
            payload: { value: 999 },
            authorAgent: 'agent-2',
            authorRole: 'code',
            round: 2,
            expectedRevision: 1,
          }),
        (err) => {
          assertNotUnknownTool(err);
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /ECONFLICT|revision|conflict/i);
          return true;
        }
      );

      const readBack = await env.host.invokeTool('blackboard_read', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        topic: 'findings',
        key: 'metric-a',
      });
      const latest = readBack.entries[readBack.entries.length - 1];
      assert.deepEqual(latest.payload, { value: 2 });
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF6-02: two parallel workers calling blackboard_claim on same taskId yields exactly 1 winner and 1 conflict', async () => {
    const env = await setupPluginHost();
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('swarm'),
      });

      const settled = await Promise.allSettled([
        env.host.invokeTool('blackboard_claim', {
          workspaceRoot: env.ws.root,
          runId: locked.runId,
          taskId: 'worker-alpha',
          agentId: 'swarm-worker-1',
          role: 'code',
        }),
        env.host.invokeTool('blackboard_claim', {
          workspaceRoot: env.ws.root,
          runId: locked.runId,
          taskId: 'worker-alpha',
          agentId: 'swarm-worker-2',
          role: 'code',
        }),
      ]);

      for (const s of settled) {
        if (s.status === 'rejected') assertNotUnknownTool(s.reason);
      }

      const fulfilledSuccesses = settled.filter((s) => s.status === 'fulfilled' && s.value?.ok !== false);
      const failures = settled.filter((s) => s.status === 'rejected' || (s.status === 'fulfilled' && s.value?.ok === false));

      assert.equal(fulfilledSuccesses.length, 1, 'Exactly one parallel worker must claim the task');
      assert.equal(failures.length, 1, 'Exactly one parallel worker must fail claim with conflict');
      const errStr = failures[0].status === 'rejected'
        ? `${failures[0].reason?.code || ''} ${failures[0].reason?.message || ''}`
        : JSON.stringify(failures[0].value);
      assert.match(errStr, /EALREADYCLAIMED|ECONFLICT|claimed|conflict/i);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF6-03: blackboard_release by non-owner agentId is rejected with ownership error', async () => {
    const env = await setupPluginHost();
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('swarm'),
      });

      const claimed = await env.host.invokeTool('blackboard_claim', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        taskId: 'worker-alpha',
        agentId: 'owner-worker',
        role: 'code',
      });
      assert.notEqual(claimed?.ok, false);

      await assert.rejects(
        () =>
          env.host.invokeTool('blackboard_release', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
            taskId: 'worker-alpha',
            agentId: 'hijacker-worker',
            status: 'completed',
            summary: 'Stolen release',
            outputRefs: [],
          }),
        (err) => {
          assertNotUnknownTool(err);
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /EFORBIDDEN|ENOTOWNER|owner|permission/i);
          return true;
        }
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF6-04: blackboard_post oversized payload is rejected while keeping sequence contiguous', async () => {
    const env = await setupPluginHost();
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });

      const first = await env.host.invokeTool('blackboard_post', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        topic: 'notes',
        key: 'k1',
        payload: { msg: 'ok-1' },
        authorAgent: 'agent-1',
        authorRole: 'code',
        round: 1,
      });
      assert.equal(first.seq, 1);

      await assert.rejects(
        () =>
          env.host.invokeTool('blackboard_post', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
            topic: 'notes',
            key: 'huge',
            payload: { blob: 'X'.repeat(2 * 1024 * 1024) },
            authorAgent: 'agent-1',
            authorRole: 'code',
            round: 1,
          }),
        (err) => {
          assertNotUnknownTool(err);
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /size|limit|oversize|too large|EINVALID|EBLACKBOARD/i);
          return true;
        }
      );

      const second = await env.host.invokeTool('blackboard_post', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        topic: 'notes',
        key: 'k2',
        payload: { msg: 'ok-2' },
        authorAgent: 'agent-1',
        authorRole: 'code',
        round: 2,
      });
      assert.equal(second.seq, 2, 'Sequence must remain contiguous after rejected oversized post');
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF6-05: blackboard_read with sinceSeq beyond latest returns empty entries with accurate asOfSeq', async () => {
    const env = await setupPluginHost();
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });

      await env.host.invokeTool('blackboard_post', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        topic: 'status',
        key: 'init',
        payload: { ready: true },
        authorAgent: 'agent-1',
        authorRole: 'code',
        round: 1,
      });

      const res = await env.host.invokeTool('blackboard_read', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        sinceSeq: 99999,
      });
      assert.deepEqual(res.entries, []);
      assert.ok(res.asOfSeq >= 1);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF6-06: when ctx.agentTeams is unavailable, Blackboard still functions via .formation/ store', async () => {
    const env = await setupPluginHost({ capabilities: { hasAgentTeams: false } });
    try {
      assert.equal(env.ctx.agentTeams, undefined);
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('swarm'),
      });

      const posted = await env.host.invokeTool('blackboard_post', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        topic: 'findings',
        key: 'fallback',
        payload: { ok: true },
        authorAgent: 'w1',
        authorRole: 'code',
        round: 1,
      });
      assert.equal(posted.seq, 1);

      const claimed = await env.host.invokeTool('blackboard_claim', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        taskId: 'worker-alpha',
        agentId: 'w1',
        role: 'code',
      });
      assert.notEqual(claimed?.ok, false);

      const released = await env.host.invokeTool('blackboard_release', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        taskId: 'worker-alpha',
        agentId: 'w1',
        status: 'completed',
        summary: 'Completed without agentTeams',
        outputRefs: ['alpha.py'],
      });
      assert.notEqual(released?.ok, false);
    } finally {
      await env.cleanup();
    }
  });

  // =========================================================================
  // EF7: Flexible Formations (pipeline, swarm, teamwork) (5 tests)
  // =========================================================================

  it('T2-EF7-01: pipeline mode with cyclic dependsOn (A -> B -> A) is rejected at formation_plan_lock with ECYCLE', async () => {
    const env = await setupPluginHost();
    try {
      const cyclicPlan = buildPlan('full', {
        formationMode: 'pipeline',
        tasks: [
          {
            id: 'node-a',
            role: 'code',
            dependsOn: ['node-b'],
            instruction: 'Node A',
            inputs: [],
            outputs: [{ path: 'a.py', format: 'python' }],
          },
          {
            id: 'node-b',
            role: 'write',
            dependsOn: ['node-a'],
            instruction: 'Node B',
            inputs: [],
            outputs: [{ path: 'b.md', format: 'text' }],
          },
        ],
      });

      await assert.rejects(
        () =>
          env.host.invokeTool('formation_plan_lock', {
            workspaceRoot: env.ws.root,
            plan: cyclicPlan,
          }),
        (err) => {
          assertNotUnknownTool(err);
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /ECYCLE|cycle|循环依赖/i);
          return true;
        }
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF7-02: invalid formationMode ("chaos") is rejected at formation_plan_lock', async () => {
    const env = await setupPluginHost();
    try {
      await assert.rejects(
        () =>
          env.host.invokeTool('formation_plan_lock', {
            workspaceRoot: env.ws.root,
            plan: buildPlan('full', { formationMode: 'chaos' }),
          }),
        (err) => {
          assertNotUnknownTool(err);
          const msg = `${err?.code || ''} ${err?.message || ''}`;
          assert.doesNotMatch(msg, /unsupported field "formationMode"/i, 'formationMode must be supported before validating invalid value "chaos"');
          assert.match(msg, /chaos|pipeline.*swarm.*teamwork|invalid.*formationMode/i);
          return true;
        }
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF7-03: swarm worker crash mid-claim is recoverable/reclaimable without deadlock', async () => {
    let alphaAttempts = 0;
    const env = await setupPluginHost({
      llmScript: (opts) => {
        const prompt = JSON.stringify(opts.messages || []);
        if (prompt.includes('worker-alpha') || prompt.includes('alpha.py')) {
          alphaAttempts += 1;
          if (alphaAttempts === 1) {
            const err = new Error('Simulated worker crash mid-claim');
            err.code = 'EPROVIDER';
            throw err;
          }
          return makeStage2OutputsResponse([{ path: 'alpha.py', content: 'def alpha():\n    return 1\n' }]);
        }
        if (prompt.includes('worker-beta') || prompt.includes('beta.json')) {
          return makeStage2OutputsResponse([{ path: 'beta.json', content: '{"accuracy":94.2}\n' }]);
        }
        return makeStage2OutputsResponse([{ path: 'gamma.md', content: '# Gamma Draft\n' }]);
      },
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('swarm'),
      });
      assert.equal(locked.ok, true);

      // Run swarm; if first attempt leaves worker-alpha open/reclaimable after failure, resume/reclaim finishes it
      let runRes = await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });

      if (!runRes.ok) {
        runRes = await env.host.invokeTool('formation_resume', {
          workspaceRoot: env.ws.root,
          runId: locked.runId,
          enableSandbox: false,
        });
      }

      assert.equal(runRes.ok, true, 'Swarm run should recover crashed claim without deadlock');
      const alphaNode = runRes.nodes.find((n) => n.id === 'worker-alpha');
      assert.equal(alphaNode?.status, 'completed');
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF7-04: teamwork sendMessage to non-existent or terminated targetId degrades gracefully and logs to Blackboard', async () => {
    const env = await setupPluginHost({
      llmScript: (opts) => {
        const p = JSON.stringify(opts.messages || []);
        if (p.includes('scout-brief')) return makeStage2OutputsResponse([{ path: 'brief.json', content: '{"ok":true}\n' }]);
        if (p.includes('core-impl')) return makeStage2OutputsResponse([{ path: 'core.py', content: 'def run():\n    return True\n' }]);
        return makeStage2OutputsResponse([{ path: 'summary.md', content: '# Summary\n' }]);
      },
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('teamwork'),
      });
      assert.equal(locked.ok, true);

      // Probe invalid sendMessage via host/subagents & supervisor or verify graceful error handling
      await assert.rejects(
        () => env.ctx.subagents.sendMessage('coordinator', 'nonexistent-terminated-agent', { msg: 'handoff' }),
        (err) => err?.code === 'ESUBAGENT_NOT_FOUND'
      );

      // Teamwork run must still be able to record handoff error to Blackboard and continue/surface cleanly
      const posted = await env.host.invokeTool('blackboard_post', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        topic: 'handoff-error',
        key: 'missing-target',
        payload: { targetId: 'nonexistent-terminated-agent', code: 'ESUBAGENT_NOT_FOUND' },
        authorAgent: 'coordinator',
        authorRole: 'supervisor',
        round: 1,
      });
      assert.ok(posted.seq >= 1);

      const runRes = await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });
      assert.equal(runRes.ok, true);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF7-05: upstream node failure in pipeline skips/blocks downstream dependent nodes without executing them', async () => {
    const env = await setupPluginHost({
      llmScript: (opts) => {
        const prompt = JSON.stringify(opts.messages || []);
        if (prompt.includes('math.py') && !prompt.includes('notes.md')) {
          return { error: new Error('Upstream node impl failed'), errorCode: 'EPROVIDER' };
        }
        return makeStage2OutputsResponse([{ path: 'notes.md', content: '# Should not run\n' }]);
      },
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('full'),
      });
      assert.equal(locked.ok, true);

      const runRes = await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });
      assert.equal(runRes.ok, false);

      const summaryNode = runRes.nodes.find((n) => n.id === 'summary');
      assert.ok(summaryNode, 'Expected downstream node summary in run status');
      assert.notEqual(summaryNode.status, 'completed');
      assert.equal(summaryNode.attempts || 0, 0, 'Downstream node must never execute after upstream failure');

      const summaryCalls = env.host.llmCalls.filter((c) => JSON.stringify(c.messages).includes('整理实现说明'));
      assert.equal(summaryCalls.length, 0);
    } finally {
      await env.cleanup();
    }
  });

  // =========================================================================
  // EF8: On-Demand Modular Stage Execution ([4], [2,3], etc.) (5 tests)
  // =========================================================================

  it('T2-EF8-01: empty enabledStages ([]) or invalid stage ([5] / [0]) is rejected at formation_plan_lock', async () => {
    const env = await setupPluginHost();
    try {
      for (const badStages of [[], [5], [0], [1, 9]]) {
        await assert.rejects(
          () =>
            env.host.invokeTool('formation_plan_lock', {
              workspaceRoot: env.ws.root,
              plan: buildPlan('full', { enabledStages: badStages }),
            }),
          (err) => {
            assertNotUnknownTool(err);
            assert.match(`${err?.code || ''} ${err?.message || ''}`, /enabledStages|stage/i);
            return true;
          }
        );
      }
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF8-02: Stage 4-only ([4]) blocks undeclared src/secret.js and shell tools while allowing declared report output', async () => {
    const env = await setupPluginHost();
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('stage4-only'),
        allowedReportOutputs: ['docs/final.md'],
      });
      assert.equal(locked.ok, true);

      const secretWrite = env.host.simulateRawToolCall('write', {
        file_path: path.join(env.ws.root, 'src', 'secret.js'),
        content: 'export const pwn = true;\n',
      });
      assert.ok(secretWrite?.block || secretWrite?.reason, 'Expected undeclared src/secret.js blocked in [4] mode');
      assert.match(`${secretWrite.info?.code || ''} ${secretWrite.reason || ''}`, /FORMATION_WRITE_DENIED/i);

      const shellCall = env.host.simulateRawToolCall('bash', { command: 'rm -rf src' });
      assert.ok(shellCall?.block || shellCall?.reason, 'Expected shell tool blocked in [4] mode');
      assert.match(`${shellCall.info?.code || ''} ${shellCall.reason || ''}`, /FORMATION_CMD_DENIED/i);

      const reportWrite = env.host.simulateRawToolCall('write', {
        file_path: path.join(env.ws.root, 'docs', 'final.md'),
        content: '# Final Report\n',
      });
      assert.equal(reportWrite, undefined, 'Expected declared allowedReportOutputs path docs/final.md allowed in [4] mode');
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF8-03: calling formation_review when stage 3 is NOT in enabledStages ([1,2]) rejects with ESTAGEDISABLED', async () => {
    const env = await setupPluginHost({
      llmScript: () => makeStage2OutputsResponse([{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }]),
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('full', {
          enabledStages: [1, 2],
          tasks: buildPlan('v1-legacy').tasks,
        }),
      });
      assert.equal(locked.ok, true);

      const runRes = await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });
      assert.equal(runRes.ok, true);

      await assert.rejects(
        () =>
          env.host.invokeTool('formation_review', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
          }),
        (err) => {
          assertNotUnknownTool(err);
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /ESTAGEDISABLED|disabled|stage 3/i);
          return true;
        }
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF8-04: calling formation_reporter when stage 4 is NOT in enabledStages ([2,3]) rejects with ESTAGEDISABLED', async () => {
    const env = await setupPluginHost({
      llmScript: (opts) => {
        if (String(opts.system || '').includes('blocking_issues') || String(opts.model || '').includes('sol')) {
          return makePassReviewResponse();
        }
        return makeStage2OutputsResponse([{ path: 'module_a.py', content: 'def compute(x):\n    return x * 2\n' }]);
      },
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('stage2-3-loop'),
        allowedReportOutputs: ['docs/report.md'],
      });
      assert.equal(locked.ok, true);

      const runRes = await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });
      assert.equal(runRes.ok, true);

      const revRes = await env.host.invokeTool('formation_review', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
      });
      assert.equal(revRes.verdict, 'PASS');

      await assert.rejects(
        () =>
          env.host.invokeTool('formation_reporter', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
            task: 'Generate final report',
          }),
        (err) => {
          assertNotUnknownTool(err);
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /ESTAGEDISABLED|disabled|stage 4/i);
          return true;
        }
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF8-05: Stage 2+3 loop ([2,3]) blocks formation_apply until REVIEW_PASSED even if Stage 2 succeeded', async () => {
    const env = await setupPluginHost({
      llmScript: () => makeStage2OutputsResponse([{ path: 'module_a.py', content: 'def compute(x):\n    return x * 2\n' }]),
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('stage2-3-loop'),
        allowedApplyTargets: ['src/app.js'],
      });
      assert.equal(locked.ok, true);

      const runRes = await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });
      assert.equal(runRes.ok, true);

      await assert.rejects(
        () =>
          env.host.invokeTool('formation_apply', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
            dryRun: false,
            confirmApply: true,
            mappings: [{ taskId: 'module-a', outputPath: 'module_a.py', targetPath: 'src/app.js' }],
          }),
        (err) => {
          assertNotUnknownTool(err);
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /REVIEW_PASSED|REVIEW_BLOCKED|EREVIEW|审查/i);
          return true;
        }
      );

      assert.equal(await fs.readFile(path.join(env.ws.root, 'src', 'app.js'), 'utf8'), 'export const version = 1;\n');
    } finally {
      await env.cleanup();
    }
  });
});
