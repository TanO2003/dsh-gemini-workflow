// DSH native `agent/pre-step` turn/step-cap guard for Claude models.
// Mirrors hooks/claude_turn_guard.mjs:
// - Non-Claude models (gemini, gpt, deepseek, o1/o3/o4, qwen, glm, kimi, mimo, hy4, llama) pass unblocked.
// - Claude models (claude/opus/sonnet/haiku) and opaque empty model ids are capped per turn:
//   * step maxSteps - 1 (default 4): inject wrap-up reminder (dispatch formation_scout & end turn).
//   * step maxSteps (default 5): block tool calls via tools.guard + inject text-only final warning.
//   * step > maxSteps (default 6): return { kind: 'reject' } to terminate the turn safely.
//   * First line of user message starting with `[[UNLIMIT_TURNS]]` raises cap to maxUnlimitedCap (default 15).

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { appendModelAudit, assertModelAllowedForStage } from '../core/model-router.mjs';

const SAFE_NON_CLAUDE_RE =
  /^(?:models\/)?(?:gemini|gpt|deepseek|o1|o3|o4|qwen|glm|kimi|mimo|hy4|llama|orchestrator)(?:[-_. /:]|$)/i;
const CLAUDE_MODEL_RE = /claude|opus|sonnet|haiku/i;
const STRICT_BYPASS_RE = /^\s*\[\[UNLIMIT_TURNS\]\]\s*(?:\r?\n|$)/;

let dshLlmPkgPromise = null;
async function getDshLlmPkg() {
  if (!dshLlmPkgPromise) {
    dshLlmPkgPromise = import('@deepseek-ai/dsh-llm').catch(() => null);
  }
  return dshLlmPkgPromise;
}

async function buildPluginUserMessage(text) {
  const pkg = await getDshLlmPkg();
  const source = { kind: 'plugin:dsh-gemini-workflow' };
  if (typeof pkg?.createUserMessage === 'function') {
    return pkg.createUserMessage({
      content: [{ type: 'text', text }],
      source,
    });
  }
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source,
  };
}

function extractUserInputText(messages) {
  if (!Array.isArray(messages)) return '';
  const parts = [];
  for (const m of messages) {
    if (!m || m.role !== 'user') continue;
    // Only consider human/external user input, not synthetic system injections
    if (m.source && m.source.kind && m.source.kind !== 'user' && m.source.kind !== 'human') continue;
    if (typeof m.content === 'string') {
      parts.push(m.content);
    } else if (Array.isArray(m.content)) {
      for (const block of m.content) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text);
        }
      }
    }
  }
  return parts.join('\n');
}

export function isGuardedClaudeModel(modelSelection) {
  const model = typeof modelSelection?.model === 'string' ? modelSelection.model.trim() : '';
  if (CLAUDE_MODEL_RE.test(model)) return true;
  if (model && SAFE_NON_CLAUDE_RE.test(model)) return false;
  // Also allow if provider explicitly identifies a known non-Claude provider and model is non-empty
  const provider = typeof modelSelection?.provider === 'string' ? modelSelection.provider.trim() : '';
  if (model && /^(?:deepseek|paratera|qwen|openai|chatgpt)/i.test(provider)) return false;
  return !model;
}

