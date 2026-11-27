// Zero-dependency Mock DSH Host (`dsh >=0.2.2-rc.5 <0.3.0`) for opaque-box E2E tests.
// Faithful to v1.4.2 `makeMockHostCtx` while adding v2.0.0 DSH host capabilities:
// `llm/stream` waterfall hooks, extended `ctx.subagents` (`spawn`/`fork`, continuable,
// `listDescendants`, `sendMessage`, `interrupt`), `ctx.agentTeams` CAS task board,
// `ctx.sessionQuery`, `ctx.agents`, `ctx.foreground`, HTTP + SSE streaming, and `withSilentConsole`.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

const DEFAULT_PROVIDERS = [
  { id: 'agy-link', name: 'AGY Link' },
  { id: 'chatgpt', name: 'ChatGPT' },
  { id: 'paratera', name: 'Paratera' },
  { id: 'qwen-token-plan-cn', name: 'Qwen Token Plan CN' },
  { id: 'openai-codex-cli', name: 'OpenAI Codex CLI' },
];

const DEFAULT_MODELS = {
  'agy-link': [
    { provider: 'agy-link', id: 'claude-opus-5-5', name: 'Claude Opus 5.5', capabilities: { images: true, tools: true } },
    { provider: 'agy-link', id: 'gemini-4-neon', name: 'Gemini 4 Neon', capabilities: { images: true, tools: true } },
    { provider: 'agy-link', id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', capabilities: { images: true, tools: true } },
    { provider: 'agy-link', id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', capabilities: { images: true, tools: true } },
  ],
  chatgpt: [
    { provider: 'chatgpt', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', capabilities: { images: true, tools: true } },
    { provider: 'chatgpt', id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', capabilities: { images: true, tools: true } },
  ],
  paratera: [
    { provider: 'paratera', id: 'DeepSeek-V4.1-Flash-1017', name: 'DeepSeek V4.1 Flash 1017', capabilities: { images: false, tools: true } },
    { provider: 'paratera', id: 'Qwen3.8-Flash', name: 'Qwen 3.8 Flash', capabilities: { images: false, tools: true } },
    { provider: 'paratera', id: 'Qwen4-Max', name: 'Qwen4 Max', capabilities: { images: false, tools: true } },
  ],
  'qwen-token-plan-cn': [
    { provider: 'qwen-token-plan-cn', id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', capabilities: { images: false, tools: true } },
    { provider: 'qwen-token-plan-cn', id: 'glm-5.3', name: 'GLM-5.3', capabilities: { images: false, tools: true } },
    { provider: 'qwen-token-plan-cn', id: 'qwen4-max-preview', name: 'Qwen4 Max Preview', capabilities: { images: false, tools: true } },
  ],
  'openai-codex-cli': [
    { provider: 'openai-codex-cli', id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', capabilities: { images: true, tools: true } },
  ],
};

function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function makeCodedError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * Validates that a DSH tool JSON schema node conforms strictly to DSH's supported subset
 * (rejecting unsupported keywords such as `minimum` / `maximum` / `patternProperties`).
 */
export function validateDshToolSchema(node, loc = 'schema', seen = new Set()) {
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
      validateDshToolSchema(v, `${loc}.properties.${k}`, seen);
    }
  }
  if (node.items && typeof node.items === 'object') {
    validateDshToolSchema(node.items, `${loc}.items`, seen);
  }
  if (Array.isArray(node.oneOf)) {
    node.oneOf.forEach((branch, idx) => validateDshToolSchema(branch, `${loc}.oneOf[${idx}]`, seen));
  }
  seen.delete(node);
  return true;
}

function extractPromptText(messages = []) {
  const parts = [];
  for (const msg of messages || []) {
    if (typeof msg?.content === 'string') {
      parts.push(msg.content);
    } else if (Array.isArray(msg?.content)) {
      for (const block of msg.content) {
        if (typeof block?.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function estimateInputBytes(opts) {
  try {
    return Buffer.byteLength(
      JSON.stringify({
        system: opts?.system || '',
        messages: opts?.messages || [],
        tools: opts?.tools || [],
      }),
      'utf8'
    );
  } catch {
    return 0;
  }
}

function matchTextPattern(text, matcher) {
  if (!matcher) return true;
  if (matcher instanceof RegExp) return matcher.test(text);
  return String(text).includes(String(matcher));
}

function resolveLlmScriptResponse(llmScript, opts, callIndex, state) {
  if (typeof llmScript === 'function') {
    return llmScript(opts, callIndex, state);
  }
  if (Array.isArray(llmScript)) {
    const sys = String(opts?.system || '');
    const prompt = extractPromptText(opts?.messages);
    for (const entry of llmScript) {
      if (!entry) continue;
      const m = entry.match || entry;
      if (m.callNumber !== undefined && m.callNumber !== callIndex) continue;
      if (m.provider && m.provider !== opts?.provider) continue;
      if (m.model && m.model !== opts?.model) continue;
      if (m.stageHint && !sys.toLowerCase().includes(String(m.stageHint).toLowerCase()) && !prompt.toLowerCase().includes(String(m.stageHint).toLowerCase())) continue;
      if (m.systemMatch && !matchTextPattern(sys, m.systemMatch)) continue;
      if (m.promptMatch && !matchTextPattern(prompt, m.promptMatch)) continue;
      if (typeof entry.handler === 'function') return entry.handler(opts, callIndex, state);
      if (entry.response !== undefined) return typeof entry.response === 'function' ? entry.response(opts, callIndex, state) : entry.response;
      return entry;
    }
  }
  return null;
}

function buildDefaultLlmResponse(opts) {
  const sys = String(opts?.system || '');
  const prompt = extractPromptText(opts?.messages);
  if (sys.includes('Reply with OK only') || prompt.trim() === 'Ping') {
    return { text: 'OK' };
  }
  if (sys.includes('blocking_issues') || /review|审查|sol/i.test(String(opts?.model || ''))) {
    return {
      text: JSON.stringify({
        verdict: 'PASS',
        summary: 'Mock DSH review passed',
        blocking_issues: [],
        non_blocking: [],
        evidence: ['verified in MockDshHost'],
      }),
    };
  }
  return {
    text: JSON.stringify({
      summary: 'Mock DSH execution completed',
      files: [],
    }),
  };
}

function parseSseFramesFromText(chunkStr, parserState) {
  parserState.buffer += chunkStr.replace(/\r\n/g, '\n');
  const frames = [];
  while (true) {
    const boundary = parserState.buffer.indexOf('\n\n');
    if (boundary === -1) break;
    const rawFrame = parserState.buffer.slice(0, boundary);
    parserState.buffer = parserState.buffer.slice(boundary + 2);
    if (!rawFrame.trim()) continue;
    let id = null;
    let event = 'message';
    const dataLines = [];
    let retry = null;
    for (const line of rawFrame.split('\n')) {
      if (line.startsWith(':')) continue;
      const colonIdx = line.indexOf(':');
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let val = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
      if (val.startsWith(' ')) val = val.slice(1);
      if (field === 'id') id = val;
      else if (field === 'event') event = val || 'message';
      else if (field === 'data') dataLines.push(val);
      else if (field === 'retry') retry = Number(val);
    }
    const rawData = dataLines.join('\n');
    let parsedData = null;
    if (rawData) {
      try {
        parsedData = JSON.parse(rawData);
      } catch {
        parsedData = rawData;
      }
    }
    frames.push({ id, event, data: parsedData, rawData, retry });
  }
  return frames;
}

/**
 * Creates a comprehensive, zero-dependency Mock DSH Host (`dsh >=0.2.2-rc.5 <0.3.0`).
 */
export function createMockDshHost(options = {}) {
  const cwd = options.cwd || process.cwd();
  const capabilities = {
    hasSubagents: true,
    hasFork: true,
    hasAgentTeams: true,
    hasSkills: true,
    hasSystemPrompt: true,
    hasForegroundSink: true,
    hasSessionQuery: true,
    hasConnection: true,
    ...(options.capabilities || {}),
  };

  const providers = cloneJson(
    options.providers !== undefined ? options.providers : DEFAULT_PROVIDERS
  );
  const modelsByProvider = cloneJson(
    options.models !== undefined ? options.models : DEFAULT_MODELS
  );

  // Telemetry & state containers
  const registeredTools = new Map();
  const guards = [];
  const promptSections = [];
  const skillProviders = [];
  const webRoutes = [];
  const preStepHandlers = [];
  const llmStreamHandlers = [];
  const eventListeners = new Map(); // eventName -> Set<handler>
  const foregroundListeners = new Set();
  const effectDisposers = [];
  const activeAbortControllers = new Set();
  const activeSseStreams = new Set();

  const llmCalls = [];
  const blockedLlmCalls = [];
  const subagentSpawns = [];
  const subagentMessages = [];
  const subagentInspections = [];
  const agentReads = [];
  const foregroundEvents = [];
  const sessionEvents = [];
  const workflowEvents = [];
  const inboxMessages = [];
  const logs = [];
  const activeObservations = new Set();
  const consoleCapture = {
    log: 0,
    info: 0,
    warn: 0,
    error: 0,
    total: 0,
    entries: [],
  };

  let seqCounter = 0;
  let llmCallCounter = 0;
  let subagentSeqCounter = 0;
  let taskIdCounter = 0;
  let disposed = false;

  const activeSubagentProviders = new Set();
  if (capabilities.hasSubagents) {
    activeSubagentProviders.add('spawn');
    if (capabilities.hasFork) activeSubagentProviders.add('fork');
  }

  // Sessions & Agents store
  const sessionsMap = new Map();
  const agentsMap = new Map();
  const activeActivationPromises = new Set();
  const scriptState = {
    custom: new Map(),
    subagentState: new Map(),
  };

  function makeSessionObj(spec) {
    const id = spec.id;
    const sessionCwd = spec.cwd || cwd;
    const events = Array.isArray(spec.events) ? [...spec.events] : [];
    const subscribers = new Set();
    const sessionObj = {
      id,
      header: { id, cwd: sessionCwd, title: spec.title || id },
      cwd: sessionCwd,
      events,
      append(type, data, opts = {}) {
        const entry = {
          seq: ++seqCounter,
          ts: new Date().toISOString(),
          sessionId: id,
          type,
          data: cloneJson(data),
          opts: cloneJson(opts),
        };
        events.push(entry);
        sessionEvents.push(entry);
        if (typeof type === 'string' && type.startsWith('tool-workflow/')) {
          workflowEvents.push(entry);
        }
        if (type === 'agent/inbox/inserted') {
          inboxMessages.push(entry);
        }
        for (const fn of [...subscribers]) {
          try {
            fn(cloneJson(entry));
          } catch {
            // ignore subscriber errors in mock bus
          }
        }
        return cloneJson(entry);
      },
      snapshotEvents() {
        return cloneJson(events);
      },
      subscribe(fn) {
        subscribers.add(fn);
        return () => subscribers.delete(fn);
      },
    };
    return sessionObj;
  }

  const initialSessions = Array.isArray(options.sessions) && options.sessions.length > 0
    ? options.sessions
    : [{ id: 'sess-main', cwd }];

  for (const s of initialSessions) {
    const sessObj = makeSessionObj(s);
    sessionsMap.set(sessObj.id, sessObj);
  }

  const primarySession = sessionsMap.get(initialSessions[0].id);
  const primaryAgent = {
    id: 'agent-main',
    session: primarySession,
    status: 'idle',
    modelSelection: options.parentModel ? cloneJson(options.parentModel) : null,
    roundsUsed: 0,
    lastActivityAt: new Date().toISOString(),
    mode: 'main',
    parentId: null,
  };
  agentsMap.set(primaryAgent.id, primaryAgent);

  // AgentTeams store
  const teamTasks = new Map();

  // Base LLM streaming generator
  async function* baseLlmStream(opts = {}) {
    if (opts.signal?.aborted) {
      throw makeCodedError('EABORTED', 'Request aborted');
    }
    const callIndex = ++llmCallCounter;
    const callSeq = ++seqCounter;
    const inputBytes = estimateInputBytes(opts);

    let scripted;
    try {
      scripted = await resolveLlmScriptResponse(options.llmScript, opts, callIndex, scriptState);
    } catch (err) {
      llmCalls.push({
        seq: callSeq,
        callIndex,
        ts: new Date().toISOString(),
        provider: opts.provider,
        model: opts.model,
        system: opts.system,
        messages: cloneJson(opts.messages),
        tools: cloneJson(opts.tools),
        maxTokens: opts.maxTokens,
        reasoningEffort: opts.reasoningEffort,
        inputBytes,
        outputTokens: 0,
        status: 'error',
        errorCode: err?.code || 'EPROVIDER',
      });
      throw err;
    }

    const resolved = scripted || buildDefaultLlmResponse(opts);

    if (resolved.delayMs && resolved.delayMs > 0) {
      await new Promise((r) => setTimeout(r, resolved.delayMs));
      if (opts.signal?.aborted) {
        throw makeCodedError('EABORTED', 'Request aborted');
      }
    }

    if (resolved.error) {
      const errObj =
        resolved.error instanceof Error
          ? resolved.error
          : makeCodedError(resolved.errorCode || 'EPROVIDER', String(resolved.error));
      llmCalls.push({
        seq: callSeq,
        callIndex,
        ts: new Date().toISOString(),
        provider: opts.provider,
        model: opts.model,
        system: opts.system,
        messages: cloneJson(opts.messages),
        tools: cloneJson(opts.tools),
        maxTokens: opts.maxTokens,
        reasoningEffort: opts.reasoningEffort,
        inputBytes,
        outputTokens: 0,
        status: 'error',
        errorCode: errObj.code || 'EPROVIDER',
      });
      throw errObj;
    }

    const usage = resolved.usage || {
      inputTokens: Math.max(10, Math.ceil(inputBytes / 4)),
      outputTokens: Math.max(1, Math.ceil(String(resolved.text || '').length / 4)),
    };

    const callRecord = {
      seq: callSeq,
      callIndex,
      ts: new Date().toISOString(),
      provider: opts.provider,
      model: opts.model,
      system: opts.system,
      messages: cloneJson(opts.messages),
      tools: cloneJson(opts.tools),
      maxTokens: opts.maxTokens,
      reasoningEffort: opts.reasoningEffort,
      inputBytes,
      outputTokens: usage.outputTokens || 0,
      status: resolved.finishReason === 'error' ? 'error' : 'completed',
      errorCode: resolved.errorCode,
    };
    llmCalls.push(callRecord);

    if (Array.isArray(resolved.chunks)) {
      for (const ch of resolved.chunks) {
        if (opts.signal?.aborted) throw makeCodedError('EABORTED', 'Request aborted');
        yield cloneJson(ch);
      }
      return;
    }

    if (resolved.reasoning) {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' };
      yield { type: 'reasoning-delta', index: 0, text: String(resolved.reasoning) };
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: String(resolved.reasoning) } };
    }

    if (Array.isArray(resolved.toolCalls) && resolved.toolCalls.length > 0) {
      let idx = resolved.reasoning ? 1 : 0;
      for (const tc of resolved.toolCalls) {
        yield { type: 'block-start', index: idx, blockType: 'tool-call', id: tc.id, name: tc.name };
        yield {
          type: 'block-end',
          index: idx,
          block: {
            type: 'tool-call',
            id: tc.id || `tc_${callIndex}_${idx}`,
            name: tc.name,
            arguments: tc.arguments ?? {},
          },
        };
        idx += 1;
      }
      if (resolved.text !== undefined) {
        const text = String(resolved.text);
        yield { type: 'block-start', index: idx, blockType: 'text' };
        if (text) yield { type: 'text-delta', index: idx, text };
        yield { type: 'block-end', index: idx, block: { type: 'text', text } };
      }
    } else {
      const idx = resolved.reasoning ? 1 : 0;
      const text = resolved.text !== undefined ? String(resolved.text) : '';
      yield { type: 'block-start', index: idx, blockType: 'text' };
      if (text) yield { type: 'text-delta', index: idx, text };
      yield { type: 'block-end', index: idx, block: { type: 'text', text } };
    }

    yield { type: 'usage', usage };
    yield {
      type: 'finish',
      reason: { kind: resolved.finishReason || 'stop', message: resolved.finishMessage },
      usage,
    };
  }

  async function* runLlmStreamWithMiddleware(opts = {}) {
    if (llmStreamHandlers.length === 0) {
      yield* baseLlmStream(opts);
      return;
    }

    const invokeChain = async (idx, currentOpts) => {
      if (idx >= llmStreamHandlers.length) {
        return baseLlmStream(currentOpts);
      }
      const handler = llmStreamHandlers[idx];
      let nextCalled = false;
      const next = async (overrideOpts) => {
        nextCalled = true;
        return invokeChain(idx + 1, overrideOpts || currentOpts);
      };
      const out = await handler(currentOpts, next);
      if (out && typeof out[Symbol.asyncIterator] === 'function') {
        return out;
      }
      if (!nextCalled) {
        return invokeChain(idx + 1, currentOpts);
      }
      return out;
    };

    let iterator;
    try {
      iterator = await invokeChain(0, opts);
    } catch (err) {
      const blockedEntry = {
        seq: ++seqCounter,
        ts: new Date().toISOString(),
        provider: opts.provider,
        model: opts.model,
        code: err?.code || 'EBLOCKED',
        message: String(err?.message || err),
      };
      blockedLlmCalls.push(blockedEntry);
      llmCalls.push({
        seq: blockedEntry.seq,
        callIndex: ++llmCallCounter,
        ts: blockedEntry.ts,
        provider: opts.provider,
        model: opts.model,
        system: opts.system,
        messages: cloneJson(opts.messages),
        tools: cloneJson(opts.tools),
        maxTokens: opts.maxTokens,
        reasoningEffort: opts.reasoningEffort,
        inputBytes: estimateInputBytes(opts),
        outputTokens: 0,
        status: 'blocked',
        errorCode: blockedEntry.code,
      });
      throw err;
    }

    if (iterator && typeof iterator[Symbol.asyncIterator] === 'function') {
      try {
        for await (const chunk of iterator) {
          yield chunk;
        }
      } catch (err) {
        if (err?.code === 'EPLANNERLOCKED') {
          blockedLlmCalls.push({
            seq: ++seqCounter,
            ts: new Date().toISOString(),
            provider: opts.provider,
            model: opts.model,
            code: err.code,
            message: String(err.message || err),
          });
        }
        throw err;
      }
    }
  }

  // Subagent script resolution
  async function executeSubagentTurn(agentRecord, promptInput, turnType = 'initial') {
    const spec = agentRecord.spec;
    const script = options.subagentScript;
    let outcome = null;

    if (typeof script === 'function') {
      outcome = await script(
        {
          ...spec,
          childId: agentRecord.id,
          sessionId: agentRecord.session.id,
          turnType,
          turnCount: agentRecord.turns + 1,
          roundsUsed: agentRecord.roundsUsed,
          history: agentRecord.session.snapshotEvents(),
          prompt: promptInput,
        },
        scriptState
      );
    } else if (Array.isArray(script)) {
      for (const entry of script) {
        if (!entry) continue;
        const m = entry.match || entry;
        if (m.role && m.role !== spec.role && m.role !== spec.label) continue;
        if (m.label && m.label !== spec.label) continue;
        if (m.providerMode && m.providerMode !== (spec.provider || 'spawn')) continue;
        if (m.model && m.model !== spec.agentOptions?.model) continue;
        if (m.turnType && m.turnType !== turnType) continue;
        outcome = typeof entry.handler === 'function'
          ? await entry.handler({ ...spec, childId: agentRecord.id, turnType, turnCount: agentRecord.turns + 1, history: agentRecord.session.snapshotEvents(), prompt: promptInput }, scriptState)
          : entry.result || entry;
        break;
      }
    } else if (script && typeof script === 'object') {
      const key = spec.label || spec.name || spec.role;
      const matched = script[key] || script[spec.role];
      if (typeof matched === 'function') {
        outcome = await matched({ ...spec, childId: agentRecord.id, turnType, turnCount: agentRecord.turns + 1, history: agentRecord.session.snapshotEvents(), prompt: promptInput }, scriptState);
      } else if (matched) {
        outcome = matched;
      }
    }

    agentRecord.turns += 1;
    agentRecord.lastActivityAt = new Date().toISOString();

    if (!outcome) {
      const text = typeof promptInput === 'string'
        ? promptInput
        : extractPromptText([{ content: promptInput }]);
      outcome = {
        output: `Mock subagent (${agentRecord.label}) completed: ${text.slice(0, 120)}`,
        stopReason: 'completed',
        roundsUsed: 1,
      };
    }

    const roundsDelta = Number(outcome.roundsUsed ?? outcome.rounds ?? 1);
    agentRecord.roundsUsed += roundsDelta;
    agentRecord.activity = outcome.activity || (outcome.stalled ? 'stalled' : outcome.stopReason || 'completed');

    if (Array.isArray(outcome.readFiles)) {
      agentRecord.exploredFiles.push(...outcome.readFiles);
    }
    if (Array.isArray(outcome.completedSteps)) {
      agentRecord.completedSteps.push(...outcome.completedSteps);
    }

    if (outcome.contextRetained !== undefined) {
      agentRecord.contextRetentionProbes.push({
        turnType,
        turn: agentRecord.turns,
        contextRetained: Boolean(outcome.contextRetained),
        skippedCompletedSteps: outcome.skippedCompletedSteps ?? true,
      });
    }

    if (outcome.stalled) {
      agentRecord.status = 'idle';
      agentRecord.idleRounds = Number(outcome.idleRounds ?? 3);
      agentRecord.repeatedError = outcome.repeatedError || 'Repeated failure';
    } else if (outcome.workloadIncomplete) {
      agentRecord.status = 'idle';
      agentRecord.stopReason = outcome.stopReason || 'max-rounds';
    } else if (agentRecord.mode === 'continuable' && outcome.keepOpen !== false && outcome.stopReason !== 'error') {
      agentRecord.status = 'idle';
    } else if (outcome.stopReason === 'error') {
      agentRecord.status = 'failed';
    } else {
      agentRecord.status = 'completed';
    }

    const resultPayload = {
      output: outcome.output ?? '',
      stopReason: outcome.stopReason || (outcome.stalled ? 'stalled' : outcome.workloadIncomplete ? 'max-rounds' : 'completed'),
      diagnostic: outcome.diagnostic,
      roundsUsed: agentRecord.roundsUsed,
      idleRounds: agentRecord.idleRounds || 0,
      repeatedError: agentRecord.repeatedError || null,
      contextRetained: outcome.contextRetained,
    };

    agentRecord.session.append('assistant/message', {
      childId: agentRecord.id,
      turnType,
      output: resultPayload.output,
      stopReason: resultPayload.stopReason,
    });

    if (spec.delivery === 'parent' && spec.parent?.session) {
      const parentSess = sessionsMap.get(spec.parent.session.id) || spec.parent.session;
      parentSess.append?.('agent/inbox/inserted', {
        fromAgentId: agentRecord.id,
        label: agentRecord.label,
        delivery: 'parent',
        stopReason: resultPayload.stopReason,
        output: resultPayload.output,
      });
    }

    return resultPayload;
  }

  // Build ctx services
  const workingDirectorySvc = {
    get(session) {
      return session?.header?.cwd || session?.cwd || cwd;
    },
  };

  const sessionsSvc = {
    list() {
      return [...sessionsMap.values()];
    },
    get(id) {
      return sessionsMap.get(id);
    },
    append(sessionId, type, data, opts) {
      const sess = sessionsMap.get(sessionId);
      if (!sess) throw makeCodedError('ESESSION', `Unknown session "${sessionId}"`);
      return sess.append(type, data, opts);
    },
    snapshotEvents(sessionId) {
      const sess = sessionsMap.get(sessionId);
      if (!sess) throw makeCodedError('ESESSION', `Unknown session "${sessionId}"`);
      return sess.snapshotEvents();
    },
  };

  const sessionQuerySvc = capabilities.hasSessionQuery
    ? {
        observeSession(id) {
          const sess = sessionsMap.get(id);
          if (!sess) throw makeCodedError('ESESSION', `Unknown session "${id}"`);
          const obs = {
            sessionId: id,
            header: cloneJson(sess.header),
            projections: {
              values: {
                workingDirectory: sess.header.cwd,
              },
            },
            async [Symbol.asyncDispose]() {
              activeObservations.delete(obs);
            },
          };
          activeObservations.add(obs);
          return obs;
        },
      }
    : undefined;

  const agentsSvc = {
    get(id) {
      agentReads.push({ ts: new Date().toISOString(), agentId: id });
      const rec = agentsMap.get(id);
      if (!rec) return undefined;
      return {
        id: rec.id,
        session: rec.session,
        status: rec.status,
        modelSelection: cloneJson(rec.modelSelection),
        roundsUsed: rec.roundsUsed,
        idleRounds: rec.idleRounds || 0,
        lastActivityAt: rec.lastActivityAt,
        mode: rec.mode,
      };
    },
    async resume({ sessionId, agentId } = {}) {
      let target = agentId ? agentsMap.get(agentId) : null;
      if (!target && sessionId) {
        for (const rec of agentsMap.values()) {
          if (rec.session?.id === sessionId) {
            target = rec;
            break;
          }
        }
      }
      if (!target) throw makeCodedError('EAGENT', `Unknown agent for resume (${agentId || sessionId})`);
      target.status = 'idle';
      target.lastActivityAt = new Date().toISOString();
      return {
        id: target.id,
        session: target.session,
        status: target.status,
        roundsUsed: target.roundsUsed,
      };
    },
  };

  const llmSvc = {
    async listProviders() {
      return cloneJson(providers);
    },
    async listModels(providerId) {
      return cloneJson(modelsByProvider[providerId] || []);
    },
    stream(opts) {
      return runLlmStreamWithMiddleware(opts);
    },
  };

  const subagentsSvc = capabilities.hasSubagents
    ? {
        getProvider(providerName) {
          if (!activeSubagentProviders.has(providerName)) return undefined;
          return { name: providerName };
        },
        startActivation(spec = {}) {
          const providerMode = spec.provider || 'spawn';
          if (!activeSubagentProviders.has(providerMode)) {
            throw makeCodedError('ESUBAGENT_PROVIDER', `Subagent provider "${providerMode}" unavailable`);
          }
          const childId = spec.childId || randomUUID();
          const seq = ++subagentSeqCounter;
          const name = spec.name || `${spec.label || 'subagent'}-${seq}`;
          const childSessionId = spec.sessionId || `sess-${childId}`;
          const childCwd = spec.cwd || spec.parent?.session?.header?.cwd || cwd;

          const parentSession = spec.parent?.session
            ? sessionsMap.get(spec.parent.session.id) || spec.parent.session
            : null;
          const forkedEvents =
            providerMode === 'fork' && parentSession ? parentSession.snapshotEvents() : [];

          const childSession = makeSessionObj({
            id: childSessionId,
            cwd: childCwd,
            events: forkedEvents,
          });
          sessionsMap.set(childSessionId, childSession);

          const hasExplicitModel = Boolean(spec.agentOptions?.provider && spec.agentOptions?.model);
          const spawnRecord = {
            seq: ++seqCounter,
            ts: new Date().toISOString(),
            childId,
            sessionId: childSessionId,
            name,
            label: spec.label || name,
            providerMode,
            mode: spec.mode || 'one-shot',
            delivery: spec.delivery || 'caller',
            parentId: spec.parent?.id || spec.parent?.session?.id || null,
            agentOptions: cloneJson(spec.agentOptions || {}),
            inheritedParentModel: !hasExplicitModel,
            forkedHistoryCount: forkedEvents.length,
          };
          subagentSpawns.push(spawnRecord);

          const turnAbort = new AbortController();
          activeAbortControllers.add(turnAbort);
          if (spec.signal) {
            if (spec.signal.aborted) turnAbort.abort();
            else spec.signal.addEventListener('abort', () => turnAbort.abort(), { once: true });
          }

          const agentRecord = {
            id: childId,
            name,
            label: spec.label || name,
            session: childSession,
            parentId: spec.parent?.id || spec.parent?.session?.id || primaryAgent.id,
            parentSessionId: spec.parent?.session?.id || primarySession.id,
            depth: (spec.parent?.depth || 0) + 1,
            path: [...(spec.parent?.path || []), childId],
            mode: spec.mode || 'one-shot',
            status: 'running',
            activity: 'running',
            modelSelection: cloneJson(spec.agentOptions || {}),
            roundsUsed: 0,
            idleRounds: 0,
            turns: 0,
            exploredFiles: [],
            completedSteps: [],
            contextRetentionProbes: [],
            lastActivityAt: new Date().toISOString(),
            spec,
            turnAbort,
          };
          agentsMap.set(childId, agentRecord);

          childSession.append('user/message', {
            prompt: cloneJson(spec.prompt),
            mode: agentRecord.mode,
          });

          const resultPromise = (async () => {
            try {
              if (turnAbort.signal.aborted) {
                agentRecord.status = 'interrupted';
                return { output: '', stopReason: 'interrupted' };
              }
              return await executeSubagentTurn(agentRecord, spec.prompt, 'initial');
            } finally {
              activeAbortControllers.delete(turnAbort);
            }
          })();

          activeActivationPromises.add(resultPromise);
          resultPromise.finally(() => activeActivationPromises.delete(resultPromise));

          return {
            childId,
            sessionId: childSessionId,
            name,
            result: resultPromise,
            dispose() {
              if (agentRecord.mode !== 'continuable' && agentRecord.status === 'running') {
                agentRecord.status = 'completed';
              }
              // Continuable subagents retain session history & remain queryable/resumable
            },
          };
        },
        listDescendants(rootSessionId, signal) {
          subagentInspections.push({
            ts: new Date().toISOString(),
            rootSessionId,
            aborted: Boolean(signal?.aborted),
          });
          const out = [];
          for (const rec of agentsMap.values()) {
            if (rec.id === primaryAgent.id) continue;
            if (!rootSessionId || rec.parentSessionId === rootSessionId || rec.parentId === rootSessionId || rec.path.includes(rootSessionId)) {
              out.push({
                id: rec.id,
                sessionId: rec.session.id,
                parentId: rec.parentId,
                depth: rec.depth,
                path: [...rec.path],
                mode: rec.mode,
                label: rec.label,
                activity: rec.activity,
                status: rec.status,
                roundsUsed: rec.roundsUsed,
              });
            }
          }
          return out;
        },
        async sendMessage(sender, targetId, content, opts = {}) {
          const rec =
            agentsMap.get(targetId) ||
            [...agentsMap.values()].find((a) => a.session?.id === targetId);
          if (!rec) {
            throw makeCodedError('ESUBAGENT_NOT_FOUND', `Unknown subagent target "${targetId}"`);
          }
          const msgEntry = {
            seq: ++seqCounter,
            ts: new Date().toISOString(),
            sender: typeof sender === 'string' ? sender : sender?.id || 'unknown',
            targetId: rec.id,
            sessionId: rec.session.id,
            content: cloneJson(content),
            opts: cloneJson(opts),
          };
          subagentMessages.push(msgEntry);
          rec.session.append('user/message', { from: msgEntry.sender, content: cloneJson(content) });
          rec.status = 'running';
          const turnResult = await executeSubagentTurn(rec, content, 'resume-message');
          return { ok: true, targetId: rec.id, sessionId: rec.session.id, result: turnResult };
        },
        async interrupt(targetSessionId, authority) {
          const rec =
            agentsMap.get(targetSessionId) ||
            [...agentsMap.values()].find((a) => a.session?.id === targetSessionId);
          if (!rec) return { ok: false };
          rec.status = 'interrupted';
          rec.activity = 'interrupted';
          rec.turnAbort?.abort?.();
          rec.session.append('agent/interrupted', { authority: authority || 'host' });
          return { ok: true, id: rec.id, sessionId: rec.session.id };
        },
        async waitForTreeWork(_rootAgent) {
          while (activeActivationPromises.size > 0) {
            await Promise.allSettled([...activeActivationPromises]);
          }
        },
      }
    : undefined;

  const agentTeamsSvc = capabilities.hasAgentTeams
    ? {
        async createTask({ id, title, description = '', assignee = null, metadata = {} } = {}) {
          const taskId = id || `task-${++taskIdCounter}`;
          if (teamTasks.has(taskId)) {
            throw makeCodedError('ECONFLICT', `Task "${taskId}" already exists`);
          }
          const task = {
            id: taskId,
            revision: 1,
            status: 'open',
            title: title || taskId,
            description,
            assignee,
            owner: assignee,
            summary: '',
            metadata: cloneJson(metadata),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          teamTasks.set(taskId, task);
          return cloneJson(task);
        },
        async updateTask({ id, expectedRevision, status, owner, assignee, summary, metadata } = {}) {
          const task = teamTasks.get(id);
          if (!task) throw makeCodedError('ENOTFOUND', `Task "${id}" not found`);
          if (expectedRevision !== undefined && task.revision !== expectedRevision) {
            throw makeCodedError('ECONFLICT', `Revision mismatch for "${id}": expected ${expectedRevision}, got ${task.revision}`);
          }
          task.revision += 1;
          if (status !== undefined) task.status = status;
          if (owner !== undefined) task.owner = owner;
          if (assignee !== undefined) task.assignee = assignee;
          if (summary !== undefined) task.summary = summary;
          if (metadata !== undefined) task.metadata = { ...task.metadata, ...cloneJson(metadata) };
          task.updatedAt = new Date().toISOString();
          return cloneJson(task);
        },
        async listTasks() {
          return cloneJson([...teamTasks.values()]);
        },
        async getTask(id) {
          const task = teamTasks.get(id);
          return task ? cloneJson(task) : undefined;
        },
      }
    : undefined;

  const foregroundSvc = capabilities.hasForegroundSink
    ? {
        emit(event) {
          const entry = {
            seq: event?.seq ?? ++seqCounter,
            ts: event?.ts || new Date().toISOString(),
            ...cloneJson(event),
          };
          foregroundEvents.push(entry);
          for (const fn of [...foregroundListeners]) {
            try {
              fn(cloneJson(entry));
            } catch {
              // ignore listener errors
            }
          }
          return entry;
        },
        subscribe(fn) {
          foregroundListeners.add(fn);
          return () => foregroundListeners.delete(fn);
        },
      }
    : undefined;

  const defaultAbortController = new AbortController();
  activeAbortControllers.add(defaultAbortController);

  function resolveDefaultAdmission(req = {}) {
    if (options.admissionThrows || options.admissionUnavailable) {
      throw makeCodedError('EUNAVAILABLE', 'DSH admission unavailable');
    }
    const actorHeader = req?.headers?.['x-mock-actor'];
    if (actorHeader === 'guest') {
      return { peer: { principal: { kind: 'guest' }, signal: new AbortController().signal } };
    }
    if (actorHeader === 'unauthenticated') {
      return { rejection: 401 };
    }
    if (actorHeader === 'forbidden') {
      return { rejection: 403 };
    }
    if (actorHeader === 'aborted') {
      const ac = new AbortController();
      ac.abort();
      return { peer: { principal: { kind: 'owner' }, signal: ac.signal } };
    }
    if (typeof options.admitFn === 'function') {
      const res = options.admitFn(req);
      if (res !== undefined) return res;
    }
    return {
      peer: {
        principal: { kind: 'owner', id: 'owner-1' },
        signal: defaultAbortController.signal,
      },
    };
  }

  const connectionSvc = capabilities.hasConnection
    ? options.admissionMissing
      ? {}
      : {
          admit(request) {
            return resolveDefaultAdmission(request);
          },
        }
    : undefined;

  const serviceRegistry = {
    llm: llmSvc,
    workingDirectory: workingDirectorySvc,
    sessions: sessionsSvc,
    sessionQuery: sessionQuerySvc,
    agents: agentsSvc,
    subagents: subagentsSvc,
    agentTeams: agentTeamsSvc,
    foreground: foregroundSvc,
    connection: connectionSvc,
    'connection.authentication': connectionSvc,
    skills: capabilities.hasSkills
      ? {
          registerProvider(factory) {
            const ac = new AbortController();
            activeAbortControllers.add(ac);
            const provider = factory({
              signal: ac.signal,
              invalidate: () => {},
            });
            skillProviders.push(provider);
            return () => {
              ac.abort();
              activeAbortControllers.delete(ac);
              const i = skillProviders.indexOf(provider);
              if (i !== -1) skillProviders.splice(i, 1);
            };
          },
        }
      : undefined,
    systemPrompt: capabilities.hasSystemPrompt
      ? {
          section(def) {
            promptSections.push(def);
            return () => {
              const i = promptSections.indexOf(def);
              if (i !== -1) promptSections.splice(i, 1);
            };
          },
        }
      : undefined,
    webServer: {
      register(route) {
        webRoutes.push(route);
        return () => {
          const i = webRoutes.indexOf(route);
          if (i !== -1) webRoutes.splice(i, 1);
        };
      },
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
  };

  const ctx = {
    logger: {
      info: (...args) => logs.push({ level: 'info', ts: new Date().toISOString(), args }),
      warn: (...args) => logs.push({ level: 'warn', ts: new Date().toISOString(), args }),
      error: (...args) => logs.push({ level: 'error', ts: new Date().toISOString(), args }),
      debug: (...args) => logs.push({ level: 'debug', ts: new Date().toISOString(), args }),
    },
    effect(fn, _label) {
      if (disposed) return () => {};
      const cleanup = typeof fn === 'function' ? fn() : undefined;
      const safeDispose = () => {
        if (typeof cleanup === 'function') {
          try {
            cleanup();
          } catch {
            // best effort
          }
        }
      };
      effectDisposers.push(safeDispose);
      return safeDispose;
    },
    inject(deps, cb) {
      const depList = Array.isArray(deps) ? deps : [deps];
      const allAvailable = depList.every((d) => serviceRegistry[d] !== undefined);
      if (!allAvailable) return () => {};
      const scopedCtx = { ...ctx };
      for (const d of depList) {
        if (d === 'connection.authentication') scopedCtx.connection = connectionSvc;
        else scopedCtx[d] = serviceRegistry[d];
      }
      const cleanup = cb(scopedCtx);
      const safeDispose = () => {
        if (typeof cleanup === 'function') {
          try {
            cleanup();
          } catch {
            // best effort
          }
        }
      };
      if (typeof cleanup === 'function') effectDisposers.push(safeDispose);
      return safeDispose;
    },
    get(key) {
      return serviceRegistry[key];
    },
    on(event, handler) {
      if (event === 'agent/pre-step') {
        preStepHandlers.push(handler);
        return () => {
          const i = preStepHandlers.indexOf(handler);
          if (i !== -1) preStepHandlers.splice(i, 1);
        };
      }
      if (event === 'llm/stream') {
        llmStreamHandlers.push(handler);
        return () => {
          const i = llmStreamHandlers.indexOf(handler);
          if (i !== -1) llmStreamHandlers.splice(i, 1);
        };
      }
      let set = eventListeners.get(event);
      if (!set) {
        set = new Set();
        eventListeners.set(event, set);
      }
      set.add(handler);
      return () => set.delete(handler);
    },
    llm: llmSvc,
    workingDirectory: workingDirectorySvc,
    sessions: sessionsSvc,
    sessionQuery: sessionQuerySvc,
    agents: agentsSvc,
    subagents: subagentsSvc,
    agentTeams: agentTeamsSvc,
    foreground: foregroundSvc,
    connection: connectionSvc,
    skills: serviceRegistry.skills,
    systemPrompt: serviceRegistry.systemPrompt,
    webServer: serviceRegistry.webServer,
    tools: serviceRegistry.tools,
  };

  function resolveExecActor(opts = {}) {
    let agent = opts.agent || null;
    if (!agent && opts.sessionId) {
      const found = [...agentsMap.values()].find((a) => a.session?.id === opts.sessionId);
      if (found) agent = found;
      else {
        const sess = sessionsMap.get(opts.sessionId);
        if (sess) agent = { id: `agent-${sess.id}`, session: sess };
      }
    }
    if (!agent) agent = primaryAgent;
    const session = opts.session || agent.session || primarySession;
    return { agent, session };
  }

  function runGuardsSync(execObj) {
    for (const guardFn of guards) {
      const decision = guardFn(execObj);
      if (decision && (decision.block === true || decision.kind === 'block' || decision.reason || decision.info)) {
        return decision;
      }
    }
    return undefined;
  }

  function buildHttpRequest({ method = 'GET', url = '/', body = null, headers: customHeaders = {}, actor = null } = {}) {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    const hdrs = {
      host: '127.0.0.1',
      ...(body === null ? {} : { 'content-type': 'application/json' }),
    };
    for (const [k, v] of Object.entries(customHeaders || {})) {
      hdrs[k.toLowerCase()] = v;
    }
    if (actor) {
      hdrs['x-mock-actor'] = actor;
    }
    req.headers = hdrs;
    const ac = new AbortController();
    req.signal = ac.signal;
    req._abortController = ac;
    req.destroyed = false;
    req.destroy = () => {
      req.destroyed = true;
      ac.abort();
      req.emit('close');
    };

    const chunks =
      body === null || body === undefined
        ? []
        : [Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')];
    req[Symbol.asyncIterator] = async function* () {
      for (const c of chunks) yield c;
    };
    req.iterator = req[Symbol.asyncIterator];
    return req;
  }

  function findRouteHandler(url) {
    const cleanPath = String(url || '/').split('?')[0];
    for (const route of webRoutes) {
      if (!route?.path || cleanPath.startsWith(route.path)) {
        return route.handler;
      }
    }
    return webRoutes[0]?.handler;
  }

  const host = {
    agent: primaryAgent,
    session: primarySession,
    registeredTools,
    guards,
    promptSections,
    skillProviders,
    webRoutes,
    preStepHandlers,
    llmStreamHandlers,
    llmCalls,
    blockedLlmCalls,
    subagentSpawns,
    subagentMessages,
    subagentInspections,
    agentReads,
    foregroundEvents,
    sessionEvents,
    workflowEvents,
    inboxMessages,
    logs,
    consoleCapture,
    activeObservations,
    agentTeams: agentTeamsSvc,

    createSession({ id, cwd: sessCwd, title } = {}) {
      const sess = makeSessionObj({ id: id || `sess-${randomUUID().slice(0, 8)}`, cwd: sessCwd || cwd, title });
      sessionsMap.set(sess.id, sess);
      return sess;
    },

    emitLifecycle(event, payload) {
      if (event === 'subagent/provider-added' && payload) {
        activeSubagentProviders.add(typeof payload === 'string' ? payload : payload.name || 'spawn');
      }
      if (event === 'subagent/provider-removed' && payload) {
        activeSubagentProviders.delete(typeof payload === 'string' ? payload : payload.name || 'spawn');
      }
      const set = eventListeners.get(event);
      if (set) {
        for (const fn of [...set]) {
          fn(payload);
        }
      }
    },

    simulateRawToolCall(rawToolName, args = {}, opts = {}) {
      const { agent, session } = resolveExecActor(opts);
      return runGuardsSync({
        name: rawToolName,
        arguments: args,
        agent,
        session,
        signal: opts.signal,
      });
    },

    async invokeTool(name, args = {}, opts = {}) {
      const { agent, session } = resolveExecActor(opts);
      const execObj = {
        name,
        arguments: args,
        agent,
        session,
        signal: opts.signal || new AbortController().signal,
      };
      const blockDecision = runGuardsSync(execObj);
      if (blockDecision) {
        throw makeCodedError(
          blockDecision.info?.code || 'EGUARD_BLOCKED',
          blockDecision.reason || `Tool "${name}" blocked by guard`,
          { guardDecision: blockDecision, blocked: true, info: blockDecision.info }
        );
      }
      const tool = registeredTools.get(name);
      if (!tool) {
        throw makeCodedError('EUNKNOWNTOOL', `Registered tool "${name}" not found`);
      }
      return await tool.execute(args, execObj);
    },

    async simulateAgentStep({ agent = primaryAgent, turn = 1, step = 1, messages = [], modelSelection = null } = {}) {
      const payload = {
        agent,
        turn,
        step,
        messages: cloneJson(messages),
        modelSelection: cloneJson(modelSelection),
      };
      let idx = 0;
      const runNext = async (overridePayload) => {
        const current = overridePayload || payload;
        if (idx >= preStepHandlers.length) {
          return { kind: 'enter', messages: current.messages };
        }
        const fn = preStepHandlers[idx++];
        return await fn(current, runNext);
      };
      return await runNext(payload);
    },

    async dispatchHttp({ method = 'GET', url = '/formation/api/context', body = null, headers = {}, actor = null } = {}) {
      const handler = findRouteHandler(url);
      if (!handler) {
        throw makeCodedError('ENOROUTE', `No webServer route registered for "${url}"`);
      }
      const req = buildHttpRequest({ method, url, body, headers, actor });
      let statusCode = 200;
      let resHeaders = {};
      let rawBody = '';
      const res = new EventEmitter();
      res.headersSent = false;
      Object.defineProperty(res, 'statusCode', {
        get: () => statusCode,
        set: (v) => {
          statusCode = v;
        },
      });
      res.setHeader = (k, v) => {
        resHeaders[String(k).toLowerCase()] = v;
      };
      res.getHeader = (k) => resHeaders[String(k).toLowerCase()];
      res.writeHead = (code, hdrs = {}) => {
        statusCode = code;
        for (const [k, v] of Object.entries(hdrs)) {
          resHeaders[String(k).toLowerCase()] = v;
        }
        res.headersSent = true;
      };
      res.write = (chunk = '') => {
        rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        return true;
      };
      res.end = (chunk = '') => {
        if (chunk) rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        res.writableEnded = true;
        res.emit('finish');
      };

      await handler(req, res);
      let json = null;
      if (rawBody) {
        try {
          json = JSON.parse(rawBody);
        } catch {
          json = null;
        }
      }
      return { status: statusCode, headers: resHeaders, text: rawBody, json };
    },

    openSseStream({ url = '/formation/api/events', headers = {}, actor = null } = {}) {
      const handler = findRouteHandler(url);
      if (!handler) {
        throw makeCodedError('ENOROUTE', `No webServer route registered for "${url}"`);
      }
      const req = buildHttpRequest({
        method: 'GET',
        url,
        headers: { accept: 'text/event-stream', ...headers },
        actor,
      });

      const events = [];
      const eventListenersMap = new Set();
      const parserState = { buffer: '' };
      let statusCode = 200;
      let resHeaders = {};
      let rawBody = '';
      let closed = false;
      let headResolve;
      const headReady = new Promise((r) => {
        headResolve = r;
      });
      let endResolve;
      const endedPromise = new Promise((r) => {
        endResolve = r;
      });

      const res = new EventEmitter();
      res.headersSent = false;
      res.writableEnded = false;
      Object.defineProperty(res, 'statusCode', {
        get: () => statusCode,
        set: (v) => {
          statusCode = v;
        },
      });
      res.setHeader = (k, v) => {
        resHeaders[String(k).toLowerCase()] = v;
      };
      res.getHeader = (k) => resHeaders[String(k).toLowerCase()];
      res.writeHead = (code, hdrs = {}) => {
        statusCode = code;
        for (const [k, v] of Object.entries(hdrs)) {
          resHeaders[String(k).toLowerCase()] = v;
        }
        res.headersSent = true;
        headResolve();
      };
      res.write = (chunk = '') => {
        if (!res.headersSent) {
          res.headersSent = true;
          headResolve();
        }
        const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        rawBody += str;
        const frames = parseSseFramesFromText(str, parserState);
        for (const frame of frames) {
          events.push(frame);
          for (const fn of [...eventListenersMap]) {
            fn(frame);
          }
        }
        return !closed;
      };
      res.end = (chunk = '') => {
        if (chunk) res.write(chunk);
        res.writableEnded = true;
        headResolve();
        res.emit('finish');
        endResolve();
      };

      const handlerPromise = Promise.resolve()
        .then(() => handler(req, res))
        .finally(() => {
          headResolve();
          endResolve();
        });

      const close = async () => {
        if (closed) return;
        closed = true;
        activeSseStreams.delete(streamHandle);
        req.destroy();
        res.emit('close');
        await Promise.race([handlerPromise.catch(() => {}), new Promise((r) => setTimeout(r, 20))]);
      };

      const streamHandle = {
        get status() {
          return statusCode;
        },
        get headers() {
          return resHeaders;
        },
        get closed() {
          return closed;
        },
        events,
        rawBody: () => rawBody,
        ready: headReady,
        ended: endedPromise,
        onEvent(fn) {
          eventListenersMap.add(fn);
          return () => eventListenersMap.delete(fn);
        },
        async waitForEvents({ maxEvents = 1, until, timeoutMs = 1500 } = {}) {
          await headReady;
          const isSatisfied = () => {
            if (typeof until === 'function') return Boolean(until(events, events[events.length - 1]));
            return events.length >= maxEvents;
          };
          if (isSatisfied() || res.writableEnded || statusCode >= 400) {
            return [...events];
          }
          return await new Promise((resolve) => {
            let timer = null;
            const finish = () => {
              if (timer) clearTimeout(timer);
              offEvent();
              resolve([...events]);
            };
            const offEvent = streamHandle.onEvent(() => {
              if (isSatisfied()) finish();
            });
            endedPromise.then(finish);
            timer = setTimeout(finish, timeoutMs);
            timer.unref?.();
          });
        },
        close,
      };

      activeSseStreams.add(streamHandle);
      return streamHandle;
    },

    async dispatchSse({ url = '/formation/api/events', headers = {}, actor = null, maxEvents = 1, until, timeoutMs = 1500 } = {}) {
      const stream = host.openSseStream({ url, headers, actor });
      try {
        await stream.ready;
        const ct = String(stream.headers['content-type'] || '');
        if (stream.status >= 400 || !ct.includes('text/event-stream')) {
          await stream.ended;
          let json = null;
          const raw = stream.rawBody();
          if (raw) {
            try {
              json = JSON.parse(raw);
            } catch {
              json = null;
            }
          }
          return {
            status: stream.status,
            headers: stream.headers,
            events: [],
            json,
            aborted: false,
          };
        }

        const collected = await stream.waitForEvents({ maxEvents, until, timeoutMs });
        return {
          status: stream.status,
          headers: stream.headers,
          events: collected,
          json: null,
          aborted: true,
        };
      } finally {
        await stream.close();
      }
    },

    async withSilentConsole(fn) {
      const orig = {
        log: console.log,
        info: console.info,
        warn: console.warn,
        error: console.error,
      };
      const record = (kind) => (...args) => {
        consoleCapture[kind] += 1;
        consoleCapture.total += 1;
        consoleCapture.entries.push({ kind, ts: new Date().toISOString(), args });
      };
      console.log = record('log');
      console.info = record('info');
      console.warn = record('warn');
      console.error = record('error');
      try {
        return await fn();
      } finally {
        console.log = orig.log;
        console.info = orig.info;
        console.warn = orig.warn;
        console.error = orig.error;
      }
    },
  };

  async function dispose() {
    if (disposed) return;
    disposed = true;
    for (const stream of [...activeSseStreams]) {
      await stream.close().catch(() => {});
    }
    for (const ac of [...activeAbortControllers]) {
      try {
        ac.abort();
      } catch {
        // ignore
      }
    }
    activeAbortControllers.clear();
    while (effectDisposers.length > 0) {
      const fn = effectDisposers.pop();
      try {
        fn();
      } catch {
        // ignore
      }
    }
    for (const obs of [...activeObservations]) {
      await obs[Symbol.asyncDispose]?.().catch(() => {});
    }
  }

  return { ctx, host, dispose };
}
