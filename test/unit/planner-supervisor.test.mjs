import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFormationService } from '../../mcp/server.mjs';
import { createDshLlmBridge } from '../../src/host/dsh-llm-bridge.mjs';
import { createMockDshHost } from '../helpers/mock-dsh-host.mjs';
import { PREMIUM_STAGE_POLICY } from '../../src/core/model-router.mjs';

const sol = { provider: 'chatgpt', model: 'gpt-6.2-sol' };
const astra = { provider: 'chatgpt', model: 'gpt-6.2-astra' };
const actor = { id: 'planning-agent', session: { id: 'planning-session' } };
const plan = { version: 1, name: '规划监视最小验证', tier: 'compact', tasks: [
  { id: 't1', role: 'write', instruction: '写入简短测试记录', outputs: [{ path: 'result.txt', format: 'text' }] },
] };
const resultText = JSON.stringify({ summary: 'done', files: [{ path: 'result.txt', content: 'ready' }] });
const promptText = prompt => typeof prompt === 'string' ? prompt : prompt.map(block => block.text ?? '').join('\n');

async function fixture(t, nativeRun) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'planner-policy-'));
  t.after(() => fs.rm(root, { force: true, recursive: true, maxRetries: 3 }));
  const workspaceRoot = path.join(root, 'ws');
  await fs.mkdir(workspaceRoot);
  const host = createMockDshHost({ cwd: workspaceRoot });
  const svc = createFormationService({ embedded: true, enableSandbox: false,
    dshLlm: createDshLlmBridge(() => host.ctx.llm),
    env: { ...process.env, DSH_GEMINI_WORKFLOW_DATA: path.join(root, 'settings') },
    nativeAgents: { run: nativeRun },
  });
  const base = { workspaceRoot, runId: 'planner-policy-test' };
  const lock = options => svc.planLock({ ...base, plan, sessionId: actor.session.id, plannerAgentId: actor.id,
    sessionPlannerModel: sol, actualPlannerModel: sol, allowedApplyTargets: ['result.txt'], ...options });
  const supervise = options => svc.plannerSupervise({ ...base, agent: actor, modelSelection: sol, ...options });
  return { svc, base, lock, supervise };
}

