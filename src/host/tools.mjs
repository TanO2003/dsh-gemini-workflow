// Native DSH tool registrations for `dsh-gemini-workflow`:
// 1. 9 core formation tools (`formation_plan_lock`, `formation_run`, `formation_resume`,
//    `formation_review`, `formation_apply`, `formation_status`, `formation_cancel`,
//    `formation_close`, `formation_settings`).
// 2. 3 hard-locked subagent delegation tools (`formation_scout`, `formation_local_verifier`,
//    `formation_reporter`) enforced at runtime by `childRoles` in `formation-guard.mjs`.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveNonexistentSafe } from './formation-guard.mjs';
import {
  appendModelAudit,
  assertModelAllowedForStage,
  normalizeModelIdentity,
  normalizeRouterRoleKey,
  resolveRoleModel,
} from '../core/model-router.mjs';

const JSON_OBJECT_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
};

function toLosslessJson(value) {
  if (value === undefined) return {};
  return JSON.parse(JSON.stringify(value));
}

function resolveSessionCwdFromExec(ctx, exec, explicitRoot, getWorkingDir) {
  const agent = exec?.agent;
  const requireSessionRoot = (dir) => {
    if (!path.isAbsolute(dir)) throw new Error('当前会话未绑定绝对工作区路径。');
    if (typeof explicitRoot === 'string' && explicitRoot.trim() &&
      (!path.isAbsolute(explicitRoot) || path.relative(resolveNonexistentSafe(dir), resolveNonexistentSafe(explicitRoot)))) {
      throw new Error('编队操作只能在当前 DSH 会话工作区执行。');
    }
    return dir;
  };
  if (typeof getWorkingDir === 'function' && agent) {
    const dir = getWorkingDir(agent);
    if (dir) return requireSessionRoot(dir);
  }
  if (agent?.session) {
    const wd = ctx.get?.('workingDirectory');
    if (wd && typeof wd.get === 'function') {
      try {
        const dir = wd.get(agent.session);
        if (dir) return requireSessionRoot(dir);
      } catch {
        /* fallback below */
      }
    }
    if (agent.session.header?.cwd) {
      return requireSessionRoot(agent.session.header.cwd);
    }
  }
  throw new Error('当前会话未绑定工作区目录。');
}

function makeTool(name, description, parameters, handler) {
  return {
    name,
    description,
    parameters: { additionalProperties: false, ...parameters },
    output: JSON_OBJECT_OUTPUT,
    async execute(args, exec) {
      const out = await handler(args || {}, exec);
      return toLosslessJson(out);
    },
  };
}

