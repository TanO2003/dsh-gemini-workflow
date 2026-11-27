import assert from 'node:assert/strict';
import test from 'node:test';

import { createNativeAgents } from '../../src/host/native-agents.mjs';

function createHarness({
  parent = { id: 'parent-1', session: { id: 'parent-1', header: { cwd: '/work' } } },
  liveParent = true,
  childExists = false,
  startResult = {
    output: [{ type: 'text', text: 'done' }],
    stopReason: 'completed',
  },
  startBehavior = null,
  sendBehavior = null,
  resume = null,
} = {}) {
  const listeners = new Map();
  const agents = new Map();
  const sessions = new Map();
  const childSessionIds = new Set();
  const activations = [];
  const messages = [];
  const resumeCalls = [];
  const warnings = [];
  let resumeHandle = null;

  if (parent) {
    parent.session ||= { id: parent.id, header: { cwd: '/work' } };
    if (liveParent) agents.set(parent.id, parent);
  }
  if (childExists) childSessionIds.add('child-existing');

  function on(event, handler) {
    if (!listeners.has(event)) listeners.set(event, []);
    listeners.get(event).push(handler);
    return () => {
      const list = listeners.get(event);
      const index = list.indexOf(handler);
      if (index !== -1) list.splice(index, 1);
    };
  }

  function fireSession(childId, event) {
    const session = { id: childId, header: { id: childId } };
    for (const handler of [...(listeners.get('session/event') || [])]) handler(session, event);
  }

  async function fireLlmStream(options) {
    const handlers = [...(listeners.get('llm/stream') || [])];
    async function* terminal() {
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
    const dispatch = async (index) => {
      if (index >= handlers.length) return terminal();
      return await handlers[index](options, () => dispatch(index + 1));
    };
    const chunks = [];
    for await (const chunk of await dispatch(0)) chunks.push(chunk);
    return chunks;
  }

  async function fireAgentCreated(agent) {
    for (const handler of [...(listeners.get('agent/created') || [])]) {
      await handler({ agent, source: 'startup' });
    }
  }

  async function firePreStep({ agent, messages: rawMessages, effectiveMessages, turn = 1, step = 1, modelSelection = { provider: 'mock', model: 'role-model' } }) {
    const handlers = [...(listeners.get('agent/pre-step') || [])];
    const payload = {
      agent,
      messages: rawMessages ?? [{ role: 'user', content: [{ type: 'text', text: 'raw' }] }],
      turn,
      step,
      signal: new AbortController().signal,
      modelSelection,
    };
    let index = 0;
    const next = async () => {
      if (index < handlers.length) return handlers[index++](payload, next);
      return {
        kind: 'enter',
        messages: effectiveMessages ?? payload.messages,
      };
    };
    return next();
  }

  const ctx = {
    logger: {
      warn(message) {
        warnings.push(String(message));
      },
    },
    on,
    agents: {
      get(id) {
        return agents.get(id);
      },
      async resume(request) {
        resumeCalls.push(request);
        if (resume) return resume(request);
        resumeHandle = {
          agent: { id: request.resumeSessionId, session: { id: request.resumeSessionId, header: { cwd: '/work' } } },
          async dispose() {},
        };
        return resumeHandle;
      },
    },
    sessions: {
      get(id) {
        return sessions.get(id);
      },
    },
    sessionQuery: {
      async observeSession(id) {
        if (!childSessionIds.has(id)) throw new Error(`SESSION_QUERY_SESSION_NOT_FOUND:${id}`);
        return { async [Symbol.asyncDispose]() {} };
      },
    },
    subagents: {
      getProvider(name) {
        return name === 'spawn' ? { name: 'spawn' } : undefined;
      },
      async startActivation(spec) {
        assert.equal(childRoles.get(spec.childId), spec.label.split(':')[0]);
        activations.push(spec);
        const result = startBehavior
          ? await startBehavior(spec, { firePreStep, fireSession, fireLlmStream, fireAgentCreated })
          : startResult;
        return {
          childId: spec.childId,
          name: spec.name,
          result: Promise.resolve(result),
          async dispose() {},
        };
      },
      async sendMessage(sender, targetId, content, options) {
        messages.push({ sender, targetId, content, options });
        if (sendBehavior) await sendBehavior({ sender, targetId, content, options }, { fireSession });
        return 'message-1';
      },
      interrupt() {},
    },
  };

  const childRoles = new Map();
  return {
    ctx,
    parent,
    childRoles,
    activations,
    messages,
    resumeCalls,
    warnings,
    firePreStep,
    fireSession,
    fireLlmStream,
    fireAgentCreated,
    get resumeHandle() {
      return resumeHandle;
    },
  };
}

test('run starts a native child with maxTokens, role guard, image prompt, usage, and tool progress', async () => {
  const observations = [];
  const usageEvents = [];
  const harness = createHarness({
    startBehavior: async (spec, host) => {
      host.fireSession(spec.childId, { type: 'step/start', data: { turn: 1, step: 1 } });
      await host.fireLlmStream({
        sessionId: spec.childId,
        provider: 'mock-provider',
        model: 'mock-model',
        reasoningEffort: 'high',
        maxTokens: 512,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'complete derived history' }] }],
      });
      host.fireSession(spec.childId, {
        type: 'tool/call',
        data: { turn: 1, step: 1, callId: 'call-1', name: 'read' },
      });
      host.fireSession(spec.childId, {
        type: 'tool/result',
        data: { turn: 1, step: 1, callId: 'call-1' },
      });
      host.fireSession(spec.childId, {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: { content: [{ type: 'text', text: 'implemented' }] },
          usage: { inputTokens: 12, outputTokens: 7 },
        },
      });
      return {
        output: [{ type: 'text', text: 'implemented cleanly' }],
        stopReason: 'completed',
      };
    },
  });
  const adapter = createNativeAgents(harness.ctx, {
    childRoles: harness.childRoles,
    onEvent: (event) => observations.push(event),
  });

  const result = await adapter.run({
    sessionId: 'parent-1',
    childId: 'child-new',
    role: 'executor',
    taskId: 'task-1',
    provider: 'mock-provider',
    model: 'mock-model',
    reasoningEffort: 'high',
    cwd: '/work',
    prompt: [
      { type: 'text', text: 'inspect this' },
      { type: 'image', data: 'base64-image', mediaType: 'image/png' },
    ],
    outputLimit: 512,
    runInfo: { runId: 'run-1', runDir: '/run', wsRoot: '/work', stage: 2 },
    onChild: async (child) => {
      assert.equal(child.childId, 'child-new');
      assert.equal(child.reused, false);
    },
    onUsage: async (event) => {
      usageEvents.push(event);
    },
  });

  assert.deepEqual(result, {
    childId: 'child-new',
    text: 'implemented cleanly',
    stopReason: 'completed',
    usage: { inputTokens: 12, outputTokens: 7 },
  });
  assert.equal(harness.childRoles.get('child-new'), 'executor');
  const activation = harness.activations[0];
  assert.equal(activation.provider, 'spawn');
  assert.equal(activation.parent, harness.parent);
  assert.equal(activation.agentOptions.provider, 'mock-provider');
  assert.equal(activation.agentOptions.model, 'mock-model');
  assert.equal(activation.agentOptions.reasoningEffort, 'high');
  assert.equal(activation.agentOptions.maxTokens, 512);
  assert.equal(activation.prompt[1].type, 'image');
  assert.deepEqual(adapter.runContexts.get('executor:child-new').runInfo, {
    runId: 'run-1',
    runDir: '/run',
    wsRoot: '/work',
    stage: 2,
  });
  assert.equal(observations.some((event) => event.type === 'tool/start' && event.name === 'read'), true);
  assert.equal(observations.some((event) => event.type === 'tool/end' && event.ok === true), true);
  assert.equal(usageEvents.length, 1);
  assert.deepEqual(usageEvents[0].usage, { inputTokens: 12, outputTokens: 7 });
  assert.deepEqual(usageEvents[0].total, { inputTokens: 12, outputTokens: 7 });
  assert.equal(usageEvents[0].role, 'executor');
  assert.equal(usageEvents[0].taskId, 'task-1');
  await adapter.dispose();
});