async function settle(svc, base) {
  for (let i = 0; i < 250; ++i) {
    const status = await svc.getStatus(base);
    const operation = path.join(base.workspaceRoot, '.formation', 'runs', base.runId, '.operation');
    const busy = await fs.lstat(operation).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (!busy && !['RUNNING', 'PLANNED'].includes(status.stage)) return status;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.fail('did not settle');
}

async function submitStep(args) {
  await args.onStep({ inputBytes: 100 });
}

function childResult(args, text = resultText) {
  return { childId: args.childId || `child-${args.taskId}`, text, stopReason: 'completed', usage: { inputTokens: 1, outputTokens: 1 } };
}

test('compact native task reaches 12 requests with default I/O pools; explicit tighter pools still pause', async t => {
  for (const limits of [undefined, { maxTotalReservedOutputTokens: 32768 }]) {
    await t.test(limits ? 'explicit eight-request output budget' : 'default compact budget', async t => {
      const { svc, base, lock } = await fixture(t, async args => {
        assert.equal(args.role, 'executor');
        await args.onChild({ childId: 'budget-test-child' });
        for (let i = 0; i < 12; i += 1) await args.onStep({ inputBytes: 64 * 1024 });
        return childResult(args);
      });
      await lock({ plan: { ...plan, ...(limits ? { limits } : {}) } });
      const result = await svc.executeRun({ ...base, parent: actor, sessionId: actor.session.id });
      const calls = limits ? 8 : 12;
      assert.equal(result.stage, limits ? 'PAUSED' : 'EXECUTED');
      assert.deepEqual(result.usage, {
        calls, inputBytes: calls * 64 * 1024, outputTokensReserved: calls * 4096,
      });
      if (limits) {
        assert.equal(result.nodes[0].error.message, 'run-hard-limit');
        const { events } = await (await svc.getRunLedger(base)).read();
        assert.equal(events.findLast(event => event.type === 'budget-paused')?.limitCheck.metric,
          'maxTotalReservedOutputTokens');
      }
      await svc.closeRun(base);
    });
  }
});

test('planner supervision is opt-in, verifies runtime identity and disallows protected models', async t => {
  const { lock, supervise } = await fixture(t, () => assert.fail('must not activate'));
  await assert.rejects(lock({ supervisorMode: 'planner' }), { code: 'EPLANNERAGENTLOCKED' });
  await assert.rejects(lock({ supervisorMode: 'planner', lockPlannerAgent: false, actualPlannerModel: astra }), { code: 'EPLANNERLOCKED' });
  const locked = await lock();
  assert.equal(locked.modelProtection, PREMIUM_STAGE_POLICY);
  assert.equal(locked.supervisorMode, 'independent');
  assert.equal(locked.plannerAgentLocked, true);
  await assert.rejects(supervise({ action: 'inspect' }), { code: 'EPLANNERAGENTLOCKED' });
});

test('the same planner pauses at the model boundary, sends a bounded directive, resumes, and Sol can review', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const resumePrompts = [];
  const { svc, base, lock, supervise } = await fixture(t, async args => {
    await args.onChild({ childId: args.childId || `child-${args.taskId}` });
    await submitStep(args);
    if (args.role === 'reviewer') {
      assert.equal(args.model, 'gpt-6.2-sol');
      return childResult(args, JSON.stringify({ verdict: 'PASS', summary: 'ok', blocking_issues: [], non_blocking: [], evidence: ['checked'] }));
    }
    assert.equal(args.role, 'executor', 'must not spawn a substitute supervisor');
    if (args.childId) resumePrompts.push(promptText(args.prompt));
    else {
      entered.resolve();
      await release.promise;
      await submitStep(args); // refused before reservation after the explicit pause request
    }
    return childResult(args);
  });
  const locked = await lock({ lockPlannerAgent: false, supervisorMode: 'planner' });
  const running = svc.executeRun({ ...base, parent: actor, sessionId: actor.session.id, async: true });
  await running;
  await entered.promise;
  try {
    await assert.rejects(supervise({ action: 'pause', agent: { ...actor, id: 'other' } }), { code: 'EPLANNERAGENTLOCKED' });
    await assert.rejects(supervise({ action: 'pause', modelSelection: astra }), { code: 'EPLANNERLOCKED' });
    assert.equal((await supervise({ action: 'inspect' })).nativeBudget.calls, 1);
    assert.equal((await supervise({ action: 'pause' })).pauseRequested, true);
  } finally { release.resolve(); }
  const paused = await settle(svc, base);
  assert.equal(paused.stage, 'PAUSED');
  assert.equal(paused.lastError, 'planner-pause');
  await assert.rejects(supervise({ action: 'extend', taskId: 't1' }), { code: 'EEXTENSIONCEILING' });
  const directive = await supervise({ action: 'unblock', taskId: 't1', instruction: 'Return only the locked result.txt.' });
  assert.equal(directive.entry.decision, 'unblock');
  assert.equal(directive.entry.limits, undefined);
  await assert.rejects(supervise({ action: 'unblock', taskId: 't1', instruction: 'duplicate' }), { code: 'ESTAGE' });
  await supervise({ action: 'resume' });
  assert.equal((await settle(svc, base)).stage, 'EXECUTED');
  assert.match(resumePrompts[0], /Return only the locked result\.txt/);
  const passed = await svc.reviewRun({ ...base, parent: actor, sessionId: actor.session.id });
  assert.equal(passed.stage, 'REVIEW_PASSED');
  const manifest = JSON.parse(await fs.readFile(path.join(locked.runDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.planHash, locked.planHash);
  assert.deepEqual(manifest.allowedApplyTargets, ['result.txt']);
  await svc.closeRun(base);
});

test('planner can extend a soft pause with evidence without raising locked call, input, or output ceilings', async t => {
  const { svc, base, lock, supervise } = await fixture(t, async args => {
    assert.equal(args.role, 'executor');
    await args.onChild({ childId: args.childId || `child-${args.taskId}` });
    await submitStep(args);
    if (!args.childId) await submitStep(args);
    return childResult(args);
  });
  const locked = await lock({ lockPlannerAgent: false, supervisorMode: 'planner', plan: { ...plan, limits: { maxRounds: 1 } } });
  const paused = await svc.executeRun({ ...base, parent: actor, sessionId: actor.session.id });
  assert.equal(paused.nodes[0].error.message, 'task-soft-limit');
  await assert.rejects(supervise({ action: 'extend', taskId: 't1' }), { code: 'ESTAGE' });
  await svc.blackboardPost({ ...base, author: 'owner', taskId: 't1', text: 'Task has a pending draft ready for finalization.' });
  const action = await supervise({ action: 'extend', taskId: 't1' });
  assert.ok(action.entry.limits.currentMaxRounds > 1);
  assert.ok(action.entry.limits.currentMaxRounds <= locked.runtimeLimits.hardRoundCeiling);
  for (const key of ['currentMaxCalls', 'currentMaxTotalInputBytes', 'currentMaxTotalReservedOutputTokens']) {
    assert.equal(action.entry.limits[key], locked.runtimeLimits[key]);
  }
  await supervise({ action: 'resume' });
  assert.equal((await settle(svc, base)).stage, 'EXECUTED');
  await svc.closeRun(base);
});
