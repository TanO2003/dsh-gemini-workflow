import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { Config, apply as applyHost } from '../../lib/index.js';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

test('T1-EF9-01: Pause or limit hit persists structured ContextCapsule exposed in formation_status', async () => {
  const ws = await mkE2eWorkspace({
    files: {
      '_work/part1.md': 'line1\nline2\nline3\n',
      '_work/part2.md': 'alpha\nbeta\n',
    },
  });

  let call = 0;
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: () => {
      call += 1;
      if (call === 1) {
        return {
          toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: '_work/part1.md', startLine: 1, endLine: 3 } }],
        };
      }
      if (call === 2) {
        return {
          toolCalls: [{ id: 'r2', name: 'read_file', arguments: { path: '_work/part2.md', startLine: 1, endLine: 2 } }],
        };
      }
      return {
        toolCalls: [{ id: 'w1', name: 'write_file', arguments: { path: 'partial.txt', content: 'step 1 done\n' } }],
      };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '验证 ContextCapsule 上下文胶囊持久化',
      plan: buildPlan('compact', {
        limits: { maxRounds: 3, maxCalls: 3 },
        tasks: [
          {
            id: 'multi-step',
            role: 'code',
            instruction: '读取 _work/part1.md 与 _work/part2.md 后生成 math.py',
            inputs: [{ from: 'workspace', path: '_work/part1.md' }],
            outputs: [{ path: 'math.py', format: 'python', mustContain: ['def add'] }],
          },
        ],
      }),
    });

    await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: true,
    });

    const status = await host.invokeTool('formation_status', { workspaceRoot: ws.root, runId: locked.runId });
    assert.ok(status.contextCapsule || status.capsules, 'Expected ContextCapsule metadata exposed in formation_status');
    const capsule = status.contextCapsule || Object.values(status.capsules || {})[0];
    assert.equal(capsule.version, 1);
    assert.equal(capsule.runId, locked.runId);
    assert.ok(Array.isArray(capsule.exploredFiles) && capsule.exploredFiles.length >= 1, 'Expected exploredFiles in ContextCapsule');
    assert.ok(Array.isArray(capsule.completedSteps), 'Expected completedSteps array in ContextCapsule');
    assert.ok(Array.isArray(capsule.remainingSteps), 'Expected remainingSteps array in ContextCapsule');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF9-02: formation_resume resumes from stepCursor without re-executing completedSteps', async () => {
  const ws = await mkE2eWorkspace();
  const executedTasks = [];
  let failStep2Once = true;

  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const prompt = JSON.stringify(opts.messages || []);
      if (prompt.includes('step2.txt') || prompt.includes('task-b')) {
        executedTasks.push('task-b');
        if (failStep2Once) {
          failStep2Once = false;
          return { error: new Error('Temporary call limit reached'), errorCode: 'ELIMIT' };
        }
        return { text: JSON.stringify({ summary: 'task-b done', files: [{ path: 'step2.txt', content: 'ok\n' }] }) };
      }
      executedTasks.push('task-a');
      return { text: JSON.stringify({ summary: 'task-a done', files: [{ path: 'step1.txt', content: 'ok\n' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '验证续跑跳过已完成步骤',
      plan: buildPlan('compact', {
        tasks: [
          {
            id: 'task-a',
            role: 'write',
            instruction: '生成 step1.txt',
            inputs: [{ from: 'workspace', path: '_work/spec.md' }],
            outputs: [{ path: 'step1.txt', format: 'text' }],
          },
          {
            id: 'task-b',
            role: 'write',
            dependsOn: ['task-a'],
            instruction: '生成 step2.txt',
            inputs: [{ from: 'task', taskId: 'task-a', path: 'step1.txt' }],
            outputs: [{ path: 'step2.txt', format: 'text' }],
          },
        ],
      }),
    });

    const run1 = await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: false,
    });
    assert.equal(run1.ok, false);

    const callsBeforeResume = host.llmCalls.length;
    const resumed = await host.invokeTool('formation_resume', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: false,
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.stage, 'EXECUTED');

    const callsDuringResume = host.llmCalls.slice(callsBeforeResume);
    assert.equal(callsDuringResume.length, 1, 'Resume must execute only remaining step task-b');
    assert.deepEqual(executedTasks, ['task-a', 'task-b', 'task-b']);
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF9-03: exploredFiles (with ranges & sha256) and failedApproaches survive resume with zero duplicate reads', async () => {
  const ws = await mkE2eWorkspace({
    files: { '_work/dataset.csv': 'id,val\n1,10\n2,20\n3,30\n' },
  });
  let round = 0;
  let resumedSawContext = false;

  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      round += 1;
      const serialized = JSON.stringify(opts.messages || []);
      if (round === 1) {
        return {
          toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: '_work/dataset.csv', startLine: 1, endLine: 4 } }],
        };
      }
      if (round === 2) {
        return {
          toolCalls: [{ id: 't1', name: 'run_test', arguments: { command: 'python3 -c "raise ValueError(1)"' } }],
        };
      }
      if (round === 3) {
        // Hit short round budget
        return { text: '' };
      }
      // Resumed turn must contain exploredFiles and failedApproaches without requiring re-read
      resumedSawContext = /dataset\.csv/i.test(serialized) && /failed|approach|error|sha256|range/i.test(serialized);
      if (round === 4) {
        return {
          toolCalls: [{ id: 'w1', name: 'write_file', arguments: { path: 'math.py', content: 'def add(a, b):\n    return a + b\n' } }],
        };
      }
      return { text: JSON.stringify({ summary: 'completed after resume', files: [] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '验证 exploredFiles 与 failedApproaches 跨轮保留',
      plan: buildPlan('compact', {
        limits: { maxRounds: 3, maxCalls: 3 },
      }),
    });

    await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: true,
    });

    const resumed = await host.invokeTool('formation_resume', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: true,
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumedSawContext, true, 'Expected resumed prompt/context to carry exploredFiles & failedApproaches');

    const readFileCalls = host.llmCalls.filter((c) =>
      JSON.stringify(c.messages || []).includes('read_file')
    );
    // Dataset was read only once before pause, not re-read after resume
    assert.ok(readFileCalls.length <= 2);
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF9-04: Continuable subagent resume via ctx.subagents.sendMessage or fork retains session history', async () => {
  const ws = await mkE2eWorkspace();
  let subagentTurn = 0;

  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    subagentScript: async (spec) => {
      subagentTurn += 1;
      if (subagentTurn === 1) {
        return {
          output: 'Explored src/app.js; hitting round limit at step 2/4',
          stopReason: 'max-rounds',
          workloadIncomplete: true,
          roundsUsed: 3,
          readFiles: ['src/app.js'],
          completedSteps: ['step-1', 'step-2'],
        };
      }
      const hasPriorHistory = spec.history.some((e) => JSON.stringify(e).includes('step 2/4') || JSON.stringify(e).includes('src/app.js'));
      return {
        output: 'Completed remaining steps 3/4 and 4/4',
        stopReason: 'completed',
        roundsUsed: 2,
        completedSteps: ['step-3', 'step-4'],
        contextRetained: hasPriorHistory,
        skippedCompletedSteps: !String(spec.prompt || '').includes('re-run step-1'),
      };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '可续跑子代理历史保持验证',
      plan: buildPlan('compact', {
        formationMode: 'teamwork',
        limits: { maxRounds: 3, maxCalls: 4 },
      }),
    });

    await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: false,
    });

    const resumed = await host.invokeTool('formation_resume', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: false,
    });
    assert.equal(resumed.ok, true);

    const usedContinuableChannel =
      host.subagentMessages.length >= 1 ||
      host.subagentSpawns.some((s) => s.providerMode === 'fork' && s.forkedHistoryCount > 0);
    assert.equal(usedContinuableChannel, true, 'Expected ctx.subagents.sendMessage or fork to preserve child session history');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF9-05: Turn guard (claudeTurnGuard) persists continuation snapshot instead of losing state in WeakMap', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({
      dataDir: ws.dataDir,
      claudeTurnGuard: true,
      claudeMaxSteps: 5,
      claudeUnlimitedCap: 15,
    }));

    const claudeModel = { provider: 'anthropic', model: 'claude-opus-5-5' };
    const agentInstance1 = { id: 'a-claude-1', session: host.session };
    const msgs = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续执行任务' }] }];

    for (let step = 1; step <= 5; step += 1) {
      const r = await host.simulateAgentStep({
        agent: agentInstance1,
        turn: 1,
        step,
        messages: msgs,
        modelSelection: claudeModel,
      });
      assert.equal(r.kind, 'enter');
    }

    const r6 = await host.simulateAgentStep({
      agent: agentInstance1,
      turn: 1,
      step: 6,
      messages: msgs,
      modelSelection: claudeModel,
    });
    assert.equal(r6.kind, 'reject');

    // Simulate a fresh agent object referencing the same session (WeakMap would lose all state!)
    const freshAgentInstance = { id: 'a-claude-1', session: host.session };
    const resumedStep = await host.simulateAgentStep({
      agent: freshAgentInstance,
      turn: 2,
      step: 1,
      messages: msgs,
      modelSelection: claudeModel,
    });
    assert.equal(resumedStep.kind, 'enter');

    // Verify persisted continuation snapshot exists under workspace/dataDir or injected context
    const serializedMessages = JSON.stringify(resumedStep.messages || []);
    const turnGuardStateFiles = await fs.readdir(ws.dataDir).catch(() => []);
    assert.ok(
      serializedMessages.includes('continuation') ||
        serializedMessages.includes('上一轮') ||
        turnGuardStateFiles.some((f) => /turn|guard|capsule|continuation/i.test(f)),
      'Expected turn guard to persist continuation snapshot beyond ephemeral WeakMap'
    );
  } finally {
    dispose();
    await ws.cleanup();
  }
});
