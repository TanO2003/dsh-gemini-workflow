import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createFormationService } from '../../mcp/server.mjs';
import { createDshLlmBridge } from '../../src/host/dsh-llm-bridge.mjs';
import { createMockDshHost } from '../helpers/mock-dsh-host.mjs';

async function makeEnvironment() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-native-formation-'));
  const workspace = path.join(root, 'workspace');
  const pluginData = path.join(root, 'plugin-data');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(pluginData, { recursive: true });
  return { root, workspace, pluginData };
}

function promptText(prompt) {
  if (typeof prompt === 'string') return prompt;
  if (!Array.isArray(prompt)) return '';
  return prompt
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function outputSpecsFromPrompt(prompt) {
  const line = promptText(prompt).split(/\r?\n/).find((entry) => entry.startsWith('OUTPUTS_JSON: '));
  assert.ok(line, 'native prompt must contain OUTPUTS_JSON');
  return JSON.parse(line.slice('OUTPUTS_JSON: '.length));
}

function createNativeAdapter({ firstReview = 'BLOCK', secondReview = 'PASS' } = {}) {
  const calls = [];
  const sent = [];
  const childIds = new Map();
  const executionCounts = new Map();
  let reviewCount = 0;

  const adapter = {
    async run(args) {
      calls.push(args);
      const childKey = `${args.role}:${args.taskId}`;
      const childId = args.childId || childIds.get(childKey) || `native-${args.role}-${args.taskId.replace(/\$/g, '')}`;
      childIds.set(childKey, childId);

      await args.onChild({ childId });
      await args.onStep({
        type: 'call-start',
        inputBytes: Buffer.byteLength(promptText(args.prompt), 'utf8'),
        maxTokens: args.outputLimit,
        accounted: true,
      });

      let text;
      if (args.role === 'executor') {
        const count = (executionCounts.get(args.taskId) || 0) + 1;
        executionCounts.set(args.taskId, count);
        const outputs = outputSpecsFromPrompt(args.prompt);
        text = JSON.stringify({
          summary: count === 1 ? '首次实现' : '按审查意见修复',
          files: outputs.map((output) => ({
            path: output.path,
            content: `revision=${count === 1 ? 1 : 2}\n`,
          })),
        });
      } else if (args.role === 'reviewer') {
        reviewCount += 1;
        const verdict = reviewCount === 1 ? firstReview : secondReview;
        text = JSON.stringify({
          verdict,
          summary: verdict === 'BLOCK' ? '首轮发现实现仍为 revision=1' : '修复后通过独立复核',
          blocking_issues: verdict === 'BLOCK'
            ? [{
                location: 'build/src/value.txt',
                issue: '输出仍是 revision=1，未完成修订',
                impact: '交付内容与修复要求不一致',
                fix: '返回 revision=2 的完整文件内容',
                taskIds: ['build'],
                kind: 'logic',
              }]
            : [],
          non_blocking: [],
          evidence: ['checked build/src/value.txt', `review round ${reviewCount}`],
        });
      } else if (args.role === 'reporter') {
        const outputs = outputSpecsFromPrompt(args.prompt);
        text = JSON.stringify({
          summary: '报告已按审查通过产物生成',
          files: outputs.map((output) => ({ path: output.path, content: '# 交付摘要\n\n实现已通过复核。\n' })),
        });
      } else {
        throw new Error(`unexpected native role ${args.role}`);
      }

      return {
        childId,
        text,
        stopReason: 'completed',
        usage: { inputTokens: 20, outputTokens: 10 },
      };
    },
    async send(message) {
      sent.push(message);
      return { messageId: `message-${sent.length}` };
    },
  };

  return { adapter, calls, sent, childIds };
}

function makeService({ workspace, pluginData, nativeAgents, host }) {
  const dshLlm = createDshLlmBridge(() => host.ctx.llm);
  return createFormationService({
    env: { ...process.env, DSH_GEMINI_WORKFLOW_DATA: pluginData },
    dshLlm,
    nativeAgents,
    embedded: true,
    enableSandbox: false,
    cordisConfig: { models: {} },
  });
}

test('native formation runs block, retained-child repair, Sol pass, report, and preview-token apply', async () => {
  const environment = await makeEnvironment();
  const host = createMockDshHost({ cwd: environment.workspace });
  const native = createNativeAdapter();
  const svc = makeService({ ...environment, nativeAgents: native.adapter, host });
  const sessionId = host.session.id;
  const runId = 'native-e2e-full';

  try {
    const plan = {
      version: 1,
      name: '原生四阶段修复与交付',
      tier: 'compact',
      tasks: [{
        id: 'build',
        role: 'code',
        instruction: '创建 src/value.txt。首次输出 revision=1；收到审查修复要求后输出 revision=2。',
        outputs: [{ path: 'src/value.txt', format: 'text' }],
      }],
    };
    const locked = await svc.planLock({
      workspaceRoot: environment.workspace,
      runId,
      plan,
      userGoal: '验证原生编队、审查阻断、定向修复和带预览令牌的写回。',
      allowedReportOutputs: ['report.md'],
      allowedApplyTargets: ['src/value.txt'],
      sessionId,
    });
    assert.equal(locked.stage, 'PLANNED');
    assert.equal(locked.tasks[0].route.provider, 'dsh-native');
    assert.equal(locked.tasks[0].route.model, 'paratera/DeepSeek-V4.1-Flash-1017');

    const executed = await svc.executeRun({
      workspaceRoot: environment.workspace,
      runId,
      parent: host.agent,
      sessionId,
      enableSandbox: false,
    });
    assert.equal(executed.ok, true);
    assert.equal(executed.stage, 'EXECUTED');
    const firstExecutor = native.calls.find((call) => call.role === 'executor' && call.taskId === 'build');
    assert.equal(firstExecutor.provider, 'paratera');
    assert.equal(firstExecutor.model, 'DeepSeek-V4.1-Flash-1017');
    assert.equal(firstExecutor.runInfo.stage, 2);
    assert.ok(firstExecutor.outputLimit > 0);
    assert.deepEqual(executed.usage, {
      calls: 1,
      inputBytes: Buffer.byteLength(promptText(firstExecutor.prompt), 'utf8'),
      outputTokensReserved: firstExecutor.outputLimit,
    });
    assert.equal(firstExecutor.childId, undefined);

    const blocked = await svc.reviewRun({
      workspaceRoot: environment.workspace,
      runId,
      parent: host.agent,
      sessionId,
      reasoningEffort: 'high',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.stage, 'REVIEW_BLOCKED');
    assert.equal(blocked.verdict, 'BLOCK');
    assert.equal(blocked.blocking_issues[0].taskIds[0], 'build');
    const firstReview = native.calls.find((call) => call.role === 'reviewer');
    assert.equal(firstReview.provider, 'chatgpt');
    assert.equal(firstReview.model, 'gpt-6.2-sol');
    assert.equal(firstReview.runInfo.stage, 3);
    assert.ok(Array.isArray(firstReview.prompt));
    assert.ok(firstReview.prompt.some((block) => block.type === 'text' && block.text.includes('USER_GOAL')));

    const repaired = await svc.executeRun({
      workspaceRoot: environment.workspace,
      runId,
      isResume: true,
      repairTasks: [{ id: 'build', feedback: 'Return revision=2 in src/value.txt.' }],
      parent: host.agent,
      sessionId,
      enableSandbox: false,
    });
    assert.equal(repaired.ok, true);
    assert.equal(repaired.resumed, true);
    assert.equal(repaired.stage, 'EXECUTED');
    const executorCalls = native.calls.filter((call) => call.role === 'executor' && call.taskId === 'build');
    assert.equal(executorCalls.length, 2);
    assert.equal(repaired.usage.calls, 2, 'Stage 2 usage includes both executions but excludes independent review');
    assert.equal(executorCalls[1].childId, 'native-executor-build');
    assert.match(promptText(executorCalls[1].prompt), /REVIEW_REPAIR_FEEDBACK/);
    assert.match(promptText(executorCalls[1].prompt), /Return revision=2/);

    const passed = await svc.reviewRun({
      workspaceRoot: environment.workspace,
      runId,
      parent: host.agent,
      sessionId,
      reasoningEffort: 'high',
    });
    assert.equal(passed.ok, true);
    assert.equal(passed.stage, 'REVIEW_PASSED');
    assert.equal(passed.verdict, 'PASS');
    assert.equal(native.calls.filter((call) => call.role === 'reviewer').length, 2);

    const report = await svc.reportRun({
      workspaceRoot: environment.workspace,
      runId,
      task: '写一份简短交付摘要。',
      parent: host.agent,
      sessionId,
    });
    assert.equal(report.ok, true);
    assert.equal(report.stage, 'REVIEW_PASSED');
    assert.equal(report.reportOutputs[0].path, 'report.md');
    const reporter = native.calls.find((call) => call.role === 'reporter');
    assert.equal(reporter.provider, 'antigravity');
    assert.equal(reporter.model, 'gemini-4-neon');
    assert.equal(reporter.runInfo.stage, 4);

    const mappings = [{ taskId: 'build', outputPath: 'src/value.txt', targetPath: 'src/value.txt' }];
    const preview = await svc.applyOutputs({
      workspaceRoot: environment.workspace,
      runId,
      mappings,
      dryRun: true,
    });
    assert.equal(preview.ok, true);
    assert.equal(preview.dryRun, true);
    assert.match(preview.previewToken, /^[a-f0-9]{64}$/);

    await assert.rejects(
      svc.applyOutputs({
        workspaceRoot: environment.workspace,
        runId,
        mappings,
        dryRun: false,
        requirePreview: true,
        previewToken: '0'.repeat(64),
      }),
      (error) => error.code === 'EPREVIEW'
    );

    const applied = await svc.applyOutputs({
      workspaceRoot: environment.workspace,
      runId,
      mappings,
      dryRun: false,
      requirePreview: true,
      previewToken: preview.previewToken,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.dryRun, false);
    assert.equal(await fs.readFile(path.join(environment.workspace, 'src/value.txt'), 'utf8'), 'revision=2\n');

    await svc.closeRun({ workspaceRoot: environment.workspace, runId });
  } finally {
    await fs.rm(environment.root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('Stage 4-only modular path reports and applies its whitelisted output', async () => {
  const environment = await makeEnvironment();
  const host = createMockDshHost({ cwd: environment.workspace });
  const native = createNativeAdapter();
  const svc = makeService({ ...environment, nativeAgents: native.adapter, host });
  const sessionId = host.session.id;
  const runId = 'native-e2e-modular';

  try {
    const locked = await svc.planLock({
      workspaceRoot: environment.workspace,
      runId,
      plan: {
        version: 1,
        name: '仅交付摘要模块',
        enabledStages: [4],
        tasks: [{
          id: 'brief',
          role: 'write',
          instruction: '依据已对齐要求生成摘要。',
          outputs: [{ path: 'draft.md', format: 'text' }],
        }],
      },
      userGoal: '只运行报告阶段并验证白名单写回。',
      allowedReportOutputs: ['summary.md'],
      allowedApplyTargets: [],
      sessionId,
    });
    assert.deepEqual(locked.enabledStages, [4]);

    const report = await svc.reportRun({
      workspaceRoot: environment.workspace,
      runId,
      task: '生成仅 Stage 4 模块可用的摘要。',
      parent: host.agent,
      sessionId,
    });
    assert.equal(report.ok, true);
    assert.equal(report.stage, 'REPORT_READY');
    assert.equal(report.reportOutputs[0].path, 'summary.md');
    assert.equal(native.calls.length, 1);
    assert.equal(native.calls[0].role, 'reporter');
    assert.equal(native.calls[0].runInfo.stage, 4);

    const mappings = [{ taskId: 'report', outputPath: 'summary.md', targetPath: 'summary.md' }];
    const preview = await svc.applyOutputs({
      workspaceRoot: environment.workspace,
      runId,
      mappings,
      dryRun: true,
    });
    const applied = await svc.applyOutputs({
      workspaceRoot: environment.workspace,
      runId,
      mappings,
      dryRun: false,
      requirePreview: true,
      previewToken: preview.previewToken,
    });
    assert.equal(applied.ok, true);
    assert.match(await fs.readFile(path.join(environment.workspace, 'summary.md'), 'utf8'), /实现已通过复核/);

    await svc.closeRun({ workspaceRoot: environment.workspace, runId });
  } finally {
    await fs.rm(environment.root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('executor soft-budget pause is extended by the supervisor after observed progress', async () => {
  const environment = await makeEnvironment();
  const host = createMockDshHost({ cwd: environment.workspace });
  const serviceRef = { current: null };
  let executorCalls = 0;
  let supervisorCalls = 0;
  const childIds = [];
  let supervisorDecision = null;
  let persistedOutputs;

  const adapter = {
    async run(args) {
      if (args.role === 'executor') {
        executorCalls += 1;
        const childId = args.childId || 'budget-child';
        childIds.push(childId);
        await args.onChild({ childId });
        if (executorCalls === 1) {
          persistedOutputs = outputSpecsFromPrompt(args.prompt);
          await serviceRef.current.stageFile({
            agentId: childId,
            file: 'src/result.txt',
            content: 'partial result after useful work\n',
          });
          for (let step = 0; step < 40; step += 1) {
            await args.onStep({
              type: 'call-start',
              inputBytes: Buffer.byteLength(promptText(args.prompt), 'utf8'),
              maxTokens: args.outputLimit,
            });
          }
          throw new Error('soft budget did not pause');
        }
        await args.onStep({
          type: 'call-start',
          inputBytes: Buffer.byteLength(promptText(args.prompt), 'utf8'),
          maxTokens: args.outputLimit,
        });
        persistedOutputs ||= outputSpecsFromPrompt(args.prompt);
        return {
          childId,
          text: JSON.stringify({
            summary: 'supervisor extended the budget and work completed',
            files: persistedOutputs.map((output) => ({ path: output.path, content: 'finished result\n' })),
          }),
          stopReason: 'completed',
          usage: { inputTokens: 11, outputTokens: 6 },
        };
      }
      if (args.role === 'supervisor') {
        supervisorCalls += 1;
        const childId = args.childId || 'supervisor-child';
        await args.onChild({ childId });
        await args.onStep({
          type: 'call-start',
          inputBytes: Buffer.byteLength(promptText(args.prompt), 'utf8'),
          maxTokens: args.outputLimit,
        });
        supervisorDecision = {
          decision: 'extend',
          reason: 'a staged progress artifact exists',
          instruction: 'finish the remaining file content',
        };
        return {
          childId,
          text: JSON.stringify(supervisorDecision),
          stopReason: 'completed',
          usage: { inputTokens: 5, outputTokens: 4 },
        };
      }
      throw new Error(`unexpected role ${args.role}`);
    },
    async send() {
      throw new Error('unexpected send');
    },
  };
  const svc = makeService({ ...environment, nativeAgents: adapter, host });
  serviceRef.current = svc;
  const runId = 'native-e2e-budget';

  try {
    await svc.planLock({
      workspaceRoot: environment.workspace,
      runId,
      plan: {
        version: 1,
        name: '预算暂停与监督扩展',
        tier: 'compact',
        limits: {
          maxCalls: 30,
          maxOutputTokensPerCall: 1024,
          maxTotalReservedOutputTokens: 32768,
        },
        tasks: [{
          id: 'budget-task',
          role: 'code',
          instruction: '先生成进度文件，再完成最终结果。',
          outputs: [{ path: 'src/result.txt', format: 'text' }],
        }],
      },
      userGoal: '验证软预算暂停可以被监督者的扩展决定恢复。',
      allowedReportOutputs: [],
      allowedApplyTargets: ['src/result.txt'],
      sessionId: host.session.id,
    });

    const executed = await svc.executeRun({
      workspaceRoot: environment.workspace,
      runId,
      parent: host.agent,
      sessionId: host.session.id,
      enableSandbox: false,
    });
    assert.equal(executed.ok, true);
    assert.equal(executed.stage, 'EXECUTED');
    assert.equal(executorCalls, 2);
    assert.equal(supervisorCalls, 1);
    assert.deepEqual(childIds, ['budget-child', 'budget-child']);
    assert.equal(supervisorDecision.decision, 'extend');

    const { events } = await (await svc.getRunLedger({ workspaceRoot: environment.workspace, runId })).read();
    assert.ok(events.some((event) => event.type === 'agent-progress' && event.taskId === 'budget-task'));
    assert.ok(events.some((event) => event.type === 'budget-paused' && event.reason === 'task-soft-limit'));
    assert.ok(events.some((event) => event.type === 'supervisor-action' && event.decision === 'extend'));
    await svc.closeRun({ workspaceRoot: environment.workspace, runId });
  } finally {
    await fs.rm(environment.root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('planned Python test is allowlisted while an undeclared test id is refused', async () => {
  const environment = await makeEnvironment();
  const host = createMockDshHost({ cwd: environment.workspace });
  const serviceRef = { current: null };
  let allowedTest;
  let unapprovedError;
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const source = 'def add(a, b):\n    return a + b\n';

  const adapter = {
    async run(args) {
      const childId = args.childId || 'test-child';
      await args.onChild({ childId });
      await args.onStep({
        type: 'call-start',
        inputBytes: Buffer.byteLength(promptText(args.prompt), 'utf8'),
        maxTokens: args.outputLimit,
      });
      if (args.role !== 'executor') throw new Error(`unexpected role ${args.role}`);
      await serviceRef.current.stageFile({ agentId: childId, file: 'src/math.py', content: source });
      allowedTest = await serviceRef.current.runPlannedTest({
        agentId: childId,
        testId: 'py-syntax',
        signal: new AbortController().signal,
      });
      try {
        await serviceRef.current.runPlannedTest({
          agentId: childId,
          testId: 'unapproved',
          signal: new AbortController().signal,
        });
      } catch (error) {
        unapprovedError = error;
      }
      return {
        childId,
        text: JSON.stringify({ summary: 'planned test allowlist checked', files: [{ path: 'src/math.py', content: source }] }),
        stopReason: 'completed',
        usage: { inputTokens: 8, outputTokens: 5 },
      };
    },
    async send() {
      throw new Error('unexpected send');
    },
  };
  const svc = makeService({ ...environment, nativeAgents: adapter, host });
  serviceRef.current = svc;
  const runId = 'native-e2e-tests';

  try {
    await svc.planLock({
      workspaceRoot: environment.workspace,
      runId,
      plan: {
        version: 1,
        name: '计划内 Python 测试白名单',
        tier: 'compact',
        tasks: [{
          id: 'math',
          role: 'code',
          instruction: '生成一个通过语法检查的 Python 文件。',
          outputs: [{ path: 'src/math.py', format: 'python' }],
        }],
        tests: [{
          id: 'py-syntax',
          taskId: 'math',
          command: python,
          args: ['-c', 'import ast; ast.parse(open("src/math.py", encoding="utf-8").read())'],
          cwd: '.',
          timeoutMs: 15000,
        }],
      },
      userGoal: '验证已声明测试可运行，未声明测试被拒绝。',
      allowedReportOutputs: [],
      allowedApplyTargets: ['src/math.py'],
      sessionId: host.session.id,
    });

    const executed = await svc.executeRun({
      workspaceRoot: environment.workspace,
      runId,
      parent: host.agent,
      sessionId: host.session.id,
      enableSandbox: false,
    });
    assert.equal(executed.ok, true);
    assert.equal(executed.stage, 'EXECUTED');
    assert.equal(allowedTest.ok, true);
    assert.equal(allowedTest.testId, 'py-syntax');
    assert.equal(unapprovedError.code, 'EPERMISSION');

    const { events } = await (await svc.getRunLedger({ workspaceRoot: environment.workspace, runId })).read();
    assert.ok(events.some((event) => event.type === 'test-result' && event.testId === 'py-syntax' && event.exitCode === 0));
    await svc.closeRun({ workspaceRoot: environment.workspace, runId });
  } finally {
    await fs.rm(environment.root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('Stage 2+3 modular run skips planner and reporter, queues messageTask, and refuses Stage 4', async () => {
  const environment = await makeEnvironment();
  const host = createMockDshHost({ cwd: environment.workspace });
  const serviceRef = { current: null };
  const calls = [];
  let queuedMessage;
  let peerPrompt;
  let unexpectedActivation;

  const adapter = {
    async run(args) {
      calls.push({ role: args.role, taskId: args.taskId, runInfo: args.runInfo });
      const childId = args.childId || `modular-${args.role}`;
      await args.onChild({ childId });
      await args.onStep({
        type: 'call-start',
        inputBytes: Buffer.byteLength(promptText(args.prompt), 'utf8'),
        maxTokens: args.outputLimit,
      });

      if (args.role === 'executor') {
        if (args.taskId === 'modular-build') {
          queuedMessage = await serviceRef.current.messageTask({
            agent: host.agent,
            agentId: childId,
            target: 'peer',
            message: 'checkpoint from the modular executor',
            signal: new AbortController().signal,
          });
        } else {
          peerPrompt = promptText(args.prompt);
        }
        const outputs = outputSpecsFromPrompt(args.prompt);
        return {
          childId,
          text: JSON.stringify({
            summary: 'modular executor completed',
            files: outputs.map((output) => ({ path: output.path, content: 'modular output\n' })),
          }),
          stopReason: 'completed',
          usage: { inputTokens: 7, outputTokens: 4 },
        };
      }
      if (args.role === 'reviewer') {
        return {
          childId,
          text: JSON.stringify({
            verdict: 'PASS',
            summary: 'modular Stage 3 passed',
            blocking_issues: [],
            non_blocking: [],
            evidence: ['checked src/modular.txt'],
          }),
          stopReason: 'completed',
          usage: { inputTokens: 6, outputTokens: 3 },
        };
      }
      unexpectedActivation = args.role;
      throw new Error(`unexpected activation ${args.role}`);
    },
    async send() {
      throw new Error('unexpected send');
    },
  };
  const svc = makeService({ ...environment, nativeAgents: adapter, host });
  serviceRef.current = svc;
  const runId = 'native-e2e-stage23';

  try {
    const locked = await svc.planLock({
      workspaceRoot: environment.workspace,
      runId,
      plan: {
        version: 1,
        name: '模块化二加三阶段',
        tier: 'compact',
        enabledStages: [2, 3],
        tasks: [{
          id: 'modular-build',
          role: 'code',
          instruction: '生成模块化输出并向 peer 发送一条协调消息。',
          outputs: [{ path: 'src/modular.txt', format: 'text' }],
        }, {
          id: 'peer',
          role: 'code',
          dependsOn: ['modular-build'],
          instruction: '接收前序节点的协调消息并生成 peer 输出。',
          outputs: [{ path: 'src/peer.txt', format: 'text' }],
        }],
      },
      userGoal: '验证 Stage 2+3 模块可独立运行，Stage 1 与 Stage 4 不可运行。',
      allowedReportOutputs: ['report.md'],
      allowedApplyTargets: ['src/modular.txt', 'src/peer.txt'],
      sessionId: host.session.id,
    });
    assert.deepEqual(locked.enabledStages, [2, 3]);
    assert.ok(!locked.planLocked);
    assert.equal(locked.lockedPlanner, undefined);

    const executed = await svc.executeRun({
      workspaceRoot: environment.workspace,
      runId,
      parent: host.agent,
      sessionId: host.session.id,
      enableSandbox: false,
    });
    assert.equal(executed.ok, true);
    assert.equal(executed.stage, 'EXECUTED');
    assert.deepEqual(queuedMessage.ok, true);
    assert.equal(queuedMessage.queued, true);
    assert.ok(Number.isSafeInteger(queuedMessage.seq));
    assert.match(peerPrompt, /checkpoint from the modular executor/);

    const passed = await svc.reviewRun({
      workspaceRoot: environment.workspace,
      runId,
      parent: host.agent,
      sessionId: host.session.id,
      reasoningEffort: 'high',
    });
    assert.equal(passed.ok, true);
    assert.equal(passed.stage, 'REVIEW_PASSED');

    await assert.rejects(
      svc.reportRun({
        workspaceRoot: environment.workspace,
        runId,
        parent: host.agent,
        sessionId: host.session.id,
      }),
      (error) => error.code === 'ESTAGE'
    );

    assert.equal(unexpectedActivation, undefined);
    assert.deepEqual(calls.map((call) => call.role), ['executor', 'executor', 'reviewer']);
    assert.deepEqual(calls.slice(0, 2).map((call) => call.taskId), ['modular-build', 'peer']);
    assert.equal(calls.some((call) => call.role === 'reporter' || call.role === 'planner'), false);

    const { events } = await (await svc.getRunLedger({ workspaceRoot: environment.workspace, runId })).read();
    assert.ok(events.some((event) => event.type === 'agent-message' &&
      event.taskId === 'modular-build' && event.target === 'peer' && event.status === 'queued'));
    await svc.closeRun({ workspaceRoot: environment.workspace, runId });
  } finally {
    await fs.rm(environment.root, { recursive: true, force: true, maxRetries: 3 });
  }
});
