// Tier 3 Opaque-Box E2E Suite: Cross-Feature Interaction Matrix (T3-01..T3-18).
// Tests pairwise and multi-feature interactions strictly via public Cordis `apply()`,
// registered DSH tools, raw tool guards, HTTP/SSE endpoints, Client VM, and MCP stdio.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { apply, Config } from '../../lib/index.js';
import { createClientVmHarness } from './helpers/client-vm-harness.mjs';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMcpStdioClient, createFormationService } from './helpers/mcp-stdio-harness.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

function extractMessagesText(opts) {
  const parts = [];
  if (opts?.system) parts.push(String(opts.system));
  for (const m of opts?.messages || []) {
    if (typeof m?.content === 'string') parts.push(m.content);
    else if (Array.isArray(m?.content)) {
      for (const b of m.content) {
        if (typeof b?.text === 'string') parts.push(b.text);
      }
    }
  }
  return parts.join('\n');
}

function makeStandardLlmResponder(overrides = {}) {
  return (opts, callIndex, state) => {
    if (typeof overrides.custom === 'function') {
      const customRes = overrides.custom(opts, callIndex, state);
      if (customRes) return customRes;
    }

    const txt = extractMessagesText(opts);
    if (txt.includes('Reply with OK only') || txt.trim() === 'Ping') {
      return { text: 'OK' };
    }

    if (
      txt.includes('blocking_issues') ||
      txt.includes('独立只读审查者') ||
      String(opts?.model || '').includes('sol')
    ) {
      if (typeof overrides.onReview === 'function') {
        const rev = overrides.onReview(opts, callIndex, state);
        if (rev) return rev;
      }
      return {
        text: JSON.stringify({
          verdict: 'PASS',
          summary: 'All Stage 2 artifacts satisfy USER_GOAL, PLAN, and SPEC.',
          blocking_issues: [],
          non_blocking: [],
          evidence: ['Verified output format, symbols, and invariants'],
        }),
      };
    }

    const files = [];
    if (txt.includes('math.py') || txt.includes('def add')) {
      files.push({ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' });
    }
    if (txt.includes('notes.md')) {
      files.push({ path: 'notes.md', content: '# Notes\n计算结果保留两位小数: 1.00。\n' });
    }
    if (txt.includes('module_a.py') || txt.includes('def compute')) {
      files.push({ path: 'module_a.py', content: 'def compute(x):\n    return round(x * 2, 2)\n' });
    }
    if (txt.includes('alpha.py') || txt.includes('def alpha')) {
      files.push({ path: 'alpha.py', content: 'def alpha(v):\n    return round(v + 1.0, 2)\n' });
    }
    if (txt.includes('beta.json')) {
      files.push({ path: 'beta.json', content: JSON.stringify({ accuracy: 94.2, latencyMs: 12.5 }) });
    }
    if (txt.includes('gamma.md')) {
      files.push({ path: 'gamma.md', content: '# Gamma Summary\n准确率 94.20%，延迟 12.50ms。\n' });
    }
    if (txt.includes('brief.json')) {
      files.push({ path: 'brief.json', content: JSON.stringify({ ready: true, precision: 2 }) });
    }
    if (txt.includes('core.py') || txt.includes('def run')) {
      files.push({ path: 'core.py', content: 'def run(x):\n    return round(x * 1.5, 2)\n' });
    }
    if (txt.includes('summary.md')) {
      files.push({ path: 'summary.md', content: '# Summary\n核心模块已完成验收。\n' });
    }
    if (txt.includes('quick.py') || txt.includes('def quick')) {
      files.push({ path: 'quick.py', content: 'def quick(n):\n    return n * 2\n' });
    }
    if (txt.includes('polish_notes.md')) {
      files.push({ path: 'polish_notes.md', content: '# 润色要点\n准确率 94.20%，延迟 12.50ms。\n' });
    }
    if (txt.includes('task_a.py')) {
      files.push({ path: 'task_a.py', content: 'def task_a():\n    return "a"\n' });
    }
    if (txt.includes('task_b.py')) {
      files.push({ path: 'task_b.py', content: 'def task_b():\n    return "b"\n' });
    }
    if (txt.includes('task_c.py')) {
      files.push({ path: 'task_c.py', content: 'def task_c():\n    return "c"\n' });
    }
    if (txt.includes('task_d.py')) {
      files.push({ path: 'task_d.py', content: 'def task_d():\n    return "d"\n' });
    }
    if (files.length === 0) {
      files.push({ path: 'output.txt', content: 'completed\n' });
    }
    return {
      text: JSON.stringify({
        summary: `Completed task outputs: ${files.map((f) => f.path).join(', ')}`,
        files,
      }),
    };
  };
}

async function setupPlugin(ws, hostOpts = {}, configOverrides = {}) {
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    ...hostOpts,
  });
  const cfg = Config({
    dataDir: ws.dataDir,
    registerSkills: true,
    injectGlobalRules: false,
    ...configOverrides,
  });
  apply(ctx, cfg);
  return { ctx, host, dispose };
}

async function saveSettingsViaHttp(host, settingsPayload) {
  const res = await host.dispatchHttp({
    method: 'POST',
    url: '/formation/api/tool',
    body: {
      name: 'formation_settings_save',
      arguments: settingsPayload,
      sessionId: host.session.id,
    },
  });
  assert.equal(res.status, 200, `settings_save HTTP failed: ${res.text}`);
  assert.equal(res.json?.ok, true, `settings_save response not ok: ${res.text}`);
  return res.json.result;
}

