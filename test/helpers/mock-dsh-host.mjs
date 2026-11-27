// Shared mock DeepSeek Harness (DSH >= 0.2.2-rc.5) host for unit, plugin, and E2E tests.
// Zero external dependencies. Faithfully models:
// - ctx.llm (listProviders, listModels, resolveModelInfo, stream with FIFO llm/stream hook waterfall)
// - ctx.attachments (saveImages)
// - ctx.subagents (spawn & fork providers, startActivation with explicit agentOptions tracking,
//   sendMessage, interrupt, listDescendants, waitForTreeWork)
// - ctx.sessions, ctx.workingDirectory, ctx.sessionQuery, ctx.agents, agentDefaultModel
// - ctx.tools + host.invokeTool (executes registered tools.guard hooks)
// - ctx.on hooks (llm/stream, agent/pre-step, subagent/provider-added, subagent/provider-removed)
// - ctx.webServer + ctx.connection + host.dispatchHttp

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

export const DEFAULT_DSH_PROVIDERS = [
  { id: 'antigravity', name: 'Antigravity Link' },
  { id: 'chatgpt', name: 'ChatGPT' },
  { id: 'paratera', name: 'Paratera' },
  { id: 'qwen-token-plan-cn', name: 'Qwen Token Plan' },
  { id: 'mock-dsh', name: 'Mock DSH Provider' },
];

