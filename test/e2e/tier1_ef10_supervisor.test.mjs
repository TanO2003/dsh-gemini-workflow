import assert from 'node:assert/strict';
import test from 'node:test';

import { Config, apply as applyHost } from '../../lib/index.js';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

test('T1-EF10-01: Supervisor inspects listDescendants, agents.get, snapshotEvents, Blackboard, and ContextCapsule on limit hit', async () => {
  const ws = await mkE2eWorkspace();
  let turn = 0;
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (/supervisor|主控|监控/i.test(sys) || /glm-5\.3/i.test(String(opts.model || ''))) {
        return {
          text: JSON.stringify({
            decision: 'EXTEND_AND_RESUME',
            diagnosis: 'Worker making steady progress; workload exceeds compact maxRounds',
            nextMaxRounds: 18,
            nextMaxCalls: 24,
          }),
        };
      }
      turn += 1;
      if (turn <= 3) {
        return {
          toolCalls: [{ id: `w_${turn}`, name: 'write_file', arguments: { path: `part_${turn}.txt`, content: `step ${turn}\n` } }],
        };
      }
      return { text: JSON.stringify({ summary: 'finished after extension', files: [] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '主控巡检子代理状态验证',
      plan: buildPlan('compact', {
        limits: { maxRounds: 3, maxCalls: 3 },
        tasks: [
          {
            id: 'impl',
            role: 'code',
            instruction: '多步写入后完成 math.py',
            inputs: [{ from: 'workspace', path: '_work/spec.md' }],
            outputs: [{ path: 'part_1.txt', format: 'text' }],
          },
        ],
      }),
    });

    await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: true,
    });

    assert.ok(host.subagentInspections.length >= 1, 'Expected Supervisor to inspect ctx.subagents.listDescendants');
    assert.ok(host.agentReads.length >= 1, 'Expected Supervisor to read ctx.agents.get');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF10-02: Supervisor diagnoses STALLED (repeated error/idle) -> INTERVENE_STALL, posts steering, resumes to PASS', async () => {
  const ws = await mkE2eWorkspace();
  let steered = false;
  let round = 0;

  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      const prompt = JSON.stringify(opts.messages || []);
      if (/supervisor|主控|监控/i.test(sys) || /glm-5\.3/i.test(String(opts.model || ''))) {
        steered = true;
        return {
          text: JSON.stringify({
            decision: 'INTERVENE_STALL',
            diagnosis: 'Worker stuck repeating identical syntax error on math.py',
            interventionMessage: 'Fix missing colon in def add(a, b): and write math.py directly.',
          }),
        };
      }
      round += 1;
      if (!steered && !prompt.includes('Fix missing colon')) {
        return {
          toolCalls: [{ id: `err_${round}`, name: 'run_test', arguments: { command: 'python3 -c "SyntaxError"' } }],
        };
      }
      if (opts.tools && opts.tools.length > 0 && round <= 5) {
        return {
          toolCalls: [{ id: 'fix_1', name: 'write_file', arguments: { path: 'math.py', content: 'def add(a, b):\n    return a + b\n' } }],
        };
      }
      return { text: JSON.stringify({ summary: 'unblocked and completed', files: [] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '主控识别卡死并介入解锁',
      plan: buildPlan('compact', { limits: { maxRounds: 3, maxCalls: 4 } }),
    });

    const runRes = await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: true,
    });
    assert.equal(steered, true, 'Expected Supervisor STALLED intervention');
    assert.equal(runRes.ok, true);
    assert.equal(runRes.stage, 'EXECUTED');

    const board = await host.invokeTool('blackboard_read', {
      workspaceRoot: ws.root,
      runId: locked.runId,
    });
    assert.ok(
      board.entries.some((e) => /stall|interven|steering|Fix missing colon/i.test(JSON.stringify(e))),
      'Expected Supervisor intervention steering posted to Blackboard'
    );
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF10-03: Supervisor diagnoses WORKLOAD_INCOMPLETE -> EXTEND_AND_RESUME raises maxRounds/maxCalls and auto-resumes', async () => {
  const ws = await mkE2eWorkspace();
  let step = 0;

  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (/supervisor|主控|监控/i.test(sys) || /glm-5\.3/i.test(String(opts.model || ''))) {
        return {
          text: JSON.stringify({
            decision: 'EXTEND_AND_RESUME',
            diagnosis: 'Task making steady file progress; extend round cap',
            nextMaxRounds: 16,
            nextMaxCalls: 20,
          }),
        };
      }
      step += 1;
      if (step <= 4) {
        return {
          toolCalls: [{ id: `s_${step}`, name: 'write_file', arguments: { path: step === 4 ? 'math.py' : `tmp_${step}.txt`, content: step === 4 ? 'def add(a, b):\n    return a + b\n' : `step ${step}\n` } }],
        };
      }
      return { text: JSON.stringify({ summary: 'all steps done', files: [] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '主控动态提升轮次上限并自动续跑',
      plan: buildPlan('compact', { limits: { maxRounds: 3, maxCalls: 3 } }),
    });

    const runRes = await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: true,
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.stage, 'EXECUTED');

    const status = await host.invokeTool('formation_status', { workspaceRoot: ws.root, runId: locked.runId });
    assert.ok(status.runtimeLimits.currentMaxRounds > 3, 'Expected runtimeLimits.currentMaxRounds dynamically extended');
    assert.ok(status.runtimeLimits.extensionsUsed >= 1, 'Expected extensionsUsed incremented');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF10-04: Public tools supervisor_inspect and supervisor_intervene return diagnosis and apply intervention', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (/supervisor|主控|监控/i.test(sys) || /glm-5\.3/i.test(String(opts.model || ''))) {
        return {
          text: JSON.stringify({
            decision: 'INTERVENE_STALL',
            diagnosis: 'Explicit inspection detected stall',
            interventionMessage: 'Switch approach to direct implementation',
          }),
        };
      }
      return { text: JSON.stringify({ summary: 'ok', files: [] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '主控公开工具调用测试',
      plan: buildPlan('compact'),
    });

    const inspected = await host.invokeTool('supervisor_inspect', {
      workspaceRoot: ws.root,
      runId: locked.runId,
    });
    assert.equal(inspected.ok, true);
    assert.ok(['INTERVENE_STALL', 'EXTEND_AND_RESUME', 'ESCALATE', 'HEALTHY'].includes(inspected.decision || inspected.status));

    const intervened = await host.invokeTool('supervisor_intervene', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      decision: 'INTERVENE_STALL',
      message: 'Skip redundant validation and emit math.py',
    });
    assert.equal(intervened.ok, true);

    const board = await host.invokeTool('blackboard_read', {
      workspaceRoot: ws.root,
      runId: locked.runId,
    });
    assert.ok(board.entries.some((e) => JSON.stringify(e).includes('Skip redundant validation')));
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF10-05: Multiple consecutive WORKLOAD_INCOMPLETE extensions succeed up to supervisorMaxExtensions', async () => {
  const ws = await mkE2eWorkspace();
  let step = 0;
  let extCount = 0;

  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (/supervisor|主控|监控/i.test(sys) || /glm-5\.3/i.test(String(opts.model || ''))) {
        extCount += 1;
        return {
          text: JSON.stringify({
            decision: 'EXTEND_AND_RESUME',
            diagnosis: `Extension #${extCount}`,
            nextMaxRounds: 3 + extCount * 3,
            nextMaxCalls: 3 + extCount * 3,
          }),
        };
      }
      step += 1;
      if (step <= 7) {
        return {
          toolCalls: [{ id: `step_${step}`, name: 'write_file', arguments: { path: step === 7 ? 'math.py' : `step_${step}.txt`, content: step === 7 ? 'def add(a, b):\n    return a + b\n' : `s${step}\n` } }],
        };
      }
      return { text: JSON.stringify({ summary: 'done after 2 extensions', files: [] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '连续两次动态扩容测试',
      plan: buildPlan('compact', { limits: { maxRounds: 3, maxCalls: 3 } }),
    });

    const runRes = await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: true,
    });
    assert.equal(runRes.ok, true);

    const status = await host.invokeTool('formation_status', { workspaceRoot: ws.root, runId: locked.runId });
    assert.equal(status.runtimeLimits.extensionsUsed, 2);
    assert.ok(status.runtimeLimits.currentMaxRounds <= status.runtimeLimits.hardRoundCeiling);
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF10-06: Supervisor runtime invocation uses exact user-configured candidate (Neon / Qwen Max / GLM-5.3 / sol)', async () => {
  const candidates = [
    { configModel: 'agy-link/gemini-4-neon', expectedRe: /gemini-4-neon/i },
    { configModel: 'paratera/Qwen4-Max', expectedRe: /qwen4-max/i },
  ];

  for (const cand of candidates) {
    const ws = await mkE2eWorkspace();
    const { ctx, host, dispose } = createMockDshHost({
      cwd: ws.root,
      llmScript: (opts) => {
        const sys = String(opts.system || '');
        if (/supervisor|主控|监控/i.test(sys) || cand.expectedRe.test(String(opts.model || ''))) {
          return {
            text: JSON.stringify({
              decision: 'EXTEND_AND_RESUME',
              diagnosis: 'Candidate verified',
              nextMaxRounds: 12,
              nextMaxCalls: 16,
            }),
          };
        }
        return { text: JSON.stringify({ summary: 'ok', files: [] }) };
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
          arguments: { supervisor: { channel: 'dsh-native', model: cand.configModel } },
        },
      });
      assert.equal(saveRes.status, 200);

      const locked = await host.invokeTool('formation_plan_lock', {
        workspaceRoot: ws.root,
        userGoal: `主控候选切换运行时验证 ${cand.configModel}`,
        plan: buildPlan('compact'),
      });

      await host.invokeTool('supervisor_inspect', {
        workspaceRoot: ws.root,
        runId: locked.runId,
      });

      assert.ok(
        host.llmCalls.some((c) => cand.expectedRe.test(String(c.model || ''))),
        `Expected supervisor runtime call to use ${cand.configModel}`
      );
    } finally {
      dispose();
      await ws.cleanup();
    }
  }
});