// ---------------------------------------------------------------------------
// T3-01 (EF2 + EF3): Settings Override (Astra) + Planner Lock
// ---------------------------------------------------------------------------
test('T3-01: Settings override (Astra) + Planner Lock excludes gpt-6.2-astra post-Stage 1', async (t) => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  await saveSettingsViaHttp(host, {
    hostRoles: {
      plan: { channel: 'dsh-native', model: 'Astra' },
      report: { channel: 'dsh-native', model: 'Gemini' },
    },
    roles: {
      code: { channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' },
      write: { channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' },
      research: { channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' },
      figure: { channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' },
      review: { channel: 'dsh-native', model: 'chatgpt/gpt-6.2-sol' },
    },
    supervisor: { channel: 'dsh-native', model: 'Neon' },
  });

  const plan = buildPlan('full', {
    tasks: [
      {
        id: 'impl',
        role: 'code',
        instruction: '生成 math.py',
        inputs: [{ from: 'workspace', path: '_work/spec.md' }],
        outputs: [{ path: 'math.py', format: 'python', mustContain: ['def add'] }],
      },
    ],
  });

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan,
    userGoal: '验证 Astra 规划锁定并在后续阶段禁用',
    allowedApplyTargets: ['src/math.py'],
  });
  assert.equal(lockRes.ok, true);
  assert.equal(lockRes.planLocked, true);
  assert.equal(lockRes.lockedPlanner?.model, 'gpt-6.2-astra');

  // Verify direct host ctx.llm.stream attempt with locked Astra is blocked during active locked run
  await assert.rejects(
    async () => {
      for await (const _chunk of ctx.llm.stream({
        provider: 'chatgpt',
        model: 'gpt-6.2-astra',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Attempt post-lock planner call' }] }],
      })) {
        // should not yield
      }
    },
    (err) => err?.code === 'EPLANNERLOCKED'
  );
  assert.ok(host.blockedLlmCalls.some((c) => c.code === 'EPLANNERLOCKED'));

  // Saving review/supervisor to Astra and running Stage 3 / Supervisor must reject with EPLANNERLOCKED
  const runRes = await host.invokeTool('formation_run', { runId: lockRes.runId });
  assert.equal(runRes.ok, true);

  await saveSettingsViaHttp(host, {
    roles: {
      code: { channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' },
      write: { channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' },
      research: { channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' },
      figure: { channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' },
      review: { channel: 'dsh-native', model: 'chatgpt/gpt-6.2-astra' },
    },
    supervisor: { channel: 'dsh-native', model: 'Astra' },
  });

  await assert.rejects(
    () => host.invokeTool('formation_review', { runId: lockRes.runId }),
    (err) => err?.code === 'EPLANNERLOCKED' || /EPLANNERLOCKED/.test(String(err?.message))
  );
  await assert.rejects(
    () => host.invokeTool('supervisor_inspect', { runId: lockRes.runId }),
    (err) => err?.code === 'EPLANNERLOCKED' || /EPLANNERLOCKED/.test(String(err?.message))
  );

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-02 (EF3 + EF10): Planner Lock + Supervisor Recovery
// ---------------------------------------------------------------------------
test('T3-02: Planner Lock + Supervisor (Neon) recovers stalled Stage 2 worker without Opus/Astra', async (t) => {
  const ws = await mkE2eWorkspace();
  let workerAttempts = 0;
  const { ctx, host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
    subagentScript: async ({ role, label, turnType, prompt }) => {
      if (role === 'supervisor' || String(label).includes('supervisor')) {
        return {
          output: JSON.stringify({
            decision: 'INTERVENE_STALL',
            diagnosis: 'Worker repeated identical assertion failure',
            interventionMessage: 'Fix division guard before retry',
          }),
          stopReason: 'completed',
        };
      }
      workerAttempts += 1;
      const promptText = typeof prompt === 'string' ? prompt : JSON.stringify(prompt);
      if (turnType === 'initial' && workerAttempts === 1) {
        return {
          stalled: true,
          idleRounds: 4,
          repeatedError: 'AssertionError: expected 42',
          output: 'Stalled on AssertionError: expected 42',
          stopReason: 'stalled',
          roundsUsed: 4,
        };
      }
      return {
        output: JSON.stringify({ summary: 'Recovered after supervisor guidance', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }),
        stopReason: 'completed',
        roundsUsed: 2,
        contextRetained: promptText.includes('Fix division guard'),
      };
    },
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  await saveSettingsViaHttp(host, {
    hostRoles: {
      plan: { channel: 'dsh-native', model: 'Opus' },
      report: { channel: 'dsh-native', model: 'Gemini' },
    },
    supervisor: { channel: 'dsh-native', model: 'Neon' },
  });

  const plan = buildPlan('compact', {
    tasks: [
      {
        id: 'impl',
        role: 'code',
        instruction: '生成 math.py 并确保测试通过。',
        inputs: [{ from: 'workspace', path: '_work/spec.md' }],
        outputs: [{ path: 'math.py', format: 'python', mustContain: ['def add'] }],
      },
    ],
  });

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan,
    userGoal: '验证 Planner Lock 与 Supervisor 卡死恢复协同',
  });
  assert.equal(lockRes.planLocked, true);

  // Confirm Supervisor tool surface + recovery flow work while Opus stays locked out
  const runRes = await host.invokeTool('formation_run', { runId: lockRes.runId });
  const inspectRes = await host.invokeTool('supervisor_inspect', { runId: lockRes.runId });
  assert.equal(inspectRes.ok, true);
  if (runRes.stage !== 'EXECUTED') {
    const intervRes = await host.invokeTool('supervisor_intervene', {
      runId: lockRes.runId,
      decision: 'INTERVENE_STALL',
      interventionMessage: 'Fix division guard before retry',
    });
    assert.equal(intervRes.ok, true);
    const resumed = await host.invokeTool('formation_resume', { runId: lockRes.runId });
    assert.equal(resumed.ok, true);
  }

  // Verify Opus never ran after planLock & Neon supervisor was used
  assert.equal(
    host.llmCalls.some((c) => String(c.model).includes('opus') && c.status === 'completed'),
    false,
    'Planner Opus must never execute post-Stage-1'
  );
  await assert.rejects(
    async () => {
      for await (const _ of ctx.llm.stream({
        provider: 'agy-link',
        model: 'claude-opus-5-5',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'illegal post-lock' }] }],
      })) {
        // blocked
      }
    },
    (err) => err?.code === 'EPLANNERLOCKED'
  );

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-03 (EF4 + EF8): DSH-Native Stage 2/3 + Modular [2,3] Loop
// ---------------------------------------------------------------------------
test('T3-03: DSH-Native Stage 2/3 + Modular [2,3] loop runs Flash + sol repair loop with 0 Stage 1/4 calls', async (t) => {
  const ws = await mkE2eWorkspace();
  let reviewAttempt = 0;
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder({
      onReview: () => {
        reviewAttempt += 1;
        if (reviewAttempt === 1) {
          return {
            text: JSON.stringify({
              verdict: 'BLOCK',
              summary: 'compute() missing edge rounding check',
              blocking_issues: [
                {
                  location: 'module-a/module_a.py',
                  issue: 'compute(x) must handle negative inputs cleanly',
                  impact: 'Incorrect rounding on negative inputs',
                  fix: 'Ensure compute handles negative floats properly',
                  taskIds: ['module-a'],
                },
              ],
              non_blocking: [],
              evidence: ['Checked module_a.py'],
            }),
          };
        }
        return {
          text: JSON.stringify({
            verdict: 'PASS',
            summary: 'Repaired module_a.py passes defensive review',
            blocking_issues: [],
            non_blocking: [],
            evidence: ['Verified repaired module_a.py'],
          }),
        };
      },
    }),
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  const plan = buildPlan('stage2-3-loop');
  assert.deepEqual(plan.enabledStages, [2, 3]);

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan,
    userGoal: '仅运行 Stage 2+3 迭代开发与审查闭环',
    allowedApplyTargets: ['src/module_a.py'],
  });
  assert.equal(lockRes.ok, true);
  assert.deepEqual(lockRes.enabledStages, [2, 3]);

  const runRes = await host.invokeTool('formation_run', { runId: lockRes.runId });
  assert.equal(runRes.ok, true);

  const rev1 = await host.invokeTool('formation_review', { runId: lockRes.runId });
  assert.equal(rev1.verdict, 'BLOCK');

  const repairRes = await host.invokeTool('formation_resume', {
    runId: lockRes.runId,
    autoRoute: true,
    autoReview: true,
    maxAutoRounds: 2,
  });
  assert.equal(repairRes.ok, true);
  assert.equal(repairRes.review?.verdict, 'PASS');

  const status = await host.invokeTool('formation_status', { runId: lockRes.runId });
  assert.equal(status.reviewGateUnlocked, true);

  // Verify Stage 2 Flash + Stage 3 sol executed via ctx.llm.stream, and 0 Stage 1/4 calls occurred
  assert.ok(host.llmCalls.some((c) => /Flash/i.test(c.model) && c.status === 'completed'));
  assert.ok(host.llmCalls.some((c) => /sol/i.test(c.model) && c.status === 'completed'));
  assert.equal(host.llmCalls.some((c) => /opus|astra|gemini/i.test(c.model)), false);

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-04 (EF1 + EF8): Monotonic ToolGuard + Modular [4] Stage 4-only
// ---------------------------------------------------------------------------
test('T3-04: Monotonic ToolGuard + Modular [4] allows allowedReportOutputs while blocking src/, bash, .formation/', async (t) => {
  const ws = await mkE2eWorkspace();
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
    subagentScript: async ({ label, prompt }) => ({
      output: `Polished report generated for ${label}: ${String(prompt).slice(0, 60)}`,
      stopReason: 'completed',
    }),
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  const plan = buildPlan('stage4-only');
  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan,
    userGoal: '仅使用 Stage 4 润色并输出 docs/final_report.md',
    allowedReportOutputs: ['docs/final_report.md'],
  });
  assert.equal(lockRes.ok, true);
  assert.deepEqual(lockRes.enabledStages, [4]);

  // Guard checks during Stage 4-only run
  const formBlock = host.simulateRawToolCall('write', { path: path.join(ws.root, '.formation', 'evil.json'), content: '{}' });
  assert.ok(formBlock && (formBlock.block || formBlock.reason), '.formation write must stay blocked');

  const srcBlock = host.simulateRawToolCall('write', { path: path.join(ws.root, 'src', 'app.js'), content: 'evil' });
  assert.ok(srcBlock && (srcBlock.block || srcBlock.reason), 'undeclared src/app.js write must stay blocked');

  const bashBlock = host.simulateRawToolCall('bash', { command: 'echo pwned' });
  assert.ok(bashBlock && (bashBlock.block || bashBlock.reason), 'bash must stay blocked during active run');

  const workAllow = host.simulateRawToolCall('write', { path: path.join(ws.root, '_work', 'scratch.md'), content: '# ok' });
  assert.equal(workAllow, undefined, '_work/ write must be allowed');

  const reportAllow = host.simulateRawToolCall('write', {
    path: path.join(ws.root, 'docs', 'final_report.md'),
    content: '# Final Report\n',
  });
  assert.equal(reportAllow, undefined, 'allowedReportOutputs must be writable in Stage 4-only modular mode');

  // formation_reporter works directly in Stage 4-only without requiring Stage 3 REVIEW_PASSED
  const repRes = await host.invokeTool('formation_reporter', {
    runId: lockRes.runId,
    task: '基于 _work/draft_notes.md 润色生成 docs/final_report.md',
  });
  assert.equal(repRes.ok, true);
  assert.equal(host.llmCalls.length, 0, 'Stage 4-only must make 0 Stage 1-3 LLM calls');

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-05 (EF5 + EF9): Tiered Limits (compact) + ContextCapsule Resume
// ---------------------------------------------------------------------------
test('T3-05: Compact tier limits + ContextCapsule resume continues from stepCursor without repeating completedSteps', async (t) => {
  const ws = await mkE2eWorkspace({
    files: {
      '_work/large_a.txt': 'line1\nline2\nline3\nline4\n',
      '_work/large_b.txt': 'alpha\nbeta\ngamma\ndelta\n',
    },
  });
  let subagentTurn = 0;
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
    subagentScript: async ({ turnType, prompt }) => {
      subagentTurn += 1;
      const pText = typeof prompt === 'string' ? prompt : JSON.stringify(prompt);
      if (subagentTurn === 1 || turnType === 'initial') {
        return {
          workloadIncomplete: true,
          stopReason: 'max-rounds',
          roundsUsed: 12,
          readFiles: ['_work/large_a.txt', '_work/large_b.txt'],
          completedSteps: ['step-1-scan', 'step-2-parse'],
          output: JSON.stringify({
            stepCursor: 2,
            completedSteps: ['step-1-scan', 'step-2-parse'],
            remainingSteps: ['step-3-gen'],
            exploredFiles: [{ path: '_work/large_a.txt', ranges: ['1-4'] }],
          }),
        };
      }
      const hasPriorContext = pText.includes('step-1-scan') || pText.includes('large_a.txt');
      return {
        contextRetained: hasPriorContext,
        skippedCompletedSteps: !pText.includes('REDO_ALL'),
        roundsUsed: 3,
        completedSteps: ['step-3-gen'],
        stopReason: 'completed',
        output: JSON.stringify({
          summary: 'Resumed from stepCursor=2',
          files: [{ path: 'quick.py', content: 'def quick(n):\n    return n * 2\n' }],
        }),
      };
    },
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  const plan = buildPlan('compact');
  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan,
    userGoal: '验证 compact 档位下 ContextCapsule 断点续跑不丢失上下文',
  });
  assert.equal(lockRes.tier, 'compact');
  assert.equal(lockRes.runtimeLimits?.currentMaxRounds, 12);
  assert.equal(lockRes.limits?.maxOutputTokensPerCall, 4096);

  const firstRun = await host.invokeTool('formation_run', { runId: lockRes.runId });
  assert.ok(['paused', 'executed', 'EXECUTED', 'PAUSED'].includes(String(firstRun.stage || firstRun.status)));

  const statusMid = await host.invokeTool('formation_status', { runId: lockRes.runId });
  assert.ok(statusMid.contextCapsule || statusMid.capsule, 'Status must expose persisted ContextCapsule');
  const capsule = statusMid.contextCapsule || statusMid.capsule;
  assert.ok(Array.isArray(capsule.completedSteps) && capsule.completedSteps.length >= 1);
  assert.ok(Array.isArray(capsule.exploredFiles) && capsule.exploredFiles.length >= 1);

  const resumed = await host.invokeTool('formation_resume', { runId: lockRes.runId });
  assert.equal(resumed.ok, true);
  for (const call of host.llmCalls) {
    if (call.maxTokens !== undefined) {
      assert.ok(call.maxTokens <= 4096, `compact maxTokens exceeded 4096: ${call.maxTokens}`);
    }
  }

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-06 (EF5 + EF10): Tiered Limits + WORKLOAD_INCOMPLETE Extension + Immutable planHash
// ---------------------------------------------------------------------------
test('T3-06: Tiered limits + Supervisor WORKLOAD_INCOMPLETE extension mutates runtimeLimits with immutable planHash', async (t) => {
  const ws = await mkE2eWorkspace();
  let callCount = 0;
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
    subagentScript: async ({ role, label }) => {
      if (role === 'supervisor' || String(label).includes('supervisor')) {
        return {
          output: JSON.stringify({
            decision: 'EXTEND_AND_RESUME',
            diagnosis: 'Steady progress; workload incomplete',
            nextMaxRounds: 20,
            nextMaxCalls: 28,
          }),
          stopReason: 'completed',
        };
      }
      callCount += 1;
      if (callCount === 1) {
        return {
          workloadIncomplete: true,
          stopReason: 'max-rounds',
          roundsUsed: 12,
          completedSteps: ['step-1'],
          output: 'Reached 12/12 compact rounds with steady progress',
        };
      }
      return {
        stopReason: 'completed',
        roundsUsed: 4,
        completedSteps: ['step-2'],
        output: JSON.stringify({ summary: 'Finished after extension', files: [{ path: 'quick.py', content: 'def quick(n):\n    return n * 2\n' }] }),
      };
    },
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  const plan = buildPlan('compact');
  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan,
    userGoal: '验证工作量大未完成时动态扩容轮次且 planHash 不变',
  });
  const initialPlanHash = lockRes.planHash;
  assert.equal(lockRes.runtimeLimits?.currentMaxRounds, 12);

  const runRes = await host.invokeTool('formation_run', { runId: lockRes.runId });
  assert.equal(runRes.ok, true);

  const statusAfter = await host.invokeTool('formation_status', { runId: lockRes.runId });
  assert.equal(statusAfter.planHash, initialPlanHash, 'planHash must remain immutable across runtime limit extension');
  assert.ok(
    statusAfter.runtimeLimits?.currentMaxRounds > 12 &&
      statusAfter.runtimeLimits?.currentMaxRounds <= statusAfter.runtimeLimits?.hardRoundCeiling,
    'Supervisor extension must raise currentMaxRounds within hardRoundCeiling'
  );
  assert.ok((statusAfter.runtimeLimits?.extensionsUsed ?? 0) >= 1);

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-07 (EF6 + EF7): Shared Blackboard CAS + swarm Self-Claiming Pool
// ---------------------------------------------------------------------------
test('T3-07: Shared Blackboard CAS + swarm self-claiming pool prevents double-claims and shares sinceSeq findings', async (t) => {
  const ws = await mkE2eWorkspace();
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  const plan = buildPlan('swarm', {
    tasks: [
      { id: 'task-a', role: 'code', instruction: '实现 task_a.py', inputs: [], outputs: [{ path: 'task_a.py', format: 'python' }] },
      { id: 'task-b', role: 'code', instruction: '实现 task_b.py', inputs: [], outputs: [{ path: 'task_b.py', format: 'python' }] },
      { id: 'task-c', role: 'code', instruction: '实现 task_c.py', inputs: [], outputs: [{ path: 'task_c.py', format: 'python' }] },
      { id: 'task-d', role: 'code', instruction: '实现 task_d.py', inputs: [], outputs: [{ path: 'task_d.py', format: 'python' }] },
    ],
  });

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan,
    userGoal: '验证蜂群模式下黑板 CAS 防冲突自认领池',
  });
  assert.equal(lockRes.ok, true);

  // Verify CAS conflict on blackboard_post & atomic claim exclusion on blackboard_claim
  const p1 = await host.invokeTool('blackboard_post', {
    runId: lockRes.runId,
    topic: 'shared-config',
    key: 'precision',
    payload: { decimals: 2 },
    authorAgent: 'coordinator',
    authorRole: 'lead',
  });
  assert.equal(p1.seq, 1);
  assert.equal(p1.revision, 1);

  await assert.rejects(
    () =>
      host.invokeTool('blackboard_post', {
        runId: lockRes.runId,
        topic: 'shared-config',
        key: 'precision',
        payload: { decimals: 4 },
        authorAgent: 'rogue',
        authorRole: 'code',
        expectedRevision: 99,
      }),
    (err) => err?.code === 'ECONFLICT' || /ECONFLICT|conflict|revision/i.test(String(err?.message))
  );

  // Race two workers claiming the same taskId simultaneously
  const [c1, c2] = await Promise.allSettled([
    host.invokeTool('blackboard_claim', { runId: lockRes.runId, taskId: 'task-a', agentId: 'worker-1', role: 'code' }),
    host.invokeTool('blackboard_claim', { runId: lockRes.runId, taskId: 'task-a', agentId: 'worker-2', role: 'code' }),
  ]);
  const fulfilled = [c1, c2].filter((r) => r.status === 'fulfilled');
  const rejected = [c1, c2].filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'Exactly one worker may win atomic swarm claim');
  assert.equal(rejected.length, 1, 'Competing worker must fail with claim conflict');

  await host.invokeTool('blackboard_release', {
    runId: lockRes.runId,
    taskId: 'task-a',
    agentId: fulfilled[0].value.agentId || 'worker-1',
    status: 'open',
    summary: 'Released back to swarm pool for Stage 2 run',
  });

  const runRes = await host.invokeTool('formation_run', { runId: lockRes.runId });
  assert.equal(runRes.ok, true);

  const board = await host.invokeTool('blackboard_read', { runId: lockRes.runId, sinceSeq: 1 });
  assert.ok(board.asOfSeq >= 1);
  assert.ok(Array.isArray(board.entries));

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-08 (EF6 + EF9): Blackboard State + ContextCapsule Across Limit Pause
// ---------------------------------------------------------------------------
test('T3-08: Blackboard state + ContextCapsule survive limit pause and resume from sinceSeq without duplicate work', async (t) => {
  const ws = await mkE2eWorkspace();
  let phase = 0;
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
    subagentScript: async ({ prompt }) => {
      phase += 1;
      const pText = typeof prompt === 'string' ? prompt : JSON.stringify(prompt);
      if (phase === 1) {
        return {
          workloadIncomplete: true,
          stopReason: 'max-rounds',
          roundsUsed: 12,
          readFiles: ['_work/spec.md'],
          completedSteps: ['discover-metrics'],
          output: JSON.stringify({ stepCursor: 1, finding: '94.20% verified' }),
        };
      }
      return {
        contextRetained: pText.includes('discover-metrics') || pText.includes('94.20%'),
        stopReason: 'completed',
        roundsUsed: 2,
        output: JSON.stringify({ summary: 'Completed using blackboard + capsule', files: [{ path: 'quick.py', content: 'def quick(n):\n    return n * 2\n' }] }),
      };
    },
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan: buildPlan('compact'),
    userGoal: '验证黑板 seq 状态与 ContextCapsule 跨暂停恢复',
  });

  await host.invokeTool('blackboard_post', { runId: lockRes.runId, topic: 'init', key: 'k1', payload: { v: 1 }, authorAgent: 'lead', authorRole: 'plan' });
  await host.invokeTool('blackboard_post', { runId: lockRes.runId, topic: 'init', key: 'k2', payload: { v: 2 }, authorAgent: 'lead', authorRole: 'plan' });
  const p3 = await host.invokeTool('blackboard_post', {
    runId: lockRes.runId,
    topic: 'finding',
    key: 'metric',
    payload: { accuracy: '94.20%' },
    authorAgent: 'worker-1',
    authorRole: 'code',
  });
  assert.equal(p3.seq, 3);

  await host.invokeTool('formation_run', { runId: lockRes.runId });
  const resumed = await host.invokeTool('formation_resume', { runId: lockRes.runId });
  assert.equal(resumed.ok, true);

  const delta = await host.invokeTool('blackboard_read', { runId: lockRes.runId, sinceSeq: 2 });
  assert.ok(delta.entries.some((e) => e.seq === 3 && e.key === 'metric'));
  assert.equal(delta.entries.some((e) => e.seq <= 2), false, 'sinceSeq=2 must exclude seq <= 2');

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-09 (EF6 + EF10): Blackboard + Supervisor STALLED Intervention
// ---------------------------------------------------------------------------
test('T3-09: Blackboard + Supervisor STALLED intervention posts steering hint and sends message to unblock worker', async (t) => {
  const ws = await mkE2eWorkspace();
  let runPhase = 0;
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
    subagentScript: async ({ role, label, prompt }) => {
      if (role === 'supervisor' || String(label).includes('supervisor')) {
        return {
          output: JSON.stringify({
            decision: 'INTERVENE_STALL',
            diagnosis: 'ZeroDivisionError repeated 3 times',
            interventionMessage: 'Guard denominator against zero before dividing',
          }),
          stopReason: 'completed',
        };
      }
      runPhase += 1;
      const pText = typeof prompt === 'string' ? prompt : JSON.stringify(prompt);
      if (runPhase === 1) {
        return {
          stalled: true,
          idleRounds: 3,
          repeatedError: 'ZeroDivisionError in metrics',
          roundsUsed: 5,
          stopReason: 'stalled',
          output: 'ZeroDivisionError in metrics',
        };
      }
      assert.ok(
        pText.includes('denominator') || pText.includes('ZeroDivisionError') || host.subagentMessages.length > 0,
        'Unblocked worker must receive supervisor steering'
      );
      return {
        stopReason: 'completed',
        roundsUsed: 2,
        output: JSON.stringify({ summary: 'Denominator guard applied', files: [{ path: 'quick.py', content: 'def quick(n):\n    return 0 if n == 0 else 10 / n\n' }] }),
      };
    },
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan: buildPlan('compact'),
    userGoal: '验证主控读取黑板并介入卡死 worker',
  });

  await host.invokeTool('formation_run', { runId: lockRes.runId });
  const diag = await host.invokeTool('supervisor_inspect', { runId: lockRes.runId });
  assert.equal(diag.ok, true);

  const interv = await host.invokeTool('supervisor_intervene', {
    runId: lockRes.runId,
    decision: 'INTERVENE_STALL',
    interventionMessage: 'Guard denominator against zero before dividing',
  });
  assert.equal(interv.ok, true);

  const board = await host.invokeTool('blackboard_read', { runId: lockRes.runId });
  assert.ok(
    board.entries.some((e) => String(e.topic || '').includes('supervisor') || JSON.stringify(e.payload).includes('denominator')),
    'Supervisor intervention must be persisted to Blackboard'
  );

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-10 (EF7 + EF11): teamwork Formation + Foreground Bus (console.log silenced)
// ---------------------------------------------------------------------------
test('T3-10: teamwork formation emits handoffs & tool-workflow/* events to Foreground Bus with console.* silenced', async (t) => {
  const ws = await mkE2eWorkspace();
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  const plan = buildPlan('teamwork', {
    tasks: [
      {
        id: 'scout-brief',
        role: 'research',
        instruction: '摸底工作区并写入 brief.json',
        inputs: [{ from: 'workspace', path: '_work/spec.md' }],
        outputs: [{ path: 'brief.json', format: 'json' }],
      },
      {
        id: 'core-impl',
        role: 'code',
        dependsOn: ['scout-brief'],
        instruction: '生成 core.py',
        inputs: [{ from: 'task', task: 'scout-brief', path: 'brief.json' }],
        outputs: [{ path: 'core.py', format: 'python', mustContain: ['def run'] }],
      },
    ],
  });

  await host.withSilentConsole(async () => {
    const lockRes = await host.invokeTool('formation_plan_lock', {
      plan,
      userGoal: '验证 teamwork 编队在前台显式总线输出而不依赖 console.log',
    });
    assert.equal(lockRes.ok, true);

    const runRes = await host.invokeTool('formation_run', { runId: lockRes.runId });
    assert.equal(runRes.ok, true);

    assert.ok(host.foregroundEvents.length > 0, 'ctx.foreground.emit must receive structured events');
    const workflowTypes = host.workflowEvents.map((e) => e.type);
    assert.ok(workflowTypes.includes('tool-workflow/run-start'), 'Missing tool-workflow/run-start');
    assert.ok(workflowTypes.includes('tool-workflow/agent-start'), 'Missing tool-workflow/agent-start');
    assert.ok(workflowTypes.includes('tool-workflow/agent-end'), 'Missing tool-workflow/agent-end');
    assert.ok(workflowTypes.includes('tool-workflow/run-end'), 'Missing tool-workflow/run-end');

    await host.invokeTool('formation_close', { runId: lockRes.runId });
  });
});

// ---------------------------------------------------------------------------
// T3-11 (EF11 + EF12): Authenticated SSE /formation/api/events + Client VM Topology & Swimlanes
// ---------------------------------------------------------------------------
test('T3-11: Authenticated SSE /formation/api/events drives Client VM Shadow-DOM Formation SVG & Swimlanes', async (t) => {
  const ws = await mkE2eWorkspace();
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
  });
  const client = await createClientVmHarness({ host, initialSessionId: host.session.id });
  t.after(async () => {
    client.dispose();
    await dispose();
    await ws.cleanup();
  });

  await client.mountSlot('conversation.view', host.session.id);

  // Verify /formation/api/events SSE endpoint accepts owner & streams live events during run
  const ssePromise = host.dispatchSse({
    url: `/formation/api/events?sessionId=${encodeURIComponent(host.session.id)}`,
    maxEvents: 3,
    timeoutMs: 800,
  });

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan: buildPlan('full', {
      tasks: [
        {
          id: 'impl',
          role: 'code',
          instruction: '生成 math.py',
          inputs: [{ from: 'workspace', path: '_work/spec.md' }],
          outputs: [{ path: 'math.py', format: 'python', mustContain: ['def add'] }],
        },
        {
          id: 'summary',
          role: 'write',
          dependsOn: ['impl'],
          instruction: '生成 notes.md',
          inputs: [{ from: 'task', task: 'impl', path: 'math.py' }],
          outputs: [{ path: 'notes.md', format: 'text' }],
        },
      ],
    }),
    userGoal: '验证 SSE 事件驱动客户端编队 SVG 与多 agent 泳道',
  });
  await host.invokeTool('formation_run', { runId: lockRes.runId });

  const sseRes = await ssePromise;
  assert.equal(sseRes.status, 200, 'SSE /formation/api/events must return HTTP 200');
  assert.ok(sseRes.events.length >= 1, 'SSE must stream live formation/swimlane events');

  // Re-mount/refresh client view after events and verify Formation SVG & Swimlanes
  await client.mountSlot('conversation.view', host.session.id);
  const svgSummary = client.getSvgSummary();
  assert.ok(svgSummary.topologySvgs.length >= 1, 'Shadow-DOM must render Formation topology <svg>');
  assert.ok(svgSummary.nodes.length >= 2, 'Formation SVG must render task nodes');

  const swimlanes = client.getSwimlanes();
  assert.ok(swimlanes.length >= 1, 'Shadow-DOM must render Multi-Agent Swimlanes');

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-12 (EF2 + EF12): Client VM Settings Override + Live Run Model Routing
// ---------------------------------------------------------------------------
test('T3-12: Client VM Settings Override persists review & supervisor models and routes live run', async (t) => {
  const ws = await mkE2eWorkspace();
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
  });
  const client = await createClientVmHarness({ host, initialSessionId: host.session.id });
  t.after(async () => {
    client.dispose();
    await dispose();
    await ws.cleanup();
  });

  await client.mountSlot('settings.section', host.session.id);
  const controls = client.getSettingsControls();
  assert.ok(
    controls.selects.length + controls.inputs.length > 0,
    'Settings panel must render editable model controls'
  );
  const shadowText = client.getShadowRoot()?.textContent || '';
  assert.ok(
    /supervisor|主控|监控/i.test(shadowText),
    'Settings panel must expose Supervisor/Monitor model configuration'
  );

  // Persist overrides via client fetch path (/formation/api/tool)
  const saveRes = await client.sandbox.fetch('dsh-app://app/formation/api/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'formation_settings_save',
      sessionId: host.session.id,
      arguments: {
        roles: {
          code: { channel: 'dsh-native', model: 'paratera/Qwen3.8-Flash' },
          write: { channel: 'dsh-native', model: 'paratera/Qwen3.8-Flash' },
          research: { channel: 'dsh-native', model: 'paratera/Qwen3.8-Flash' },
          figure: { channel: 'dsh-native', model: 'paratera/Qwen3.8-Flash' },
          review: { channel: 'dsh-native', model: 'openai-codex-cli/gpt-6.2-sol' },
        },
        supervisor: { channel: 'dsh-native', model: 'qwen-token-plan-cn/qwen4-max-preview' },
      },
    }),
  });
  assert.equal(saveRes.status, 200);

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan: buildPlan('compact'),
    userGoal: '验证客户端保存的模型配置在实时运行中生效',
  });
  await host.invokeTool('formation_run', { runId: lockRes.runId });
  await host.invokeTool('formation_review', { runId: lockRes.runId });

  assert.ok(
    host.llmCalls.some((c) => c.provider === 'paratera' && c.model === 'Qwen3.8-Flash'),
    'Stage 2 must route to saved Qwen3.8-Flash'
  );
  assert.ok(
    host.llmCalls.some((c) => c.provider === 'openai-codex-cli' && c.model === 'gpt-6.2-sol'),
    'Stage 3 must route to saved openai-codex-cli/gpt-6.2-sol'
  );

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-13 (EF1 + EF11): HTTP Auth (admit) Fail-Closed + SSE/Tool Isolation
// ---------------------------------------------------------------------------
test('T3-13: HTTP admit() enforces fail-closed isolation across /api/context, /api/tool, and /api/events', async (t) => {
  const ws = await mkE2eWorkspace();
  const { host, dispose } = await setupPlugin(ws);
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  // 1. Guest rejected across all endpoints
  for (const req of [
    { method: 'GET', url: `/formation/api/context?sessionId=${host.session.id}`, actor: 'guest' },
    { method: 'POST', url: '/formation/api/tool', body: { name: 'formation_settings', arguments: {} }, actor: 'guest' },
  ]) {
    const res = await host.dispatchHttp(req);
    assert.equal(res.status, 403);
    assert.equal(res.json?.error?.code, 'EFORBIDDEN');
  }
  const guestSse = await host.dispatchSse({ url: '/formation/api/events', actor: 'guest', timeoutMs: 300 });
  assert.equal(guestSse.status, 403);
  assert.equal(guestSse.events.length, 0);

  // 2. Unauthenticated rejected (401)
  const unauthCtx = await host.dispatchHttp({ method: 'GET', url: '/formation/api/context', actor: 'unauthenticated' });
  assert.equal(unauthCtx.status, 401);
  const unauthSse = await host.dispatchSse({ url: '/formation/api/events', actor: 'unauthenticated', timeoutMs: 300 });
  assert.equal(unauthSse.status, 401);

  // 3. Aborted signal rejected
  const abortedTool = await host.dispatchHttp({
    method: 'POST',
    url: '/formation/api/tool',
    body: { name: 'formation_settings', arguments: {} },
    actor: 'aborted',
  });
  assert.ok([401, 403].includes(abortedTool.status));

  // 4. Admission service unavailable -> 503 fail-closed
  const ws2 = await mkE2eWorkspace();
  const { host: downHost, dispose: disposeDown } = await setupPlugin(ws2, { admissionThrows: true });
  t.after(async () => {
    await disposeDown();
    await ws2.cleanup();
  });
  const downCtx = await downHost.dispatchHttp({ method: 'GET', url: '/formation/api/context' });
  assert.equal(downCtx.status, 503);
  assert.equal(downCtx.json?.error?.code, 'EUNAVAILABLE');
  const downSse = await downHost.dispatchSse({ url: '/formation/api/events', timeoutMs: 300 });
  assert.equal(downSse.status, 503);
});