test('hard onStep runs at the actual llm/stream boundary and rethrows the same EPAUSED after settlement', async () => {
  const paused = Object.assign(new Error('paused by budget monitor'), { code: 'EPAUSED' });
  let stepEvent;
  let streamError;
  let childReady = false;
  const requestMessages = [
    { role: 'system', content: [{ type: 'text', text: 'full system history' }] },
    { role: 'user', content: [{ type: 'text', text: 'all prior turns plus claimed message' }] },
  ];
  const tools = [{ name: 'read', description: 'read', parameters: { type: 'object' } }];
  const harness = createHarness({
    startBehavior: async (spec, host) => {
      assert.equal(childReady, true);
      host.fireSession(spec.childId, { type: 'step/start', data: { turn: 2, step: 3 } });
      try {
        await host.fireLlmStream({
          sessionId: spec.childId,
          provider: 'mock-provider',
          model: 'mock-model',
          reasoningEffort: 'high',
          maxTokens: 512,
          messages: requestMessages,
          system: 'runner system prompt',
          tools,
        });
      } catch (error) {
        streamError = error;
      }
      return { output: [], stopReason: 'error' };
    },
  });
  const adapter = createNativeAgents(harness.ctx, { childRoles: harness.childRoles });

  await assert.rejects(
    adapter.run({
      parent: harness.parent,
      childId: 'child-paused',
      role: 'reviewer',
      taskId: 'review-1',
      provider: 'mock-provider',
      model: 'mock-model',
      reasoningEffort: 'high',
      outputLimit: 512,
      prompt: 'review it',
      runInfo: { runId: 'run-2', stage: 3 },
      onChild: async () => {
        childReady = true;
      },
      onStep: async (event) => {
        stepEvent = event;
        throw paused;
      },
    }),
    (error) => {
      assert.equal(error, paused);
      assert.equal(error.code, 'EPAUSED');
      return true;
    }
  );

  assert.equal(streamError, paused);
  assert.equal(stepEvent.type, 'step');
  assert.equal(stepEvent.role, 'reviewer');
  assert.equal(stepEvent.taskId, 'review-1');
  assert.equal(stepEvent.runInfo.stage, 3);
  assert.equal(stepEvent.turn, 2);
  assert.equal(stepEvent.step, 3);
  assert.deepEqual(stepEvent.messages, requestMessages);
  assert.equal(stepEvent.system, 'runner system prompt');
  assert.equal(stepEvent.maxTokens, 512);
  assert.equal(stepEvent.modelSelection.reasoningEffort, 'high');
  assert.equal(
    stepEvent.inputBytes,
    Buffer.byteLength(
      JSON.stringify({ messages: requestMessages, system: 'runner system prompt', tools }),
      'utf8'
    )
  );
  await adapter.dispose();
});