export function registerFormationTools(ctx, svc, { getWorkingDir = null } = {}) {
  const resolveWs = (exec, explicitRoot) => resolveSessionCwdFromExec(ctx, exec, explicitRoot, getWorkingDir);
  const captureSessionPlannerModel = (exec, explicitPlanner, allowDefault = true) => {
    if (explicitPlanner) return explicitPlanner;
    const agent = exec?.agent;
    const current = agent?.model?.current?.();
    if (current?.model) return current;
    // Compatibility with legacy hosts lacking the live Agent.model API.
    if (agent?.modelSelection && (agent.modelSelection.model || agent.modelSelection.provider)) {
      return agent.modelSelection;
    }
    if (agent?.session?.modelSelection && (agent.session.modelSelection.model || agent.session.modelSelection.provider)) {
      return agent.session.modelSelection;
    }
    if (agent?.options && (agent.options.model || agent.options.provider)) {
      return agent.options;
    }
    if (!allowDefault) return null;
    try {
      const def = ctx.get?.('agentDefaultModel')?.currentSelection?.();
      if (def && (def.model || def.provider)) return def;
    } catch {
      /* optional */
    }
    return null;
  };
  const defs = [
    makeTool(
      'formation_plan_lock',
      'Stage 1 (规划主控): 校验并锁定 JSON DAG 计划及 allowedReportOutputs / allowedApplyTargets 白名单，写入 SHA256 指纹并立即激活硬权限守卫与高阶规划模型锁定（未传 workspaceRoot 时默认取当前会话工作区）。',
      {
        type: 'object',
        required: ['plan'],
        properties: {
          workspaceRoot: { type: 'string', description: '工作区根目录绝对路径；省略时自动使用当前会话工作区。' },
          userGoal: { type: 'string', description: '用户原始需求全文，透传给 Stage 3 独立审查核对最终目标对齐度。' },
          plan: {
            type: 'object',
            additionalProperties: true,
            description:
              '严格 v1 DAG 计划（{version:1, name, tier?, tierReason?, workloadEstimate?, limits?, tasks:[...]}）。`name` 必须使用清晰可读的中文任务名（如「航电调度策略仿真对比（1图1表）」），禁止填晦涩英文代号；`tier` 按任务量选用 compact/standard/heavy/intensive；禁止包含 provider/model 字段。',
          },
          allowedReportOutputs: {
            type: 'array',
            items: { type: 'string' },
            description: 'Stage 3 Review 通过后允许在 Stage 4 写入的报告相对路径白名单。',
          },
          allowedApplyTargets: {
            type: 'array',
            items: { type: 'string' },
            description: 'Stage 3 Review 通过后允许通过 formation_apply 合并回业务源码的相对路径白名单。',
          },
          specPath: { type: 'string', description: '可选：_work/spec_*.md 口径规格文件相对路径。' },
          plannerModel: { type: 'string', description: '可选：显式记录 Stage 1 规划模型（默认自动读取当前会话模型）。不用于授予监视权限。' },
          lockPlannerAgent: { type: 'boolean', description: '默认 true；是否禁止本次规划 agent 兼任监视，不影响会话和手动控制工具。' },
          supervisorMode: { type: 'string', enum: ['independent', 'planner'], description: '默认 independent；planner 需显式设置 lockPlannerAgent=false。' },
        },
      },
      (args, exec) => {
        const { plannerModel, ...rest } = args;
        return svc.planLock({
          ...rest,
          workspaceRoot: resolveWs(exec, args.workspaceRoot),
          sessionPlannerModel: captureSessionPlannerModel(exec, plannerModel),
          actualPlannerModel: captureSessionPlannerModel(exec, null, false),
          plannerAgentId: exec?.agent?.id || 'planner',
          sessionId: exec?.agent?.session?.id,
        });
      }
    ),
    makeTool(
      'formation_run',
      'Stage 2 (隔离执行): 在 .formation/runs/<runId>/tasks/ 隔离区并发执行已锁定的 DAG 计划，由模型生成产物，宿主校验并落盘。',
      {
        type: 'object',
        required: ['runId'],
        properties: {
          workspaceRoot: { type: 'string', description: '工作区根目录绝对路径；省略时自动使用当前会话工作区。' },
          runId: { type: 'string', description: 'formation_plan_lock 返回的 runId。' },
          enableSandbox: { type: 'boolean', description: '是否启用 code 节点沙箱自测循环（OpenAI 兼容及 dsh-native 渠道默认启用）。' },
          async: { type: 'boolean', default: false, description: '为 true 时后台异步启动并立即返回。' },
        },
      },
      (args, exec) =>
        svc.executeRun({
          ...args,
          workspaceRoot: resolveWs(exec, args.workspaceRoot),
          isResume: false,
          parent: exec?.agent,
          sessionId: exec?.agent?.session?.id,
        })
    ),
    makeTool(
      'formation_resume',
      '断点续跑暂停/失败/取消的编队；或在 REVIEW_BLOCKED 阶段自动/手动路由阻断项局部重跑（支持 autoRoute / autoReview 闭环，每 run 最多 3 次修复）。',
      {
        type: 'object',
        required: ['runId'],
        properties: {
          workspaceRoot: { type: 'string', description: '工作区根目录绝对路径；省略时自动使用当前会话工作区。' },
          runId: { type: 'string' },
          enableSandbox: { type: 'boolean', description: '是否启用 code 节点沙箱自测循环。' },
          async: { type: 'boolean', default: false },
          autoRoute: { type: 'boolean', default: false, description: '在 REVIEW_BLOCKED 阶段自动按审查阻断项路由受影响节点。' },
          autoReview: { type: 'boolean', default: false, description: '修复完成后自动触发 Stage 3 复审闭环（最多 maxAutoRounds 轮）。' },
          maxAutoRounds: { type: 'integer', enum: [1, 2, 3], default: 2, description: 'autoReview=true 时的最大自动修复复审轮次（1~3）。' },
          focus: { type: 'string', description: '可选：自动复审时的关注重点。' },
          images: { type: 'array', items: { type: 'string' }, description: '可选：自动复审附带的工作区图片相对路径。' },
          reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
          repairTasks: {
            type: 'array',
            description: '可选（仅 REVIEW_BLOCKED，最多 3 轮）：针对审查阻断项的定向修复节点列表。',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'feedback'],
              properties: {
                id: { type: 'string' },
                feedback: { type: 'string' },
              },
            },
          },
        },
      },
      (args, exec) =>
        svc.executeRun({
          ...args,
          workspaceRoot: resolveWs(exec, args.workspaceRoot),
          isResume: true,
          parent: exec?.agent,
          sessionId: exec?.agent?.session?.id,
        })
    ),
    makeTool(
      'formation_review',
      'Stage 3 (独立只读审查): 启动独立审查（默认 Codex CLI read-only 沙箱或已配置审查渠道）核验原始需求、计划与隔离区产物，写入 signed review_gate.json。只有 PASS 才能解锁 Stage 4。',
      {
        type: 'object',
        required: ['runId'],
        properties: {
          workspaceRoot: { type: 'string', description: '工作区根目录绝对路径；省略时自动使用当前会话工作区。' },
          runId: { type: 'string' },
          focus: { type: 'string', description: '可选：重点核验项或验收关注点。' },
          images: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：工作区内待审图的图片相对路径列表（如 _work/preview/.../*.png）。',
          },
          reasoningEffort: {
            type: 'string',
            enum: ['low', 'medium', 'high', 'xhigh', 'max'],
            default: 'high',
          },
          async: { type: 'boolean', default: false },
        },
      },
      (args, exec) =>
        svc.reviewRun({
          ...args,
          workspaceRoot: resolveWs(exec, args.workspaceRoot),
          parent: exec?.agent,
          sessionId: exec?.agent?.session?.id,
        })
    ),
    makeTool(
      'formation_apply',
      '从 .formation/runs/<runId>/tasks/ 复制产物。默认模式要求 REVIEW_PASSED 并将产物写入 allowedApplyTargets 白名单（dryRun 默认 true，写前自动备份）；设置 previewToWork=true 可在 EXECUTED/REVIEW_BLOCKED 阶段安全导出到 _work/preview/<runId>/。',
      {
        type: 'object',
        required: ['runId', 'mappings'],
        properties: {
          workspaceRoot: { type: 'string', description: '工作区根目录绝对路径；省略时自动使用当前会话工作区。' },
          runId: { type: 'string' },
          mappings: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['taskId', 'outputPath'],
              properties: {
                taskId: { type: 'string' },
                outputPath: { type: 'string' },
                targetPath: { type: 'string', description: '目标相对路径；previewToWork=true 时可省略。' },
              },
            },
          },
          dryRun: { type: 'boolean', default: true },
          confirmApply: { type: 'boolean', description: '用户明确同意实际写入后才可传 true。' },
          previewToWork: { type: 'boolean', default: false },
        },
      },
      (args, exec) => {
        if (args.dryRun === false && !args.previewToWork) {
          throw new Error('请从编队控制台预览后确认写回。');
        }
        return svc.applyOutputs({
          ...args,
          dryRun: args.dryRun !== false,
          workspaceRoot: resolveWs(exec, args.workspaceRoot),
        });
      }
    ),
    makeTool(
      'formation_status',
      '查询当前活跃或指定 runId 的编队阶段、预算用量、节点状态与审查闸门状态。',
      {
        type: 'object',
        properties: {
          workspaceRoot: { type: 'string', description: '工作区根目录绝对路径；省略时自动使用当前会话工作区。' },
          runId: { type: 'string' },
        },
      },
      (args, exec) =>
        svc.getStatus({
          ...args,
          workspaceRoot: resolveWs(exec, args.workspaceRoot),
        })
    ),
    makeTool(
      'formation_cancel',
      '协作取消正在执行或审查中的编队任务。',
      {
        type: 'object',
        required: ['runId'],
        properties: {
          workspaceRoot: { type: 'string' },
          runId: { type: 'string' },
        },
      },
      (args, exec) =>
        svc.cancelRun({
          ...args,
          workspaceRoot: resolveWs(exec, args.workspaceRoot),
        })
    ),
    makeTool(
      'formation_close',
      '结束本次编队并归档 .formation/active_run.json，释放硬权限写锁同时保留完整审计日志。',
      {
        type: 'object',
        required: ['runId'],
        properties: {
          workspaceRoot: { type: 'string' },
          runId: { type: 'string' },
          reason: { type: 'string' },
        },
      },
      (args, exec) =>
        svc.closeRun({
          ...args,
          workspaceRoot: resolveWs(exec, args.workspaceRoot),
        })
    ),
    makeTool(
      'formation_settings',
      '查看当前 Formation Console 的渠道、角色模型分配以及控制台入口指引（API 密钥已脱敏，不会进入模型上下文）。',
      {
        type: 'object',
        properties: {},
      },
      async () => {
        const view = await svc.getSettingsView();
        for (const channel of Object.values(view.channels)) delete channel.apiKeyPreview;
        return {
          ...view,
          consoleHint: '在当前会话的「编队控制台」标签查看运行看板，在「渠道与模型」管理渠道与角色模型。',
        };
      }
    ),
  ];

  const agentId = (exec) => exec?.agent?.session?.id || exec?.agent?.id;
  const string = { type: 'string' };
  defs.push(
    makeTool('formation_supervise', '仅本次被显式绑定的规划 agent 可监视或调整 Stage 2 调度，不可修改已锁计划。',
      { type: 'object', required: ['runId'], properties: {
        workspaceRoot: string, runId: string,
        action: { type: 'string', enum: ['inspect', 'pause', 'resume', 'extend', 'unblock'] },
        taskId: string, reason: string, instruction: string,
      } },
      (args, exec) => svc.plannerSupervise({ ...args, workspaceRoot: resolveWs(exec, args.workspaceRoot),
        agent: exec?.agent, modelSelection: captureSessionPlannerModel(exec, null, false) })),
    makeTool('formation_stage_file', '读写本任务锁定的暂存文件。content 省略时读取。',
      { type: 'object', required: ['file'], properties: { file: string, content: string } },
      (args, exec) => svc.stageFile({ ...args, agentId: agentId(exec) })),
    makeTool('formation_run_test', '在隔离区运行锁定计划里的测试编号。',
      { type: 'object', required: ['testId'], properties: { testId: string } },
      (args, exec) => svc.runPlannedTest({ ...args, agentId: agentId(exec), signal: exec?.signal })),
    makeTool('formation_message', '向本次编队中的指定任务发送消息。',
      { type: 'object', required: ['target', 'message'], properties: { target: string, message: string } },
      (args, exec) => svc.messageTask({ ...args, agent: exec?.agent, agentId: agentId(exec), signal: exec?.signal })),
    makeTool('blackboard_read', '读取本任务相关的共享黑板。',
      { type: 'object', properties: { after: { type: 'integer', minimum: 0 } } },
      (args, exec) => svc.childBoardRead({ ...args, agentId: agentId(exec) })),
    makeTool('blackboard_post', '把交接和关键决定记入共享黑板。',
      { type: 'object', required: ['text'], properties: { text: string, kind: string } },
      (args, exec) => svc.childBlackboard({ ...args, agentId: agentId(exec) })),
  );

  const disposers = defs.map((def) => ctx.tools.register(def));
  return () => {
    for (const off of disposers) off();
  };
}

function extractTextFromSubagentResult(res) {
  const blocks = Array.isArray(res?.output) ? res.output : [];
  const text = blocks
    .map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
  if (text) return text;
  if (res?.diagnostic) return String(res.diagnostic);
  return '';
}

async function readAgentPrompt(packageRoot, filename) {
  try {
    const raw = await fs.readFile(path.join(packageRoot, 'agents', filename), 'utf8');
    // Strip YAML frontmatter for clean system-role instructions inside child prompt
    const m = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/);
    return (m ? m[1] : raw).trim();
  } catch {
    return '';
  }
}

async function readActiveRunManifest(wsRoot, explicitRunId = null) {
  if (!wsRoot) return null;
  try {
    let runId = typeof explicitRunId === 'string' && explicitRunId.trim() ? explicitRunId.trim() : '';
    if (!runId) {
      const activeRaw = await fs.readFile(path.join(wsRoot, '.formation', 'active_run.json'), 'utf8');
      const active = JSON.parse(activeRaw);
      if (active?.stage === 'CLOSED') return null;
      runId = typeof active?.runId === 'string' ? active.runId.trim() : '';
    }
    if (!runId) return null;
    const runDir = path.join(wsRoot, '.formation', 'runs', runId);
    const manifestRaw = await fs.readFile(path.join(runDir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw);
    if (!manifest || manifest.stage === 'CLOSED') return null;
    return { runId, runDir, manifest };
  } catch {
    return null;
  }
}

export function registerLockedSubagentTools(
  ctx,
  { svc, packageRoot, childRoles, childRunContexts = null, getWorkingDir = null, cordisConfig = null, dshLlm = null }
) {
  if (!ctx?.subagents || typeof ctx.subagents.startActivation !== 'function') {
    return () => {};
  }

  let mountedDisposer = null;
  let seqCounter = 0;

  async function spawnLockedChild({
    exec,
    roleKey,
    agentFile,
    label,
    promptBody,
    cwd,
    provider,
    model,
    runId = null,
    stage = null,
  }) {
    if (!exec?.agent) {
      throw new Error(`${label} 需要从活动 Agent 会话内调用。`);
    }
    const subagents = ctx.subagents;
    if (!subagents.getProvider('spawn')) {
      throw new Error('当前 DSH 配置未挂载 "spawn" 子代理后端，无法启动隔离角色子代理。');
    }

    const wsRoot =
      (typeof cwd === 'string' && cwd.trim() ? cwd.trim() : '') ||
      (typeof getWorkingDir === 'function' ? getWorkingDir(exec.agent) : '') ||
      exec.agent?.session?.header?.cwd ||
      '';

    const routerRoleKey = normalizeRouterRoleKey(roleKey);
    const activeSettings =
      typeof svc?.loadEffectiveSettings === 'function' ? await svc.loadEffectiveSettings().catch(() => null) : null;
    const dshCatalog =
      dshLlm && typeof dshLlm.listCatalog === 'function' ? await dshLlm.listCatalog().catch(() => null) : null;

    const hasExplicitProv = typeof provider === 'string' && provider.trim() !== '';
    const hasExplicitModel = typeof model === 'string' && model.trim() !== '';
    let runOverrides = null;
    if (hasExplicitProv || hasExplicitModel) {
      runOverrides = {
        [routerRoleKey]: {
          ...(hasExplicitProv ? { provider: provider.trim() } : {}),
          ...(hasExplicitModel ? { model: model.trim() } : {}),
        },
      };
    }

    let resolved = resolveRoleModel(activeSettings, routerRoleKey, runOverrides, { cordisConfig, dshCatalog });
    // If legacy settings resolved to 'antigravity-native', normalize to DSH provider/model for spawn agentOptions
    if (resolved.channel === 'antigravity-native') {
      const norm = normalizeModelIdentity(resolved.model);
      resolved = {
        ...resolved,
        provider: norm.provider || 'antigravity',
        model: norm.model || resolved.model,
      };
    }

    // If caller supplied explicit provider AND bare/explicit model without channel matching a non-DSH channel,
    // honor the explicit provider/model for both agentOptions and planner lock checks.
    const finalProvider = hasExplicitProv && !resolved.provider ? provider.trim() : resolved.provider;
    const finalModel = hasExplicitModel && !resolved.model ? model.trim() : resolved.model;
    if (!finalProvider || !finalModel) {
      const cfgErr = new Error(
        `无法解析子代理 "${roleKey}" 的显式模型配置（provider=${finalProvider}, model=${finalModel}）；拒绝静默继承父会话模型。`
      );
      cfgErr.code = 'ECONFIG';
      throw cfgErr;
    }

    const childId = randomUUID();
    seqCounter += 1;
    const childName = `${roleKey}-${seqCounter}`;

    const runState = await readActiveRunManifest(wsRoot, runId);
    const effectiveStage =
      stage !== null && stage !== undefined
        ? stage
        : roleKey === 'gemini-reporter'
          ? 4
          : roleKey === 'supervisor'
            ? 'supervisor'
            : (runState?.manifest?.planLocked || runState?.manifest?.modelProtection)
              ? 2
              : 1;

    if (runState?.manifest?.planLocked || runState?.manifest?.modelProtection) {
      try {
        assertModelAllowedForStage({
          stage: effectiveStage,
          role: roleKey,
          resolvedModel: { channel: resolved.channel, provider: finalProvider, model: finalModel },
          manifest: runState.manifest,
        });
      } catch (lockErr) {
        if (lockErr?.code === 'EPLANNERLOCKED') {
          await appendModelAudit(runState.runDir, {
            runId: runState.runId,
            stage: effectiveStage,
            role: roleKey,
            agentId: childName,
            channel: resolved.channel,
            provider: finalProvider,
            model: finalModel,
            status: 'blocked',
            errorCode: 'EPLANNERLOCKED',
          }).catch(() => undefined);
        }
        throw lockErr;
      }
    }

    const roleInstructions = await readAgentPrompt(packageRoot, agentFile);
    const fullPrompt = roleInstructions
      ? `[角色规范（运行时工具权已硬锁）]\n${roleInstructions}\n\n[本次任务]\n${promptBody}`
      : promptBody;

    childRoles.set(childId, roleKey);
    if (childRunContexts && runState) {
      childRunContexts.set(childId, {
        runId: runState.runId,
        wsRoot,
        runDir: runState.runDir,
        stage: effectiveStage,
        role: roleKey,
        agentId: childName,
      });
    }

    const agentOptions = {
      provider: finalProvider,
      model: finalModel,
      ...(resolved.reasoningEffort ? { reasoningEffort: resolved.reasoningEffort } : {}),
    };

    if (runState) {
      await appendModelAudit(runState.runDir, {
        runId: runState.runId,
        stage: effectiveStage,
        role: roleKey,
        agentId: childName,
        channel: resolved.channel,
        provider: finalProvider,
        model: finalModel,
        status: 'started',
      }).catch(() => undefined);
    }

    let activation;
    let finalStatus = 'failed';
    try {
      activation = await subagents.startActivation({
        provider: 'spawn',
        childId,
        label,
        name: childName,
        ...(cwd ? { cwd } : {}),
        prompt: [{ type: 'text', text: fullPrompt }],
        parent: exec.agent,
        agentOptions,
        signal: exec.signal,
        delivery: 'caller',
      });
      const res = await activation.result;
      finalStatus = res?.stopReason === 'error' ? 'failed' : 'completed';
      return {
        ok: res?.stopReason !== 'error',
        childId: activation.childId,
        name: activation.name,
        stopReason: res?.stopReason || 'completed',
        summary: extractTextFromSubagentResult(res),
        ...(res?.diagnostic ? { diagnostic: res.diagnostic } : {}),
      };
    } finally {
      childRoles.delete(childId);
      childRunContexts?.delete(childId);
      if (runState) {
        await appendModelAudit(runState.runDir, {
          runId: runState.runId,
          stage: effectiveStage,
          role: roleKey,
          agentId: childName,
          channel: resolved.channel,
          provider: finalProvider,
          model: finalModel,
          status: finalStatus,
        }).catch(() => undefined);
      }
      if (activation && typeof activation.dispose === 'function') {
        await activation.dispose().catch(() => undefined);
      }
    }
  }

  function mountTools() {
    if (mountedDisposer) return;
    const d1 = ctx.tools.register(
      makeTool(
        'formation_scout',
        'Stage 1 低成本摸底侦察子代理（工具权硬锁：仅可写 _work/ 目录下的摘要，严禁改写业务源文件或 .formation/）。负责批量拆 docx/抽批注、扫代码库、读实验日志并落盘 <=200 行的薄摘要到 _work/scout_brief_<tag>.md。',
        {
          type: 'object',
          required: ['task'],
          properties: {
            task: { type: 'string', description: '摸底目标、待查文件/批注/输出及需澄清问题。' },
            briefPath: { type: 'string', description: '推荐落盘路径，如 _work/scout_brief_main.md。' },
            cwd: { type: 'string', description: '可选工作区路径；默认继承当前会话工作区。' },
            provider: { type: 'string', description: '可选指定低成本模型 provider（默认继承或按 DSH 配置）。' },
            model: { type: 'string', description: '可选指定低成本模型 id。' },
          },
        },
        (args, exec) => {
          const brief = args.briefPath ? String(args.briefPath).trim() : '_work/scout_brief.md';
          const promptBody = `摘要落盘路径：${brief}\n\n${args.task}`;
          return spawnLockedChild({
            exec,
            roleKey: 'scout',
            agentFile: 'scout.md',
            label: 'Scout 摸底侦察',
            promptBody,
            cwd: args.cwd,
            provider: args.provider,
            model: args.model,
          });
        }
      )
    );

    const d2 = ctx.tools.register(
      makeTool(
        'formation_local_verifier',
        '纯只读核验子代理（工具权硬锁：仅允许 read/glob/grep 等只读工具，物理上无法写盘或执行命令）。用于核对口径一致性、逐句排查中文写作红线与事实缺口。',
        {
          type: 'object',
          required: ['task'],
          properties: {
            task: { type: 'string', description: '核验任务说明与核对口径。' },
            files: {
              type: 'array',
              items: { type: 'string' },
              description: '待核验的文件路径列表。',
            },
            cwd: { type: 'string' },
            provider: { type: 'string' },
            model: { type: 'string' },
          },
        },
        (args, exec) => {
          const filesNote =
            Array.isArray(args.files) && args.files.length > 0
              ? `待核验文件：\n${args.files.map((f) => `- ${f}`).join('\n')}\n\n`
              : '';
          return spawnLockedChild({
            exec,
            roleKey: 'local-verifier',
            agentFile: 'local-verifier.md',
            label: 'Local Verifier 只读核验',
            promptBody: `${filesNote}${args.task}`,
            cwd: args.cwd,
            provider: args.provider,
            model: args.model,
          });
        }
      )
    );

    const d3 = ctx.tools.register(
      makeTool(
        'formation_reporter',
        'Stage 4 正式报告撰写子代理（工具权硬锁：无 Shell/命令行工具，且仅在 REVIEW_PASSED 后允许写入 allowedReportOutputs 白名单与 _work/）。',
        {
          type: 'object',
          required: ['runId', 'task'],
          properties: {
            runId: { type: 'string', description: '已通过 Stage 3 审查的 runId。' },
            task: { type: 'string', description: '报告撰写目标与引用要求。' },
            workspaceRoot: { type: 'string' },
            provider: { type: 'string' },
            model: { type: 'string' },
          },
        },
        async (args, exec) => {
          const wsRoot = resolveSessionCwdFromExec(ctx, exec, args.workspaceRoot, getWorkingDir);
          const status = await svc.getStatus({ workspaceRoot: wsRoot, runId: args.runId });
          if (!status?.reviewGateUnlocked) {
            throw new Error(
              `formation_reporter 拒绝启动：runId=${args.runId} 当前阶段为 ${status?.stage || 'UNKNOWN'}，必须先通过 Stage 3 独立审查（REVIEW_PASSED）。`
            );
          }
          const artifacts = (status.nodes || [])
            .flatMap((n) => (n.outputs || []).map((o) => `.formation/runs/${args.runId}/tasks/${n.id}/${o}`))
            .join('\n- ');
          const promptBody = [
            `工作区：${wsRoot}`,
            `runId：${args.runId}`,
            `allowedReportOutputs 白名单：${JSON.stringify(status.allowedReportOutputs || [])}`,
            `隔离区已审产物：\n${artifacts ? `- ${artifacts}` : '（无）'}`,
            '',
            args.task,
          ].join('\n');
          return spawnLockedChild({
            exec,
            roleKey: 'gemini-reporter',
            agentFile: 'gemini-reporter.md',
            label: 'Stage 4 报告撰写',
            promptBody,
            cwd: wsRoot,
            provider: args.provider,
            model: args.model,
            runId: args.runId,
            stage: 4,
          });
        }
      )
    );

    mountedDisposer = () => {
      d1();
      d2();
      d3();
      mountedDisposer = null;
    };
  }

  function unmountTools() {
    if (mountedDisposer) mountedDisposer();
  }

  const offAdded = ctx.on('subagent/provider-added', (p) => {
    if (p?.name === 'spawn') mountTools();
  });
  const offRemoved = ctx.on('subagent/provider-removed', (name) => {
    if (name === 'spawn') unmountTools();
  });

  if (ctx.subagents.getProvider('spawn')) {
    mountTools();
  }

  return () => {
    offAdded();
    offRemoved();
    unmountTools();
  };
}