// ---------------------------------------------------------------------------
// T3-14 (EF4 + EF6 + EF7): DSH-Native Stage 2/3 + teamwork + Blackboard Review Evidence
// ---------------------------------------------------------------------------
test('T3-14: DSH-Native Stage 2/3 + teamwork passes Blackboard evidence into Stage 3 sol review', async (t) => {
  const ws = await mkE2eWorkspace();
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  const plan = buildPlan('teamwork', {
    tasks: [
      {
        id: 'scout-brief',
        role: 'research',
        instruction: '分析 _work/spec.md 并写入 brief.json',
        inputs: [{ from: 'workspace', path: '_work/spec.md' }],
        outputs: [{ path: 'brief.json', format: 'json' }],
      },
      {
        id: 'core-impl',
        role: 'code',
        dependsOn: ['scout-brief'],
        instruction: '实现 core.py',
        inputs: [{ from: 'task', task: 'scout-brief', path: 'brief.json' }],
        outputs: [{ path: 'core.py', format: 'python', mustContain: ['def run'] }],
      },
    ],
  });

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan,
    userGoal: '验证 teamwork 黑板证据透传到 Stage 3 sol 审查',
  });

  await host.invokeTool('blackboard_post', {
    runId: lockRes.runId,
    topic: 'evidence',
    key: 'invariant-check',
    payload: { note: 'BB_EVIDENCE_TOKEN_9420' },
    authorAgent: 'scout-brief',
    authorRole: 'research',
  });

  await host.invokeTool('formation_run', { runId: lockRes.runId });
  const revRes = await host.invokeTool('formation_review', { runId: lockRes.runId });
  assert.equal(revRes.verdict, 'PASS');

  const reviewCall = host.llmCalls.find((c) => /sol/i.test(c.model));
  assert.ok(reviewCall, 'Expected Stage 3 sol LLM call');
  const reviewInputText = extractMessagesText(reviewCall);
  assert.ok(
    reviewInputText.includes('BB_EVIDENCE_TOKEN_9420'),
    'Stage 3 reviewer prompt must include Blackboard evidence'
  );

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-15 (EF8 + EF9 + EF10): Modular [2,3] + Supervisor WORKLOAD_INCOMPLETE + ContextCapsule
// ---------------------------------------------------------------------------
test('T3-15: Modular [2,3] + Supervisor WORKLOAD_INCOMPLETE + ContextCapsule completes Stage 2->3->apply with 0 Stage 1/4 calls', async (t) => {
  const ws = await mkE2eWorkspace();
  let stage2Attempt = 0;
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
    subagentScript: async ({ role, label, prompt }) => {
      if (role === 'supervisor' || String(label).includes('supervisor')) {
        return {
          output: JSON.stringify({ decision: 'EXTEND_AND_RESUME', nextMaxRounds: 20 }),
          stopReason: 'completed',
        };
      }
      stage2Attempt += 1;
      if (stage2Attempt === 1) {
        return {
          workloadIncomplete: true,
          stopReason: 'max-rounds',
          roundsUsed: 12,
          completedSteps: ['analyze-spec'],
          readFiles: ['_work/spec.md'],
          output: 'Hit compact limit during Stage 2',
        };
      }
      return {
        contextRetained: String(prompt).includes('analyze-spec'),
        stopReason: 'completed',
        roundsUsed: 3,
        output: JSON.stringify({ summary: 'Completed module_a', files: [{ path: 'module_a.py', content: 'def compute(x):\n    return x * 2\n' }] }),
      };
    },
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  const plan = buildPlan('stage2-3-loop', { tier: 'compact' });
  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan,
    userGoal: 'Stage 2+3 断点扩展并审查合入',
    allowedApplyTargets: ['src/module_a.py'],
  });
  assert.deepEqual(lockRes.enabledStages, [2, 3]);

  const runRes = await host.invokeTool('formation_run', { runId: lockRes.runId });
  assert.equal(runRes.ok, true);

  const revRes = await host.invokeTool('formation_review', { runId: lockRes.runId });
  assert.equal(revRes.verdict, 'PASS');

  const applyRes = await host.invokeTool('formation_apply', {
    runId: lockRes.runId,
    dryRun: false,
    confirmApply: true,
    mappings: [{ taskId: 'module-a', outputPath: 'module_a.py', targetPath: 'src/module_a.py' }],
  });
  assert.equal(applyRes.ok, true);
  const written = await fs.readFile(path.join(ws.root, 'src', 'module_a.py'), 'utf8');
  assert.ok(written.includes('def compute'));

  assert.equal(host.llmCalls.some((c) => /opus|astra|gemini/i.test(c.model)), false);
  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-16 (EF1 + EF3 + EF13): Cordis Lifecycle + Locked Subagents + ctx.skills