test('known formation children without an active run cannot reach llm/stream or adapter send', async () => {
  const harness = createHarness();
  const adapter = createNativeAgents(harness.ctx, { childRoles: harness.childRoles });
  harness.childRoles.set('cold-child', 'executor');

  await assert.rejects(
    harness.fireLlmStream({
      sessionId: 'cold-child',
      provider: 'mock-provider',
      model: 'mock-model',
      maxTokens: 128,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'unbudgeted' }] }],
    }),
    (error) => error.code === 'ENOACTIVECONTEXT'
  );
  await assert.rejects(
    adapter.send({ from: harness.parent.id, to: 'cold-child', content: 'do not bypass' }),
    (error) => error.code === 'ENOACTIVECONTEXT'
  );
  await adapter.dispose();
});

test('llm/stream rejects request maxTokens drift from the bound output cap', async () => {
  let streamError;
  const harness = createHarness({
    startBehavior: async (spec, host) => {
      try {
        await host.fireLlmStream({
          sessionId: spec.childId,
          provider: 'mock-provider',
          model: 'mock-model',
          maxTokens: 1024,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'too much output allowed' }] }],
        });
      } catch (error) {
        streamError = error;
      }
      return { output: [], stopReason: 'error' };
    },
  });
  const adapter = createNativeAgents(harness.ctx, { childRoles: harness.childRoles });

  await assert.rejects(
    adapter.run({
      parent: harness.parent,
      childId: 'child-cap',
      role: 'executor',
      taskId: 'cap-task',
      provider: 'mock-provider',
      model: 'mock-model',
      outputLimit: 512,
      prompt: 'work',
      onStep: async () => {},
    }),
    (error) => error.code === 'EOUTPUTCAP'
  );
  assert.equal(streamError.code, 'EOUTPUTCAP');
  await adapter.dispose();
});

