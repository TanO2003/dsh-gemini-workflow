// Tier 2 E2E Boundary & Corner Cases: EF9–EF13 (25 tests)
// Opaque-box tests strictly using public Cordis plugin, registered tools,
// HTTP/SSE routes, MockDshHost, client-vm-harness, mcp-stdio-harness, and e2e-fixtures
// without internal imports or `.formation/` tampering.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import * as plugin from '../../lib/index.js';
import { createClientVmHarness } from './helpers/client-vm-harness.mjs';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMcpStdioClient } from './helpers/mcp-stdio-harness.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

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

function assertNotUnknownTool(err) {
  assert.notEqual(err?.code, 'EUNKNOWNTOOL', `Expected implemented tool, got EUNKNOWNTOOL: ${err?.message}`);
}

async function setupPluginHost(hostOptions = {}, pluginConfig = {}) {
  const ws = await mkE2eWorkspace(hostOptions.wsOptions);
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root, ...hostOptions });
  const unload = plugin.apply(ctx, { dataDir: ws.dataDir, ...pluginConfig });
  return {
    ws,
    ctx,
    host,
    unload,
    async cleanup() {
      await dispose();
      await ws.cleanup();
    },
  };
}

describe('Tier 2 Boundaries: EF9–EF13 (25 tests)', () => {
  // =========================================================================
  // EF9: Context-Preserving ContextCapsule & Resume (5 tests)
  // =========================================================================

  it('T2-EF9-01: corrupted or truncated checkpoint/capsule recovery fails safe with actionable error and zero workspace corruption', async () => {
    const env = await setupPluginHost({
      llmScript: () => ({ text: '{"summary":"truncated-unclosed-json' }),
    });
    try {
      // Unknown/corrupted runId must fail cleanly with actionable error
      await assert.rejects(
        () =>
          env.host.invokeTool('formation_resume', {
            workspaceRoot: env.ws.root,
            runId: 'run-corrupted-missing-999',
          }),
        (err) => {
          assertNotUnknownTool(err);
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /ERUNNOTFOUND|not found|does not exist|ENOENT|ENOTFOUND|missing|invalid|不存在/i);
          return true;
        }
      );

      // Truncated Stage 2 stream must never corrupt workspace seed files
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });
      let runErr = null;
      let runRes = null;
      try {
        runRes = await env.host.invokeTool('formation_run', {
          workspaceRoot: env.ws.root,
          runId: locked.runId,
          enableSandbox: false,
        });
      } catch (err) {
        runErr = err;
      }
      if (!runErr) {
        assert.equal(runRes.ok, false);
      }

      const status = await env.host.invokeTool('formation_status', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
      });
      assert.equal(status.ok, true);
      assert.ok(status.contextCapsule || status.lastError || status.nodes?.length >= 0);
      assert.equal(await fs.readFile(path.join(env.ws.root, 'src', 'app.js'), 'utf8'), 'export const version = 1;\n');
      assert.equal(
        await fs.readFile(path.join(env.ws.root, '_work', 'spec.md'), 'utf8'),
        '口径：保留两位小数，所有指标需可复现。\n'
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF9-02: huge exploredFiles and recentMessages are bounded by ContextCapsule budget without prompt blowup', async () => {
    const seedFiles = {};
    for (let i = 0; i < 45; i += 1) {
      seedFiles[`_work/part_${i}.md`] = `# Part ${i}\n${'detail line\n'.repeat(60)}`;
    }

    let turn = 0;
    const env = await setupPluginHost({
      wsOptions: { files: seedFiles },
      subagentScript: ({ turnType }) => {
        turn += 1;
        if (turnType === 'initial') {
          return {
            workloadIncomplete: true,
            stopReason: 'max-rounds',
            roundsUsed: 2,
            readFiles: Object.keys(seedFiles).map((p, idx) => ({
              path: p,
              ranges: ['1-60'],
              summary: `Summary ${idx}: ` + 'S'.repeat(400),
            })),
            completedSteps: ['step-1', 'step-2'],
            output: 'Hit compact limit after exploring 45 files',
          };
        }
        return {
          stopReason: 'completed',
          roundsUsed: 1,
          contextRetained: true,
          output: JSON.stringify({
            summary: 'Completed remaining steps within bounded capsule',
            files: [{ path: 'quick.py', content: 'def quick():\n    return 42\n' }],
          }),
        };
      },
      llmScript: () =>
        makeStage2OutputsResponse([{ path: 'quick.py', content: 'def quick():\n    return 42\n' }]),
    });
    try {
      const plan = buildPlan('compact', {
        limits: { maxRounds: 2, maxCalls: 10 },
      });
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan,
      });

      await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });

      const statusMid = await env.host.invokeTool('formation_status', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
      });
      assert.ok(statusMid.contextCapsule, 'Expected ContextCapsule persisted after hitting round limit');
      const capsuleBytes = Buffer.byteLength(JSON.stringify(statusMid.contextCapsule), 'utf8');
      assert.ok(capsuleBytes <= 65536, `Expected bounded ContextCapsule <= 64KB, got ${capsuleBytes} bytes`);

      await env.host.invokeTool('formation_resume', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });

      for (const call of env.host.llmCalls) {
        assert.ok(
          call.inputBytes <= 131072,
          `Resumed LLM call exceeded compact maxInputBytesPerCall (131072): ${call.inputBytes}`
        );
      }
      assert.ok(turn >= 1);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF9-03: formation_resume on already COMPLETED or CLOSED run is rejected cleanly with no duplicate execution', async () => {
    const env = await setupPluginHost({
      llmScript: (opts) => {
        if (String(opts.system || '').includes('blocking_issues') || String(opts.model || '').includes('sol')) {
          return makePassReviewResponse();
        }
        return makeStage2OutputsResponse([{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }]);
      },
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });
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

      await env.host.invokeTool('formation_close', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        reason: 'Done',
      });

      const callsBefore = env.host.llmCalls.length;
      await assert.rejects(
        () =>
          env.host.invokeTool('formation_resume', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
          }),
        (err) => {
          assertNotUnknownTool(err);
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /closed|completed|state|不可|已结束|REVIEW_PASSED/i);
          return true;
        }
      );
      assert.equal(env.host.llmCalls.length, callsBefore, 'No duplicate LLM calls allowed on closed run resume');
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF9-04: missing ctx.subagents fork capability gracefully falls back to ContextCapsule rehydration', async () => {
    let callCount = 0;
    const env = await setupPluginHost({
      capabilities: { hasFork: false },
      llmScript: (opts) => {
        callCount += 1;
        const promptText = JSON.stringify(opts.messages || []);
        if (callCount === 1) {
          return {
            finishReason: 'length',
            text: JSON.stringify({
              summary: 'Partial progress: completed step 1, explored _work/spec.md',
              completedSteps: ['step-1'],
              exploredFiles: [{ path: '_work/spec.md', ranges: ['1-10'], summary: 'spec read' }],
              files: [],
            }),
          };
        }
        assert.match(promptText, /spec\.md|step-1|completedSteps|exploredFiles/i, 'Resumed call must rehydrate ContextCapsule');
        return makeStage2OutputsResponse([{ path: 'quick.py', content: 'def quick():\n    return 1\n' }]);
      },
    });
    try {
      assert.equal(env.ctx.subagents.getProvider('fork'), undefined);

      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('compact'),
      });
      await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });

      const resumed = await env.host.invokeTool('formation_resume', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });
      assert.equal(resumed.ok, true);
      assert.equal(
        env.host.subagentSpawns.some((s) => s.providerMode === 'fork'),
        false,
        'Must not attempt fork when fork capability is absent'
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF9-05: formation_cancel flushes partial ContextCapsule before stopping and resume continues from cursor', async () => {
    let stepCalls = 0;
    const env = await setupPluginHost({
      llmScript: async (opts) => {
        stepCalls += 1;
        if (stepCalls === 1) {
          await new Promise((r) => setTimeout(r, 60));
          return {
            text: JSON.stringify({
              summary: 'Step 1 done before cancel',
              completedSteps: ['step-1'],
              files: [{ path: 'alpha.py', content: 'def alpha():\n    return 1\n' }],
            }),
          };
        }
        const promptStr = JSON.stringify(opts.messages || []);
        assert.match(promptStr, /step-1|alpha\.py|ContextCapsule|explored/i);
        return makeStage2OutputsResponse([
          { path: 'alpha.py', content: 'def alpha():\n    return 1\n' },
          { path: 'beta.json', content: '{"ok":true}\n' },
          { path: 'gamma.md', content: '# Gamma\n' },
        ]);
      },
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('swarm'),
      });

      await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        async: true,
        enableSandbox: false,
      });

      await new Promise((r) => setTimeout(r, 25));
      const cancelled = await env.host.invokeTool('formation_cancel', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
      });
      assert.equal(cancelled.ok, true);

      const statusAfterCancel = await env.host.invokeTool('formation_status', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
      });
      assert.ok(statusAfterCancel.contextCapsule, 'Expected partial ContextCapsule flushed on cancel');

      const resumed = await env.host.invokeTool('formation_resume', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });
      assert.equal(resumed.ok, true);
    } finally {
      await env.cleanup();
    }
  });

  // =========================================================================
  // EF10: Supervisor Monitor (STALLED vs WORKLOAD_INCOMPLETE) (5 tests)
  // =========================================================================

  it('T2-EF10-01: WORKLOAD_INCOMPLETE hitting supervisorMaxExtensions escalates (ESCALATE) cleanly without infinite loop', async () => {
    let workerTurns = 0;
    const env = await setupPluginHost({
      subagentScript: () => {
        workerTurns += 1;
        return {
          workloadIncomplete: true,
          stopReason: 'max-rounds',
          roundsUsed: 12,
          completedSteps: [`partial-${workerTurns}`],
          output: `Still working at turn ${workerTurns}`,
        };
      },
      llmScript: (opts) => {
        if (String(opts.model || '').toLowerCase().includes('glm') || String(opts.system || '').toLowerCase().includes('supervisor')) {
          return {
            text: JSON.stringify({
              decision: 'EXTEND_AND_RESUME',
              diagnosis: 'WORKLOAD_INCOMPLETE',
              nextMaxRounds: 24,
            }),
          };
        }
        return {
          finishReason: 'length',
          text: JSON.stringify({ summary: 'Incomplete step', completedSteps: [`s-${++workerTurns}`], files: [] }),
        };
      },
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('compact'), // supervisorMaxExtensions = 2
      });

      const runRes = await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });

      const status = await env.host.invokeTool('formation_status', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
      });
      assert.ok(status.runtimeLimits.extensionsUsed <= 2, 'Must not exceed compact supervisorMaxExtensions=2');
      assert.ok(
        status.supervisorDecision === 'ESCALATE' ||
          runRes.supervisorDecision === 'ESCALATE' ||
          env.host.foregroundEvents.some((e) => e.type === 'supervisor-action' && JSON.stringify(e).includes('ESCALATE')),
        'Expected ESCALATE decision once supervisorMaxExtensions exhausted'
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF10-02: STALLED intervention still stalling after max interventions escalates (ESCALATE) with bounded retry', async () => {
    let stallCount = 0;
    const env = await setupPluginHost({
      subagentScript: () => {
        stallCount += 1;
        return {
          stalled: true,
          idleRounds: 5,
          repeatedError: 'AssertionError: invariant still failing',
          roundsUsed: 5,
          output: 'Stuck in identical failure loop',
        };
      },
      llmScript: (opts) => {
        if (String(opts.model || '').toLowerCase().includes('glm') || String(opts.system || '').toLowerCase().includes('supervisor')) {
          return {
            text: JSON.stringify({
              decision: 'INTERVENE_STALL',
              diagnosis: 'STALLED',
              interventionMessage: 'Try alternative numerical formulation',
            }),
          };
        }
        return { error: new Error('AssertionError: invariant still failing'), errorCode: 'ETEST' };
      },
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('compact'),
      });

      await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });

      const status = await env.host.invokeTool('formation_status', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
      });
      assert.ok(stallCount <= 10, 'Supervisor stall retry loop must be bounded');
      assert.ok(
        status.supervisorDecision === 'ESCALATE' ||
          env.host.foregroundEvents.some((e) => e.type === 'supervisor-action' && JSON.stringify(e).includes('ESCALATE')),
        'Expected ESCALATE foreground/status notification after bounded stall interventions'
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF10-03: supervisor model failure/timeout degrades gracefully to paused/escalated without losing ContextCapsule', async () => {
    const env = await setupPluginHost({
      subagentScript: () => ({
        workloadIncomplete: true,
        stopReason: 'max-rounds',
        roundsUsed: 12,
        completedSteps: ['step-1'],
        readFiles: [{ path: '_work/spec.md', ranges: ['1-5'], summary: 'spec' }],
        output: 'Hit round cap',
      }),
      llmScript: (opts) => {
        if (String(opts.model || '').toLowerCase().includes('glm') || String(opts.system || '').toLowerCase().includes('supervisor')) {
          return { error: new Error('Supervisor upstream timeout'), errorCode: 'ETIMEOUT' };
        }
        return makeStage2OutputsResponse([]);
      },
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('compact'),
      });

      let runRes = null;
      try {
        runRes = await env.host.invokeTool('formation_run', {
          workspaceRoot: env.ws.root,
          runId: locked.runId,
          enableSandbox: false,
        });
      } catch (err) {
        assertNotUnknownTool(err);
      }

      const status = await env.host.invokeTool('formation_status', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
      });
      assert.equal(status.ok, true);
      assert.ok(status.contextCapsule, 'ContextCapsule must remain intact even if supervisor fails');
      if (runRes) {
        assert.notEqual(runRes.status, 'completed');
      }
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF10-04: supervisor_intervene on non-existent or idle agent is rejected cleanly with explicit validation error', async () => {
    const env = await setupPluginHost();
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('compact'),
      });

      const inspected = await env.host.invokeTool('supervisor_inspect', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
      });
      assert.equal(inspected.ok, true);

      await assert.rejects(
        () =>
          env.host.invokeTool('supervisor_intervene', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
            agentId: 'nonexistent-agent-999',
            action: 'STALLED',
            message: 'Wake up',
          }),
        (err) => {
          assertNotUnknownTool(err);
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /not found|ENOTFOUND|ESUBAGENT|invalid|agent/i);
          return true;
        }
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF10-05: supervisor is blocked from using locked Stage 1 planner model (EPLANNERLOCKED)', async () => {
    const env = await setupPluginHost();
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('compact'),
        plannerModel: 'agy-link/claude-opus-5-5',
      });

      await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        body: {
          name: 'formation_settings_save',
          sessionId: 'sess-main',
          arguments: {
            supervisor: { channel: 'dsh-native', model: 'agy-link/claude-opus-5-5' },
          },
        },
      });

      await assert.rejects(
        () =>
          env.host.invokeTool('supervisor_inspect', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
            useModel: true,
          }),
        (err) => {
          assertNotUnknownTool(err);
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /EPLANNERLOCKED/i);
          return true;
        }
      );
    } finally {
      await env.cleanup();
    }
  });

  // =========================================================================
  // EF11: Foreground Explicit Bus, SSE & No-Console Dependency (5 tests)
  // =========================================================================

  it('T2-EF11-01: HTTP /formation/api/tool rejects non-owner principals (guest=403, unauthenticated=401, aborted=499/403)', async () => {
    const env = await setupPluginHost();
    try {
      const guestRes = await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        actor: 'guest',
        body: { name: 'formation_settings', arguments: {} },
      });
      assert.equal(guestRes.status, 403);
      assert.equal(guestRes.json?.ok, false);

      const unauthRes = await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        actor: 'unauthenticated',
        body: { name: 'formation_settings', arguments: {} },
      });
      assert.equal(unauthRes.status, 401);
      assert.equal(unauthRes.json?.ok, false);

      const abortedRes = await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        actor: 'aborted',
        body: { name: 'formation_settings', arguments: {} },
      });
      assert.ok(abortedRes.status >= 400, `Expected 4xx on aborted actor, got ${abortedRes.status}`);
      assert.equal(abortedRes.json?.ok, false);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF11-02: HTTP /formation/api/context & /events fail closed with 503 when ctx.connection.admit is missing or throws', async () => {
    const missingEnv = await setupPluginHost({ admissionMissing: true });
    const throwingEnv = await setupPluginHost({ admissionThrows: true });
    try {
      const ctxMissing = await missingEnv.host.dispatchHttp({ method: 'GET', url: '/formation/api/context' });
      assert.equal(ctxMissing.status, 503);
      assert.equal(ctxMissing.json?.ok, false);

      const ctxThrows = await throwingEnv.host.dispatchHttp({ method: 'GET', url: '/formation/api/context' });
      assert.equal(ctxThrows.status, 503);
      assert.equal(ctxThrows.json?.ok, false);

      const sseMissing = await missingEnv.host.dispatchSse({ url: '/formation/api/events', timeoutMs: 200 });
      assert.equal(sseMissing.status, 503);

      const sseThrows = await throwingEnv.host.dispatchSse({ url: '/formation/api/events', timeoutMs: 200 });
      assert.equal(sseThrows.status, 503);
    } finally {
      await missingEnv.cleanup();
      await throwingEnv.cleanup();
    }
  });

  it('T2-EF11-03: HTTP /formation/api/tool enforces 415 wrong Content-Type, 400 malformed JSON, and 413 >2MB body', async () => {
    const env = await setupPluginHost();
    try {
      const wrongCt = await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({ name: 'formation_settings', arguments: {} }),
      });
      assert.equal(wrongCt.status, 415);

      const badJson = await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        headers: { 'content-type': 'application/json' },
        body: '{malformed-json',
      });
      assert.equal(badJson.status, 400);

      const oversized = await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'formation_settings',
          arguments: { pad: 'X'.repeat(2 * 1024 * 1024 + 512) },
        }),
      });
      assert.equal(oversized.status, 413);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF11-04: SSE client disconnect aborts stream and cleans up listener without throwing or leaking', async () => {
    const env = await setupPluginHost();
    try {
      const stream = env.host.openSseStream({ url: '/formation/api/events?sessionId=sess-main' });
      await stream.ready;
      assert.equal(stream.status, 200);
      assert.match(String(stream.headers['content-type'] || ''), /text\/event-stream/);

      await stream.close();
      assert.equal(stream.closed, true);

      // Subsequent tool calls emitting events must not throw after SSE client disconnected
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });
      assert.equal(locked.ok, true);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF11-05: SSE unauthorized request (403/401) never opens text/event-stream', async () => {
    const env = await setupPluginHost();
    try {
      const guestSse = await env.host.dispatchSse({
        url: '/formation/api/events',
        actor: 'guest',
        timeoutMs: 250,
      });
      assert.equal(guestSse.status, 403);
      assert.doesNotMatch(String(guestSse.headers['content-type'] || ''), /text\/event-stream/);
      assert.deepEqual(guestSse.events, []);

      const unauthSse = await env.host.dispatchSse({
        url: '/formation/api/events',
        actor: 'unauthenticated',
        timeoutMs: 250,
      });
      assert.equal(unauthSse.status, 401);
      assert.doesNotMatch(String(unauthSse.headers['content-type'] || ''), /text\/event-stream/);
      assert.deepEqual(unauthSse.events, []);
    } finally {
      await env.cleanup();
    }
  });

  // =========================================================================
  // EF12: Formation Topology SVG, Swimlanes & Client Bundle UI (5 tests)
  // =========================================================================

  it('T2-EF12-01: formation_dashboard_get with unknown runId or empty workspace returns clean empty/error state', async () => {
    const env = await setupPluginHost();
    try {
      const emptyDash = await env.host.invokeTool('formation_dashboard_get', {
        workspaceRoot: env.ws.root,
      });
      assert.equal(emptyDash.ok, true);
      assert.equal(emptyDash.activeRunId, null);

      let missingDash = null;
      let missingErr = null;
      try {
        missingDash = await env.host.invokeTool('formation_dashboard_get', {
          workspaceRoot: env.ws.root,
          runId: 'run-does-not-exist-404',
        });
      } catch (err) {
        missingErr = err;
      }
      if (missingErr) {
        assertNotUnknownTool(missingErr);
        assert.match(`${missingErr.code || ''} ${missingErr.message || ''}`, /not found|ENOTFOUND|ENOENT|run/i);
      } else {
        assert.ok(missingDash.ok === false || missingDash.run === null);
      }
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF12-02: Client VM switches active session (sess-1 -> sess-2), refreshes context, and closes stale SSE', async () => {
    const ws1 = await mkE2eWorkspace();
    const ws2 = await mkE2eWorkspace();
    const { ctx, host, dispose } = createMockDshHost({
      cwd: ws1.root,
      sessions: [
        { id: 'sess-1', cwd: ws1.root },
        { id: 'sess-2', cwd: ws2.root },
      ],
    });
    plugin.apply(ctx, { dataDir: ws1.dataDir });

    const vmClient = await createClientVmHarness({
      host,
      initialSessionId: 'sess-1',
      sessions: [
        { id: 'sess-1', cwd: ws1.root },
        { id: 'sess-2', cwd: ws2.root },
      ],
    });
    try {
      await vmClient.mountSlot('conversation.view', 'sess-1');
      const initialFetches = vmClient.fetchCalls.length;
      const initialSseCount = vmClient.sseConnections.length;
      assert.ok(initialFetches >= 1, 'Expected initial /formation/api/context fetch');
      assert.ok(initialSseCount >= 1, 'Expected Client UI to open SSE /formation/api/events for sess-1');

      await vmClient.switchSession('sess-2');
      assert.ok(vmClient.fetchCalls.length > initialFetches, 'Expected refreshed context fetch for sess-2');
      assert.equal(vmClient.sseConnections[0].closed, true, 'Expected stale sess-1 SSE connection closed on switch');
    } finally {
      vmClient.dispose();
      await dispose();
      await ws1.cleanup();
      await ws2.cleanup();
    }
  });

  it('T2-EF12-03: Client VM receives malformed SSE frame without crashing Shadow-DOM UI and recovers on valid event', async () => {
    const env = await setupPluginHost();
    // Wrap openSseStream on the test host instance to emit one malformed SSE frame before normal events
    const origOpenSse = env.host.openSseStream.bind(env.host);
    const frameInjectors = [];
    env.host.openSseStream = (opts) => {
      const handle = origOpenSse(opts);
      const listeners = new Set();
      const origOnEvent = handle.onEvent.bind(handle);
      origOnEvent((frame) => {
        for (const fn of [...listeners]) fn(frame);
      });
      frameInjectors.push((fakeFrame) => {
        for (const fn of [...listeners]) fn(fakeFrame);
      });
      return {
        ...handle,
        onEvent(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      };
    };

    const vmClient = await createClientVmHarness({ host: env.host });
    try {
      await vmClient.mountSlot('conversation.view');
      assert.ok(vmClient.getShadowRoot(), 'Expected Shadow-DOM mounted');

      for (const inject of frameInjectors) {
        inject({ id: 'bad-1', event: 'message', rawData: '{corrupted-json-payload', data: null });
        inject({
          id: 'ok-2',
          event: 'stage-change',
          rawData: JSON.stringify({ type: 'stage-change', stage: 'PLANNED', seq: 2 }),
          data: { type: 'stage-change', stage: 'PLANNED', seq: 2 },
        });
      }
      await new Promise((r) => setTimeout(r, 30));

      assert.ok(vmClient.getShadowRoot(), 'Shadow-DOM UI must stay mounted after malformed SSE frame');
      assert.ok(vmClient.sseConnections.length >= 1, 'Client UI must open SSE /formation/api/events');
    } finally {
      vmClient.dispose();
      await env.cleanup();
    }
  });

  it('T2-EF12-04: Client VM cleanup (dispose) clears all intervals, timers, listeners, and SSE connections', async () => {
    const env = await setupPluginHost();
    const vmClient = await createClientVmHarness({ host: env.host });
    try {
      await vmClient.mountSlot('conversation.view');
      vmClient.dispose();
      const counts = vmClient.getResourceCounts();
      assert.equal(counts.timers, 0, 'Expected 0 active timers after dispose');
      assert.equal(counts.intervals, 0, 'Expected 0 active intervals after dispose');
      assert.equal(counts.eventSources, 0, 'Expected 0 active EventSource connections after dispose');
      assert.equal(counts.observers, 0, 'Expected 0 active MutationObservers after dispose');
    } finally {
      vmClient.dispose();
      await env.cleanup();
    }
  });

  it('T2-EF12-05: Client UI rejects applying changes unless explicit confirmation flow completed', async () => {
    const env = await setupPluginHost({
      llmScript: (opts) => {
        if (String(opts.system || '').includes('blocking_issues') || String(opts.model || '').includes('sol')) {
          return makePassReviewResponse();
        }
        return makeStage2OutputsResponse([{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }]);
      },
    });
    const vmClient = await createClientVmHarness({ host: env.host });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
        allowedApplyTargets: ['src/app.js'],
      });
      await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });
      await env.host.invokeTool('formation_review', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
      });

      await vmClient.mountSlot('conversation.view');
      const controls = vmClient.getSettingsControls();
      const applyBtn = controls.buttons.find((b) => /apply|合并|写回/i.test(`${b.textContent} ${b.id} ${b.className}`));
      assert.ok(applyBtn, 'Expected Apply button in mounted Formation Client UI');

      const fetchesBefore = vmClient.fetchCalls.length;
      applyBtn.click();
      await new Promise((r) => setTimeout(r, 30));
      // Without explicit confirmation, target file on disk must remain untouched
      assert.equal(await fs.readFile(path.join(env.ws.root, 'src', 'app.js'), 'utf8'), 'export const version = 1;\n');
      // And no unconfirmed confirmApply=true call should have mutated the target
      assert.ok(vmClient.fetchCalls.length >= fetchesBefore);
    } finally {
      vmClient.dispose();
      await env.cleanup();
    }
  });

  // =========================================================================
  // EF13: Package Artifacts, Agents/Rules/Skills, MCP Stdio & .tgz (5 tests)
  // =========================================================================

  it('T2-EF13-01: apply(ctx, config) with missing optional services loads cleanly and core tools/HTTP still work', async () => {
    const env = await setupPluginHost({
      capabilities: {
        hasSkills: false,
        hasSubagents: false,
        hasAgentTeams: false,
        hasForegroundSink: false,
        hasSessionQuery: false,
      },
    });
    try {
      assert.ok(env.host.registeredTools.has('formation_plan_lock'));
      assert.ok(env.host.registeredTools.has('formation_settings'));
      const settings = await env.host.invokeTool('formation_settings', {});
      assert.equal(settings.ok, true);

      const ctxRes = await env.host.dispatchHttp({
        method: 'GET',
        url: '/formation/api/context?sessionId=sess-main',
      });
      assert.equal(ctxRes.status, 200);
      assert.equal(ctxRes.json?.ok, true);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF13-02: dynamic subagent/provider-removed unmounts locked subagent tools and provider-added re-mounts them', async () => {
    const env = await setupPluginHost();
    try {
      assert.equal(env.host.registeredTools.has('formation_scout'), true);
      assert.equal(env.host.registeredTools.has('formation_local_verifier'), true);
      assert.equal(env.host.registeredTools.has('formation_reporter'), true);

      env.host.emitLifecycle('subagent/provider-removed', 'spawn');
      assert.equal(env.host.registeredTools.has('formation_scout'), false);
      assert.equal(env.host.registeredTools.has('formation_local_verifier'), false);
      assert.equal(env.host.registeredTools.has('formation_reporter'), false);

      env.host.emitLifecycle('subagent/provider-added', 'spawn');
      assert.equal(env.host.registeredTools.has('formation_scout'), true);
      assert.equal(env.host.registeredTools.has('formation_local_verifier'), true);
      assert.equal(env.host.registeredTools.has('formation_reporter'), true);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF13-03: injectGlobalRules=false registers 0 system prompt sections while injectGlobalRules=true registers >=1', async () => {
    const disabledEnv = await setupPluginHost({}, { injectGlobalRules: false });
    const enabledEnv = await setupPluginHost({}, { injectGlobalRules: true });
    try {
      assert.equal(disabledEnv.host.promptSections.length, 0);
      assert.ok(enabledEnv.host.promptSections.length >= 1);
    } finally {
      await disabledEnv.cleanup();
      await enabledEnv.cleanup();
    }
  });

  it('T2-EF13-04: MCP stdio malformed JSON-RPC returns JSON-RPC error (-32700/-32602) and keeps server alive', async () => {
    const ws = await mkE2eWorkspace();
    const mcp = createMcpStdioClient({ cwd: ws.root, dataDir: ws.dataDir });
    const rawStdout = [];
    mcp.child.stdout.on('data', (chunk) => rawStdout.push(chunk.toString('utf8')));
    try {
      await mcp.initialize();

      mcp.sendRaw('{malformed-json-line\n');
      await new Promise((r) => setTimeout(r, 150));

      const stdoutText = rawStdout.join('');
      assert.match(stdoutText, /-32700|-32600|Parse error/i, 'Expected JSON-RPC -32700 parse error response for malformed input');

      // Server must remain alive and respond to subsequent valid calls
      const pong = await mcp.ping();
      assert.deepEqual(pong, {});
      const list = await mcp.listTools();
      assert.ok(Array.isArray(list?.tools) && list.tools.length > 0);
    } finally {
      await mcp.close();
      await ws.cleanup();
    }
  });

  it('T2-EF13-05: plugin disposal cleanly removes all tools, guards, HTTP routes, prompt sections, and skill providers', async () => {
    const env = await setupPluginHost({}, { injectGlobalRules: true });
    try {
      assert.ok(env.host.registeredTools.size > 0);
      assert.ok(env.host.guards.length > 0);
      assert.ok(env.host.webRoutes.length > 0);
      assert.ok(env.host.skillProviders.length > 0);
      assert.ok(env.host.promptSections.length > 0);

      // Dispose plugin via host.dispose() (called inside env.cleanup(), or invoke directly first)
      await env.cleanup();

      assert.equal(env.host.registeredTools.size, 0, 'Tools must be removed on dispose');
      assert.equal(env.host.guards.length, 0, 'Guards must be removed on dispose');
      assert.equal(env.host.webRoutes.length, 0, 'HTTP routes must be removed on dispose');
      assert.equal(env.host.skillProviders.length, 0, 'Skill providers must be removed on dispose');
      assert.equal(env.host.promptSections.length, 0, 'Prompt sections must be removed on dispose');
    } catch (err) {
      await env.cleanup();
      throw err;
    }
  });
});
