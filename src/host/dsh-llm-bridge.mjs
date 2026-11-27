// Bridge over DSH's `ctx.llm` runtime for Stage 2/3 execution and UI model discovery.
// Supports single-turn generation, multi-turn tool calling (generateMessages),
// model capability inspection (resolveModelInfo), and multimodal attachments where supported.
// Keeps zero hard dependency on @deepseek-ai/dsh-llm when running unit tests outside DSH.

import fs from 'node:fs/promises';
import path from 'node:path';

function bridgeErr(code, message, cause) {
  const err = new Error(message, cause !== undefined ? { cause } : undefined);
  err.code = code;
  return err;
}

function firstNonEmpty(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return '';
}

function parseProviderEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const id = firstNonEmpty(entry.provider, entry.route, entry.id);
  if (!id) return null;
  const label = firstNonEmpty(entry.name, entry.displayName, entry.label, entry.title, id);
  return { id, label };
}

function parseModelEntry(entry) {
  if (typeof entry === 'string' && entry.trim()) {
    return { id: entry.trim(), name: entry.trim() };
  }
  if (!entry || typeof entry !== 'object') return null;
  const id = firstNonEmpty(entry.id, entry.model, entry.name);
  if (!id) return null;
  const name = firstNonEmpty(entry.name, entry.displayName, entry.label, entry.title, id);
  return { id, name };
}

function guessImageMediaType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}

function convertToDshTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  return tools.map((t) => {
    if (t?.type === 'function' && t.function) {
      return {
        name: t.function.name,
        description: t.function.description || '',
        parameters: t.function.parameters || { type: 'object', properties: {} },
      };
    }
    return {
      name: t?.name || '',
      description: t?.description || '',
      parameters: t?.parameters || { type: 'object', properties: {} },
    };
  });
}

function convertToDshMessages(messages, { system: explicitSystem = '', provider = '', model = '' } = {}) {
  const sysParts = [];
  if (typeof explicitSystem === 'string' && explicitSystem.trim()) {
    sysParts.push(explicitSystem);
  }
  const dshMessages = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system') {
      const text = typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
          : '';
      if (text.trim()) sysParts.push(text);
      continue;
    }
    if (m.role === 'user') {
      const content = Array.isArray(m.content)
        ? m.content
        : [{ type: 'text', text: String(m.content ?? '') }];
      dshMessages.push({ role: 'user', content });
      continue;
    }
    if (m.role === 'assistant') {
      const blocks = [];
      if (typeof m.reasoning_content === 'string' && m.reasoning_content) {
        blocks.push({ type: 'reasoning', text: m.reasoning_content });
      }
      if (typeof m.content === 'string' && m.content) {
        blocks.push({ type: 'text', text: m.content });
      } else if (Array.isArray(m.content)) {
        blocks.push(...m.content);
      }
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        const name = tc?.function?.name || tc?.name || '';
        const rawArgs = tc?.function?.arguments ?? tc?.arguments ?? '{}';
        blocks.push({
          type: 'tool-call',
          id: tc.id,
          name,
          arguments: typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs),
        });
      }
      dshMessages.push({
        role: 'assistant',
        content: blocks,
        source: { kind: 'model', provider, model },
      });
      continue;
    }
    if (m.role === 'tool') {
      const callId = m.tool_call_id || m.toolCallId || '';
      const text = typeof m.content === 'string'
        ? m.content
        : JSON.stringify(m.content ?? '');
      dshMessages.push({
        role: 'tool',
        toolCallId: callId,
        content: [{ type: 'text', text }],
        isError: Boolean(m.isError),
        source: { kind: 'tool', callId },
      });
    }
  }
  return {
    system: sysParts.length > 0 ? sysParts.join('\n\n') : undefined,
    dshMessages,
  };
}