test('agent/created restores the persisted role, route, effort, and output cap before a cold child can step', async () => {
  const harness = createHarness();
  const adapter = createNativeAgents(harness.ctx, { childRoles: harness.childRoles });
  const restored = {
    id: 'restored-child',
    options: {},
    session: {
      id: 'restored-child',
      header: { id: 'restored-child', parentSession: 'parent-1' },
      snapshotEvents: () => [
        {
          type: 'subagent/descriptor',
          data: {
            version: 2,
            mode: 'continuable',
            provider: 'spawn',
            label: 'executor:task-restored',
            agentProvider: 'mock-provider',
            agentModel: 'mock-model',
            agentReasoningEffort: 'high',
          },
        },
        {
          type: 'request/header',
          data: { header: { config: { maxTokens: 321 } } },
        },
        {
          type: 'request/header',
          data: { header: { config: { maxTokens: 384000 }, adapterDefaults: { maxTokens: true } } },
        },
      ],
    },
  };

  await harness.fireAgentCreated(restored);
  assert.equal(harness.childRoles.get('restored-child'), 'executor');
  const binding = adapter.runContexts.get('executor:restored-child');
  assert.equal(binding.taskId, 'task-restored');
  assert.equal(binding.provider, 'mock-provider');
  assert.equal(binding.model, 'mock-model');
  assert.equal(binding.reasoningEffort, 'high');
  assert.equal(binding.outputLimit, 321);
  await assert.rejects(
    harness.fireLlmStream({
      sessionId: 'restored-child',
      provider: 'mock-provider',
      model: 'mock-model',
      reasoningEffort: 'high',
      maxTokens: 321,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'cold input' }] }],
    }),
    (error) => error.code === 'ENOACTIVECONTEXT'
  );
  await adapter.dispose();
});

test('existing child continues through sendMessage and retired native send is hard rejected', async () => {
  let childReady = false;
  let seenReady = false;
  const harness = createHarness({
    childExists: true,
    sendBehavior: async ({ targetId }, host) => {
      seenReady = childReady;
      await new Promise((resolve) => setTimeout(resolve, 0));
      host.fireSession(targetId, {
        type: 'assistant/message',
        data: {
          turn: 2,
          step: 1,
          message: { content: [{ type: 'text', text: 'continued result' }] },
          usage: { inputTokens: 4, outputTokens: 3 },
        },
      });
      host.fireSession(targetId, {
        type: 'turn/end',
        data: { turn: 2, reason: { kind: 'completed' } },
      });
    },
  });
  const adapter = createNativeAgents(harness.ctx, { childRoles: harness.childRoles });

  const result = await adapter.run({
    parent: harness.parent,
    sessionId: 'parent-1',
    childId: 'child-existing',
    role: 'reporter',
    taskId: 'report-1',
    provider: 'mock-provider',
    model: 'mock-model',
    prompt: 'continue the report',
    onChild: async (child) => {
      assert.equal(child.reused, true);
      childReady = true;
    },
  });

  assert.equal(harness.activations.length, 0);
  assert.equal(harness.messages.length, 1);
  assert.equal(seenReady, true);
  assert.deepEqual(result, {
    childId: 'child-existing',
    text: 'continued result',
    stopReason: 'completed',
    usage: { inputTokens: 4, outputTokens: 3 },
  });
  assert.equal(harness.childRoles.get('child-existing'), 'reporter');

  await assert.rejects(
    adapter.send({
      from: harness.parent.id,
      to: 'child-existing',
      content: 'ping',
    }),
    (error) => error.code === 'ENOACTIVECONTEXT'
  );
  await adapter.dispose();
});