export function installTurnGuard(ctx, options = {}) {
  const getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => options;
  const childRunContexts = options.childRunContexts || null;
  const agentTurnState = new WeakMap();

  const offPreStep = ctx.on('agent/pre-step', async (payload, next) => {
    const agent = payload?.agent;
    const childCtx =
      childRunContexts && agent
        ? childRunContexts.get(agent.id) || childRunContexts.get(agent.session?.id)
        : null;
    if (childCtx && childCtx.stage !== 1 && payload?.modelSelection && childCtx.runDir) {
      try {
        const raw = await fs.readFile(path.join(childCtx.runDir, 'manifest.json'), 'utf8');
        const manifest = JSON.parse(raw);
        let protectedRoute = false;
        try {
          assertModelAllowedForStage({ stage: childCtx.stage, role: childCtx.role,
            resolvedModel: payload.modelSelection, manifest });
        } catch (error) {
          if (error?.code !== 'EPLANNERLOCKED') throw error;
          protectedRoute = true;
        }
        if (protectedRoute) {
          await appendModelAudit(childCtx.runDir, {
            runId: manifest.runId || childCtx.runId,
            stage: childCtx.stage,
            role: childCtx.role || 'subagent',
            agentId: childCtx.agentId || agent?.id || 'subagent',
            channel: 'dsh-native',
            provider: payload.modelSelection.provider || '',
            model: payload.modelSelection.model || '',
            status: 'blocked',
            errorCode: 'EPLANNERLOCKED',
          }).catch(() => undefined);
          return { kind: 'reject' };
        }
      } catch {
        /* ignore unreadable manifest */
      }
    }

    const cfg = getConfig() || {};
    if (cfg.claudeTurnGuard === false) {
      return next();
    }

    const maxSteps = Number.isSafeInteger(cfg.claudeMaxSteps) && cfg.claudeMaxSteps >= 2 ? cfg.claudeMaxSteps : 5;
    const maxUnlimitedCap =
      Number.isSafeInteger(cfg.claudeUnlimitedCap) && cfg.claudeUnlimitedCap >= maxSteps
        ? cfg.claudeUnlimitedCap
        : 15;

    if (!agent || typeof agent !== 'object') {
      return next();
    }

    if (!isGuardedClaudeModel(payload.modelSelection)) {
      agentTurnState.delete(agent);
      return next();
    }

    const turn = Number.isSafeInteger(payload.turn) ? payload.turn : 1;
    let state = agentTurnState.get(agent);
    if (!state || state.turn !== turn) {
      const userText = extractUserInputText(payload.messages);
      state = {
        turn,
        stepCount: 0,
        bypass: STRICT_BYPASS_RE.test(userText),
        blockTools: false,
      };
      agentTurnState.set(agent, state);
    }

    state.stepCount += 1;
    const limit = state.bypass ? maxUnlimitedCap : maxSteps;

    if (state.stepCount > limit) {
      state.blockTools = true;
      ctx.logger?.warn?.(
        `[dsh-gemini-workflow] Claude turn guard rejected step ${state.stepCount}/${limit} for agent "${agent.id || 'unknown'}"`
      );
      return { kind: 'reject' };
    }

    const decision = await next();
    if (!decision || decision.kind !== 'enter') {
      return decision;
    }

    if (!state.bypass && state.stepCount === limit - 1) {
      const warnMsg = await buildPluginUserMessage(
        `【本次循环收尾提示（第 ${state.stepCount}/${limit} 步）】这是本次执行循环建议发起工具调用的最后一次机会（下一步为最后一次调用，再下一步将被硬熔断）。如需摸底请立即派发 formation_scout 子代理并结束本轮；切勿继续跑碎命令。`
      );
      return {
        ...decision,
        messages: [...(decision.messages || []), warnMsg],
      };
    }

    if (!state.bypass && state.stepCount === limit) {
      state.blockTools = true;
      const finalMsg = await buildPluginUserMessage(
        `【本次循环最后一次调用提示（第 ${state.stepCount}/${limit} 步）】本步为本次执行循环的最后一步，工具调用已被本地守卫硬拦截以防止留下半完成状态。请立即仅用纯文字向用户汇报现状、对齐方案或请求确认（若确需放宽单轮上限，可在下一条消息第一行单独写入 [[UNLIMIT_TURNS]]）。`
      );
      return {
        ...decision,
        messages: [...(decision.messages || []), finalMsg],
      };
    }

    return decision;
  });

  function getTurnToolBlockReason(agent) {
    if (!agent || typeof agent !== 'object') return undefined;
    const cfg = getConfig() || {};
    if (cfg.claudeTurnGuard === false) return undefined;
    const state = agentTurnState.get(agent);
    if (!state?.blockTools) return undefined;
    const maxSteps = Number.isSafeInteger(cfg.claudeMaxSteps) && cfg.claudeMaxSteps >= 2 ? cfg.claudeMaxSteps : 5;
    return `【额度保护硬拦截】Claude 主会话已达单轮第 ${maxSteps}/${maxSteps} 步工具封顶，禁止继续发起工具调用，请直接用纯文字汇报进度或请求确认（如需单次放宽至 ${cfg.claudeUnlimitedCap || 15} 步，请在下一条消息第一行单独写入 [[UNLIMIT_TURNS]]）。`;
  }

  return {
    dispose: offPreStep,
    getTurnToolBlockReason,
  };
}
