// Native DSH host & client integration tests for `dsh-gemini-workflow`.
// Uses Node built-in test runner, mocked `ctx.llm` / `ctx.subagents`, and a Node `vm` client sandbox.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { apply as applyHost, Config, inject as hostInject, name as hostName } from '../lib/index.js';
import { stageExecutionContext } from '../src/core/model-router.mjs';
import { createDshLlmBridge } from '../src/host/dsh-llm-bridge.mjs';
import { createFormationToolGuard, extractApplyPatchPaths } from '../src/host/formation-guard.mjs';
import { installTurnGuard } from '../src/host/turn-guard.mjs';
import { createFormationService } from '../mcp/server.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');

async function mkWorkspace() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-gw-test-'));
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, '_work'), { recursive: true });
  await fs.mkdir(path.join(dir, '_plugin_data'), { recursive: true });
  await fs.writeFile(path.join(dir, '_work', 'spec.md'), '口径：保留两位小数。\n', 'utf8');
  await fs.writeFile(path.join(dir, 'src', 'app.js'), 'export const x = 1;\n', 'utf8');
  return dir;
}

const SAMPLE_PLAN = {
  version: 1,
  name: 'DSH 集成测试编队',
  tasks: [
    {
      id: 'impl',
      role: 'code',
      instruction: '生成纯函数 add(a, b)',
      inputs: [{ from: 'workspace', path: '_work/spec.md' }],
      outputs: [{ path: 'math.py', format: 'python', mustContain: ['def add'] }],
    },
  ],
};

function makeMockLlm({ reviewVerdict = 'PASS', summary = '验证通过' } = {}) {
  const calls = [];
  const llm = {
    async listProviders() {
      return [{ id: 'mock-dsh', name: 'Mock DSH Provider' }];
    },
    async listModels(provider) {
      if (provider !== 'mock-dsh') return [];
      return [
        { provider: 'mock-dsh', id: 'dsh-coder', name: 'DSH Coder' },
        { provider: 'mock-dsh', id: 'dsh-reviewer', name: 'DSH Reviewer' },
      ];
    },
    async *stream(opts) {
      calls.push({ provider: opts.provider, model: opts.model, system: opts.system });
      const sys = String(opts.system || '');
      let text;
      if (sys.includes('Reply with OK only') || String(opts.messages?.[0]?.content?.[0]?.text || '') === 'Ping') {
        text = 'OK';
      } else if (opts.model === 'dsh-reviewer' || sys.includes('blocking_issues') || sys.includes('审查')) {
        text = JSON.stringify({
          verdict: reviewVerdict,
          summary,
          blocking_issues: reviewVerdict === 'PASS' ? [] : ['存在未解决阻塞项'],
          non_blocking: [],
          evidence: ['impl/math.py 包含 def add'],
        });
      } else if (Array.isArray(opts.tools) && opts.tools.length > 0) {
        const hasToolResult = Array.isArray(opts.messages) && opts.messages.some((m) => m.role === 'tool');
        if (!hasToolResult) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' };
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: 'call_math_1',
              name: 'write_file',
              arguments: JSON.stringify({
                path: 'math.py',
                content: 'def add(a: int, b: int) -> int:\n    return a + b\n',
              }),
            },
          };
          yield {
            type: 'finish',
            reason: { kind: 'tool-calls' },
            usage: { inputTokens: 120, outputTokens: 40 },
          };
          return;
        }
        text = '已实现 add(a, b)';
      } else {
        text = JSON.stringify({
          summary: '已实现 add(a, b)',
          files: [
            {
              path: 'math.py',
              content: 'def add(a: int, b: int) -> int:\n    return a + b\n',
            },
          ],
        });
      }
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield {
        type: 'finish',
        reason: { kind: 'stop' },
        usage: { inputTokens: 120, outputTokens: 60 },
      };
    },
  };
  return { llm, calls };
}

function makeMockHostCtx({ cwd, llm = null, admitFn = null, spawnImpl = null } = {}) {
  const registeredTools = new Map();
  const guards = [];
  const promptSections = [];
  const skillProviders = [];
  const webRoutes = [];
  const preStepHandlers = [];
  const injectCallbacks = new Map();

  const session = { id: 'sess-main', header: { cwd } };
  const agent = { id: 'agent-main', session };
  const ownerAdmission = { peer: { principal: { kind: 'owner' }, signal: new AbortController().signal } };

  const ctx = {
    logger: {
      warn: () => {},
      info: () => {},
      error: () => {},
    },
    effect(fn) {
      const dispose = typeof fn === 'function' ? fn() : undefined;
      return typeof dispose === 'function' ? dispose : () => {};
    },
    inject(deps, cb) {
      for (const d of deps) injectCallbacks.set(d, cb);
      if (deps.includes('llm') && llm) {
        return cb({ ...ctx, llm });
      }
      if (deps.includes('workingDirectory')) {
        return cb({ ...ctx, workingDirectory: { get: (s) => s?.header?.cwd || cwd } });
      }
      if (deps.includes('subagents') && spawnImpl) {
        return cb({ ...ctx, subagents: ctx.subagents });
      }
      if (deps.includes('skills') || deps.includes('systemPrompt')) return cb(ctx);
      if (deps.includes('connection.authentication')) {
        return cb({ ...ctx, connection: ctx.connection });
      }
      return () => {};
    },
    get(key) {
      if (key === 'llm') return llm;
      if (key === 'workingDirectory') return { get: (s) => s?.header?.cwd || cwd };
      return undefined;
    },
    on(event, handler) {
      if (event === 'agent/pre-step') {
        preStepHandlers.push(handler);
        return () => {
          const i = preStepHandlers.indexOf(handler);
          if (i !== -1) preStepHandlers.splice(i, 1);
        };
      }
      if (event === 'subagent/provider-added' || event === 'subagent/provider-removed') {
        return () => {};
      }
      return () => {};
    },
    tools: {
      register(def) {
        registeredTools.set(def.name, def);
        return () => registeredTools.delete(def.name);
      },
      guard(fn) {
        guards.push(fn);
        return () => {
          const i = guards.indexOf(fn);
          if (i !== -1) guards.splice(i, 1);
        };
      },
    },
    systemPrompt: {
      section(def) {
        promptSections.push(def);
        return () => {
          const i = promptSections.indexOf(def);
          if (i !== -1) promptSections.splice(i, 1);
        };
      },
    },
    skills: {
      registerProvider(factory) {
        const provider = factory({ signal: undefined, invalidate: () => {} });
        skillProviders.push(provider);
        return () => {
          const i = skillProviders.indexOf(provider);
          if (i !== -1) skillProviders.splice(i, 1);
        };
      },
    },
    webServer: {
      register(route) {
        webRoutes.push(route);
        return () => {
          const i = webRoutes.indexOf(route);
          if (i !== -1) webRoutes.splice(i, 1);
        };
      },
    },
    connection: {
      admit: admitFn ? (request) => admitFn(request) ?? ownerAdmission : () => ownerAdmission,
    },
    llm,
    workingDirectory: { get: (s) => s?.header?.cwd || cwd },
    sessions: {
      list: () => [session],
      get: (id) => (id === session.id ? session : undefined),
    },
    subagents: spawnImpl
      ? {
          getProvider: (n) => (n === 'spawn' ? { name: 'spawn' } : undefined),
          startActivation: spawnImpl,
        }
      : undefined,
  };

  return {
    ctx,
    agent,
    session,
    registeredTools,
    guards,
    promptSections,
    skillProviders,
    webRoutes,
    preStepHandlers,
  };
}

