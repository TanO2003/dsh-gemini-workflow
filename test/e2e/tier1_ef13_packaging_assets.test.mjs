import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { Config, apply as applyHost } from '../../lib/index.js';
import { PKG_ROOT, buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMcpStdioClient } from './helpers/mcp-stdio-harness.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';
import { runTgzSmokeTest } from './helpers/tgz-smoke-harness.mjs';

test('T1-EF13-01: package.json and cordis.patch.yml conform to DSH exports and zero-dependency manifest contract', async () => {
  const pkgJson = JSON.parse(await fs.readFile(path.join(PKG_ROOT, 'package.json'), 'utf8'));
  const patchYml = await fs.readFile(path.join(PKG_ROOT, 'cordis.patch.yml'), 'utf8');

  assert.equal(pkgJson.name, 'dsh-gemini-workflow');
  assert.equal(pkgJson.type, 'module');
  assert.equal(pkgJson.main, './lib/index.js');
  assert.deepEqual(pkgJson.dependencies, {});
  assert.match(pkgJson.engines?.dsh || '', /0\.2\.2/);

  for (const exp of ['.', './client', './cordis.patch.yml', './icon', './skills/*']) {
    assert.ok(Object.hasOwn(pkgJson.exports || {}, exp), `Missing export "${exp}" in package.json`);
  }
  assert.match(patchYml, /dsh-gemini-workflow/);
});

test('T1-EF13-02: Bundled 6 skills register via ctx.skills with expanded paths and zero .gemini/config/plugins hardcoding', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir, registerSkills: true }));
    assert.equal(host.skillProviders.length, 1);

    const list = await host.skillProviders[0].list();
    assert.equal(list.complete, true);
    const names = list.candidates.map((c) => c.name).sort();
    assert.deepEqual(names, [
      'cn-academic-docx',
      'formation-pipeline',
      'multi-agent-division',
      'sci-plot',
      'speak-human',
      'visio-figure',
    ]);

    for (const cand of list.candidates) {
      const skill = await host.skillProviders[0].get(cand);
      assert.ok(skill && skill.content.length > 50, `Skill ${cand.name} empty`);
      assert.equal(skill.content.includes('{{SKILL_DIR}}'), false, `${cand.name} has unexpanded {{SKILL_DIR}}`);
      assert.equal(skill.content.includes('{{PLUGIN_SKILLS_DIR}}'), false, `${cand.name} has unexpanded {{PLUGIN_SKILLS_DIR}}`);
      assert.equal(skill.content.includes('.gemini/config/plugins'), false, `${cand.name} has legacy .gemini/config/plugins hardcode`);
    }
  } finally {
    await dispose();
    await ws.cleanup();
  }
});

test('T1-EF13-03: Agent definitions (scout, local-verifier, gemini-reporter, supervisor) and rules/AGENTS.md inject cleanly', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    for (const agentFile of ['scout.md', 'local-verifier.md', 'gemini-reporter.md', 'supervisor.md']) {
      const content = await fs.readFile(path.join(PKG_ROOT, 'agents', agentFile), 'utf8');
      assert.ok(content.trim().length > 50, `agents/${agentFile} missing or empty`);
    }

    const rulesRaw = await fs.readFile(path.join(PKG_ROOT, 'rules', 'AGENTS.md'), 'utf8');
    assert.ok(rulesRaw.trim().length > 100);
    assert.equal(rulesRaw.includes('.gemini/config/plugins'), false, 'rules/AGENTS.md must not hardcode legacy .gemini/config/plugins');

    applyHost(ctx, Config({ dataDir: ws.dataDir, injectGlobalRules: true }));
    assert.equal(host.promptSections.length, 1);
    assert.equal(host.promptSections[0].interpolate, false);
    assert.equal(host.promptSections[0].text.includes('{{PLUGIN_SKILLS_DIR}}'), false);
    assert.ok(host.promptSections[0].text.includes(path.join(PKG_ROOT, 'skills')));
  } finally {
    await dispose();
    await ws.cleanup();
  }
});

test('T1-EF13-04: MCP stdio server initializes and lists/invokes core, blackboard, and supervisor tools over JSON-RPC', async () => {
  const ws = await mkE2eWorkspace();
  const client = createMcpStdioClient({ cwd: ws.root, dataDir: ws.dataDir });
  try {
    const init = await client.initialize();
    assert.ok(init?.protocolVersion);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name);
    for (const required of [
      'formation_plan_lock',
      'formation_run',
      'formation_status',
      'formation_close',
      'blackboard_post',
      'blackboard_read',
      'supervisor_inspect',
      'supervisor_intervene',
    ]) {
      assert.ok(names.includes(required), `MCP stdio tools/list missing "${required}"`);
    }

    const lockRes = await client.callTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'MCP stdio 工具链验证',
      plan: buildPlan('compact'),
    });
    assert.equal(lockRes.isError, false);
    assert.equal(lockRes.data.ok, true);

    const postRes = await client.callTool('blackboard_post', {
      workspaceRoot: ws.root,
      runId: lockRes.data.runId,
      topic: 'findings',
      key: 'mcp-probe',
      payload: { ok: true },
      authorAgent: 'mcp-test',
      authorRole: 'code',
      round: 1,
    });
    assert.equal(postRes.isError, false);
    assert.equal(postRes.data.seq, 1);
  } finally {
    await client.close();
    await ws.cleanup();
  }
});

test('T1-EF13-05: npm pack .tgz contains required runtime assets and excludes .formation/ or temp leaks', async () => {
  const summary = await runTgzSmokeTest({
    verify: async ({ extractedFiles, hostModule, clientExports }) => {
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
      ]) {
        assert.ok(extractedFiles.includes(reqFile), `Packed .tgz missing required asset: ${reqFile}`);
      }
      assert.equal(typeof hostModule.apply, 'function');
      assert.equal(typeof clientExports.apply, 'function');
    },
  });
  assert.ok(summary.packedFileCount > 20);
});
