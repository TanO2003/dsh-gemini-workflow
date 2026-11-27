import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { Config, apply as applyHost } from '../../lib/index.js';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

test('T1-EF8-01: Stage 4-only (enabledStages: [4]) executes Gemini report polish with zero Stage 1-3 calls', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    subagentScript: async () => {
      await fs.writeFile(path.join(ws.root, 'docs', 'final_polish.md'), '# Final Polish\n指标：准确率 94.20%，延迟 12.50ms。\n', 'utf8');
      return { output: 'Report written to docs/final_polish.md', stopReason: 'completed' };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));

    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '仅执行 Stage 4 文档润色成稿',
      plan: buildPlan('stage4-only'),
      allowedReportOutputs: ['docs/final_polish.md'],
    });
    assert.deepEqual(locked.enabledStages, [4]);

    const callsBeforeReporter = host.llmCalls.length;
    const rep = await host.invokeTool('formation_reporter', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      task: '基于 _work/draft_notes.md 润色生成 docs/final_polish.md',
    });
    assert.equal(rep.ok, true);
    assert.equal(callsBeforeReporter, 0, 'Stage 4-only must not invoke Stage 1/2/3 LLM calls');
    assert.equal(host.subagentSpawns.length, 1);
    assert.match(host.subagentSpawns[0].agentOptions?.model || '', /gemini/i);

    const written = await fs.readFile(path.join(ws.root, 'docs', 'final_polish.md'), 'utf8');
    assert.match(written, /Final Polish/);
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF8-02: Stage 4-only formation-guard allows declared allowedReportOutputs and _work/ while blocking src/ and bash', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'Stage 4 仅门禁验证',
      plan: buildPlan('stage4-only'),
      allowedReportOutputs: ['docs/report.md'],
    });
    assert.deepEqual(locked.enabledStages, [4]);

    // Declared report output and _work/ allowed
    assert.equal(
      host.simulateRawToolCall('write', { file_path: path.join(ws.root, 'docs', 'report.md') }),
      undefined
    );
    assert.equal(
      host.simulateRawToolCall('write', { file_path: path.join(ws.root, '_work', 'notes.md') }),
      undefined
    );

    // Undeclared workspace code path and shell still blocked
    const srcDenied = host.simulateRawToolCall('write', {
      file_path: path.join(ws.root, 'src', 'app.js'),
    });
    assert.equal(srcDenied?.info?.code, 'FORMATION_WRITE_DENIED');

    const cmdDenied = host.simulateRawToolCall('bash', { command: 'rm -rf docs' });
    assert.equal(cmdDenied?.info?.code, 'FORMATION_CMD_DENIED');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF8-03: Stage 2+3-only (enabledStages: [2, 3]) iterates code + sol review with zero Stage 1/4 calls', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (sys.includes('blocking_issues') || /sol/i.test(String(opts.model || ''))) {
        return {
          text: JSON.stringify({
            verdict: 'PASS',
            summary: 'Stage 2+3 loop reviewed cleanly',
            blocking_issues: [],
            non_blocking: [],
            evidence: ['module_a.py'],
          }),
        };
      }
      return {
        text: JSON.stringify({
          summary: 'module_a implemented',
          files: [{ path: 'module_a.py', content: 'def compute(x):\n    return x * 2\n' }],
        }),
      };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '仅执行 Stage 2+3 迭代开发与审查',
      plan: buildPlan('stage2-3-loop'),
    });
    assert.deepEqual(locked.enabledStages, [2, 3]);

    const runRes = await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: false,
    });
    assert.equal(runRes.stage, 'EXECUTED');

    const revRes = await host.invokeTool('formation_review', {
      workspaceRoot: ws.root,
      runId: locked.runId,
    });
    assert.equal(revRes.stage, 'REVIEW_PASSED');

    const status = await host.invokeTool('formation_status', { workspaceRoot: ws.root, runId: locked.runId });
    assert.equal(status.reviewGateUnlocked, true);

    for (const call of host.llmCalls) {
      assert.equal(/opus|astra|gemini/i.test(String(call.model || '')), false, `Unexpected Stage 1/4 model in [2,3] run: ${call.model}`);
    }
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF8-04: plan-exec (enabledStages: [1, 2]) executes Stage 1+2 and rejects disabled Stage 3/4 calls', async () => {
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
      userGoal: '仅执行规划与 Stage 2',
      plan: buildPlan('v1-legacy', { enabledStages: [1, 2] }),
    });
    assert.deepEqual(locked.enabledStages, [1, 2]);

    const runRes = await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: false,
    });
    assert.equal(runRes.stage, 'EXECUTED');

    await assert.rejects(
      () => host.invokeTool('formation_review', { workspaceRoot: ws.root, runId: locked.runId }),
      (err) => err?.code === 'ESTAGEDISABLED' || /ESTAGEDISABLED/i.test(err?.message || '')
    );
    await assert.rejects(
      () => host.invokeTool('formation_reporter', { workspaceRoot: ws.root, runId: locked.runId, task: 'report' }),
      (err) => err?.code === 'ESTAGEDISABLED' || /ESTAGEDISABLED/i.test(err?.message || '')
    );
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF8-05: Full preset ([1,2,3,4]) enforces strict REVIEW_PASSED before formation_reporter and formation_apply', async () => {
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
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '全流程强门禁校验',
      plan: buildPlan('full'),
      allowedReportOutputs: ['docs/report.md'],
      allowedApplyTargets: ['src/math.py'],
    });
    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });

    // Before Stage 3 REVIEW_PASSED, both reporter and apply must fail closed
    await assert.rejects(
      () => host.invokeTool('formation_reporter', { workspaceRoot: ws.root, runId: locked.runId, task: 'write report' }),
      /REVIEW_PASSED/
    );
    await assert.rejects(
      () => host.invokeTool('formation_apply', {
        workspaceRoot: ws.root,
        runId: locked.runId,
        mappings: [{ taskId: 'impl', outputPath: 'math.py', targetPath: 'src/math.py' }],
        dryRun: false,
        confirmApply: true,
      }),
      /REVIEW_PASSED/
    );

    // After Stage 3 PASS, both succeed
    const rev = await host.invokeTool('formation_review', { workspaceRoot: ws.root, runId: locked.runId });
    assert.equal(rev.stage, 'REVIEW_PASSED');

    const rep = await host.invokeTool('formation_reporter', { workspaceRoot: ws.root, runId: locked.runId, task: 'write report' });
    assert.equal(rep.ok, true);

    const app = await host.invokeTool('formation_apply', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      mappings: [{ taskId: 'impl', outputPath: 'math.py', targetPath: 'src/math.py' }],
      dryRun: false,
      confirmApply: true,
    });
    assert.equal(app.ok, true);
  } finally {
    dispose();
    await ws.cleanup();
  }
});
