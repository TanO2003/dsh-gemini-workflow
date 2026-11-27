// DSH-native continuable role runners for the Formation workflow.
//
// This module deliberately uses the installed DSH 0.2.2-rc.5 seams:
// - ctx.subagents.startActivation / sendMessage for managed local children
// - ctx.agents.get / resume for a live or cold parent Agent
// - ctx.on('llm/stream') for hard budget checks on the fully assembled request
// - ctx.on('session/event') for usage, turn settlement, and tool progress

import { randomUUID } from 'node:crypto';
import { NATIVE_EXECUTOR_TOOL_NAMES } from './formation-guard.mjs';

const NATIVE_ROLES = new Set(['executor', 'reviewer', 'supervisor', 'reporter']);
const USAGE_KEYS = [
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
];

function nativeError(code, message, cause) {
  const error = cause === undefined ? new Error(message) : new Error(message, { cause });
  error.code = code;
  return error;
}

function bindingKey(role, childId) {
  return `${role}:${childId}`;
}

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw nativeError('EINVALIDARGUMENT', `native agent ${field} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeRole(value) {
  const role = requireNonEmptyString(value, 'role');
  if (!NATIVE_ROLES.has(role)) {
    throw nativeError(
      'EINVALIDROLE',
      `native agent role must be one of ${[...NATIVE_ROLES].join(', ')}; received ${JSON.stringify(role)}`
    );
  }
  return role;
}

function normalizeContent(value, field = 'content') {
  if (typeof value === 'string') {
    if (value.trim() === '') {
      throw nativeError('EINVALIDARGUMENT', `native agent ${field} must not be empty`);
    }
    return [{ type: 'text', text: value }];
  }

  if (!Array.isArray(value) || value.length === 0) {
    throw nativeError('EINVALIDARGUMENT', `native agent ${field} must be a string or a non-empty ContentBlock[]`);
  }

  return value.map((block) => {
    if (!block || typeof block !== 'object' || typeof block.type !== 'string') {
      throw nativeError('EINVALIDARGUMENT', `native agent ${field} contains an invalid ContentBlock`);
    }
    return { ...block };
  });
}

function normalizeRunInfo(value) {
  if (value === undefined || value === null) return Object.freeze({});
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw nativeError('EINVALIDARGUMENT', 'native agent runInfo must be an object when provided');
  }

  const runInfo = {};
  for (const key of ['runId', 'runDir', 'wsRoot', 'stage']) {
    if (value[key] !== undefined) runInfo[key] = value[key];
  }
  return Object.freeze(runInfo);
}

function normalizeOutputLimit(value) {
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw nativeError('EINVALIDARGUMENT', 'native agent outputLimit must be a positive safe integer');
  }
  return value;
}

function normalizeReasoningEffort(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw nativeError('EINVALIDARGUMENT', 'native agent reasoningEffort must be a non-empty string');
  }
  return value.trim();
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function assistantText(message) {
  return contentText(message?.content).trim();
}

function normalizeUsage(value) {
  if (!value || typeof value !== 'object') return undefined;
  const usage = {};
  for (const key of USAGE_KEYS) {
    if (Number.isFinite(value[key])) usage[key] = value[key];
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function mergeUsage(total, next) {
  if (!next) return total;
  const merged = { ...(total || {}) };
  for (const key of USAGE_KEYS) {
    if (next[key] !== undefined) merged[key] = (merged[key] || 0) + next[key];
  }
  return merged;
}

function measureRequest(options) {
  try {
    return {
      ok: true,
      bytes: Buffer.byteLength(JSON.stringify({
        messages: options?.messages ?? [],
        system: options?.system,
        tools: options?.tools,
        toolHistory: options?.toolHistory,
      }), 'utf8'),
    };
  } catch (error) {
    return { ok: false, error };
  }
}

function isStepRejection(value) {
  return value === false || value === 'reject' || value?.kind === 'reject';
}

function stopReasonFromTurn(reason) {
  switch (reason?.kind) {
    case 'completed':
      return 'completed';
    case 'aborted':
    case 'interrupted':
      return 'aborted';
    case 'max-tokens':
      return 'max-tokens';
    default:
      return 'error';
  }
}

async function disposeObservation(observation) {
  if (!observation) return;
  const dispose = observation[Symbol.asyncDispose] ?? observation.dispose;
  if (typeof dispose === 'function') await dispose.call(observation);
}

async function safeNotify(handler, payload, ctx) {
  if (typeof handler !== 'function') return;
  try {
    await handler(payload);
  } catch (error) {
    ctx?.logger?.warn?.(`[native-agents] observer failed: ${error?.message || String(error)}`);
  }
}

/**
 * Build a DSH-native role runner around the installed AgentRegistry and SubagentRuntime.
 *
 * @param {object} ctx DSH host context.
 * @param {object} options
 * @param {Map<string,string>} options.childRoles Shared role map used by the host tool guard.
 * @param {(sessionId:string)=>object|Promise<object|undefined>} [options.getAgent] Lazy live-agent lookup.
 * @param {(event:object)=>void|Promise<void>} [options.onEvent] Lightweight lifecycle observer for
 * `child/start`, `child/end`, `child/error`, `tool/start`, and `tool/end` events.
 */
export function createNativeAgents(ctx, { childRoles, getAgent, onEvent } = {}) {
  if (!ctx?.subagents || typeof ctx.subagents.startActivation !== 'function') {
    throw nativeError('EUNSUPPORTED', 'native agents require the DSH subagents service');
  }
  if (!(childRoles instanceof Map)) {
    throw nativeError('EINVALIDARGUMENT', 'createNativeAgents requires the host childRoles Map');
  }

  const runContexts = new Map();
  const childBindings = new Map();
  const activeRuns = new Map();
  const parentResumes = new Map();
  const parentHandles = new Map();
  const parentUseCounts = new Map();
  const restorePromises = new Map();
  const disposers = [];
  const childPolicies = new Map();
  let disposed = false;

  async function emit(event) {
    await safeNotify(onEvent, event, ctx);
  }

  function removeOwnedBinding(childId, role) {
    const binding = childBindings.get(childId);
    if (!binding) return;
    childBindings.delete(childId);
    runContexts.delete(binding.key);
    if (childRoles.get(childId) === role) childRoles.delete(childId);
  }

  function bindChild({
    childId, role, taskId, provider, model, reasoningEffort, outputLimit, runInfo, parent, reused,
  }) {
    const existing = childBindings.get(childId);
    if (existing && existing.role !== role) {
      throw nativeError(
        'EROLEMISMATCH',
        `native child ${childId} is already bound to role ${existing.role}; refusing role ${role}`
      );
    }
    const hostRole = childRoles.get(childId);
    if (hostRole && hostRole !== role) {
      throw nativeError(
        'EROLEMISMATCH',
        `native child ${childId} already has host role ${hostRole}; refusing role ${role}`
      );
    }

    const key = bindingKey(role, childId);
    const parentSessionId = parent?.session?.id || parent?.id || null;
    const binding = Object.freeze({
      key,
      childId,
      agentId: childId,
      role,
      taskId,
      provider,
      model,
      reasoningEffort,
      outputLimit,
      parentSessionId,
      runInfo,
      reused,
    });
    childBindings.set(childId, binding);
    runContexts.set(key, binding);
    childRoles.set(childId, role);
    return binding;
  }

  async function resolveParent({ parent, sessionId, signal }) {
    if (parent) {
      if (!parent.id) throw nativeError('EINVALIDARGUMENT', 'native agent parent must be a live Agent');
      return parent;
    }

    const parentSessionId = requireNonEmptyString(sessionId, 'sessionId');
    const live = ctx.agents?.get?.(parentSessionId);
    if (live) return live;

    if (typeof getAgent === 'function') {
      const resolved = await getAgent(parentSessionId);
      const agent = resolved?.agent || resolved;
      if (agent?.id) {
        const verified = ctx.agents?.get?.(agent.id);
        if (verified) return verified;
        if (typeof ctx.agents?.get !== 'function') return agent;
      }
    }

    const cachedHandle = parentHandles.get(parentSessionId);
    if (cachedHandle?.agent) return cachedHandle.agent;

    const inFlight = parentResumes.get(parentSessionId);
    if (inFlight) return inFlight;

    if (typeof ctx.agents?.resume !== 'function') {
      throw nativeError('EAGENTNOTFOUND', `no live Agent for session ${parentSessionId}`);
    }

    const resume = (async () => {
      const handle = await ctx.agents.resume({
        resumeSessionId: parentSessionId,
        ...(signal ? { signal } : {}),
      });
      if (!handle?.agent?.id) {
        throw nativeError('EAGENTNOTFOUND', `cold Agent resume returned no Agent for ${parentSessionId}`);
      }
      parentHandles.set(parentSessionId, handle);
      return handle.agent;
    })();
    parentResumes.set(parentSessionId, resume);
    try {
      return await resume;
    } finally {
      if (parentResumes.get(parentSessionId) === resume) parentResumes.delete(parentSessionId);
    }
  }

  async function releaseParent(parentSessionId) {
    if (!parentSessionId) return;
    const remaining = (parentUseCounts.get(parentSessionId) || 1) - 1;
    if (remaining > 0) {
      parentUseCounts.set(parentSessionId, remaining);
      return;
    }
    parentUseCounts.delete(parentSessionId);
    const handle = parentHandles.get(parentSessionId);
    if (!handle) return;
    parentHandles.delete(parentSessionId);
    await handle.dispose().catch((error) => {
      ctx?.logger?.warn?.(`[native-agents] parent dispose failed: ${error?.message || String(error)}`);
    });
  }

  async function sessionArtifactExists(childId) {
    if (ctx.agents?.get?.(childId)) return true;
    if (ctx.sessions?.get?.(childId)) return true;
    if (typeof ctx.sessionQuery?.observeSession !== 'function') return false;

    let observation;
    try {
      observation = await ctx.sessionQuery.observeSession(childId);
      return true;
    } catch {
      return false;
    } finally {
      await disposeObservation(observation).catch(() => undefined);
    }
  }

  async function childSessionExists(childId) {
    return childBindings.has(childId) || (await sessionArtifactExists(childId));
  }

  function descriptorFromEvents(events) {
    if (!Array.isArray(events)) return undefined;
    return [...events].reverse().find((event) => event?.type === 'subagent/descriptor')?.data;
  }

  function requestMaxTokensFromEvents(events) {
    if (!Array.isArray(events)) return undefined;
    // Ignore adapter-populated fallback values recorded by older resumed agents.
    for (let i = events.length - 1; i >= 0; i--) {
      const entry = events[i];
      if (entry?.type !== 'request/header') continue;
      const header = entry.data?.header;
      const maxTokens = header?.config?.maxTokens;
      if (header?.adapterDefaults?.maxTokens !== true && Number.isSafeInteger(maxTokens) && maxTokens > 0) {
        return maxTokens;
      }
    }
    return undefined;
  }

  async function restoreChildRole(childId, liveAgentOverride = undefined) {
    if (!childId) return undefined;
    const knownRole = childRoles.get(childId);
    if (knownRole) return knownRole;
    if (restorePromises.has(childId)) return restorePromises.get(childId);

    const restore = (async () => {
      let liveAgent = liveAgentOverride || ctx.agents?.get?.(childId);
      let events = liveAgent?.session?.snapshotEvents?.();
      let observation;
      let header = liveAgent?.session?.header;
      if (!Array.isArray(events) && typeof ctx.sessionQuery?.observeSession === 'function') {
        try {
          observation = await ctx.sessionQuery.observeSession(childId);
          events = observation.events;
          header = observation.header;
          liveAgent ||= ctx.agents?.get?.(childId);
        } catch {
          return undefined;
        }
      }

      try {
        const descriptor = descriptorFromEvents(events);
        if (descriptor?.mode !== 'continuable' || typeof descriptor.label !== 'string') return undefined;
        const separator = descriptor.label.indexOf(':');
        if (separator <= 0) return undefined;
        const role = descriptor.label.slice(0, separator);
        const taskId = descriptor.label.slice(separator + 1);
        if (!NATIVE_ROLES.has(role) || !taskId) return undefined;

        const existing = childBindings.get(childId);
        if (existing) return existing.role;

        const provider = descriptor.agentProvider || liveAgent?.options?.provider;
        const model = descriptor.agentModel || liveAgent?.options?.model;
        if (!provider || !model) return undefined;
        const reasoningEffort = descriptor.agentReasoningEffort || liveAgent?.options?.reasoningEffort;
        const outputLimit = requestMaxTokensFromEvents(events) || liveAgent?.options?.maxTokens;
        const binding = bindChild({
          childId,
          role,
          taskId,
          provider,
          model,
          reasoningEffort,
          outputLimit,
          runInfo: Object.freeze({}),
          parent: header?.parentSession ? { session: { id: header.parentSession } } : null,
          reused: true,
        });
        void emit({
          type: 'child/restored',
          childId,
          agentId: childId,
          role,
          taskId,
          provider,
          model,
          reasoningEffort,
          outputLimit,
          runInfo: binding.runInfo,
        });
        return role;
      } finally {
        await disposeObservation(observation).catch(() => undefined);
      }
    })();
    restorePromises.set(childId, restore);
    try {
      return await restore;
    } finally {
      if (restorePromises.get(childId) === restore) restorePromises.delete(childId);
    }
  }

  function installChildPolicy(agent, role) {
    const agentCtx = agent?.ctx;
    if (!NATIVE_ROLES.has(role) || !agentCtx || childPolicies.has(agent)) return;
    const childId = agent.session?.id ?? agent.id;
    const allow = role === 'executor' ? NATIVE_EXECUTOR_TOOL_NAMES.filter(name => ctx.tools?.get(name)) : [];
    const dispose = agentCtx.effect(() => {
      // Restrictions take effect before AgentLoop resolves the first step's tool set.
      // The existing execution guard remains authoritative for all calls.
      const unrestrict = agentCtx.tools.restrict({ allow });
      let offRequest;
      try {
        offRequest = agentCtx.on('agent/request', async (event, next) => {
          const config = await next();
          if (event?.agent && event.agent !== agent) return config;
          const limit = activeRuns.get(childId)?.outputLimit;
          // A resumed loop can lose the spawn-time AgentOptions.maxTokens. Set
          // it before DSH prepares/logs the request, not on the frozen stream request.
          return limit === undefined || config.maxTokens === limit ? config : { ...config, maxTokens: limit };
        });
      } catch (error) {
        unrestrict();
        throw error;
      }
      return () => {
        childPolicies.delete(agent);
        offRequest();
        unrestrict();
      };
    }, 'formation: native child request policy');
    childPolicies.set(agent, dispose);
  }

  const offAgentCreated = ctx.on('agent/created', async ({ agent }) => {
    if (!agent?.session?.header?.parentSession) return;
    let role;
    try {
      role = await restoreChildRole(agent?.session?.id ?? agent?.id, agent);
    } catch (error) {
      ctx?.logger?.warn?.(`[native-agents] child role restore failed: ${error?.message || String(error)}`);
      return;
    }
    installChildPolicy(agent, role);
  });
  if (typeof offAgentCreated === 'function') disposers.push(offAgentCreated);

  function requestPolicyError(record, code, message) {
    const error = nativeError(code, message);
    record.pendingError ||= error;
    return record.pendingError;
  }

  const offLlmStream = ctx.on('llm/stream', async function* (options, next) {
    // AgentLoop stamps the child Session id on every loop-built request. That
    // semantic field is the reliable scope; no global or ambient fallback.
    const childId = options?.sessionId;
    let record = childId ? activeRuns.get(childId) : undefined;
    if (!record && childId) {
      const live = ctx.agents?.get?.(childId);
      if (childRoles.has(childId) || live?.session?.header?.parentSession) {
        await restoreChildRole(childId);
      }
      const restoredRole = childRoles.get(childId);
      if (restoredRole && NATIVE_ROLES.has(restoredRole)) {
        throw nativeError(
          'ENOACTIVECONTEXT',
          `native child ${childId} has role ${restoredRole} but no active tracked run; refusing an unbudgeted model request`
        );
      }
      return yield* await next();
    }
    if (!record) return yield* await next();

    if (record.provider && options.provider !== record.provider) {
      throw requestPolicyError(
        record,
        'EROUTEVIOLATION',
        `native child ${childId} requested provider ${options.provider}; bound provider is ${record.provider}`
      );
    }
    if (record.model && options.model !== record.model) {
      throw requestPolicyError(
        record,
        'EROUTEVIOLATION',
        `native child ${childId} requested model ${options.model}; bound model is ${record.model}`
      );
    }
    if (record.reasoningEffort !== undefined && options.reasoningEffort !== record.reasoningEffort) {
      throw requestPolicyError(
        record,
        'EREASONINGFIXED',
        `native child ${childId} reasoning effort is fixed at ${record.reasoningEffort}`
      );
    }
    if (record.outputLimit !== undefined && options.maxTokens !== record.outputLimit) {
      throw requestPolicyError(
        record,
        'EOUTPUTCAP',
        `native child ${childId} request maxTokens must equal the bound output limit ${record.outputLimit}`
      );
    }
    if (typeof record.onStep !== 'function') return yield* await next();

    const measurement = measureRequest(options);
    if (!measurement.ok) {
      throw requestPolicyError(
        record,
        'EINPUTBYTES',
        `native agent could not serialize the actual request for ${childId}`
      );
    }

    record.stepCount += 1;
    const stepEvent = {
      type: 'step',
      childId,
      agentId: childId,
      role: record.role,
      taskId: record.taskId,
      provider: options.provider,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
      runInfo: record.runInfo,
      turn: record.currentTurn,
      step: record.currentStep,
      stepIndex: record.stepCount,
      inputBytes: measurement.bytes,
      maxTokens: options.maxTokens,
      messages: options.messages,
      system: options.system,
      tools: options.tools,
      toolHistory: options.toolHistory,
      modelSelection: {
        provider: options.provider,
        model: options.model,
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      },
    };

    let callbackResult;
    try {
      callbackResult = await record.onStep(stepEvent);
    } catch (error) {
      record.pendingError = error;
      throw error;
    }
    if (isStepRejection(callbackResult)) {
      throw requestPolicyError(
        record,
        'EBUDGET',
        `native agent request rejected for ${childId} (${record.role}/${record.taskId})`
      );
    }
    yield* await next();
  });
  if (typeof offLlmStream === 'function') disposers.push(offLlmStream);

  const offSessionEvent = ctx.on(
    'session/event',
    (session, event) => {
      const childId = session?.id ?? session?.header?.id;
      const record = childId ? activeRuns.get(childId) : undefined;
      if (!record || !event || typeof event.type !== 'string') return;

      if (event.type === 'step/start') {
        record.currentTurn = event.data?.turn;
        record.currentStep = event.data?.step;
        return;
      }

      if (event.type === 'assistant/message') {
        const data = event.data || {};
        const text = assistantText(data.message);
        if (text) record.lastAssistantText = text;

        const usage = normalizeUsage(data.usage);
        if (usage) {
          record.usage = mergeUsage(record.usage, usage);
          void safeNotify(
            record.onUsage,
            {
              type: 'usage',
              childId,
              agentId: childId,
              role: record.role,
              taskId: record.taskId,
              provider: record.provider,
              model: record.model,
              reasoningEffort: record.reasoningEffort,
              runInfo: record.runInfo,
              turn: data.turn,
              step: data.step,
              modelSelection: {
                provider: record.provider,
                model: record.model,
                ...(record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {}),
              },
              usage,
              total: { ...record.usage },
            },
            ctx
          );
        }
        return;
      }

      if (event.type === 'tool/call') {
        const data = event.data || {};
        if (data.callId) record.toolNames.set(data.callId, data.name);
        void emit({
          type: 'tool/start',
          childId,
          agentId: childId,
          role: record.role,
          taskId: record.taskId,
          provider: record.provider,
          model: record.model,
          runInfo: record.runInfo,
          turn: data.turn,
          step: data.step,
          callId: data.callId,
          name: data.name,
        });
        return;
      }

      if (event.type === 'tool/result') {
        const data = event.data || {};
        const callId = data.callId ?? data.message?.toolCallId;
        void emit({
          type: 'tool/end',
          childId,
          agentId: childId,
          role: record.role,
          taskId: record.taskId,
          provider: record.provider,
          model: record.model,
          runInfo: record.runInfo,
          turn: data.turn,
          step: data.step,
          callId,
          name: record.toolNames.get(callId),
          ok: !data.error && data.message?.isError !== true,
          error: data.error ? { name: data.error.name, code: data.error.code } : undefined,
        });
        return;
      }

      if (event.type === 'turn/end') {
        record.lastTurnReason = event.data?.reason;
        const waiter = record.turnWaiter;
        if (waiter) {
          record.turnWaiter = undefined;
          waiter.resolve({
            stopReason: stopReasonFromTurn(event.data?.reason),
            reason: event.data?.reason,
          });
        }
      }
    },
    { global: true }
  );
  if (typeof offSessionEvent === 'function') disposers.push(offSessionEvent);

  function makeRecord({ childId, role, taskId, provider, model, reasoningEffort, outputLimit, runInfo, run }) {
    return {
      childId,
      role,
      taskId,
      provider,
      model,
      reasoningEffort,
      outputLimit,
      runInfo,
      onStep: run.onStep,
      onUsage: run.onUsage,
      stepCount: 0,
      currentTurn: undefined,
      currentStep: undefined,
      usage: undefined,
      lastAssistantText: '',
      lastTurnReason: undefined,
      pendingError: undefined,
      turnWaiter: undefined,
      activation: undefined,
      toolNames: new Map(),
    };
  }

  async function startChild({ run, parent, childId, role, taskId, provider, model, cwd, prompt, signal, binding }) {
    if (typeof ctx.subagents.getProvider === 'function' && !ctx.subagents.getProvider('spawn')) {
      throw nativeError('EUNSUPPORTED', 'native agents require the DSH "spawn" subagent provider');
    }

    const record = makeRecord({
      childId,
      role,
      taskId,
      provider,
      model,
      reasoningEffort: binding.reasoningEffort,
      outputLimit: binding.outputLimit,
      runInfo: binding.runInfo,
      run,
    });
    activeRuns.set(childId, record);
    let activation;
    let result;
    let settleError;
    try {
      activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        childId,
        label: `${role}:${taskId}`,
        // DSH agent names must be 1-32 lower-case letters/digits/hyphens starting
        // with a letter (childId is a UUID, which DSH rejects as INVALID_AGENT_NAME).
        name: `fmt-${childId.replace(/-/g, '').slice(0, 12)}`,
        ...(cwd ? { cwd } : {}),
        prompt,
        parent,
        agentOptions: {
          provider,
          model,
          ...(binding.reasoningEffort ? { reasoningEffort: binding.reasoningEffort } : {}),
          ...(binding.outputLimit !== undefined ? { maxTokens: binding.outputLimit } : {}),
        },
        signal,
        delivery: 'caller',
      });
      record.activation = activation;
      result = await activation.result;
    } catch (error) {
      settleError = error;
    } finally {
      if (activation && typeof activation.dispose === 'function') {
        await activation.dispose().catch((error) => {
          ctx?.logger?.warn?.(`[native-agents] activation dispose failed: ${error?.message || String(error)}`);
        });
      }
      activeRuns.delete(childId);
    }

    if (record.pendingError) throw record.pendingError;
    if (settleError) throw settleError;

    const text = contentText(result?.output);
    const stopReason = result?.stopReason || 'completed';
    const nativeResult = {
      childId,
      text,
      stopReason,
      ...(record.usage ? { usage: { ...record.usage } } : {}),
    };
    await emit({ type: 'child/end', ...nativeResult, role, taskId, provider, model, runInfo: binding.runInfo });
    return nativeResult;
  }

  async function continueChild({ run, parent, childId, role, taskId, prompt, signal, binding }) {
    if (typeof ctx.subagents.sendMessage !== 'function') {
      throw nativeError('EUNSUPPORTED', 'DSH continuation requires ctx.subagents.sendMessage');
    }
    if (ctx.agents?.get?.(parent.id) !== parent) {
      throw nativeError('EAGENTNOTLIVE', 'cross-agent continuation requires the exact live parent Agent');
    }
    const running = ctx.agents?.get?.(childId);
    if (running?.status === 'running') {
      throw nativeError('EBUSY', `native child ${childId} is still running`);
    }
    installChildPolicy(running, role);

    const record = makeRecord({
      childId,
      role,
      taskId,
      provider: binding.provider,
      model: binding.model,
      reasoningEffort: binding.reasoningEffort,
      outputLimit: binding.outputLimit,
      runInfo: binding.runInfo,
      run,
    });
    activeRuns.set(childId, record);

    let settleError;
    let outcome;
    let abortListener;
    try {
      const turn = new Promise((resolve, reject) => {
        record.turnWaiter = { resolve, reject };
      });

      if (signal) {
        if (signal.aborted) throw signal.reason || nativeError('EABORTED', 'native agent run aborted');
        abortListener = () => {
          const waiter = record.turnWaiter;
          record.turnWaiter = undefined;
          waiter?.reject(signal.reason || nativeError('EABORTED', 'native agent run aborted'));
          if (typeof ctx.subagents.interrupt === 'function') {
            ctx.subagents.interrupt(childId, { kind: 'ancestor', agent: parent });
          }
        };
        signal.addEventListener('abort', abortListener, { once: true });
      }

      await ctx.subagents.sendMessage(parent, childId, prompt, {
        signal: signal || new AbortController().signal,
      });
      outcome = await turn;
    } catch (error) {
      settleError = error;
    } finally {
      if (signal && abortListener) signal.removeEventListener('abort', abortListener);
      record.turnWaiter = undefined;
      activeRuns.delete(childId);
    }

    if (record.pendingError) throw record.pendingError;
    if (settleError) throw settleError;

    const nativeResult = {
      childId,
      text: record.lastAssistantText,
      stopReason: outcome?.stopReason || 'completed',
      ...(record.usage ? { usage: { ...record.usage } } : {}),
    };
    await emit({
      type: 'child/end',
      ...nativeResult,
      role,
      taskId,
      provider: binding.provider,
      model: binding.model,
      runInfo: binding.runInfo,
    });
    return nativeResult;
  }

  /**
   * Run one native role task or continue its existing child Session.
   *
   * `onChild` is awaited before activation or continuation and receives
   * `{childId,sessionId,role,taskId,provider,model,reasoningEffort,outputLimit,runInfo,parentSessionId,reused}`.
   * `onStep` receives
   * `{type:'step',childId,agentId,role,taskId,provider,model,reasoningEffort,runInfo,turn,step,stepIndex,inputBytes,maxTokens,messages,system,tools,toolHistory,modelSelection}`
   * at the actual `llm/stream` request boundary, after all pre-step guards have
   * prepared the full derived request. Returning
   * `false`, `'reject'`, or `{kind:'reject'}` hard-rejects the step. Thrown
   * errors are stored, the step is rejected, and the same error is rethrown
   * after the activation settles.
   * `onUsage` receives `{type:'usage',childId,agentId,role,taskId,runInfo,turn,step,modelSelection,usage,total}`.
   */
  async function run(params = {}) {
    if (disposed) throw nativeError('EDISPOSED', 'native agents adapter is disposed');

    const role = normalizeRole(params.role);
    const taskId = requireNonEmptyString(params.taskId, 'taskId');
    const provider = requireNonEmptyString(params.provider, 'provider');
    const model = requireNonEmptyString(params.model, 'model');
    const prompt = normalizeContent(params.prompt, 'prompt');
    const outputLimit = normalizeOutputLimit(params.outputLimit);
    const reasoningEffort = normalizeReasoningEffort(params.reasoningEffort);
    const runInfo = normalizeRunInfo(params.runInfo);
    const signal = params.signal || new AbortController().signal;
    if (signal.aborted) throw signal.reason || nativeError('EABORTED', 'native agent run aborted');

    const requestedChildId = typeof params.childId === 'string' ? params.childId.trim() : '';
    const childId = requestedChildId || randomUUID();
    if (activeRuns.has(childId)) {
      throw nativeError('EBUSY', `native child ${childId} already has an active run`);
    }

    const parent = await resolveParent({ parent: params.parent, sessionId: params.sessionId, signal });
    const parentSessionId = parent.session?.id || parent.id;
    if (parentSessionId) parentUseCounts.set(parentSessionId, (parentUseCounts.get(parentSessionId) || 0) + 1);
    try {
    const previousBinding = childBindings.get(childId);
    const previousRole = previousBinding?.role || childRoles.get(childId);
    if (previousRole && previousRole !== role) {
      throw nativeError(
        'EROLEMISMATCH',
        `native child ${childId} is already bound to role ${previousRole}; refusing role ${role}`
      );
    }
    if (previousBinding?.outputLimit !== undefined && outputLimit !== undefined &&
        previousBinding.outputLimit !== outputLimit) {
      throw nativeError(
        'EOUTPUTCAP',
        `native child ${childId} keeps output limit ${previousBinding.outputLimit}; received ${outputLimit}`
      );
    }
    if (previousBinding?.reasoningEffort !== undefined && reasoningEffort !== undefined &&
        previousBinding.reasoningEffort !== reasoningEffort) {
      throw nativeError(
        'EREASONINGFIXED',
        `native child ${childId} keeps reasoning effort ${previousBinding.reasoningEffort}; received ${reasoningEffort}`
      );
    }
    const effectiveOutputLimit = outputLimit ?? previousBinding?.outputLimit;
    const effectiveReasoningEffort = reasoningEffort ?? previousBinding?.reasoningEffort;

    const reused = requestedChildId ? await childSessionExists(childId) : false;
    const binding = bindChild({
      childId,
      role,
      taskId,
      provider,
      model,
      reasoningEffort: effectiveReasoningEffort,
      outputLimit: effectiveOutputLimit,
      runInfo,
      parent,
      reused,
    });

    try {
      await params.onChild?.({
        childId,
        sessionId: childId,
        role,
        taskId,
        provider,
        model,
        reasoningEffort: effectiveReasoningEffort,
        outputLimit: effectiveOutputLimit,
        runInfo,
        parentSessionId: parent.session?.id || parent.id,
        reused,
      });
    } catch (error) {
      removeOwnedBinding(childId, role);
      throw error;
    }

    await emit({
      type: 'child/start',
      childId,
      agentId: childId,
      role,
      taskId,
      provider,
      model,
      reasoningEffort: effectiveReasoningEffort,
      outputLimit: effectiveOutputLimit,
      runInfo,
      reused,
    });

    try {
      if (reused) {
        return await continueChild({ run: params, parent, childId, role, taskId, prompt, signal, binding });
      }
      return await startChild({
        run: params,
        parent,
        childId,
        role,
        taskId,
        provider,
        model,
        cwd: typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : undefined,
        prompt,
        signal,
        binding,
      });
    } catch (error) {
      if (!reused && !(await sessionArtifactExists(childId).catch(() => true))) {
        removeOwnedBinding(childId, role);
      }
      await emit({ type: 'child/error', childId, role, taskId, runInfo, code: error?.code, message: error?.message });
      throw error;
    }
    } finally {
      await releaseParent(parentSessionId);
    }
  }

  /** Send a model-authored message to another live member of the same subagent tree. */
  async function send({ from, to, targetId, content, signal } = {}) {
    if (disposed) throw nativeError('EDISPOSED', 'native agents adapter is disposed');
    if (typeof ctx.subagents.sendMessage !== 'function') {
      throw nativeError('EUNSUPPORTED', 'DSH cross-agent messaging requires ctx.subagents.sendMessage');
    }

    let sender = from;
    if (typeof from === 'string') {
      sender = ctx.agents?.get?.(from) || undefined;
      if (!sender && typeof getAgent === 'function') {
        const resolved = await getAgent(from);
        sender = resolved?.agent || resolved;
      }
    }
    if (!sender?.id) throw nativeError('EAGENTNOTFOUND', 'native send requires a live sender Agent or live session id');
    if (ctx.agents?.get?.(sender.id) !== sender) {
      throw nativeError('EAGENTNOTLIVE', 'native send sender must be the exact live Agent from the AgentRegistry');
    }

    const target = requireNonEmptyString(to ?? targetId, 'to');
    await restoreChildRole(target);
    const targetRole = childRoles.get(target);
    if (targetRole && NATIVE_ROLES.has(targetRole) && !activeRuns.has(target)) {
      throw nativeError(
        'ENOACTIVECONTEXT',
        `native child ${target} has role ${targetRole} but no active tracked run; refusing an unbudgeted message`
      );
    }
    const blocks = normalizeContent(content);
    const messageId = await ctx.subagents.sendMessage(sender, target, blocks, {
      signal: signal || new AbortController().signal,
    });
    return { messageId };
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;

    for (const record of activeRuns.values()) {
      const waiter = record.turnWaiter;
      if (waiter) {
        waiter.reject(nativeError('EDISPOSED', 'native agents adapter disposed'));
        record.turnWaiter = undefined;
      }
      if (record.activation && typeof record.activation.dispose === 'function') {
        await record.activation.dispose().catch(() => undefined);
      }
    }
    activeRuns.clear();

    for (const unregister of [...childPolicies.values(), ...disposers.splice(0).reverse()]) {
      try {
        unregister();
      } catch {
        /* already unloaded */
      }
    }

    for (const binding of childBindings.values()) {
      if (childRoles.get(binding.childId) === binding.role) childRoles.delete(binding.childId);
    }
    childBindings.clear();
    runContexts.clear();
    restorePromises.clear();

    const handles = [...parentHandles.values()];
    parentHandles.clear();
    parentUseCounts.clear();
    for (const handle of handles) {
      await handle.dispose().catch(() => undefined);
    }
  }

  return { run, send, dispose, restoreChildRole, runContexts };
}

export const NATIVE_AGENT_ROLES = Object.freeze([...NATIVE_ROLES]);