function validateDshSchemaNode(node, loc = 'schema', seen = new Set()) {
  assert.ok(node && typeof node === 'object' && !Array.isArray(node), `${loc} must be an object`);
  assert.ok(!seen.has(node), `${loc} must not be circular`);
  seen.add(node);
  const allowed = new Set([
    'type',
    'oneOf',
    'properties',
    'required',
    'additionalProperties',
    'items',
    'enum',
    'const',
    'description',
    'title',
    'default',
    'examples',
  ]);
  for (const key of Object.keys(node)) {
    assert.ok(allowed.has(key), `${loc} uses unsupported keyword "${key}"`);
  }
  if (Object.hasOwn(node, 'required')) {
    assert.ok(Array.isArray(node.required), `${loc}.required must be an array`);
    const props = node.properties || {};
    for (const r of node.required) {
      assert.ok(Object.hasOwn(props, r), `${loc}.required("${r}") missing in properties`);
    }
  }
  if (Object.hasOwn(node, 'additionalProperties')) {
    assert.equal(typeof node.additionalProperties, 'boolean', `${loc}.additionalProperties must be boolean`);
  }
  if (node.properties && typeof node.properties === 'object') {
    for (const [k, v] of Object.entries(node.properties)) {
      validateDshSchemaNode(v, `${loc}.properties.${k}`, seen);
    }
  }
  if (node.items && typeof node.items === 'object') {
    validateDshSchemaNode(node.items, `${loc}.items`, seen);
  }
  if (Array.isArray(node.oneOf)) {
    node.oneOf.forEach((branch, idx) => validateDshSchemaNode(branch, `${loc}.oneOf[${idx}]`, seen));
  }
  seen.delete(node);
}

async function dispatchHttpRoute(handler, { method = 'GET', url, body = null, headers: customHeaders = {} } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1', ...(body === null ? {} : { 'content-type': 'application/json' }), ...customHeaders };
  const chunks = body !== null ? [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')] : [];
  req[Symbol.asyncIterator] = async function* () {
    for (const c of chunks) yield c;
  };
  req.iterator = req[Symbol.asyncIterator];

  let statusCode = 200;
  let headers = {};
  let rawBody = '';
  const res = {
    headersSent: false,
    set statusCode(code) {
      statusCode = code;
    },
    get statusCode() {
      return statusCode;
    },
    writeHead(code, hdrs) {
      statusCode = code;
      headers = hdrs || {};
      this.headersSent = true;
    },
    end(chunk = '') {
      rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    },
  };

  await handler(req, res);
  return { status: statusCode, headers, json: rawBody ? JSON.parse(rawBody) : null };
}

test('extractApplyPatchPaths parses add/update/move/delete headers and fails closed when empty', () => {
  assert.equal(extractApplyPatchPaths('').ok, false);
  assert.equal(extractApplyPatchPaths('not a patch header').ok, false);
  const parsed = extractApplyPatchPaths(
    [
      '*** Begin Patch',
      '*** Add File: src/new.js',
      '*** Update File: src/old.js',
      '*** Move to: src/renamed.js',
      '*** Delete File: src/dead.js',
      '*** End Patch',
    ].join('\n')
  );
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.paths, ['src/new.js', 'src/old.js', 'src/renamed.js', 'src/dead.js']);
});

