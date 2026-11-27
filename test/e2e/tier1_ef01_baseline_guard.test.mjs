import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { Config, apply as applyHost, inject as hostInject, name as hostName } from '../../lib/index.js';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMockDshHost, validateDshToolSchema } from './helpers/mock-dsh-host.mjs';

function makeStage23LlmScript(files = [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }]) {
  let stage2Round = 0;
  return (opts) => {
    const sys = String(opts.system || '');
    if (sys.includes('Reply with OK only')) return { text: 'OK' };
    if (sys.includes('blocking_issues') || /sol/i.test(String(opts.model || ''))) {
      return {
        text: JSON.stringify({
          verdict: 'PASS',
          summary: '审查通过',
          blocking_issues: [],
          non_blocking: [],
          evidence: files.map((f) => f.path),
        }),
      };
    }
    if (opts.tools && opts.tools.length > 0) {
      stage2Round += 1;
      if (stage2Round === 1) {
        return {
          toolCalls: files.map((f, idx) => ({
            id: `tc_write_${idx}`,
            name: 'write_file',
            arguments: { path: f.path, content: f.content },
          })),
        };
      }
      return { text: JSON.stringify({ summary: 'Stage 2 completed', files: [] }) };
    }
    return { text: JSON.stringify({ summary: 'Stage 2 completed', files }) };
  };
}

test('T1-EF1-01: Cordis plugin loads cleanly with Config defaults and registers host services', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    assert.equal(hostName, 'dsh-gemini-workflow');
    assert.ok(Array.isArray(hostInject) && hostInject.includes('tools') && hostInject.includes('webServer'));
    const cfg = Config({ dataDir: ws.dataDir });
    assert.equal(typeof cfg, 'object');

    applyHost(ctx, cfg);

    assert.ok(host.registeredTools.size >= 12, `Expected >= 12 registered tools, got ${host.registeredTools.size}`);
    assert.ok(host.guards.length >= 1, 'Expected at least 1 registered ctx.tools.guard');
    assert.ok(host.webRoutes.some((r) => r.path === '/formation'), 'Expected /formation HTTP route');
    assert.equal(host.skillProviders.length, 1, 'Expected bundled skill provider registered');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF1-02: All registered DSH tool schemas pass strict validateDshToolSchema', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    assert.ok(host.registeredTools.size > 0, 'Expected registered tools');
    for (const [toolName, def] of host.registeredTools.entries()) {
      validateDshToolSchema(def.parameters, `${toolName}.parameters`);
      assert.ok(def.output && def.output.schema, `${toolName} missing output.schema`);
      validateDshToolSchema(def.output.schema, `${toolName}.output.schema`);
      assert.equal(typeof def.output.render, 'function', `${toolName} missing output.render`);
    }
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF1-03: Idle formation-guard blocks raw .formation/ writes and shell commands while allowing workspace writes', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));

    // Normal business file write and safe shell allowed while idle
    assert.equal(
      host.simulateRawToolCall('write', { file_path: path.join(ws.root, 'src', 'app.js') }),
      undefined
    );
    assert.equal(host.simulateRawToolCall('bash', { command: 'ls -la' }), undefined);

    // Raw .formation/ write & shell inspection blocked even while idle
    const writeBlocked = host.simulateRawToolCall('write', {
      file_path: path.join(ws.root, '.formation', 'active_run.json'),
    });
    assert.equal(writeBlocked?.info?.code, 'FORMATION_WRITE_DENIED');

    const cmdBlocked = host.simulateRawToolCall('bash', {
      command: 'cat .formation/active_run.json',
    });
    assert.equal(cmdBlocked?.info?.code, 'FORMATION_CMD_DENIED');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF1-04: Active run blocks workspace code writes and shell while allowing _work/ and read-only tools', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '实现计算函数',
      plan: buildPlan('v1-legacy'),
      allowedApplyTargets: ['src/math.py'],
      allowedReportOutputs: ['docs/report.md'],
    });
    assert.equal(locked.ok, true);

    const codeWriteBlocked = host.simulateRawToolCall('write', {
      file_path: path.join(ws.root, 'src', 'app.js'),
    });
    assert.equal(codeWriteBlocked?.info?.code, 'FORMATION_WRITE_DENIED');

    const editBlocked = host.simulateRawToolCall('edit', { file_path: 'src/app.js' });
    assert.equal(editBlocked?.info?.code, 'FORMATION_WRITE_DENIED');

    const patchBlocked = host.simulateRawToolCall('apply_patch', {
      input: '*** Begin Patch\n*** Update File: src/app.js\n*** End Patch',
    });
    assert.equal(patchBlocked?.info?.code, 'FORMATION_WRITE_DENIED');

    const shellBlocked = host.simulateRawToolCall('bash', { command: 'echo hello' });
    assert.equal(shellBlocked?.info?.code, 'FORMATION_CMD_DENIED');

    // _work/ writes and read-only tools remain allowed
    assert.equal(
      host.simulateRawToolCall('write', { file_path: path.join(ws.root, '_work', 'note.md') }),
      undefined
    );
    assert.equal(
      host.simulateRawToolCall('read', { file_path: path.join(ws.root, 'src', 'app.js') }),
      undefined
    );
    assert.equal(
      host.simulateRawToolCall('str_replace_editor', { command: 'view', path: 'src/app.js' }),
      undefined
    );
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF1-05: Full apply dryRun->confirmApply writes allowedApplyTargets with backup and close unlocks workspace', async () => {
  const ws = await mkE2eWorkspace({
    files: { 'src/math.py': 'def add(a, b):\n    return 0\n' },
  });
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: makeStage23LlmScript([{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }]),
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));

    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '实现并合入 math.py',
      plan: buildPlan('v1-legacy'),
      allowedApplyTargets: ['src/math.py'],
      allowedReportOutputs: ['docs/report.md'],
    });
    const runRes = await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId });
    assert.equal(runRes.stage, 'EXECUTED');

    const revRes = await host.invokeTool('formation_review', { workspaceRoot: ws.root, runId: locked.runId });
    assert.equal(revRes.stage, 'REVIEW_PASSED');

    const mappings = [{ taskId: 'impl', outputPath: 'math.py', targetPath: 'src/math.py' }];
    const dryRes = await host.invokeTool('formation_apply', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      mappings,
      dryRun: true,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    // Target file unchanged after dryRun
    const beforeApply = await fs.readFile(path.join(ws.root, 'src', 'math.py'), 'utf8');
    assert.match(beforeApply, /return 0/);

    const realRes = await host.invokeTool('formation_apply', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      mappings,
      dryRun: false,
      confirmApply: true,
    });
    assert.equal(realRes.ok, true);
    assert.equal(realRes.dryRun, false);
    assert.ok(Array.isArray(realRes.applied) && realRes.applied.length === 1);
    assert.ok(realRes.backupDir, 'Expected backupDir created on overwrite');
    await fs.access(path.join(realRes.backupDir, 'src', 'math.py'));

    const afterApply = await fs.readFile(path.join(ws.root, 'src', 'math.py'), 'utf8');
    assert.match(afterApply, /return a \+ b/);

    const closed = await host.invokeTool('formation_close', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      reason: 'E2E verified',
    });
    assert.equal(closed.ok, true);

    // Post-close raw workspace writes are unlocked again
    assert.equal(
      host.simulateRawToolCall('write', { file_path: path.join(ws.root, 'src', 'app.js') }),
      undefined
    );
  } finally {
    dispose();
    await ws.cleanup();
  }
});
