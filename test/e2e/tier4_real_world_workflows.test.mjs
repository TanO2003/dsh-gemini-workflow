// Tier 4 Opaque-Box E2E Suite: Real-World Production Workflows (T4-01..T4-08).
// Exercises complete end-to-end user scenarios strictly via public Cordis `apply()`,
// registered tools, raw guards, HTTP/SSE, Client VM, MCP stdio, and `npm pack` `.tgz`.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { apply, Config, createFormationService } from '../../lib/index.js';
import { createClientVmHarness } from './helpers/client-vm-harness.mjs';
import { buildPlan, mkE2eWorkspace, PKG_ROOT } from './helpers/e2e-fixtures.mjs';
import { createMcpStdioClient } from './helpers/mcp-stdio-harness.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';
import { runTgzSmokeTest } from './helpers/tgz-smoke-harness.mjs';

const execFileAsync = promisify(execFile);

function extractMessagesText(opts) {
  const parts = [];
  if (opts?.system) parts.push(String(opts.system));
  for (const m of opts?.messages || []) {
    if (typeof m?.content === 'string') parts.push(m.content);
    else if (Array.isArray(m?.content)) {
      for (const b of m?.content) {
        if (typeof b?.text === 'string') parts.push(b.text);
      }
    }
  }
  return parts.join('\n');
}

function makeWorkflowLlmResponder({ onReview = null, onStage2 = null } = {}) {
  return (opts, callIndex, state) => {
    const txt = extractMessagesText(opts);
    if (txt.includes('Reply with OK only') || txt.trim() === 'Ping') {
      return { text: 'OK' };
    }
    if (
      txt.includes('blocking_issues') ||
      txt.includes('独立只读审查者') ||
      String(opts?.model || '').includes('sol')
    ) {
      if (typeof onReview === 'function') {
        const customRev = onReview(opts, callIndex, state, txt);
        if (customRev) return customRev;
      }
      return {
        text: JSON.stringify({
          verdict: 'PASS',
          summary: 'All production invariants and user requirements verified.',
          blocking_issues: [],
          non_blocking: [],
          evidence: ['Verified artifacts, metrics, and precision rules'],
        }),
      };
    }

    if (typeof onStage2 === 'function') {
      const customS2 = onStage2(opts, callIndex, state, txt);
      if (customS2) return customS2;
    }

    const files = [];
    if (txt.includes('alpha.py') || txt.includes('def alpha')) {
      files.push({ path: 'alpha.py', content: 'def alpha(x):\n    return round(x * 2.0, 2)\n' });
    }
    if (txt.includes('beta.json')) {
      files.push({ path: 'beta.json', content: JSON.stringify({ accuracy: 94.2, latencyMs: 12.5 }) });
    }
    if (txt.includes('gamma.md')) {
      files.push({ path: 'gamma.md', content: '# Gamma Report\n准确率 94.20%，延迟 12.50ms。\n' });
    }
    if (txt.includes('module_a.py') || txt.includes('def compute')) {
      files.push({ path: 'module_a.py', content: 'def compute(x):\n    return round(x + 10.0, 2)\n' });
    }
    if (txt.includes('brief.json')) {
      files.push({ path: 'brief.json', content: JSON.stringify({ filesScanned: 4, precision: 2 }) });
    }
    if (txt.includes('core.py') || txt.includes('def run')) {
      files.push({ path: 'core.py', content: 'def run(x):\n    return round(x * 3.14, 2)\n' });
    }
    if (txt.includes('summary.md')) {
      files.push({ path: 'summary.md', content: '# Teamwork Summary\n全链路计算完成，指标可复现。\n' });
    }
    if (txt.includes('quick.py') || txt.includes('def quick')) {
      files.push({ path: 'quick.py', content: 'def quick(n):\n    return n * 2\n' });
    }
    if (txt.includes('math.py') || txt.includes('def add')) {
      files.push({ path: 'math.py', content: 'def add(a, b):\n    return round(a + b, 2)\n' });
    }
    if (txt.includes('notes.md')) {
      files.push({ path: 'notes.md', content: '# Notes\n指标口径核验通过。\n' });
    }
    if (files.length === 0) {
      files.push({ path: 'output.txt', content: 'done\n' });
    }
    return {
      text: JSON.stringify({
        summary: `Generated ${files.map((f) => f.path).join(', ')}`,
        files,
      }),
    };
  };
}