export const DEFAULT_DSH_MODELS = {
  antigravity: [
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', inputModalities: ['text', 'image'], defaultMaxTokens: 16384 },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', inputModalities: ['text', 'image'], defaultMaxTokens: 16384 },
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', inputModalities: ['text', 'image'], defaultMaxTokens: 32768 },
  ],
  chatgpt: [
    { id: 'gpt-6.2-astra', name: 'GPT 6.2 Astra', inputModalities: ['text', 'image'], defaultMaxTokens: 128000 },
    { id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', inputModalities: ['text', 'image'], defaultMaxTokens: 128000 },
  ],
  paratera: [
    { id: 'DeepSeek-V4.1-Flash-1017', name: 'DeepSeek V4.1 Flash', inputModalities: ['text'], defaultMaxTokens: 32768 },
    { id: 'GLM-5.3-D07', name: 'GLM-5.3 D07', inputModalities: ['text'], defaultMaxTokens: 32768 },
    { id: 'Qwen4-Max', name: 'Qwen4 Max', inputModalities: ['text'], defaultMaxTokens: 32768 },
  ],
  'qwen-token-plan-cn': [
    { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash', inputModalities: ['text', 'image'], defaultMaxTokens: 32768 },
    { id: 'glm-5.3', name: 'GLM-5.3', inputModalities: ['text'], defaultMaxTokens: 32768 },
    { id: 'qwen4-max', name: 'Qwen4 Max', inputModalities: ['text'], defaultMaxTokens: 32768 },
    { id: 'qwen3.8-max', name: 'Qwen3.8 Max', inputModalities: ['text'], defaultMaxTokens: 32768 },
  ],
  'mock-dsh': [
    { id: 'dsh-coder', name: 'DSH Coder', inputModalities: ['text'], defaultMaxTokens: 16384 },
    { id: 'dsh-reviewer', name: 'DSH Reviewer', inputModalities: ['text', 'image'], defaultMaxTokens: 32768 },
  ],
};

function defaultTextFromMessages(messages) {
  if (!Array.isArray(messages)) return '';
  return messages
    .map((m) => {
      if (typeof m?.content === 'string') return m.content;
      if (Array.isArray(m?.content)) {
        return m.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
      }
      return '';
    })
    .join('\n');
}

export function createMockDshHost({
  cwd = process.cwd(),
  providers = DEFAULT_DSH_PROVIDERS,
  modelsByProvider = DEFAULT_DSH_MODELS,
  defaultModel = { provider: 'antigravity', model: 'claude-opus-5-5' },
  admitFn = null,
  spawnBehavior = null,
  llmHandler = null,
  enableAttachments = true,
} = {}) {
  const registeredTools = new Map();
  const guards = [];
  const promptSections = [];
  const skillProviders = [];
  const webRoutes = [];
  const eventHandlers = new Map();
  const llmCalls = [];
  const subagentActivations = [];
  const subagentMessages = [];
  const sessionEvents = [];
  const attachmentsSaved = [];
  const descendants = new Map();
  const agentsMap = new Map();
  const subagentProviders = new Map([
    ['spawn', { name: 'spawn' }],
    ['fork', { name: 'fork' }],
  ]);

  const mainSession = {
    id: 'sess-main',
    header: { cwd },
    append(type, data, opts = {}) {
      const ev = { sessionId: 'sess-main', type, data, opts, at: new Date().toISOString() };
      sessionEvents.push(ev);
      return ev;
    },
    snapshotEvents() {
      return sessionEvents.filter((e) => e.sessionId === 'sess-main');
    },
  };
  const mainAgent = {
    id: 'agent-main',
    session: mainSession,
    modelSelection: defaultModel ? { ...defaultModel } : undefined,
    status: 'running',
  };
  const sessionsMap = new Map([[mainSession.id, mainSession]]);
  agentsMap.set(mainAgent.id, mainAgent);

  const ownerAdmission = { peer: { principal: { kind: 'owner' }, signal: new AbortController().signal } };

  const getHandlers = (event) => {
    if (!eventHandlers.has(event)) eventHandlers.set(event, []);
    return eventHandlers.get(event);
  };

  async function runWaterfall(event, payload, terminalFn) {
    const handlers = [...getHandlers(event)];
    let idx = 0;
    const next = async (overridePayload) => {
      const arg = overridePayload !== undefined ? overridePayload : payload;
      if (idx < handlers.length) {
        const fn = handlers[idx++];
        return fn(arg, () => next(arg));
      }
      return terminalFn(arg);
    };
    return next(payload);
  }

  async function* defaultStreamGenerator(opts) {
    if (typeof llmHandler === 'function') {
      const custom = await llmHandler(opts);
      if (custom && typeof custom[Symbol.asyncIterator] === 'function') {
        yield* custom;
        return;
      }
      if (custom && typeof custom === 'object') {
        const blocks = [];
        if (custom.reasoning) {
          blocks.push({ type: 'reasoning', text: custom.reasoning });
        }
        if (custom.text) {
          blocks.push({ type: 'text', text: custom.text });
        }
        for (const tc of custom.toolCalls || []) {
          blocks.push({
            type: 'tool-call',
            id: tc.id || `call_${randomUUID().slice(0, 8)}`,
            name: tc.name || tc.function?.name,
            arguments:
              typeof tc.arguments === 'string'
                ? tc.arguments
                : typeof tc.function?.arguments === 'string'
                  ? tc.function.arguments
                  : JSON.stringify(tc.arguments ?? tc.function?.arguments ?? {}),
          });
        }
        for (let i = 0; i < blocks.length; i++) {
          yield { type: 'block-start', index: i, blockType: blocks[i].type };
          if (blocks[i].type === 'text') {
            yield { type: 'text-delta', index: i, text: blocks[i].text };
          }
          yield { type: 'block-end', index: i, block: blocks[i] };
        }
        yield {
          type: 'finish',
          reason: { kind: custom.finishKind || (custom.toolCalls?.length ? 'tool-calls' : 'stop') },
          usage: custom.usage || { inputTokens: 100, outputTokens: 50 },
        };
        return;
      }
    }

    const sys = String(opts.system || '');
    const msgText = defaultTextFromMessages(opts.messages);
    let text = 'OK';
    let toolCalls = [];

    if (sys.includes('Reply with OK only') || msgText.trim() === 'Ping') {
      text = 'OK';
    } else if (opts.model === 'dsh-reviewer' || opts.model === 'gpt-6.2-sol' || sys.includes('blocking_issues') || sys.includes('独立只读审查')) {
      text = JSON.stringify({
        verdict: 'PASS',
        summary: '验证通过',
        blocking_issues: [],
        non_blocking: [],
        evidence: ['checked outputs'],
      });
    } else if (Array.isArray(opts.tools) && opts.tools.length > 0) {
      const hasToolResult = Array.isArray(opts.messages) && opts.messages.some((m) => m.role === 'tool');
      if (!hasToolResult) {
        toolCalls = [
          {
            id: `call_${randomUUID().slice(0, 6)}`,
            name: 'write_file',
            arguments: JSON.stringify({
              path: 'math.py',
              content: 'def add(a: int, b: int) -> int:\n    return a + b\n',
            }),
          },
        ];
        text = '';
      } else {
        text = 'Implemented math.py cleanly.';
      }
    } else {
      text = JSON.stringify({
        summary: '已实现 add(a, b)',
        files: [{ path: 'math.py', content: 'def add(a: int, b: int) -> int:\n    return a + b\n' }],
      });
    }

    let idx = 0;
    if (text) {
      yield { type: 'block-start', index: idx, blockType: 'text' };
      yield { type: 'text-delta', index: idx, text };
      yield { type: 'block-end', index: idx, block: { type: 'text', text } };
      idx += 1;
    }
    for (const tc of toolCalls) {
      yield { type: 'block-start', index: idx, blockType: 'tool-call' };
      yield { type: 'block-end', index: idx, block: { type: 'tool-call', ...tc } };
      idx += 1;
    }
    yield {
      type: 'finish',
      reason: { kind: toolCalls.length ? 'tool-calls' : 'stop' },
      usage: { inputTokens: 120, outputTokens: 60 },
    };
  }

  const llm = {
    async listProviders() {
      return providers.map((p) => ({ ...p }));
    },
    async listModels(providerId) {
      const list = modelsByProvider[providerId] || [];
      return list.map((m) => ({ provider: providerId, ...m }));
    },
    async resolveModelInfo(providerId, modelId) {
      const list = modelsByProvider[providerId] || [];
      const hit = list.find((m) => m.id === modelId);
      if (!hit) return null;
      return {
        provider: providerId,
        id: hit.id,
        name: hit.name,
        inputModalities: hit.inputModalities || ['text'],
        defaultMaxTokens: hit.defaultMaxTokens || 16384,
        context: { contextWindow: hit.contextWindow || 200000 },
      };
    },
    async *stream(opts) {
      const callRecord = {
        provider: opts.provider,
        model: opts.model,
        system: opts.system,
        toolsCount: Array.isArray(opts.tools) ? opts.tools.length : 0,
        agentId: opts.agentId || null,
        sessionId: opts.sessionId || null,
        status: 'started',
      };
      llmCalls.push(callRecord);

      let chunks;
      try {
        chunks = await runWaterfall('llm/stream', opts, async (finalOpts) => {
          const collected = [];
          for await (const chunk of defaultStreamGenerator(finalOpts)) {
            collected.push(chunk);
          }
          return collected;
        });
        callRecord.status = 'completed';
      } catch (err) {
        callRecord.status = 'blocked';
        callRecord.errorCode = err?.code || 'EERROR';
        throw err;
      }

      for (const ch of chunks) {
        yield ch;
      }
    },
  };

  const attachments = enableAttachments
    ? {
        async saveImages(entries) {
          const refs = (Array.isArray(entries) ? entries : [entries]).map((e) => {
            const ref = {
              id: `att-${randomUUID().slice(0, 8)}`,
              filename: e.filename || 'image.png',
              mediaType: e.mediaType || 'image/png',
              bytes: e.data ? e.data.length : 0,
            };
            attachmentsSaved.push(ref);
            return ref;
          });
          return refs;
        },
      }
    : undefined;

  const subagents = {
    getProvider(name) {
      return subagentProviders.get(name);
    },
    addProvider(name, impl = { name }) {
      subagentProviders.set(name, impl);
      for (const h of getHandlers('subagent/provider-added')) h({ name });
    },
    removeProvider(name) {
      subagentProviders.delete(name);
      for (const h of getHandlers('subagent/provider-removed')) h(name);
    },
    async startActivation(spec) {
      const childId = spec.childId || randomUUID();
      const childSession = {
        id: childId,
        header: { cwd: spec.cwd || cwd },
        append(type, data, opts = {}) {
          const ev = { sessionId: childId, type, data, opts, at: new Date().toISOString() };
          sessionEvents.push(ev);
          return ev;
        },
        snapshotEvents() {
          return sessionEvents.filter((e) => e.sessionId === childId);
        },
      };
      sessionsMap.set(childId, childSession);

      // Model DSH 0.2.2-rc.5 parent inheritance if agentOptions.provider/model is omitted
      const effectiveSelection =
        spec.agentOptions?.provider && spec.agentOptions?.model
          ? { ...spec.agentOptions }
          : { ...(spec.parent?.modelSelection || defaultModel) };

      const childAgent = {
        id: childId,
        parentId: spec.parent?.id || mainAgent.id,
        name: spec.name,
        session: childSession,
        modelSelection: effectiveSelection,
        status: 'running',
      };
      agentsMap.set(childId, childAgent);
      descendants.set(childId, {
        id: childId,
        name: spec.name,
        parentId: childAgent.parentId,
        status: 'running',
        modelSelection: effectiveSelection,
      });

      const activationRecord = {
        ...spec,
        childId,
        effectiveSelection,
      };
      subagentActivations.push(activationRecord);

      const resultPromise = (async () => {
        try {
          if (typeof spawnBehavior === 'function') {
            return await spawnBehavior(activationRecord, { childAgent, ctx, invokeTool });
          }
          return {
            output: [{ type: 'text', text: `${spec.label || spec.name} 完成` }],
            stopReason: 'completed',
          };
        } finally {
          childAgent.status = 'idle';
          const desc = descendants.get(childId);
          if (desc) desc.status = 'idle';
        }
      })();

      return {
        childId,
        name: spec.name,
        result: resultPromise,
        dispose: async () => {},
      };
    },
    async fork(spec) {
      return subagents.startActivation({ ...spec, provider: 'fork' });
    },
    async sendMessage(sender, targetId, content) {
      subagentMessages.push({ sender: sender?.id || sender, targetId, content, at: new Date().toISOString() });
      return { ok: true };
    },
    async interrupt(targetId, authority) {
      const a = agentsMap.get(targetId);
      if (a) a.status = 'interrupted';
      const d = descendants.get(targetId);
      if (d) d.status = 'interrupted';
      return { ok: true, targetId, authority };
    },
    listDescendants() {
      return [...descendants.values()];
    },
    async waitForTreeWork() {
      return { ok: true };
    },
  };

  const workingDirectory = {
    get: (s) => s?.header?.cwd || cwd,
  };

  const agentDefaultModel = {
    currentSelection: () => (defaultModel ? { ...defaultModel } : null),
  };

  const ctx = {
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    effect(fn) {
      const dispose = typeof fn === 'function' ? fn() : undefined;
      return typeof dispose === 'function' ? dispose : () => {};
    },
    inject(deps, cb) {
      if (deps.includes('llm') && !llm) return () => {};
      if (deps.includes('subagents') && !subagents) return () => {};
      return cb(ctx);
    },
    get(key) {
      if (key === 'llm') return llm;
      if (key === 'attachments') return attachments;
      if (key === 'workingDirectory') return workingDirectory;
      if (key === 'agentDefaultModel') return agentDefaultModel;
      if (key === 'subagents') return subagents;
      if (key === 'agents') return ctx.agents;
      if (key === 'sessions') return ctx.sessions;
      return undefined;
    },
    on(event, handler) {
      const list = getHandlers(event);
      list.push(handler);
      return () => {
        const i = list.indexOf(handler);
        if (i !== -1) list.splice(i, 1);
      };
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
    attachments,
    workingDirectory,
    sessions: {
      list: () => [...sessionsMap.values()],
      get: (id) => sessionsMap.get(id),
      append: (id, type, data, opts) => {
        const s = sessionsMap.get(id);
        return s ? s.append(type, data, opts) : null;
      },
      snapshotEvents: (id) => sessionEvents.filter((e) => !id || e.sessionId === id),
    },
    agents: {
      get: (id) => agentsMap.get(id),
      resume: async ({ sessionId }) => ({ sessionId, resumed: true }),
    },
    subagents,
    agentTeams: {
      tasks: new Map(),
    },
  };

  async function invokeTool(name, args = {}, { agent = mainAgent, signal } = {}) {
    for (const guardFn of guards) {
      const denial = await guardFn({ name, arguments: args, agent });
      if (denial && denial.reason) {
        const e = new Error(denial.reason);
        e.code = denial.info?.code || 'EGUARD';
        e.guard = denial;
        throw e;
      }
    }
    const def = registeredTools.get(name);
    if (!def) {
      const e = new Error(`Tool "${name}" is not registered`);
      e.code = 'EUNKNOWNTOOL';
      throw e;
    }
    return def.execute(args, { agent, signal });
  }

  async function runPreStep(payload, terminalNext = async () => ({ kind: 'enter', messages: payload.messages || [] })) {
    return runWaterfall('agent/pre-step', payload, terminalNext);
  }

  async function dispatchHttp({ method = 'GET', url, body = null, headers: customHeaders = {} } = {}) {
    const handler = webRoutes[0]?.handler;
    if (!handler) throw new Error('No web route registered');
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

  return {
    ctx,
    agent: mainAgent,
    session: mainSession,
    registeredTools,
    guards,
    promptSections,
    skillProviders,
    webRoutes,
    llmCalls,
    subagentActivations,
    subagentMessages,
    sessionEvents,
    attachmentsSaved,
    get preStepHandlers() {
      return getHandlers('agent/pre-step');
    },
    invokeTool,
    runPreStep,
    dispatchHttp,
    setDefaultModel(next) {
      defaultModel = next;
      mainAgent.modelSelection = next ? { ...next } : undefined;
    },
  };
}