test('adapter send is allowed while the target child has an active tracked run', async () => {
  let releaseStart;
  const startGate = new Promise((resolve) => {
    releaseStart = resolve;
  });
  const harness = createHarness({
    startBehavior: async () => {
      await startGate;
      return { output: [{ type: 'text', text: 'active done' }], stopReason: 'completed' };
    },
  });
  const adapter = createNativeAgents(harness.ctx, { childRoles: harness.childRoles });
  const running = adapter.run({
    parent: harness.parent,
    childId: 'active-child',
    role: 'executor',
    taskId: 'active-task',
    provider: 'mock-provider',
    model: 'mock-model',
    prompt: 'work',
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const sent = await adapter.send({ from: harness.parent.id, to: 'active-child', content: 'steer while active' });
  assert.deepEqual(sent, { messageId: 'message-1' });
  assert.equal(harness.messages[0].content[0].text, 'steer while active');
  releaseStart();
  await running;
  await adapter.dispose();
});

test('step callbacks never run for the root and concurrent cold parents coalesce to one resume', async () => {
  let releaseResume;
  const resumeGate = new Promise((resolve) => {
    releaseResume = resolve;
  });
  const resumeParent = { id: 'parent-cold', session: { id: 'parent-cold', header: { cwd: '/work' } } };
  let resumeHandle;
  const harness = createHarness({
    parent: resumeParent,
    liveParent: false,
    startResult: { output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' },
    resume: async () => {
      await resumeGate;
      resumeHandle = { agent: resumeParent, dispose: async () => { resumeHandle.disposed = true; } };
      return resumeHandle;
    },
  });

  let rootStepCalls = 0;
  const adapter = createNativeAgents(harness.ctx, { childRoles: harness.childRoles });
  const common = {
    sessionId: 'parent-cold',
    role: 'supervisor',
    taskId: 'supervise-1',
    provider: 'mock-provider',
    model: 'mock-model',
    prompt: 'supervise',
    onStep: async () => {
      rootStepCalls += 1;
    },
  };
  const first = adapter.run({ ...common, childId: 'child-a' });
  const second = adapter.run({ ...common, childId: 'child-b' });
  await new Promise((resolve) => setTimeout(resolve, 0));

  await harness.fireLlmStream({
    sessionId: resumeParent.id,
    provider: 'mock-provider',
    model: 'mock-model',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'root step' }] }],
  });
  assert.equal(rootStepCalls, 0);

  releaseResume();
  await Promise.all([first, second]);
  assert.equal(harness.resumeCalls.length, 1);
  assert.equal(resumeHandle.disposed, true);
  await adapter.dispose();
  assert.equal(resumeHandle.disposed, true);
});

test('native child keeps the bound cap after DSH loses the initial agent option and masks unrelated global tools', async () => {
  const initialTools = ['read', 'pwsh', 'plugin_manager', 'formation_stage_file', 'blackboard_read'];
  const childPolicy = new Map();
  const seen = [];
  const fakeAgent = (id, parentSession) => ({
    id,
    session: { id, header: { parentSession } },
    ctx: {
      effect(factory) { return factory(); },
      tools: {
        restrict({ allow }) {
          childPolicy.set(id, { ...childPolicy.get(id), allow });
          return () => { delete childPolicy.get(id).allow; };
        },
      },
      on(event, fn) {
        assert.equal(event, 'agent/request');
        childPolicy.set(id, { ...childPolicy.get(id), request: fn });
        return () => { delete childPolicy.get(id).request; };
      },
    },
  });
  const harness = createHarness({
    async startBehavior(spec, host) {
      const agent = fakeAgent(spec.childId, 'parent-1');
      await host.fireAgentCreated(agent);
      const policy = childPolicy.get(spec.childId);
      assert.deepEqual(policy?.allow, spec.label.startsWith('executor:') ? ['formation_stage_file', 'blackboard_read'] : []);
      const selected = Object.freeze({ provider: 'mock', model: 'role-model' });
      for (const seed of [{ ...selected, maxTokens: 4096 }, selected, { ...selected, maxTokens: 384000 }]) {
        const config = await policy.request({}, async () => seed);
        assert.deepEqual(config, { ...selected, maxTokens: 4096 });
        await host.fireLlmStream({ ...config, sessionId: spec.childId, tools: policy.allow.map(name => ({ name })) });
      }
      return { output: [], stopReason: 'completed' };
    },
  });
  harness.ctx.tools = { get: (name) => initialTools.includes(name) ? { name } : undefined };
  const adapter = createNativeAgents(harness.ctx, { childRoles: harness.childRoles });
  try {
    await harness.fireAgentCreated(fakeAgent('root', undefined));
    await harness.fireAgentCreated(fakeAgent('unrelated-child', 'parent-1'));
    assert.equal(childPolicy.size, 0);
    for (const role of ['executor', 'reviewer']) {
      await adapter.run({ sessionId: 'parent-1', childId: role, role, taskId: role, provider: 'mock', model: 'role-model',
        prompt: 'small test', outputLimit: 4096, onStep: event => { seen.push(event.maxTokens); } });
    }
    assert.deepEqual(seen, Array(6).fill(4096));
  } finally {
    await adapter.dispose();
  }
  assert.deepEqual([...childPolicy], [['executor', {}], ['reviewer', {}]]);
});