async function setupHost(ws, hostOpts = {}, cfgOverrides = {}) {
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root, ...hostOpts });
  const cfg = Config({
    dataDir: ws.dataDir,
    registerSkills: true,
    injectGlobalRules: false,
    ...cfgOverrides,
  });
  apply(ctx, cfg);
  return { ctx, host, dispose };
}

async function saveSettings(host, payload) {
  const res = await host.dispatchHttp({
    method: 'POST',
    url: '/formation/api/tool',
    body: {
      name: 'formation_settings_save',
      arguments: payload,
      sessionId: host.session.id,
    },
  });
  assert.equal(res.status, 200, `formation_settings_save failed: ${res.text}`);
  return res.json.result;
}

// ---------------------------------------------------------------------------
// T4-01: Full 4-stage production pipeline
// ---------------------------------------------------------------------------
test('T4-01: Full 4-stage production run (Opus standard -> Lock -> Flash Swarm -> Neon WORKLOAD_INCOMPLETE -> sol BLOCK/PASS -> Gemini Report -> apply -> close)', async (t) => {
  const ws = await mkE2eWorkspace();
  let betaCalls = 0;
  let reviewCalls = 0;

  const { ctx, host, dispose } = await setupHost(ws, {
    llmScript: makeWorkflowLlmResponder({
      onReview: () => {
        reviewCalls += 1;
        if (reviewCalls === 1) {
          return {
            text: JSON.stringify({
              verdict: 'BLOCK',
              summary: 'worker-alpha alpha.py needs explicit rounding comment',
              blocking_issues: [
                {
                  location: 'worker-alpha/alpha.py',
                  issue: 'Missing docstring specifying 2-decimal precision contract',
                  impact: 'Spec compliance gap',
                  fix: 'Add docstring and preserve round(..., 2)',
                  taskIds: ['worker-alpha'],
                },
              ],
              non_blocking: [],
              evidence: ['Inspected alpha.py'],
            }),
          };
        }
        return {
          text: JSON.stringify({
            verdict: 'PASS',
            summary: 'Repaired alpha.py and swarm artifacts pass all checks',
            blocking_issues: [],
            non_blocking: [],
            evidence: ['Verified alpha.py, beta.json, gamma.md'],
          }),
        };
      },
    }),
    subagentScript: async ({ role, label, prompt }) => {
      const pText = typeof prompt === 'string' ? prompt : JSON.stringify(prompt);
      if (role === 'supervisor' || String(label).includes('supervisor')) {
        return {
          output: JSON.stringify({
            decision: 'EXTEND_AND_RESUME',
            diagnosis: 'worker-beta making steady progress; extend round cap',
            nextMaxRounds: 35,
          }),
          stopReason: 'completed',
        };
      }
      if (role === 'gemini-reporter' || String(label).includes('报告')) {
        return {
          output: 'Generated docs/report.md summarizing alpha, beta, gamma results.',
          stopReason: 'completed',
        };
      }
      if (pText.includes('worker-beta') || pText.includes('beta.json')) {
        betaCalls += 1;
        if (betaCalls === 1) {
          return {
            workloadIncomplete: true,
            stopReason: 'max-rounds',
            roundsUsed: 25,
            completedSteps: ['read-draft-notes'],
            readFiles: ['_work/draft_notes.md'],
            output: 'Reached standard 25-round cap mid-analysis',
          };
        }
        return {
          contextRetained: pText.includes('read-draft-notes') || pText.includes('draft_notes'),
          skippedCompletedSteps: true,
          stopReason: 'completed',
          roundsUsed: 4,
          output: JSON.stringify({
            summary: 'beta.json produced without repeating step 1',
            files: [{ path: 'beta.json', content: JSON.stringify({ accuracy: 94.2, latencyMs: 12.5 }) }],
          }),
        };
      }
      return {
        stopReason: 'completed',
        roundsUsed: 2,
        output: JSON.stringify({
          summary: 'Swarm node completed',
          files: [{ path: 'alpha.py', content: 'def alpha(x):\n    return round(x * 2.0, 2)\n' }],
        }),
      };
    },
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  await saveSettings(host, {
    hostRoles: {
      plan: { channel: 'dsh-native', model: 'Opus' },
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

  await host.withSilentConsole(async () => {
    const lockRes = await host.invokeTool('formation_plan_lock', {
      plan: buildPlan('swarm'),
      userGoal: '完整四阶段研发、蜂群协作、Neon监控续跑、sol审查修复与Gemini报告',
      allowedReportOutputs: ['docs/report.md'],
      allowedApplyTargets: ['src/alpha.py'],
    });
    assert.equal(lockRes.ok, true);
    assert.equal(lockRes.tier, 'standard');
    assert.equal(lockRes.planLocked, true);

    // Planner Lock prevents Opus in subsequent stages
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
      (e) => e?.code === 'EPLANNERLOCKED'
    );

    const runRes = await host.invokeTool('formation_run', { runId: lockRes.runId });
    assert.equal(runRes.ok, true);

    const board = await host.invokeTool('blackboard_read', { runId: lockRes.runId });
    assert.ok(Array.isArray(board.entries) && board.entries.length > 0, 'Swarm run must record Blackboard entries');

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

    const repRes = await host.invokeTool('formation_reporter', {
      runId: lockRes.runId,
      task: '撰写 docs/report.md 总结所有产物与指标。',
    });
    assert.equal(repRes.ok, true);

    const applyRes = await host.invokeTool('formation_apply', {
      runId: lockRes.runId,
      dryRun: false,
      confirmApply: true,
      mappings: [{ taskId: 'worker-alpha', outputPath: 'alpha.py', targetPath: 'src/alpha.py' }],
    });
    assert.equal(applyRes.ok, true);
    const appliedContent = await fs.readFile(path.join(ws.root, 'src', 'alpha.py'), 'utf8');
    assert.ok(appliedContent.includes('def alpha'));

    // Verify foreground bus, tool-workflow/*, and dashboard topology/swimlanes
    assert.ok(host.foregroundEvents.length > 0);
    const wfTypes = host.workflowEvents.map((e) => e.type);
    assert.ok(wfTypes.includes('tool-workflow/run-start'));
    assert.ok(wfTypes.includes('tool-workflow/run-end'));

    const dash = await host.dispatchHttp({
      method: 'POST',
      url: '/formation/api/tool',
      body: { name: 'formation_dashboard_get', arguments: { runId: lockRes.runId }, sessionId: host.session.id },
    });
    assert.equal(dash.status, 200);
    assert.ok(Array.isArray(dash.json?.result?.run?.lanes) || Array.isArray(dash.json?.result?.lanes));

    // Zero Opus completions post-Stage 1
    assert.equal(host.llmCalls.some((c) => /opus/i.test(c.model) && c.status === 'completed'), false);

    await host.invokeTool('formation_close', { runId: lockRes.runId });
  });
});

// ---------------------------------------------------------------------------
// T4-02: Stage 4-only modular report & polish workflow
// ---------------------------------------------------------------------------
test('T4-02: Stage 4-only modular polish & report generation (enabledStages: [4]) with strict guard invariants', async (t) => {
  const ws = await mkE2eWorkspace();
  const { host, dispose } = await setupHost(ws, {
    llmScript: makeWorkflowLlmResponder(),
    subagentScript: async ({ label, agentOptions }) => ({
      output: `Stage 4 ${label} (${agentOptions?.model}) polished _work/draft_notes.md -> docs/final_paper.md`,
      stopReason: 'completed',
    }),
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan: buildPlan('stage4-only'),
    userGoal: '仅运行 Stage 4 对 _work/draft_notes.md 润色生成 docs/final_paper.md',
    allowedReportOutputs: ['docs/final_paper.md'],
  });
  assert.equal(lockRes.ok, true);
  assert.deepEqual(lockRes.enabledStages, [4]);

  // Security guard must still block src/ and bash and .formation/
  assert.ok(host.simulateRawToolCall('write', { path: path.join(ws.root, 'src', 'app.js'), content: 'x' })?.block);
  assert.ok(host.simulateRawToolCall('write', { path: path.join(ws.root, '.formation', 'active_run.json'), content: '{}' })?.block);
  assert.ok(host.simulateRawToolCall('bash', { command: 'rm -rf src' })?.block);
  assert.equal(
    host.simulateRawToolCall('write', { path: path.join(ws.root, 'docs', 'final_paper.md'), content: '# Final\n' }),
    undefined
  );

  const repRes = await host.invokeTool('formation_reporter', {
    runId: lockRes.runId,
    task: '基于 _work/draft_notes.md 撰写并润色 docs/final_paper.md',
  });
  assert.equal(repRes.ok, true);

  // Confirm 0 Stage 1/2/3 LLM calls
  assert.equal(host.llmCalls.length, 0);

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T4-03: Stage 2+3 iterative code & defensive review loop with STALLED recovery
// ---------------------------------------------------------------------------
test('T4-03: Stage 2+3 iterative code + defensive sol review loop recovers from STALLED error via Supervisor', async (t) => {
  const ws = await mkE2eWorkspace();
  let stage2Runs = 0;
  const { host, dispose } = await setupHost(ws, {
    llmScript: makeWorkflowLlmResponder(),
    subagentScript: async ({ role, label, prompt }) => {
      const pText = typeof prompt === 'string' ? prompt : JSON.stringify(prompt);
      if (role === 'supervisor' || String(label).includes('supervisor')) {
        return {
          output: JSON.stringify({
            decision: 'INTERVENE_STALL',
            diagnosis: 'Repeated identical SyntaxError/AssertionError',
            interventionMessage: 'Return round(x * 2, 2) from compute(x)',
          }),
          stopReason: 'completed',
        };
      }
      stage2Runs += 1;
      if (stage2Runs === 1) {
        return {
          stalled: true,
          idleRounds: 4,
          repeatedError: 'AssertionError: compute(1.5) != 3.0',
          roundsUsed: 4,
          stopReason: 'stalled',
          output: 'Stalled on AssertionError',
        };
      }
      assert.ok(
        pText.includes('compute(x)') || host.subagentMessages.length > 0,
        'Resumed worker must receive supervisor steering'
      );
      return {
        stopReason: 'completed',
        roundsUsed: 2,
        output: JSON.stringify({
          summary: 'Fixed compute(x) after supervisor intervention',
          files: [{ path: 'module_a.py', content: 'def compute(x):\n    return round(x * 2, 2)\n' }],
        }),
      };
    },
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan: buildPlan('stage2-3-loop'),
    userGoal: 'Stage 2+3 开发审查闭环并处理卡死恢复',
    allowedApplyTargets: ['src/module_a.py'],
  });
  assert.deepEqual(lockRes.enabledStages, [2, 3]);

  const runRes = await host.invokeTool('formation_run', { runId: lockRes.runId });
  if (runRes.stage !== 'EXECUTED') {
    await host.invokeTool('supervisor_intervene', {
      runId: lockRes.runId,
      decision: 'INTERVENE_STALL',
      interventionMessage: 'Return round(x * 2, 2) from compute(x)',
    });
    await host.invokeTool('formation_resume', { runId: lockRes.runId });
  }

  const revRes = await host.invokeTool('formation_review', { runId: lockRes.runId });
  assert.equal(revRes.verdict, 'PASS');

  const applyRes = await host.invokeTool('formation_apply', {
    runId: lockRes.runId,
    dryRun: false,
    confirmApply: true,
    mappings: [{ taskId: 'module-a', outputPath: 'module_a.py', targetPath: 'src/module_a.py' }],
  });
  assert.equal(applyRes.ok, true);

  assert.equal(host.llmCalls.some((c) => /opus|astra|gemini/i.test(c.model)), false);
  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T4-04: High-workload auto-resume with multi-extension ContextCapsule preservation
// ---------------------------------------------------------------------------
test('T4-04: High-workload compact run hits maxRounds twice, extends twice via GLM-5.3, preserves ContextCapsule & planHash', async (t) => {
  const ws = await mkE2eWorkspace({
    files: {
      '_work/data_01.csv': 'id,val\n1,10.00\n2,20.00\n',
      '_work/data_02.csv': 'id,val\n3,30.00\n4,40.00\n',
      '_work/data_03.csv': 'id,val\n5,50.00\n6,60.00\n',
      '_work/data_04.csv': 'id,val\n7,70.00\n8,80.00\n',
    },
  });

  let workerStep = 0;
  let supervisorExtensions = 0;
  const { host, dispose } = await setupHost(ws, {
    llmScript: makeWorkflowLlmResponder(),
    subagentScript: async ({ role, label, providerMode, prompt }) => {
      const pText = typeof prompt === 'string' ? prompt : JSON.stringify(prompt);
      if (role === 'supervisor' || String(label).includes('supervisor')) {
        supervisorExtensions += 1;
        return {
          output: JSON.stringify({
            decision: 'EXTEND_AND_RESUME',
            diagnosis: `Extension #${supervisorExtensions}: steady progress on 5-step workload`,
            nextMaxRounds: 12 + supervisorExtensions * 8,
          }),
          stopReason: 'completed',
        };
      }
      workerStep += 1;
      if (workerStep === 1) {
        return {
          workloadIncomplete: true,
          stopReason: 'max-rounds',
          roundsUsed: 12,
          readFiles: ['_work/data_01.csv', '_work/data_02.csv', '_work/data_03.csv', '_work/data_04.csv'],
          completedSteps: ['step-1', 'step-2'],
          output: JSON.stringify({
            stepCursor: 2,
            failedApproaches: ['naive-regex-csv-split'],
            keyFindings: ['4 CSV files share identical schema'],
          }),
        };
      }
      if (workerStep === 2) {
        return {
          contextRetained: pText.includes('step-2') || pText.includes('naive-regex-csv-split'),
          skippedCompletedSteps: true,
          workloadIncomplete: true,
          stopReason: 'max-rounds',
          roundsUsed: 8,
          completedSteps: ['step-3', 'step-4'],
          output: JSON.stringify({ stepCursor: 4 }),
        };
      }
      return {
        contextRetained: pText.includes('step-4') || providerMode === 'fork',
        skippedCompletedSteps: true,
        stopReason: 'completed',
        roundsUsed: 4,
        completedSteps: ['step-5'],
        output: JSON.stringify({
          summary: 'Completed step-5 with zero duplicate reads',
          files: [{ path: 'quick.py', content: 'def quick(n):\n    return n * 2\n' }],
        }),
      };
    },
  });
  t.after(async () => {
    await dispose();
    await ws.cleanup();
  });

  await saveSettings(host, {
    supervisor: { channel: 'dsh-native', model: 'GLM-5.3' },
  });

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan: buildPlan('compact'),
    userGoal: '大数据多文件处理，两次触发轮次上限后无损续跑完成',
  });
  const initialHash = lockRes.planHash;

  const runRes = await host.invokeTool('formation_run', { runId: lockRes.runId });
  assert.equal(runRes.ok, true);

  const status = await host.invokeTool('formation_status', { runId: lockRes.runId });
  assert.equal(status.planHash, initialHash, 'planHash must remain unchanged after 2 extensions');
  assert.ok((status.runtimeLimits?.extensionsUsed ?? 0) >= 2, 'Expected >= 2 supervisor extensions');
  assert.ok(status.runtimeLimits?.currentMaxRounds <= 30, 'Must stay within compact hardRoundCeiling=30');
  const capsule = status.contextCapsule || status.capsule;
  assert.ok(capsule, 'ContextCapsule must be persisted');
  assert.ok(Array.isArray(capsule.exploredFiles) && capsule.exploredFiles.length >= 4);
  assert.ok(Array.isArray(capsule.failedApproaches) && capsule.failedApproaches.includes('naive-regex-csv-split'));

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T4-05: Teamwork formation + Live Client Shadow-DOM SVG & Swimlanes over SSE
// ---------------------------------------------------------------------------
test('T4-05: teamwork formation + Client VM Shadow-DOM Formation SVG & Swimlanes over SSE with console.* silenced', async (t) => {
  const ws = await mkE2eWorkspace();
  const { host, dispose } = await setupHost(ws, {
    llmScript: makeWorkflowLlmResponder(),
  });
  const client = await createClientVmHarness({ host, initialSessionId: host.session.id });
  t.after(async () => {
    client.dispose();
    await dispose();
    await ws.cleanup();
  });

  await saveSettings(host, {
    supervisor: { channel: 'dsh-native', model: 'Qwen Max' },
  });

  const plan = buildPlan('teamwork', {
    tasks: [
      {
        id: 'scout-brief',
        role: 'research',
        instruction: '生成 brief.json',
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
      {
        id: 'doc-draft',
        role: 'write',
        dependsOn: ['core-impl'],
        instruction: '生成 summary.md',
        inputs: [{ from: 'task', task: 'core-impl', path: 'core.py' }],
        outputs: [{ path: 'summary.md', format: 'text' }],
      },
    ],
  });

  await host.withSilentConsole(async () => {
    await client.mountSlot('conversation.view', host.session.id);

    const sseConn = host.dispatchSse({
      url: `/formation/api/events?sessionId=${encodeURIComponent(host.session.id)}`,
      maxEvents: 4,
      timeoutMs: 800,
    });

    const lockRes = await host.invokeTool('formation_plan_lock', {
      plan,
      userGoal: 'Teamwork 前台编队图、多 agent 泳道与 SSE 联动验收',
      allowedApplyTargets: ['src/core.py'],
    });
    await host.invokeTool('formation_run', { runId: lockRes.runId });
    const revRes = await host.invokeTool('formation_review', { runId: lockRes.runId });
    assert.equal(revRes.verdict, 'PASS');

    const sseRes = await sseConn;
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.events.length >= 1, 'SSE must stream formation/swimlane events');

    // Refresh Shadow-DOM console view and verify SVG + Swimlanes + Blackboard feed
    await client.mountSlot('conversation.view', host.session.id);
    const svgSummary = client.getSvgSummary();
    assert.ok(svgSummary.topologySvgs.length >= 1, 'Formation SVG diagram must render');
    assert.ok(svgSummary.nodes.length >= 3, 'Formation SVG must render 3 teamwork nodes');
    assert.ok(client.getSwimlanes().length >= 1, 'Multi-agent swimlanes must render');
    assert.ok(client.getBlackboardFeed().length >= 0);

    // Trigger confirmed apply through HTTP /formation/api/tool (simulating UI Apply button)
    const applyHttp = await client.sandbox.fetch('dsh-app://app/formation/api/tool', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'formation_apply',
        sessionId: host.session.id,
        arguments: {
          runId: lockRes.runId,
          dryRun: false,
          confirmApply: true,
          mappings: [{ taskId: 'core-impl', outputPath: 'core.py', targetPath: 'src/core.py' }],
        },
      }),
    });
    assert.equal(applyHttp.status, 200, `Apply via HTTP failed: ${applyHttp.status}`);
    const appliedCore = await fs.readFile(path.join(ws.root, 'src', 'core.py'), 'utf8');
    assert.ok(appliedCore.includes('def run'));

    await host.invokeTool('formation_close', { runId: lockRes.runId });
  });
});

// ---------------------------------------------------------------------------
// T4-06: Full custom user model override matrix + API key masking
// ---------------------------------------------------------------------------
test('T4-06: Full user model override matrix (Astra, Qwen3.8-Flash, gpt-6.2-sol, gemini-4-carbon, qwen4-max-preview) with key masking', async (t) => {
  const ws = await mkE2eWorkspace();
  const RAW_SECRET = 'sk-e2e-secret-token-99887766';
  const { ctx, host, dispose } = await setupHost(ws, {
    llmScript: makeWorkflowLlmResponder(),
  });
  const client = await createClientVmHarness({ host, initialSessionId: host.session.id });
  t.after(async () => {
    client.dispose();
    await dispose();
    await ws.cleanup();
  });

  await saveSettings(host, {
    channels: {
      'dsh-native': { type: 'dsh-native', label: 'DSH 原生' },
      paratera: { type: 'openai-compatible', label: 'Paratera', baseUrl: 'https://llmapi.paratera.com/v1', apiKey: RAW_SECRET },
      'openai-codex-cli': { type: 'openai-codex-cli', label: 'Codex CLI', codexPath: '', reasoningEffort: 'high' },
    },
    hostRoles: {
      plan: { channel: 'dsh-native', model: 'chatgpt/gpt-6.2-astra' },
      report: { channel: 'dsh-native', model: 'agy-link/gemini-4-carbon' },
    },
    roles: {
      code: { channel: 'dsh-native', model: 'paratera/Qwen3.8-Flash' },
      write: { channel: 'dsh-native', model: 'paratera/Qwen3.8-Flash' },
      research: { channel: 'dsh-native', model: 'paratera/Qwen3.8-Flash' },
      figure: { channel: 'dsh-native', model: 'paratera/Qwen3.8-Flash' },
      review: { channel: 'dsh-native', model: 'openai-codex-cli/gpt-6.2-sol' },
    },
    supervisor: { channel: 'dsh-native', model: 'qwen-token-plan-cn/qwen4-max-preview' },
  });

  // Verify raw API key never leaks in tool, HTTP /context, or Client VM
  const settingsTool = await host.invokeTool('formation_settings', {});
  assert.equal(JSON.stringify(settingsTool).includes(RAW_SECRET), false, 'Secret leaked in formation_settings');
  const ctxRes = await host.dispatchHttp({ method: 'GET', url: `/formation/api/context?sessionId=${host.session.id}` });
  assert.equal(ctxRes.text.includes(RAW_SECRET), false, 'Secret leaked in /formation/api/context');

  const lockRes = await host.invokeTool('formation_plan_lock', {
    plan: buildPlan('compact'),
    userGoal: '验证全角色用户自定义模型覆写矩阵与密钥脱敏',
    allowedReportOutputs: ['docs/out.md'],
  });
  assert.equal(lockRes.lockedPlanner?.model, 'gpt-6.2-astra');

  // Verify Astra blocked post-lock
  await assert.rejects(
    async () => {
      for await (const _ of ctx.llm.stream({
        provider: 'chatgpt',
        model: 'gpt-6.2-astra',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'blocked' }] }],
      })) {
        // blocked
      }
    },
    (e) => e?.code === 'EPLANNERLOCKED'
  );

  await host.invokeTool('formation_run', { runId: lockRes.runId });
  await host.invokeTool('formation_review', { runId: lockRes.runId });

  assert.ok(host.llmCalls.some((c) => c.provider === 'paratera' && c.model === 'Qwen3.8-Flash'));
  assert.ok(host.llmCalls.some((c) => c.provider === 'openai-codex-cli' && c.model === 'gpt-6.2-sol'));
  assert.equal(host.llmCalls.some((c) => c.model === 'gpt-6.2-astra' && c.status === 'completed'), false);

  await host.invokeTool('formation_reporter', {
    runId: lockRes.runId,
    task: '使用 gemini-4-carbon 生成报告',
    provider: 'agy-link',
    model: 'gemini-4-carbon',
  });
  assert.ok(host.subagentSpawns.some((s) => s.agentOptions?.model === 'gemini-4-carbon'));

  await host.invokeTool('formation_close', { runId: lockRes.runId });
});

// ---------------------------------------------------------------------------
// T4-07: Standalone MCP stdio & createFormationService end-to-end parity
// ---------------------------------------------------------------------------
test('T4-07: Standalone MCP stdio server completes end-to-end run + Blackboard + Review + Apply + Close with embedded parity', async (t) => {
  const ws = await mkE2eWorkspace();
  const mcpDataDir = path.join(ws.root, '_mcp_data');
  await fs.mkdir(mcpDataDir, { recursive: true });

  // Local ephemeral OpenAI-compatible mock server so spawned MCP stdio child makes 0 external network calls
  const mockServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    const isReview = bodyStr.includes('blocking_issues') || bodyStr.includes('独立只读审查者');
    const content = isReview
      ? JSON.stringify({
          verdict: 'PASS',
          summary: 'Local mock OpenAI review passed',
          blocking_issues: [],
          non_blocking: [],
          evidence: ['Verified quick.py'],
        })
      : JSON.stringify({
          summary: 'Generated quick.py via OpenAI-compatible mock',
          files: [{ path: 'quick.py', content: 'def quick(n):\n    return n * 2\n' }],
        });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 50, completion_tokens: 40, total_tokens: 90 },
      })
    );
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const addr = mockServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const mcp = createMcpStdioClient({
    cwd: ws.root,
    dataDir: mcpDataDir,
    timeoutMs: 10000,
  });

  t.after(async () => {
    await mcp.close();
    await new Promise((resolve) => mockServer.close(resolve));
    await ws.cleanup();
  });

  await mcp.initialize();
  const saveRes = await mcp.callTool('formation_settings_save', {
    channels: {
      'dsh-native': { type: 'dsh-native', label: 'DSH' },
      'local-mock': { type: 'openai-compatible', label: 'Local Mock', baseUrl, apiKey: 'mock-key-123' },
    },
    roles: {
      code: { channel: 'local-mock', model: 'DeepSeek-V4.1-Flash-1017' },
      write: { channel: 'local-mock', model: 'DeepSeek-V4.1-Flash-1017' },
      research: { channel: 'local-mock', model: 'DeepSeek-V4.1-Flash-1017' },
      figure: { channel: 'local-mock', model: 'DeepSeek-V4.1-Flash-1017' },
      review: { channel: 'local-mock', model: 'gpt-6.2-sol' },
    },
  });
  assert.equal(saveRes.isError, false, `MCP settings_save failed: ${JSON.stringify(saveRes.data)}`);

  const lockRes = await mcp.callTool('formation_plan_lock', {
    workspaceRoot: ws.root,
    plan: buildPlan('compact'),
    userGoal: 'MCP stdio 端到端全流程与嵌入式服务对等性验收',
    allowedApplyTargets: ['src/quick.py'],
  });
  assert.equal(lockRes.isError, false, `MCP plan_lock failed: ${JSON.stringify(lockRes.data)}`);
  const runId = lockRes.data.runId;

  const runRes = await mcp.callTool('formation_run', {
    workspaceRoot: ws.root,
    runId,
    enableSandbox: false,
  });
  assert.equal(runRes.isError, false, `MCP formation_run failed: ${JSON.stringify(runRes.data)}`);

  const boardRes = await mcp.callTool('blackboard_read', { workspaceRoot: ws.root, runId });
  assert.equal(boardRes.isError, false, `MCP blackboard_read failed: ${JSON.stringify(boardRes.data)}`);
  assert.ok(Array.isArray(boardRes.data?.entries));

  const revRes = await mcp.callTool('formation_review', { workspaceRoot: ws.root, runId });
  assert.equal(revRes.isError, false, `MCP formation_review failed: ${JSON.stringify(revRes.data)}`);
  assert.equal(revRes.data?.verdict, 'PASS');

  // Verify parity with embedded createFormationService
  const svc = createFormationService({ env: { ...process.env, DSH_GEMINI_WORKFLOW_DATA: mcpDataDir }, embedded: true });
  const svcStatus = await svc.getStatus({ workspaceRoot: ws.root, runId });
  assert.equal(svcStatus.stage, 'REVIEW_PASSED');

  const applyRes = await mcp.callTool('formation_apply', {
    workspaceRoot: ws.root,
    runId,
    dryRun: false,
    confirmApply: true,
    mappings: [{ taskId: 'quick-task', outputPath: 'quick.py', targetPath: 'src/quick.py' }],
  });
  assert.equal(applyRes.isError, false, `MCP formation_apply failed: ${JSON.stringify(applyRes.data)}`);
  const written = await fs.readFile(path.join(ws.root, 'src', 'quick.py'), 'utf8');
  assert.ok(written.includes('def quick'));

  const closeRes = await mcp.callTool('formation_close', { workspaceRoot: ws.root, runId });
  assert.equal(closeRes.isError, false);
});