export function createDshLlmBridge(getLlmFn, { getAttachments = null } = {}) {
  const getLlm = typeof getLlmFn === 'function' ? getLlmFn : () => getLlmFn;
  const resolveAttachments = typeof getAttachments === 'function' ? getAttachments : () => getAttachments;

  async function listCatalog() {
    const llm = getLlm();
    if (!llm || typeof llm.listProviders !== 'function') {
      return { providers: [], flatModels: [] };
    }
    const rawProviders = await Promise.resolve(llm.listProviders()).catch(() => []);
    const providers = [];
    const flatModels = [];
    const seenFlat = new Set();

    for (const raw of Array.isArray(rawProviders) ? rawProviders : []) {
      const p = parseProviderEntry(raw);
      if (!p) continue;
      let rawModels = [];
      if (typeof llm.listModels === 'function') {
        rawModels = await Promise.resolve(llm.listModels(p.id)).catch(() => []);
      }
      const models = [];
      for (const rm of Array.isArray(rawModels) ? rawModels : []) {
        const m = parseModelEntry(rm);
        if (!m) continue;
        const route = `${p.id}/${m.id}`;
        models.push({ id: m.id, name: m.name, route });
        if (!seenFlat.has(route)) {
          seenFlat.add(route);
          flatModels.push(route);
        }
      }
      providers.push({ id: p.id, label: p.label, models });
    }
    return { providers, flatModels };
  }

  async function getModelCapabilities(provider, model, signal) {
    const llm = getLlm();
    if (!llm || typeof llm.resolveModelInfo !== 'function') {
      return null;
    }
    try {
      const info = await Promise.resolve(llm.resolveModelInfo(provider, model, signal));
      if (!info || typeof info !== 'object') return null;
      return {
        provider: info.provider || provider,
        id: info.id || model,
        name: info.name || model,
        inputModalities: Array.isArray(info.inputModalities) ? [...info.inputModalities] : undefined,
        contextWindow: Number.isFinite(info.context?.contextWindow) ? info.context.contextWindow : undefined,
        defaultMaxTokens: Number.isFinite(info.defaultMaxTokens) ? info.defaultMaxTokens : undefined,
        reasoning: info.reasoning || undefined,
      };
    } catch {
      return null;
    }
  }

  function resolveMaxTokens(requested, modelCap, fallback = 16384) {
    if (Number.isSafeInteger(requested) && requested > 0) {
      return requested;
    }
    if (Number.isSafeInteger(modelCap?.defaultMaxTokens) && modelCap.defaultMaxTokens > 0) {
      return modelCap.defaultMaxTokens;
    }
    return fallback;
  }

  async function admitImageBlocks(images, { provider, model, signal } = {}) {
    if (!Array.isArray(images) || images.length === 0) return [];
    const cap = await getModelCapabilities(provider, model, signal);
    if (Array.isArray(cap?.inputModalities) && !cap.inputModalities.includes('image')) {
      throw bridgeErr(
        'EUNSUPPORTED',
        `DSH 模型 ${provider}/${model} 不支持图片输入 (inputModalities=${JSON.stringify(cap.inputModalities)})。`
      );
    }
    const llm = getLlm();
    const attachments = resolveAttachments();
    const fileEntries = [];
    for (const imgPath of images) {
      const buf = await fs.readFile(imgPath);
      fileEntries.push({
        path: imgPath,
        filename: path.basename(imgPath),
        mediaType: guessImageMediaType(imgPath),
        bytes: buf,
      });
    }

    if (attachments && typeof attachments.saveImages === 'function') {
      const refs = await attachments.saveImages(
        fileEntries.map((f) => ({
          filename: f.filename,
          mediaType: f.mediaType,
          data: f.bytes,
          path: f.path,
        }))
      );
      const list = Array.isArray(refs) ? refs : [refs];
      return list.filter(Boolean).map((attachment) => ({ type: 'image', attachment }));
    }

    if (typeof llm?.admitImages === 'function') {
      const refs = await llm.admitImages(fileEntries);
      const list = Array.isArray(refs) ? refs : [refs];
      return list.filter(Boolean).map((attachment) => ({ type: 'image', attachment }));
    }

    if (llm?.supportsRawImages === true) {
      return fileEntries.map((f) => ({
        type: 'image',
        source: {
          type: 'base64',
          mediaType: f.mediaType,
          data: f.bytes.toString('base64'),
        },
        path: f.path,
      }));
    }

    throw bridgeErr(
      'EUNSUPPORTED',
      '当前 DSH 运行时未挂载 ctx.attachments 图片服务，无法传递本地图片（images）。'
    );
  }

  async function streamAndCollect({
    provider,
    model,
    system,
    messages,
    tools,
    toolHistory,
    maxTokens,
    reasoningEffort,
    signal,
  }) {
    const llm = getLlm();
    if (!llm || typeof llm.stream !== 'function') {
      throw bridgeErr('EPROVIDER', 'DSH ctx.llm 服务当前不可用，请检查模型配置或改用外部 API 渠道。');
    }

    const textBlocks = new Map();
    const textDeltas = new Map();
    const reasoningBlocks = new Map();
    const reasoningDeltas = new Map();
    const toolCallBlocks = new Map();
    const toolCallDeltas = new Map();
    let reason;
    let usage;

    const streamOpts = {
      provider,
      model,
      system: system || undefined,
      messages,
      maxTokens,
      signal,
    };
    if (Array.isArray(tools) && tools.length > 0) streamOpts.tools = tools;
    if (toolHistory !== undefined) streamOpts.toolHistory = toolHistory;
    if (typeof reasoningEffort === 'string' && reasoningEffort.trim()) {
      streamOpts.reasoningEffort = reasoningEffort.trim();
    }

    for await (const chunk of llm.stream(streamOpts)) {
      if (!chunk || typeof chunk !== 'object') continue;
      if (chunk.type === 'block-start') {
        if (chunk.blockType === 'tool-call' && chunk.toolCall) {
          toolCallDeltas.set(chunk.index, {
            id: chunk.toolCall.id || chunk.id || `call_${chunk.index}`,
            name: chunk.toolCall.name || '',
            arguments: '',
          });
        }
      } else if (chunk.type === 'text-delta') {
        const idx = chunk.index ?? 0;
        textDeltas.set(idx, (textDeltas.get(idx) || '') + String(chunk.text ?? ''));
      } else if (chunk.type === 'reasoning-delta') {
        const idx = chunk.index ?? 0;
        reasoningDeltas.set(idx, (reasoningDeltas.get(idx) || '') + String(chunk.text ?? ''));
      } else if (chunk.type === 'tool-call-delta') {
        const idx = chunk.index ?? 0;
        const cur = toolCallDeltas.get(idx) || {
          id: chunk.id || `call_${idx}`,
          name: chunk.name || '',
          arguments: '',
        };
        if (chunk.name) cur.name = chunk.name;
        if (chunk.id) cur.id = chunk.id;
        cur.arguments += String(chunk.argumentsDelta ?? chunk.delta ?? chunk.arguments ?? '');
        toolCallDeltas.set(idx, cur);
      } else if (chunk.type === 'block-end' && chunk.block) {
        const idx = chunk.index ?? 0;
        if (chunk.block.type === 'text') {
          textBlocks.set(idx, String(chunk.block.text ?? ''));
        } else if (chunk.block.type === 'reasoning') {
          reasoningBlocks.set(idx, String(chunk.block.text ?? ''));
        } else if (chunk.block.type === 'tool-call') {
          toolCallBlocks.set(idx, {
            id: chunk.block.id || `call_${idx}`,
            type: 'function',
            function: {
              name: String(chunk.block.name || ''),
              arguments:
                typeof chunk.block.arguments === 'string'
                  ? chunk.block.arguments
                  : JSON.stringify(chunk.block.arguments ?? {}),
            },
          });
        }
      } else if (chunk.type === 'usage') {
        usage = chunk.usage;
      } else if (chunk.type === 'finish') {
        reason = chunk.reason;
        if (chunk.usage !== undefined) usage = chunk.usage;
        break;
      }
    }

    const finishReason = reason?.kind;
    if (finishReason !== 'stop' && finishReason !== 'max-tokens' && finishReason !== 'tool-calls') {
      throw bridgeErr(
        finishReason === 'aborted' ? 'EABORTED' : 'EPROVIDER',
        `DSH model ${provider}/${model} did not complete (${finishReason ?? 'missing finish'})`,
        reason?.failure
      );
    }

    const joinOrdered = (primary, fallback) => {
      const merged = new Map(fallback);
      for (const [k, v] of primary) merged.set(k, v);
      return [...merged].sort(([a], [b]) => a - b).map(([, v]) => v).join('');
    };

    const text = joinOrdered(textBlocks, textDeltas);
    const reasoning = joinOrdered(reasoningBlocks, reasoningDeltas);

    const mergedToolCalls = new Map();
    for (const [idx, tc] of toolCallDeltas) {
      mergedToolCalls.set(idx, {
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments || '{}' },
      });
    }
    for (const [idx, tc] of toolCallBlocks) {
      mergedToolCalls.set(idx, tc);
    }
    const toolCalls = [...mergedToolCalls].sort(([a], [b]) => a - b).map(([, v]) => v);

    const normalizedFinish =
      finishReason === 'max-tokens'
        ? 'length'
        : finishReason === 'tool-calls' || (finishReason === 'stop' && toolCalls.length > 0)
          ? 'tool_calls'
          : finishReason;

    return {
      text,
      reasoning,
      toolCalls,
      finishReason: normalizedFinish,
      usage,
    };
  }

  async function generateMessages({
    provider,
    model,
    system = '',
    messages = [],
    tools = [],
    toolHistory,
    maxTokens,
    reasoningEffort,
    signal,
  }) {
    const cap = await getModelCapabilities(provider, model, signal);
    const resolvedMaxTokens = resolveMaxTokens(maxTokens, cap, 16384);
    const { system: mergedSystem, dshMessages } = convertToDshMessages(messages, {
      system,
      provider,
      model,
    });
    const dshTools = convertToDshTools(tools);
    const out = await streamAndCollect({
      provider,
      model,
      system: mergedSystem,
      messages: dshMessages,
      tools: dshTools,
      toolHistory,
      maxTokens: resolvedMaxTokens,
      reasoningEffort,
      signal,
    });
    return {
      text: out.text,
      content: out.text,
      reasoning_content: out.reasoning,
      tool_calls: out.toolCalls,
      finish_reason: out.finishReason,
      finishReason: out.finishReason,
      usage: out.usage,
    };
  }

  async function generate({
    provider,
    model,
    system,
    prompt,
    images = [],
    maxTokens,
    reasoningEffort,
    signal,
  }) {
    const cap = await getModelCapabilities(provider, model, signal);
    const resolvedMaxTokens = resolveMaxTokens(maxTokens, cap, 16384);
    const userContent = [{ type: 'text', text: String(prompt ?? '') }];
    if (Array.isArray(images) && images.length > 0) {
      const imgBlocks = await admitImageBlocks(images, { provider, model, signal });
      userContent.push(...imgBlocks);
    }

    const out = await streamAndCollect({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: userContent }],
      maxTokens: resolvedMaxTokens,
      reasoningEffort,
      signal,
    });

    if (!out.text.trim()) {
      throw bridgeErr(
        out.finishReason === 'length' ? 'ETRUNCATED' : 'EPROVIDER',
        `DSH 模型 ${provider}/${model} 返回空内容（finish=${out.finishReason ?? 'unknown'}）`
      );
    }

    return {
      text: out.text,
      finishReason: out.finishReason,
      usage: out.usage,
    };
  }

  async function test({ provider, model, signal }) {
    return generate({
      provider,
      model,
      system: 'Reply with OK only.',
      prompt: 'Ping',
      maxTokens: 64,
      signal,
    });
  }

  return { listCatalog, getModelCapabilities, admitImageBlocks, generateMessages, generate, test };
}