// ---------------------------------------------------------------------------
test('T3-16: Cordis lifecycle + locked subagents (scout, local-verifier, reporter) + ctx.skills + Planner Lock', async (t) => {
  const ws = await mkE2eWorkspace();
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  // 1. Verify bundled 6 skills registered cleanly via ctx.skills
  assert.ok(host.skillProviders.length >= 1, 'Skills provider must register');
  const listed = await host.skillProviders[0].list();
  const candidates = Array.isArray(listed) ? listed : listed?.candidates || [];
  const skillNames = candidates.map((s) => s.name || s.id);
  for (const expected of [
    'formation-pipeline',
    'multi-agent-division',
    'speak-human',
    'cn-academic-docx',
    'sci-plot',
    'visio-figure',
  ]) {
    assert.ok(skillNames.includes(expected), `Missing bundled skill "${expected}"`);
  }
  const skillDoc = await host.skillProviders[0].get(candidates[0]);
  assert.ok(skillDoc?.content && !skillDoc.content.includes('.gemini/config/plugins'));

  // 2. Lock plan with Opus planner -> invoke scout & local-verifier with explicit non-planner models
  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan: buildPlan('compact'),
    userGoal: '验证锁定子代理工具权、显式模型绑定与技能',
    allowedReportOutputs: ['docs/out.md'],
  });

  const scoutRes = await host.invokeTool('formation_scout', {
    task: '摸底 _work/spec.md',
    briefPath: '_work/scout_brief_t316.md',
    provider: 'paratera',
    model: 'DeepSeek-V4.1-Flash-1017',
  });
  assert.equal(scoutRes.ok, true);

  const verifierRes = await host.invokeTool('formation_local_verifier', {
    task: '核对 _work/spec.md',
    files: ['_work/spec.md'],
    provider: 'paratera',
    model: 'DeepSeek-V4.1-Flash-1017',
  });
  assert.equal(verifierRes.ok, true);

  // Every spawn must have explicit provider + model (never inheritedParentModel: true)
  assert.equal(host.subagentSpawns.length, 2);
  for (const sp of host.subagentSpawns) {
    assert.equal(sp.inheritedParentModel, false, `Subagent ${sp.label} must not inherit parent model`);
  }

  // Attempt to escalate scout to locked Opus planner must fail with EPLANNERLOCKED
  await assert.rejects(
    () =>
      host.invokeTool('formation_scout', {
        task: '尝试越权调用 Opus',
        provider: 'agy-link',
        model: 'claude-opus-5-5',
      }),
    (err) => err?.code === 'EPLANNERLOCKED' || /EPLANNERLOCKED/.test(String(err?.message))
  );

  // formation_reporter blocked before Stage 3 PASS in full [1,2,3,4] run
  await assert.rejects(
    () => host.invokeTool('formation_reporter', { runId: lockRes.runId, task: '未审先写报告' }),
    /REVIEW_PASSED|独立审查/
  );

  await host.invokeTool('formation_run', { runId: lockRes.runId });
  await host.invokeTool('formation_review', { runId: lockRes.runId });
  const repRes = await host.invokeTool('formation_reporter', {
    runId: lockRes.runId,
    task: '撰写 docs/out.md',
    provider: 'agy-link',
    model: 'gemini-4-neon',
  });
  assert.equal(repRes.ok, true);

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-17 (EF5 + EF10 + EF11): Tier Exhaustion -> Supervisor ESCALATE -> Foreground Notification
// ---------------------------------------------------------------------------
test('T3-17: Tier hardRoundCeiling exhaustion triggers Supervisor ESCALATE and emits foreground/SSE alert', async (t) => {
  const ws = await mkE2eWorkspace();
  const { host, dispose } = await setupPlugin(ws, {
    llmScript: makeStandardLlmResponder(),
    subagentScript: async ({ role, label }) => {
      if (role === 'supervisor' || String(label).includes('supervisor')) {
        return {
          output: JSON.stringify({
            decision: 'EXTEND_AND_RESUME',
            diagnosis: 'Needs more rounds',
            nextMaxRounds: 25,
          }),
          stopReason: 'completed',
        };
      }
      return {
        workloadIncomplete: true,
        stopReason: 'max-rounds',
        roundsUsed: 12,
        output: 'Still incomplete at round cap',
      };
    },
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan: buildPlan('compact'),
    userGoal: '验证超过 supervisorMaxExtensions / hardRoundCeiling 后升级 ESCALATE',
  });

  const ssePromise = host.dispatchSse({
    url: '/formation/api/events',
    until: (events) => events.some((e) => String(e.rawData || '').includes('ESCALATE')),
    timeoutMs: 600,
  });

  const runRes = await host.invokeTool('formation_run', { runId: lockRes.runId });
  assert.notEqual(runRes.stage, 'EXECUTED', 'Exhausted run must not falsely report EXECUTED');

  // Inspect / intervene should yield ESCALATE once extension budget is exhausted
  const finalStatus = await host.invokeTool('formation_status', { runId: lockRes.runId });
  assert.ok(
    ['PAUSED', 'ESCALATED', 'FAILED'].includes(String(finalStatus.stage || '').toUpperCase()),
    `Expected clean stop stage on exhaustion, got ${finalStatus.stage}`
  );

  const supAlert = host.foregroundEvents.find(
    (e) => e.type === 'supervisor-action' && /ESCALATE/i.test(JSON.stringify(e))
  );
  assert.ok(supAlert, 'Foreground bus must receive supervisor-action ESCALATE event');

  const sseRes = await ssePromise;
  assert.equal(sseRes.status, 200);
  assert.ok(
    sseRes.events.some((e) => String(e.rawData || '').includes('ESCALATE')),
    'SSE /formation/api/events must deliver ESCALATE supervisor-action'
  );

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T3-18 (EF2 + EF8 + EF13): Embedded createFormationService + MCP Stdio Parity with Cordis Host
// ---------------------------------------------------------------------------
test('T3-18: Embedded Cordis host and standalone MCP stdio server maintain parity for [4] modular run & settings', async (t) => {
  const wsCordis = await mkE2eWorkspace();
  const wsMcp = await mkE2eWorkspace();
  const mcpDataDir = path.join(wsMcp.root, '_mcp_data');
  await fs.mkdir(mcpDataDir, { recursive: true });

  const { host, dispose } = await setupPlugin(wsCordis, {
    llmScript: makeStandardLlmResponder(),
  });
  const mcp = createMcpStdioClient({
    cwd: wsMcp.root,
    dataDir: mcpDataDir,
    timeoutMs: 8000,
  });
  t.after(async () => {
    await mcp.close();
    await dispose();
    await wsCordis.cleanup();
    await wsMcp.cleanup();
  });

  await mcp.initialize();
  const toolList = await mcp.listTools();
  const mcpToolNames = new Set((toolList.tools || []).map((x) => x.name));
  for (const requiredTool of [
    'formation_plan_lock',
    'formation_run',
    'formation_status',
    'formation_close',
    'formation_settings_save',
    'blackboard_post',
    'blackboard_read',
    'supervisor_inspect',
  ]) {
    assert.ok(mcpToolNames.has(requiredTool), `MCP stdio missing tool "${requiredTool}"`);
  }

  // Apply identical settings override on both surfaces
  const settingsOverride = {
    hostRoles: {
      plan: { channel: 'dsh-native', model: 'Astra' },
      report: { channel: 'dsh-native', model: 'agy-link/gemini-4-carbon' },
    },
    supervisor: { channel: 'dsh-native', model: 'Qwen Max' },
  };
  const cordisSave = await saveSettingsViaHttp(host, settingsOverride);
  const mcpSave = await mcp.callTool('formation_settings_save', settingsOverride);
  assert.equal(mcpSave.isError, false);
  assert.equal(cordisSave.hostRoles?.report?.model, mcpSave.data?.hostRoles?.report?.model);
  assert.equal(cordisSave.supervisor?.model, mcpSave.data?.supervisor?.model);

  // Lock identical [4] modular plan on both Cordis host and MCP stdio
  const plan = buildPlan('stage4-only');
  const cordisLock = await host.invokeTool('formation_plan_lock', {
    plan,
    userGoal: '对等验证 [4] 模块化锁定',
    allowedReportOutputs: ['docs/out.md'],
  });
  const mcpLock = await mcp.callTool('formation_plan_lock', {
    workspaceRoot: wsMcp.root,
    plan,
    userGoal: '对等验证 [4] 模块化锁定',
    allowedReportOutputs: ['docs/out.md'],
  });
  assert.equal(mcpLock.isError, false, `MCP plan_lock failed: ${JSON.stringify(mcpLock.data)}`);
  assert.equal(cordisLock.planHash, mcpLock.data?.planHash, 'Cordis and MCP stdio must compute identical planHash');
  assert.deepEqual(cordisLock.enabledStages, [4]);
  assert.deepEqual(mcpLock.data?.enabledStages, [4]);

  // Also verify createFormationService parity directly
  const svc = createFormationService({ embedded: true });
  const svcStatus = await svc.getStatus({ workspaceRoot: wsCordis.root, runId: cordisLock.runId });
  assert.equal(svcStatus.runId, cordisLock.runId);

  await host.invokeTool('formation_close', { runId: cordisLock.runId });
  await mcp.callTool('formation_close', { workspaceRoot: wsMcp.root, runId: mcpLock.data.runId });
});