test('formation-guard enforces 4-stage locks, SHA256 tampering checks, apply_patch, shell tools, and subagent roles', async () => {
  const ws = await mkWorkspace();
  const dataDir = path.join(ws, '_plugin_data');
  const { llm } = makeMockLlm();
  const dshLlm = createDshLlmBridge(() => llm);
  const svc = createFormationService({ env: { ...process.env, DSH_GEMINI_WORKFLOW_DATA: dataDir }, dshLlm });

  await svc.saveUserSettings({
    roles: {
      code: { channel: 'dsh-native', model: 'mock-dsh/dsh-coder' },
      review: { channel: 'dsh-native', model: 'mock-dsh/dsh-reviewer' },
    },
  });

  const childRoles = new Map();
  const guard = createFormationToolGuard({ childRoles });
  const mainAgent = { id: 'main', session: { id: 's-main', header: { cwd: ws } } };

  try {
    // 1. No active formation: normal workspace writes & shell allowed
    assert.equal(guard({ name: 'write', arguments: { file_path: path.join(ws, 'src', 'app.js') }, agent: mainAgent }), undefined);
    assert.equal(guard({ name: 'bash', arguments: { command: 'ls -la' }, agent: mainAgent }), undefined);

    // 2. Lock formation (Stage 1 -> LOCKED)
    const lockRes = await svc.planLock({
      workspaceRoot: ws,
      userGoal: '实现 add 函数并生成报告',
      plan: SAMPLE_PLAN,
      allowedReportOutputs: ['docs/final_report.md'],
      allowedApplyTargets: ['src/math.js'],
    });
    const runId = lockRes.runId;

    // Blocks writes across write/edit/apply_patch/str_replace_editor to business paths
    for (const call of [
      { name: 'write', arguments: { file_path: path.join(ws, 'src', 'app.js') } },
      { name: 'edit', arguments: { file_path: 'src/app.js' } },
      { name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: src/app.js\n*** End Patch' } },
      { name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Add File: _work/ok.md\n*** Move to: src/escape.js\n*** End Patch' } },
      { name: 'apply_patch', arguments: { input: 'malformed patch text' } },
      { name: 'str_replace_editor', arguments: { command: 'str_replace', path: 'src/app.js' } },
      { name: 'write', arguments: { file_path: path.join(ws, '.formation', 'active_run.json') } },
    ]) {
      const denied = guard({ ...call, agent: mainAgent });
      assert.ok(denied && denied.reason, `Expected guard to block ${call.name}`);
    }

    // Allows str_replace_editor view and _work/ writes during LOCKED stage
    assert.equal(guard({ name: 'str_replace_editor', arguments: { command: 'view', path: 'src/app.js' }, agent: mainAgent }), undefined);
    assert.equal(guard({ name: 'write', arguments: { file_path: path.join(ws, '_work', 'draft.md') }, agent: mainAgent }), undefined);

    // Blocks shell/terminal/run_code touching .formation or setting cwd inside .formation
    for (const shellCall of [
      { name: 'bash', arguments: { command: 'cat .formation/active_run.json' } },
      { name: 'pwsh', arguments: { command: 'Remove-Item .formation -Recurse' } },
      { name: 'terminal_open', arguments: { cwd: path.join(ws, '.formation', 'runs') } },
      { name: 'terminal_send', arguments: { input: 'rm -rf .formation\n' } },
      { name: 'run_code', arguments: { code: 'fs.readFileSync(".formation/active_run.json")' } },
      { name: 'pwsh', arguments: { command: 'Write-Output test' } },
    ]) {
      const denied = guard({ ...shellCall, agent: mainAgent });
      assert.equal(denied?.info?.code, 'FORMATION_CMD_DENIED', `Expected command denial for ${shellCall.name}`);
    }

    // 3. Stage 2 & Stage 3 over mocked dsh-native channel -> REVIEW_PASSED
    const execRes = await svc.executeRun({ workspaceRoot: ws, runId, isResume: false });
    assert.equal(execRes.stage, 'EXECUTED');
    const reviewRes = await svc.reviewRun({ workspaceRoot: ws, runId });
    assert.equal(reviewRes.stage, 'REVIEW_PASSED');

    // Stage 4: whitelisted report allowed, non-whitelisted target blocked
    assert.equal(
      guard({ name: 'write', arguments: { file_path: path.join(ws, 'docs', 'final_report.md') }, agent: mainAgent }),
      undefined
    );
    const blockedSourceWrite = guard({ name: 'write', arguments: { file_path: path.join(ws, 'src', 'app.js') }, agent: mainAgent });
    assert.equal(blockedSourceWrite?.info?.code, 'FORMATION_WRITE_DENIED');

    // 4. Hard-locked subagent roles
    const verifierAgent = { id: 'child-verifier', session: { id: 's-v', header: { cwd: ws } } };
    const scoutAgent = { id: 'child-scout', session: { id: 's-s', header: { cwd: ws } } };
    const reporterAgent = { id: 'child-reporter', session: { id: 's-r', header: { cwd: ws } } };
    childRoles.set('child-verifier', 'local-verifier');
    childRoles.set('child-scout', 'scout');
    childRoles.set('child-reporter', 'gemini-reporter');

    // local-verifier: read allowed, write/bash blocked
    assert.equal(guard({ name: 'read', arguments: { file_path: path.join(ws, '_work', 'spec.md') }, agent: verifierAgent }), undefined);
    assert.equal(guard({ name: 'write', arguments: { file_path: path.join(ws, '_work', 'x.md') }, agent: verifierAgent })?.info?.code, 'ROLE_READ_ONLY');
    assert.equal(guard({ name: 'bash', arguments: { command: 'pwd' }, agent: verifierAgent })?.info?.code, 'ROLE_READ_ONLY');

    // scout: only _work/ writes, constrained to the DSH filesystem tools
    assert.equal(guard({ name: 'write', arguments: { file_path: path.join(ws, '_work', 'scout_brief.md') }, agent: scoutAgent }), undefined);
    assert.equal(guard({ name: 'bash', arguments: { command: 'ls _work' }, agent: scoutAgent })?.info?.code, 'ROLE_SCOUT_LOCKED');
    assert.equal(guard({ name: 'write', arguments: { file_path: path.join(ws, 'docs', 'final_report.md') }, agent: scoutAgent })?.info?.code, 'ROLE_SCOUT_WRITE_DENIED');

    // gemini-reporter: drafts stay in _work/ until the owner confirms console writeback
    assert.equal(
      guard({ name: 'write', arguments: { file_path: path.join(ws, 'docs', 'final_report.md') }, agent: reporterAgent })?.info?.code,
      'FORMATION_REPORT_PREVIEW'
    );
    assert.equal(guard({ name: 'write', arguments: { file_path: path.join(ws, '_work', 'final_report.draft.md') }, agent: reporterAgent }), undefined);
    assert.equal(guard({ name: 'bash', arguments: { command: 'echo hi' }, agent: reporterAgent })?.info?.code, 'ROLE_REPORTER_LOCKED');

    // 5. Post-review artifact tampering triggers fail-closed hard block
    const isolatedMath = path.join(ws, '.formation', 'runs', runId, 'tasks', 'impl', 'math.py');
    await fs.writeFile(isolatedMath, 'def add(a, b):\n    return 42\n', 'utf8');
    const tamperedDeny = guard({ name: 'write', arguments: { file_path: path.join(ws, 'docs', 'final_report.md') }, agent: mainAgent });
    assert.ok(tamperedDeny && tamperedDeny.reason.includes('篡改'), `Expected tamper detection, got: ${JSON.stringify(tamperedDeny)}`);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('turn-guard caps Claude turns at 5 (warning at 4, block at 5, reject at 6), passes non-Claude, and honors [[UNLIMIT_TURNS]]', async () => {
  const { ctx, preStepHandlers } = makeMockHostCtx({ cwd: process.cwd() });
  const turnGuard = installTurnGuard(ctx, { claudeTurnGuard: true, claudeMaxSteps: 5, claudeUnlimitedCap: 15 });
  const guard = createFormationToolGuard({ getTurnToolBlockReason: turnGuard.getTurnToolBlockReason });
  assert.equal(preStepHandlers.length, 1);
  const preStep = preStepHandlers[0];

  const baseMessages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '分析项目架构' }] }];
  const next = async () => ({ kind: 'enter', messages: [...baseMessages] });

  // Non-Claude models pass >6 steps without warnings or rejections
  const deepseekAgent = { id: 'a-ds', session: { id: 's-ds', header: { cwd: process.cwd() } } };
  for (let step = 1; step <= 8; step++) {
    const res = await preStep(
      { agent: deepseekAgent, turn: 1, step, messages: baseMessages, modelSelection: { provider: 'deepseek', model: 'deepseek-chat' } },
      next
    );
    assert.equal(res.kind, 'enter');
    assert.equal(res.messages.length, 1);
    assert.equal(turnGuard.getTurnToolBlockReason(deepseekAgent), undefined);
  }

  // Claude model: steps 1-3 normal, 4 wrap-up, 5 tool block + warning, 6 reject
  const claudeAgent = { id: 'a-cl', session: { id: 's-cl', header: { cwd: process.cwd() } } };
  const claudeModel = { provider: 'anthropic', model: 'claude-sonnet-4-6' };

  for (let step = 1; step <= 3; step++) {
    const res = await preStep({ agent: claudeAgent, turn: 1, step, messages: baseMessages, modelSelection: claudeModel }, next);
    assert.equal(res.kind, 'enter');
    assert.equal(res.messages.length, 1);
    assert.equal(turnGuard.getTurnToolBlockReason(claudeAgent), undefined);
  }

  const s4 = await preStep({ agent: claudeAgent, turn: 1, step: 4, messages: baseMessages, modelSelection: claudeModel }, next);
  assert.equal(s4.kind, 'enter');
  assert.equal(s4.messages.length, 2);
  assert.equal(s4.messages[1].source?.kind, 'plugin:dsh-gemini-workflow');
  assert.match(s4.messages[1].content[0].text, /第 4\/5 步/);
  assert.equal(turnGuard.getTurnToolBlockReason(claudeAgent), undefined);

  const s5 = await preStep({ agent: claudeAgent, turn: 1, step: 5, messages: baseMessages, modelSelection: claudeModel }, next);
  assert.equal(s5.kind, 'enter');
  assert.equal(s5.messages.length, 2);
  assert.match(s5.messages[1].content[0].text, /第 5\/5 步/);
  const blockReason = turnGuard.getTurnToolBlockReason(claudeAgent);
  assert.ok(blockReason && blockReason.includes('5/5'));
  assert.equal(guard({ name: 'read', arguments: { file_path: 'README.md' }, agent: claudeAgent })?.info?.code, 'TURN_LIMIT_TEXT_ONLY');

  const s6 = await preStep({ agent: claudeAgent, turn: 1, step: 6, messages: baseMessages, modelSelection: claudeModel }, next);
  assert.deepEqual(s6, { kind: 'reject' });

  // Turn 2 resets step count & clears block
  const t2s1 = await preStep({ agent: claudeAgent, turn: 2, step: 1, messages: baseMessages, modelSelection: claudeModel }, next);
  assert.equal(t2s1.kind, 'enter');
  assert.equal(turnGuard.getTurnToolBlockReason(claudeAgent), undefined);

  // [[UNLIMIT_TURNS]] extends cap to 15 (rejects at 16)
  const unlimMsgs = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '[[UNLIMIT_TURNS]]\n跑完整分析' }] }];
  const unlimNext = async () => ({ kind: 'enter', messages: [...unlimMsgs] });
  const claudeUnlim = { id: 'a-unlim', session: { id: 's-u', header: { cwd: process.cwd() } } };
  for (let step = 1; step <= 15; step++) {
    const res = await preStep({ agent: claudeUnlim, turn: 1, step, messages: unlimMsgs, modelSelection: claudeModel }, unlimNext);
    assert.equal(res.kind, 'enter');
    assert.equal(turnGuard.getTurnToolBlockReason(claudeUnlim), undefined);
  }
  const s16 = await preStep({ agent: claudeUnlim, turn: 1, step: 16, messages: unlimMsgs, modelSelection: claudeModel }, unlimNext);
  assert.deepEqual(s16, { kind: 'reject' });
});