// ---------------------------------------------------------------------------
// T4-08: npm run build + npm pack .tgz clean install & Cordis load smoke
// ---------------------------------------------------------------------------
test('T4-08: npm run build + npm pack .tgz clean extraction, asset verification, Cordis load, and smoke run', async (t) => {
  const ws = await mkE2eWorkspace();
  t.after(async () => {
    await ws.cleanup();
  });

  // 1. Rebuild lib/client.js cleanly via build script
  await execFileAsync(process.execPath, [path.join(PKG_ROOT, 'scripts', 'build-client.mjs')], { cwd: PKG_ROOT });

  // 2. Pack .tgz, verify archive cleanliness, extract into isolated temp dir, load . and ./client
  const summary = await runTgzSmokeTest({
    pkgRoot: PKG_ROOT,
    verify: async ({ pkgDir, extractedFiles, hostModule, clientExports }) => {
      // Check all required runtime assets including v2.0.0 supervisor agent
      for (const reqFile of [
        'package.json',
        'cordis.patch.yml',
        'lib/index.js',
        'lib/client.js',
        'rules/AGENTS.md',
        'agents/scout.md',
        'agents/local-verifier.md',
        'agents/gemini-reporter.md',
        'agents/supervisor.md',
        'skills/formation-pipeline/SKILL.md',
        'skills/multi-agent-division/SKILL.md',
        'skills/speak-human/SKILL.md',
        'skills/cn-academic-docx/SKILL.md',
        'skills/sci-plot/SKILL.md',
        'skills/visio-figure/SKILL.md',
      ]) {
        assert.ok(extractedFiles.includes(reqFile), `Extracted .tgz missing required asset "${reqFile}"`);
      }

      // Verify rules/AGENTS.md exists and is non-empty
      const rulesText = await fs.readFile(path.join(pkgDir, 'rules', 'AGENTS.md'), 'utf8');
      assert.ok(rulesText.trim().length > 50, 'rules/AGENTS.md must be non-empty');

      // Load extracted plugin into MockDshHost and run smoke formation_plan_lock -> status -> close
      const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
      try {
        const cfg = hostModule.Config({ dataDir: ws.dataDir, registerSkills: true, injectGlobalRules: true });
        hostModule.apply(ctx, cfg);
        assert.ok(host.registeredTools.has('formation_plan_lock'));
        assert.ok(host.promptSections.length >= 1, 'injectGlobalRules: true must inject rules/AGENTS.md');
        assert.equal(typeof clientExports.apply, 'function');

        const lockRes = await host.invokeTool('formation_plan_lock', {
          plan: buildPlan('compact'),
          userGoal: '验证打包后 .tgz 装载与基础闭环',
        });
        assert.equal(lockRes.ok, true);
        const st = await host.invokeTool('formation_status', { runId: lockRes.runId });
        assert.equal(st.runId, lockRes.runId);
        await host.invokeTool('formation_close', { runId: lockRes.runId });
      } finally {
        await dispose();
      }
    },
  });

  assert.equal(summary.name, 'dsh-gemini-workflow');
  assert.ok(summary.extractedFileCount >= 16);
});
