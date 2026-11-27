import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { Config, apply as applyHost } from '../../lib/index.js';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('T1-EF4-01: Stage 2 code and write tasks execute directly via ctx.llm.stream (dsh-native)', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const prompt = JSON.stringify(opts.messages || []);
      if (prompt.includes('整理实现说明与数据摘要写入 notes.md')) {
        return { text: JSON.stringify({ summary: 'written notes', files: [{ path: 'notes.md', content: '# Notes\nadd(a,b) verified.\n' }] }) };
      }
      return { text: JSON.stringify({ summary: 'written math', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'Stage 2 DSH 直连执行',
      plan: buildPlan('v1-legacy', {
        tasks: [
          {
            id: 'impl',
            role: 'code',
            instruction: '根据 _work/spec.md 生成计算模块 math.py。',
            inputs: [{ from: 'workspace', path: '_work/spec.md' }],
            outputs: [{ path: 'math.py', format: 'python', mustContain: ['def add'] }],
          },
          {
            id: 'summary',
            role: 'write',
            dependsOn: ['impl'],
            instruction: '整理实现说明与数据摘要写入 notes.md。',
            inputs: [{ from: 'task', task: 'impl', path: 'math.py' }],
            outputs: [{ path: 'notes.md', format: 'text' }],
          },
        ],
      }),
    });

    const runRes = await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: false,
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.stage, 'EXECUTED');
    assert.equal(runRes.nodes.length, 2);
    assert.ok(host.llmCalls.some((c) => /DeepSeek-V4\.1-Flash-1017/i.test(c.model)));
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF4-02: Stage 2 multi-round tool/sandbox execution runs natively under DSH even in embedded mode', async () => {
  const ws = await mkE2eWorkspace();
  let turn = 0;
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      turn += 1;
      assert.ok(Array.isArray(opts.tools) && opts.tools.length > 0, 'Expected sandbox tools passed to ctx.llm.stream');
      if (turn === 1) {
        return {
          toolCalls: [{ id: 'tc_w1', name: 'write_file', arguments: { path: 'math.py', content: 'def add(a, b):\n    return a + b\n' } }],
        };
      }
      if (turn === 2) {
        return {
          toolCalls: [{ id: 'tc_r1', name: 'read_file', arguments: { path: 'math.py' } }],
        };
      }
      return { text: JSON.stringify({ summary: 'multi-round sandbox ok', files: [] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'DSH 沙箱多轮工具执行',
      plan: buildPlan('v1-legacy'),
    });

    const runRes = await host.invokeTool('formation_run', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      enableSandbox: true,
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.stage, 'EXECUTED');
    assert.ok(host.llmCalls.length >= 2, `Expected multi-round sandbox calls, got ${host.llmCalls.length}`);
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF4-03: Stage 3 formation_review executes directly via dsh-native sol model and unlocks REVIEW_PASSED', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (sys.includes('blocking_issues') || /sol/i.test(String(opts.model || ''))) {
        return {
          text: JSON.stringify({
            verdict: 'PASS',
            summary: 'sol 防御性审查通过',
            blocking_issues: [],
            non_blocking: [],
            evidence: ['math.py'],
          }),
        };
      }
      return { text: JSON.stringify({ summary: 'done', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: 'Stage 3 sol 审查',
      plan: buildPlan('v1-legacy'),
    });
    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });

    const revRes = await host.invokeTool('formation_review', {
      workspaceRoot: ws.root,
      runId: locked.runId,
    });
    assert.equal(revRes.ok, true);
    assert.equal(revRes.stage, 'REVIEW_PASSED');
    assert.equal(revRes.verdict, 'PASS');
    assert.ok(host.llmCalls.some((c) => c.model === 'gpt-6.2-sol'));

    const status = await host.invokeTool('formation_status', { workspaceRoot: ws.root, runId: locked.runId });
    assert.equal(status.reviewGateUnlocked, true);
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF4-04: Stage 3 dsh-native review forwards image payload when DSH provider declares multimodal support', async () => {
  const ws = await mkE2eWorkspace();
  await fs.writeFile(path.join(ws.root, '_work', 'fig.png'), Buffer.from(TINY_PNG_BASE64, 'base64'));

  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: (opts) => {
      const sys = String(opts.system || '');
      if (sys.includes('blocking_issues') || /sol/i.test(String(opts.model || ''))) {
        return {
          text: JSON.stringify({
            verdict: 'PASS',
            summary: 'Multimodal figure check passed',
            blocking_issues: [],
            non_blocking: [],
            evidence: ['_work/fig.png'],
          }),
        };
      }
      return { text: JSON.stringify({ summary: 'done', files: [{ path: 'math.py', content: 'def add(a, b):\n    return a + b\n' }] }) };
    },
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '多模态图审验证',
      plan: buildPlan('v1-legacy'),
    });
    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });

    const revRes = await host.invokeTool('formation_review', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      images: ['_work/fig.png'],
    });
    assert.equal(revRes.stage, 'REVIEW_PASSED');

    const reviewCall = host.llmCalls.find((c) => c.model === 'gpt-6.2-sol');
    assert.ok(reviewCall, 'Expected gpt-6.2-sol review call');
    const serializedMsgs = JSON.stringify(reviewCall.messages || []);
    assert.match(serializedMsgs, /image|base64|fig\.png/i, 'Expected multimodal image block passed to ctx.llm.stream');
  } finally {
    dispose();
    await ws.cleanup();
  }
});

test('T1-EF4-05: External openai-compatible and openai-codex-cli channels remain selectable alongside dsh-native', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const existing = await host.invokeTool('formation_settings', {});

    const saveRes = await host.dispatchHttp({
      method: 'POST',
      url: '/formation/api/tool',
      actor: 'owner',
      body: {
        name: 'formation_settings_save',
        arguments: {
          channels: {
            ...(existing.channels || {}),
            custom_oai: {
              type: 'openai-compatible',
              label: 'Custom OAI',
              baseUrl: 'https://api.example.invalid/v1',
              apiKey: 'sk-test-channel',
            },
          },
          roles: {
            code: { channel: 'paratera', model: 'DeepSeek-V4.1-Flash-1017' },
            write: { channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' },
            review: { channel: 'openai-codex-cli', model: 'gpt-6.2-sol' },
          },
        },
      },
    });
    assert.equal(saveRes.status, 200);

    const view = await host.invokeTool('formation_settings', {});
    assert.ok(view.channels.paratera, 'paratera openai-compatible channel missing');
    assert.ok(view.channels['openai-codex-cli'], 'openai-codex-cli channel missing');
    assert.ok(view.channels.custom_oai, 'custom openai-compatible channel missing');
    assert.equal(view.roles.code.channel, 'paratera');
    assert.equal(view.roles.write.channel, 'dsh-native');
    assert.equal(view.roles.review.channel, 'openai-codex-cli');
  } finally {
    dispose();
    await ws.cleanup();
  }
});