test('host apply() registers tools, valid schemas, expanded skills, rules, HTTP routes with auth fence, and locked subagent spawn', async () => {
  const ws = await mkWorkspace();
  const dataDir = path.join(ws, '_plugin_data');
  const { llm } = makeMockLlm();
  const spawnCalls = [];
  let guardResultDuringChild = 'not-checked';

  const hostMock = makeMockHostCtx({
    cwd: ws,
    llm,
    admitFn: (req) => (req.headers?.['x-deny'] === '1' ? { rejection: 403 } : undefined),
    spawnImpl: async (spec) => {
      spawnCalls.push(spec);
      // Verify childRoles lock is active while child activation runs
      const checkGuard = hostMock.guards[0];
      const childAgent = { id: spec.childId, session: { id: spec.childId, header: { cwd: ws } } };
      guardResultDuringChild = checkGuard({ name: 'write', arguments: { file_path: path.join(ws, 'src', 'app.js') }, agent: childAgent });
      return {
        childId: spec.childId,
        name: spec.name,
        result: Promise.resolve({
          output: [{ type: 'text', text: '侦察完成：_work/scout_brief.md' }],
          stopReason: 'completed',
        }),
        dispose: async () => {},
      };
    },
  });

  try {
    assert.equal(hostName, 'dsh-gemini-workflow');
    assert.ok(Array.isArray(hostInject) && hostInject.includes('tools') && hostInject.includes('webServer'));
    assert.ok(Config);

    applyHost(hostMock.ctx, {
      injectGlobalRules: true,
      registerSkills: true,
      claudeTurnGuard: true,
      claudeMaxSteps: 5,
      claudeUnlimitedCap: 15,
      dataDir,
    });

    // 1. 9 formation_* tools + 3 locked subagent tools, all passing DSH schema validation
    const expectedTools = [
      'formation_plan_lock',
      'formation_run',
      'formation_resume',
      'formation_review',
      'formation_apply',
      'formation_status',
      'formation_cancel',
      'formation_close',
      'formation_settings',
      'formation_scout',
      'formation_local_verifier',
      'formation_reporter',
    ];
    for (const toolName of expectedTools) {
      const def = hostMock.registeredTools.get(toolName);
      assert.ok(def, `Missing registered tool: ${toolName}`);
      validateDshSchemaNode(def.parameters, `${toolName}.parameters`);
      validateDshSchemaNode(def.output.schema, `${toolName}.output.schema`);
      assert.equal(typeof def.output.render, 'function');
    }

    // 2. Skills provider lists 6 skills & expands {{SKILL_DIR}} / {{PLUGIN_SKILLS_DIR}}
    assert.equal(hostMock.skillProviders.length, 1);
    const skillList = await hostMock.skillProviders[0].list();
    assert.equal(skillList.complete, true);
    assert.equal(skillList.candidates.length, 6);
    for (const cand of skillList.candidates) {
      const loaded = await hostMock.skillProviders[0].get(cand);
      assert.ok(loaded && typeof loaded.content === 'string' && loaded.content.length > 50);
      assert.ok(!loaded.content.includes('{{SKILL_DIR}}'), `${cand.name} has unexpanded {{SKILL_DIR}}`);
      assert.ok(!loaded.content.includes('{{PLUGIN_SKILLS_DIR}}'), `${cand.name} has unexpanded {{PLUGIN_SKILLS_DIR}}`);
    }

    // 3. System prompt global rules loaded with expanded skills dir
    assert.equal(hostMock.promptSections.length, 1);
    assert.equal(hostMock.promptSections[0].name, 'dsh-gemini-workflow:rules');
    assert.equal(hostMock.promptSections[0].interpolate, false);
    assert.ok(!hostMock.promptSections[0].text.includes('{{PLUGIN_SKILLS_DIR}}'));
    assert.ok(hostMock.promptSections[0].text.includes(path.join(PKG_ROOT, 'skills')));

    // 4. HTTP routes enforce admission fence & serve /formation/api/context and /formation/api/tool
    assert.equal(hostMock.webRoutes.length, 1);
    const handler = hostMock.webRoutes[0].handler;

    const reqDenied = new EventEmitter();
    reqDenied.method = 'GET';
    reqDenied.url = '/formation/api/context';
    reqDenied.headers = { 'x-deny': '1' };
    reqDenied[Symbol.asyncIterator] = async function* () {};
    let deniedStatus = 0;
    let deniedJson = null;
    await handler(reqDenied, {
      headersSent: false,
      set statusCode(c) {
        deniedStatus = c;
      },
      writeHead(c) {
        deniedStatus = c;
        this.headersSent = true;
      },
      end(b) {
        deniedJson = JSON.parse(b);
      },
    });
    assert.equal(deniedStatus, 403);
    assert.equal(deniedJson?.error?.code, 'EFORBIDDEN');

    const ctxRes = await dispatchHttpRoute(handler, {
      method: 'GET',
      url: '/formation/api/context?sessionId=sess-main',
    });
    assert.equal(ctxRes.status, 200);
    assert.equal(ctxRes.json.ok, true);
    assert.equal(ctxRes.json.sessionCwd, ws);
    assert.deepEqual(ctxRes.json.dshModels, ['mock-dsh/dsh-coder', 'mock-dsh/dsh-reviewer']);

    const settingsRes = await dispatchHttpRoute(handler, {
      method: 'POST',
      url: '/formation/api/tool',
      body: { name: 'formation_settings_get', arguments: {} },
    });
    assert.equal(settingsRes.status, 200);
    assert.equal(settingsRes.json.ok, true);
    assert.ok(settingsRes.json.result.channels['dsh-native']);

    const testChRes = await dispatchHttpRoute(handler, {
      method: 'POST',
      url: '/formation/api/tool',
      body: {
        name: 'formation_settings_test',
        arguments: { channelId: 'dsh-native', model: 'mock-dsh/dsh-coder' },
      },
    });
    assert.equal(testChRes.status, 200);
    assert.equal(testChRes.json.result.ok, true);

    // 5. Locked subagent spawn tool enforces runtime role lock & reporter blocks before REVIEW_PASSED
    const scoutTool = hostMock.registeredTools.get('formation_scout');
    const scoutOut = await scoutTool.execute({ task: '侦察 src', briefPath: '_work/scout_brief.md' }, { agent: hostMock.agent });
    assert.equal(scoutOut.ok, true);
    assert.equal(spawnCalls.length, 1);
    assert.equal(guardResultDuringChild?.info?.code, 'ROLE_SCOUT_WRITE_DENIED');

    // Plan lock + reporter refusal before REVIEW_PASSED
    const planTool = hostMock.registeredTools.get('formation_plan_lock');
    const locked = await planTool.execute(
      {
        userGoal: '测试 report 门禁',
        plan: SAMPLE_PLAN,
        allowedReportOutputs: ['docs/out.md'],
      },
      { agent: hostMock.agent }
    );
    const reporterTool = hostMock.registeredTools.get('formation_reporter');
    await assert.rejects(
      () => reporterTool.execute({ runId: locked.runId, task: '写报告' }, { agent: hostMock.agent }),
      /REVIEW_PASSED/
    );
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('built lib/client.js registers DSH slots, sends the selected session, and disposes cleanly', async () => {
  const clientCode = await fs.readFile(path.join(PKG_ROOT, 'lib', 'client.js'), 'utf8');
  const loaded = [];
  const activeTimers = new Set();
  const activeIntervals = new Set();
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loaded.push(entry);
        },
      },
      location: { href: 'dsh-app://app/' },
    },
    document: {
      baseURI: 'dsh-app://app/',
      body: { hasAttribute: () => false },
    },
    URL,
    AbortController,
    AbortSignal,
    setTimeout: (fn, ms, ...args) => {
      const id = setTimeout(fn, ms, ...args);
      id?.unref?.();
      activeTimers.add(id);
      return id;
    },
    clearTimeout: (id) => {
      activeTimers.delete(id);
      return clearTimeout(id);
    },
    setInterval: (fn, ms, ...args) => {
      const id = setInterval(fn, ms, ...args);
      id?.unref?.();
      activeIntervals.add(id);
      return id;
    },
    clearInterval: (id) => {
      activeIntervals.delete(id);
      return clearInterval(id);
    },
    console,
  };
  vm.createContext(sandbox);
  new vm.Script(clientCode, { filename: 'lib/client.js' }).runInContext(sandbox);

  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].id, 'dsh-gemini-workflow');

  let hookEffectCleanup = null;
  let currentRefValue = null;
  const slotsRegistered = [];
  const slotDisposers = [];

  const mockReact = {
    createElement(tag, props, ...children) {
      return { tag, props: props || {}, children };
    },
    useRef(init) {
      return { current: currentRefValue ?? init };
    },
    useEffect(fn) {
      hookEffectCleanup = fn;
    },
  };

  const clientExports = loaded[0].factory((id) => {
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected client dependency: ${id}`);
  });
  assert.equal(clientExports.name, 'dsh-gemini-workflow');
  assert.deepEqual(Array.from(clientExports.inject), ['slots', 'locale']);

  let uiVal = { sessionId: 'sess-2' };
  const uiListeners = new Set();
  const listListeners = new Set();
  const sessionsSnap = {
    ids: ['sess-1', 'sess-2'],
    byId: {
      'sess-1': { id: 'sess-1', cwd: '/tmp/ws-alpha' },
      'sess-2': { id: 'sess-2', cwd: '/tmp/ws-beta' },
    },
    phase: 'ready',
  };

  const effectDisposers = [];
  const mockClientCtx = {
    get(key) {
      if (key === 'uiSession') {
        return {
          current: {
            getSnapshot: () => uiVal,
            subscribe: (fn) => {
              uiListeners.add(fn);
              return () => uiListeners.delete(fn);
            },
          },
        };
      }
      return undefined;
    },
    locale: {
      register: () => () => {},
      bind: () => (k) => k,
    },
    sessions: {
      list: {
        getSnapshot: () => sessionsSnap,
        subscribe: (fn) => {
          listListeners.add(fn);
          return () => listListeners.delete(fn);
        },
      },
    },
    slots: {
      inject(_name, factory) {
        const d = factory();
        slotDisposers.push(d);
        return d;
      },
      register(desc, renderFn) {
        slotsRegistered.push({ desc, renderFn });
        return () => {};
      },
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') effectDisposers.push(d);
      return d;
    },
  };

  clientExports.apply(mockClientCtx);
  assert.deepEqual(
    slotsRegistered.map((s) => s.desc.name),
    ['conversation.view', 'settings.section.icon', 'settings.section']
  );

  const convSlot = slotsRegistered.find((s) => s.desc.name === 'conversation.view');
  assert.equal(typeof convSlot.desc.inject, 'function');
  assert.deepEqual({ ...convSlot.desc.inject('sess-1') }, { sessionId: 'sess-1' });

  const outerElem = convSlot.renderFn(convSlot.desc.inject('sess-2'));
  assert.equal(typeof outerElem.tag, 'function');
  assert.equal(outerElem.tag.name, 'FormationConsoleView');
  const innerElem = outerElem.tag(outerElem.props);
  assert.equal(innerElem.tag, 'div');

  // Inspect bridge created when ConsoleView's effect mounts via minimal shadow host
  const origDoc = sandbox.document;
  const fakeElements = [];
  sandbox.document = {
    ...origDoc,
    visibilityState: 'visible',
    activeElement: null,
    createElement: (tag) => {
      const node = {
        tagName: tag.toUpperCase(),
        className: '',
        textContent: '',
        innerHTML: '',
        value: '',
        dataset: {},
        children: [],
        scrollTop: 0,
        scrollHeight: 0,
        appendChild(c) {
          this.children.push(c);
          return c;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: () => null,
        contains: () => false,
        focus: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        remove: () => {},
      };
      fakeElements.push(node);
      return node;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const fetchCalls = [];
  sandbox.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), method: init?.method || 'GET' });
    if (String(url).includes('/formation/api/context')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          sessionCwd: '/tmp/ws-beta',
          dshModels: ['mock/m1'],
          dshProviders: [],
          recentWorkspaces: ['/tmp/ws-beta'],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        result: {
          ok: true,
          workspaceRoot: '/tmp/ws-beta',
          recentWorkspaces: ['/tmp/ws-beta'],
          runs: [],
          channels: {},
          roles: {},
          hostRoles: {},
          dshModels: ['mock/m1'],
          dshProviders: [],
        },
      }),
    };
  };

  const hostShadow = {
    innerHTML: '',
    children: [],
    appendChild(c) {
      this.children.push(c);
    },
  };
  const fakeHost = {
    shadowRoot: null,
    attributes: {},
    attachShadow() {
      this.shadowRoot = hostShadow;
      return hostShadow;
    },
    setAttribute(k, v) {
      this.attributes[k] = v;
    },
  };

  // Re-evaluate ConsoleView with useRef pre-bound to fakeHost
  let cleanupEffect = null;
  try {
    currentRefValue = fakeHost;
    outerElem.tag(outerElem.props);
    assert.equal(typeof hookEffectCleanup, 'function');
    cleanupEffect = hookEffectCleanup();
    assert.equal(fakeHost.shadowRoot, hostShadow);
    assert.equal(hostShadow.children.length, 2);
    assert.ok(hostShadow.children[0].textContent.includes(':host([data-theme="dark"])'));
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      fetchCalls.some((c) => c.url === 'dsh-app://app/formation/api/context?sessionId=sess-2'),
      `Expected context fetch for sess-2, got: ${JSON.stringify(fetchCalls)}`
    );

  } finally {
    if (typeof cleanupEffect === 'function') cleanupEffect();
    for (const id of activeIntervals) clearInterval(id);
    for (const id of activeTimers) clearTimeout(id);
  }
  assert.equal(uiListeners.size, 0);
  assert.equal(listListeners.size, 0);
});

test('dsh-native Stage 3 autoRoute + autoReview closes loop to REVIEW_PASSED without Codex CLI', async () => {
  const ws = await mkWorkspace();
  let reviewAttempt = 0;
  const mockLlm = {
    async listProviders() {
      return [{ id: 'mock-dsh', name: 'Mock DSH' }];
    },
    async listModels(provider) {
      if (provider !== 'mock-dsh') return [];
      return [
        { provider: 'mock-dsh', id: 'dsh-coder', name: 'Coder' },
        { provider: 'mock-dsh', id: 'dsh-reviewer', name: 'Reviewer' },
      ];
    },
    async *stream(opts) {
      const sys = String(opts.system || '');
      let text;
      if (sys.includes('blocking_issues') || opts.model === 'dsh-reviewer') {
        reviewAttempt += 1;
        text = reviewAttempt === 1
          ? JSON.stringify({
              verdict: 'BLOCK',
              summary: '首轮发现阻塞项',
              blocking_issues: [
                {
                  location: 'impl/math.py',
                  issue: '缺少 mul 函数',
                  impact: '功能不完整',
                  fix: '在 impl 任务补充 mul(a, b)',
                  taskIds: ['impl'],
                  kind: 'logic',
                },
              ],
              non_blocking: [],
              evidence: ['first review'],
            })
          : JSON.stringify({
              verdict: 'PASS',
              summary: '修复后通过审核',
              blocking_issues: [],
              non_blocking: [],
              evidence: ['math.py 含 def add 与 def mul'],
            });
      } else {
        text = JSON.stringify({
          summary: '已实现 add 与 mul',
          files: [
            {
              path: 'math.py',
              content:
                reviewAttempt === 0
                  ? 'def add(a: int, b: int) -> int:\n    return a + b\n'
                  : 'def add(a: int, b: int) -> int:\n    return a + b\n\ndef mul(a: int, b: int) -> int:\n    return a * b\n',
            },
          ],
        });
      }
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield {
        type: 'finish',
        reason: { kind: 'stop' },
        usage: { inputTokens: 120, outputTokens: 60 },
      };
    },
  };

  try {
    const svc = createFormationService({
      env: { ...process.env, DSH_GEMINI_WORKFLOW_DATA: path.join(ws, '_plugin_data') },
      dshLlm: createDshLlmBridge(() => mockLlm),
    });
    await svc.saveUserSettings({
      roles: {
        code: { channel: 'dsh-native', model: 'mock-dsh/dsh-coder' },
        review: { channel: 'dsh-native', model: 'mock-dsh/dsh-reviewer' },
      },
    });

    const lockRes = await svc.planLock({
      workspaceRoot: ws,
      userGoal: '实现并闭环审查 math.py',
      plan: SAMPLE_PLAN,
    });
    assert.ok(lockRes.runId);

    const runRes = await svc.executeRun({
      workspaceRoot: ws,
      runId: lockRes.runId,
      isResume: false,
      enableSandbox: false,
    });
    assert.equal(runRes.stage, 'EXECUTED');

    const firstRev = await svc.reviewRun({
      workspaceRoot: ws,
      runId: lockRes.runId,
    });
    assert.equal(firstRev.verdict, 'BLOCK');
    assert.equal(firstRev.stage, 'REVIEW_BLOCKED');

    const repairRes = await svc.executeRun({
      workspaceRoot: ws,
      runId: lockRes.runId,
      isResume: true,
      enableSandbox: false,
      autoRoute: true,
      autoReview: true,
      maxAutoRounds: 2,
    });
    assert.equal(repairRes.stage, 'REVIEW_PASSED');
    assert.equal(repairRes.review?.verdict, 'PASS');
    assert.equal(repairRes.autoRepairRounds, 1);
    assert.equal(reviewAttempt, 2);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('http routes fail closed when the host has no admission API', async () => {
  const ws = await mkWorkspace();
  const { llm } = makeMockLlm();
  const hostMock = makeMockHostCtx({ cwd: ws, llm });
  hostMock.ctx.connection = { someNewField: true };
  const origInject = hostMock.ctx.inject;
  hostMock.ctx.inject = (deps, cb) => {
    if (Array.isArray(deps) && deps.includes('connection.authentication')) {
      return cb({ ...hostMock.ctx, connection: hostMock.ctx.connection });
    }
    return origInject(deps, cb);
  };

  try {
    await applyHost(hostMock.ctx, { dataDir: path.join(ws, '_plugin_data') });
    assert.equal(hostMock.webRoutes.length, 1);
    const handler = hostMock.webRoutes[0].handler;
    const res = await dispatchHttpRoute(handler, {
      method: 'GET',
      url: '/formation/api/context',
    });
    assert.equal(res.status, 503);
    assert.equal(res.json.error.code, 'EUNAVAILABLE');
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('formation-guard always blocks .formation writes and commands even when inactive', async () => {
  const ws = await mkWorkspace();
  try {
    const guard = createFormationToolGuard({ childRoles: new Map() });
    const mainAgent = { id: 'main', session: { id: 's-main', header: { cwd: ws } } };
    const writeBlocked = guard({
      name: 'write',
      arguments: { file_path: path.join(ws, '.formation', 'fake_gate.json') },
      agent: mainAgent,
    });
    assert.equal(writeBlocked?.info?.code, 'FORMATION_WRITE_DENIED');

    const cmdBlocked = guard({
      name: 'bash',
      arguments: { command: 'cat .formation/active_run.json' },
      agent: mainAgent,
    });
    assert.equal(cmdBlocked?.info?.code, 'FORMATION_CMD_DENIED');
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('bundled v1.5 Python kits exist and no SKILL.md retains hardcoded .gemini/config/plugins path', async () => {
  const expectedKits = [
    'skills/cn-academic-docx/docx_kit.py',
    'skills/cn-academic-docx/docx_render.py',
    'skills/sci-plot/plot_kit.py',
    'skills/multi-agent-division/scripts/metrics_kit.py',
    'skills/multi-agent-division/scripts/pdf_index.py',
  ];
  for (const rel of expectedKits) {
    const st = await fs.stat(path.join(PKG_ROOT, rel));
    assert.ok(st.isFile() && st.size > 0, `Missing or empty kit: ${rel}`);
  }

  const skillEntries = await fs.readdir(path.join(PKG_ROOT, 'skills'), { withFileTypes: true });
  for (const ent of skillEntries) {
    if (!ent.isDirectory()) continue;
    const skillMd = path.join(PKG_ROOT, 'skills', ent.name, 'SKILL.md');
    try {
      const content = await fs.readFile(skillMd, 'utf8');
      assert.equal(
        content.includes('.gemini/config/plugins'),
        false,
        `Found hardcoded Antigravity plugin path in skills/${ent.name}/SKILL.md`
      );
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
});

test('spawnLockedChild always binds explicit agentOptions and Planner Lock excludes Opus/Astra after Stage 1 across tools, DSH stages, and llm/stream', async (t) => {
  const ws = await mkWorkspace();
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const dataDir = path.join(ws, '_plugin_data');

  const host = createMockDshHost({
    cwd: ws,
    defaultModel: { provider: 'antigravity', model: 'claude-opus-5-5' },
  });

  applyHost(host.ctx, {
    dataDir,
    enableSandbox: true,
    // Legacy raw-bridge fixture: fake agents have no native session events/completion.
    nativeSessions: false,
    models: {
      supervisor: 'Qwen Max',
    },
  });

  // 1. Pre-lock subagents with omitted provider/model MUST receive explicit agentOptions (never inherit Opus!)
  const scoutRes = await host.invokeTool('formation_scout', { task: '摸底工作区' });
  assert.equal(scoutRes.ok, true);
  assert.equal(host.subagentActivations.length, 1);
  assert.deepEqual(host.subagentActivations[0].agentOptions, {
    provider: 'paratera',
    model: 'DeepSeek-V4.1-Flash-1017',
  });
  assert.notEqual(host.subagentActivations[0].effectiveSelection.model, 'claude-opus-5-5');

  const verifierRes = await host.invokeTool('formation_local_verifier', { task: '核验 spec' });
  assert.equal(verifierRes.ok, true);
  assert.deepEqual(host.subagentActivations[1].agentOptions, {
    provider: 'chatgpt',
    model: 'gpt-6.2-sol',
  });

  // 2. Stage 1 planLock stamps manifest.planLocked + lockedPlanner (Opus) + Stage 1 audit entry
  const locked = await host.invokeTool('formation_plan_lock', {
    userGoal: '实现 add 函数并用 dsh-native Stage 2/3 执行与审查',
    plan: { ...SAMPLE_PLAN, tier: 'compact', tierReason: '单节点测试' },
    allowedReportOutputs: ['docs/final_report.md'],
    allowedApplyTargets: ['src/app.js'],
  });
  assert.equal(locked.planLocked, true);
  assert.equal(locked.lockedPlanner.canonicalId, 'claude-opus-5-5');

  const runDir = path.join(ws, '.formation', 'runs', locked.runId);
  const manifest = JSON.parse(await fs.readFile(path.join(runDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.planLocked, true);
  assert.equal(manifest.lockedPlanner.canonicalId, 'claude-opus-5-5');

  // 3. Post-lock subagent attempting Opus or alias MUST fail with EPLANNERLOCKED
  await assert.rejects(
    () => host.invokeTool('formation_scout', { task: '违规使用 Opus', provider: 'agy-link', model: 'Opus' }),
    (e) => e.code === 'EPLANNERLOCKED'
  );

  // 4. llm/stream hook blocks Opus inside active Stage 2/3/4/Supervisor contexts without calling provider
  const callsBeforeHookBlock = host.llmCalls.length;
  await assert.rejects(
    () =>
      stageExecutionContext.run({ runId: locked.runId, wsRoot: ws, runDir, stage: 2, role: 'code', agentId: 'bad-code' }, async () => {
        for await (const _chunk of host.ctx.llm.stream({
          provider: 'antigravity',
          model: 'claude-opus-5-5',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })) {
          /* unreachable */
        }
      }),
    (e) => e.code === 'EPLANNERLOCKED'
  );
  assert.equal(host.llmCalls[callsBeforeHookBlock].status, 'blocked');

  // Root human chat turn (outside stage context) remains unblocked
  const rootChunks = [];
  for await (const ch of host.ctx.llm.stream({
    provider: 'antigravity',
    model: 'claude-opus-5-5',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Ping' }] }],
  })) {
    rootChunks.push(ch);
  }
  assert.ok(rootChunks.some((c) => c.type === 'finish'));

  // 5. Stage 2 (dsh-native multi-round sandbox!) -> Stage 3 (dsh-native sol) -> Stage 4 (reporter)
  const runOut = await host.invokeTool('formation_run', { runId: locked.runId });
  assert.equal(runOut.ok, true);
  assert.equal(runOut.stage, 'EXECUTED');
  // Verify multi-round tool-calling sandbox ran over dsh-native
  assert.ok(host.llmCalls.some((c) => c.provider === 'paratera' && c.model === 'DeepSeek-V4.1-Flash-1017' && c.toolsCount > 0));

  const revOut = await host.invokeTool('formation_review', { runId: locked.runId });
  assert.equal(revOut.ok, true);
  assert.equal(revOut.stage, 'REVIEW_PASSED');
  assert.ok(host.llmCalls.some((c) => c.provider === 'chatgpt' && c.model === 'gpt-6.2-sol'));

  // Reporter attempting Opus alias is rejected with EPLANNERLOCKED
  await assert.rejects(
    () => host.invokeTool('formation_reporter', { runId: locked.runId, task: '违规写报告', model: 'Opus' }),
    (e) => e.code === 'EPLANNERLOCKED'
  );

  // Reporter with omitted provider/model explicitly binds Gemini 4 Neon
  const repOut = await host.invokeTool('formation_reporter', { runId: locked.runId, task: '生成最终报告' });
  assert.equal(repOut.ok, true);
  const repActivation = host.subagentActivations[host.subagentActivations.length - 1];
  assert.deepEqual(repActivation.agentOptions, {
    provider: 'antigravity',
    model: 'gemini-4-neon',
  });

  // 6. Inspect model_audit.jsonl: Stage 1, 2, 3, 4 present, blocked attempts recorded, zero post-Stage-1 completed Opus calls
  const auditLines = (await fs.readFile(path.join(runDir, 'model_audit.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.ok(auditLines.some((r) => r.stage === 1 && r.role === 'plan' && r.status === 'completed' && r.model === 'claude-opus-5-5'));
  assert.ok(auditLines.some((r) => r.stage === 2 && r.role === 'code' && r.status === 'completed'));
  assert.ok(auditLines.some((r) => r.stage === 3 && r.role === 'review' && r.status === 'completed'));
  assert.ok(auditLines.some((r) => r.stage === 4 && r.role === 'gemini-reporter' && r.status === 'completed'));
  assert.ok(auditLines.some((r) => r.status === 'blocked' && r.errorCode === 'EPLANNERLOCKED'));
  const postStage1CompletedOpus = auditLines.filter(
    (r) => r.stage !== 1 && r.status !== 'blocked' && /opus/i.test(r.model)
  );
  assert.equal(postStage1CompletedOpus.length, 0);

  // Check Cordis Config.models supervisor override reflected in settings
  const settingsOut = await host.invokeTool('formation_settings', {});
  assert.equal(settingsOut.supervisor.model, 'qwen-token-plan-cn/qwen4-max');

  await host.invokeTool('formation_close', { runId: locked.runId });

  // 7. Repeat Planner Lock with Astra (chatgpt/gpt-6.2-astra)
  host.setDefaultModel({ provider: 'chatgpt', model: 'gpt-6.2-astra' });
  const astraLock = await host.invokeTool('formation_plan_lock', {
    userGoal: 'Astra 锁定测试',
    plan: SAMPLE_PLAN,
    allowedReportOutputs: ['docs/final_report.md'],
  });
  assert.equal(astraLock.lockedPlanner.canonicalId, 'gpt-6.2-astra');
  await assert.rejects(
    () => host.invokeTool('formation_scout', { task: 'try astra', provider: 'chatgpt', model: 'Astra' }),
    (e) => e.code === 'EPLANNERLOCKED'
  );
});

test('src/client/console-css-inline.mjs exists for unbundled ESM imports', async () => {
  const mod = await import('../src/client/console-css-inline.mjs');
  assert.equal(typeof mod.CONSOLE_CSS, 'string');
});
