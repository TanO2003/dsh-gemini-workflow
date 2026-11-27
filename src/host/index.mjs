// Host entry for Formation Console.

import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFormationService } from '../../mcp/server.mjs';
import {
  appendModelAudit,
  assertModelAllowedForStage,
  stageExecutionContext,
} from '../core/model-router.mjs';
import { createDshLlmBridge } from './dsh-llm-bridge.mjs';
import { registerFormationHttpRoutes } from './http-routes.mjs';
import { createFormationToolGuard, verifyActiveState } from './formation-guard.mjs';
import { registerGlobalRules } from './rules.mjs';
import { registerBundledSkills } from './skills.mjs';
import { registerFormationTools, registerLockedSubagentTools } from './tools.mjs';
import { installTurnGuard } from './turn-guard.mjs';
import { createNativeAgents } from './native-agents.mjs';
import { createRunLedger } from '../core/run-ledger.mjs';

function loadSchemasterySync() {
  for (const base of [import.meta.url, path.join(process.cwd(), 'package.json')]) {
    try {
      const req = createRequire(base);
      const mod = req('@deepseek-ai/schemastery');
      const zObj = mod?.default || mod;
      if (typeof zObj?.object === 'function') return zObj;
    } catch {
      /* fallback below */
    }
  }
  return null;
}

let z = loadSchemasterySync();

if (!z || typeof z.object !== 'function') {
  const mkField = (defaultVal) => {
    const build = (val) => {
      const fn = (input) => (input === undefined ? val : input);
      fn.min = () => build(val);
      fn.max = () => build(val);
      fn.default = (next) => build(next);
      fn.description = () => build(val);
      return fn;
    };
    return build(defaultVal);
  };
  z = {
    object: (shape) => {
      function makeObjValidator(defaultOverride) {
        function ConfigFallback(input) {
          const base = input === undefined ? defaultOverride : input;
          const out = { ...(base && typeof base === 'object' ? base : {}) };
          for (const [k, field] of Object.entries(shape || {})) {
            if (out[k] === undefined) out[k] = field(undefined);
          }
          return out;
        }
        ConfigFallback.default = (next) => makeObjValidator(next);
        ConfigFallback.description = () => ConfigFallback;
        return ConfigFallback;
      }
      return makeObjValidator({});
    },
    boolean: () => mkField(false),
    natural: () => mkField(0),
    string: () => mkField(''),
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

function readPackageVersion() {
  try {
    const raw = readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8');
    return JSON.parse(raw).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

export const name = 'dsh-gemini-workflow';

export const inject = ['webServer', 'connection', 'sessions', 'sessionQuery', 'workingDirectory', 'llm', 'tools'];

export const Config = z.object({
  dataDir: z.string().default('').description('Formation settings directory.'),
  registerSkills: z.boolean().default(true),
  injectGlobalRules: z.boolean().default(false),
  enableSandbox: z.boolean().default(true).description('Enable Stage 2 multi-round sandbox execution.'),
  nativeSessions: z.boolean().default(true).description('Use the native DSH child session runtime.'),
  claudeTurnGuard: z.boolean().default(false),
  claudeMaxSteps: z.natural().min(2).max(30).default(5),
  claudeUnlimitedCap: z.natural().min(5).max(50).default(15),
  models: z
    .object({
      plan: z.string().default(''),
      code: z.string().default(''),
      write: z.string().default(''),
      research: z.string().default(''),
      figure: z.string().default(''),
      review: z.string().default(''),
      report: z.string().default(''),
      supervisor: z.string().default(''),
    })
    .default({})
    .description('Optional per-role model overrides (provider/model or alias).'),
});

export function apply(ctx, config = {}) {
  const dataDir = typeof config.dataDir === 'string' ? config.dataDir.trim() : '';
  const dshLlm = createDshLlmBridge(() => ctx.llm, {
    getAttachments: () => ctx.get?.('attachments'),
  });
  const childRoles = new Map();
  const childRunContexts = new Map();
  let nativeAdapter;
  const nativeAgents = {
    run: (args) => {
      if (!nativeAdapter) throw Object.assign(new Error('The DSH native subagent service is unavailable'), { code: 'ENATIVEHOST' });
      return nativeAdapter.run(args);
    },
    send: (args) => nativeAdapter.send(args),
  };
  const svc = createFormationService({
    env: dataDir ? { ...process.env, DSH_GEMINI_WORKFLOW_DATA: dataDir } : process.env,
    dshLlm,
    nativeAgents: config.nativeSessions !== false && (ctx.get?.('agents') || ctx.agents) ? nativeAgents : null,
    enableSandbox: config.enableSandbox !== false,
    embedded: true,
    cordisConfig: config,
  });
  const getWorkingDir = (agent) => agent?.session ? ctx.workingDirectory.get(agent.session) : '';
  if (config.nativeSessions !== false) ctx.inject(['subagents', 'agents'], (scope) => {
    scope.effect(() => {
      const adapter = createNativeAgents(scope, {
        childRoles,
        onEvent: async (event) => {
          const info = event.runInfo;
          if (!info?.runDir) return;
          if (event.type === 'child/start') childRunContexts.set(event.childId, {
            ...info, role: event.role, agentId: event.childId,
          });
          if (event.type === 'tool/end') await createRunLedger(info.runDir).append({
            type: 'agent-progress', taskId: event.taskId, childId: event.childId, role: event.role,
            message: `Finished ${event.toolName || event.name || 'tool'}`,
          });
          if (event.type === 'child/end' || event.type === 'child/error') childRunContexts.delete(event.childId);
        },
      });
      nativeAdapter = adapter;
      return () => {
        if (nativeAdapter === adapter) nativeAdapter = undefined;
        void adapter.dispose().catch(() => undefined);
      };
    }, 'formation: native agent lifecycle');
  });
  const turnGuard = config.claudeTurnGuard === true ? installTurnGuard(ctx, { ...config, childRunContexts }) : null;
  if (turnGuard) ctx.effect(() => turnGuard.dispose, 'formation: turn guard');

  // Enforce Planner Lock across all DSH llm/stream invocations occurring inside Stage 2/3/4/Supervisor or locked subagents.
  ctx.effect(
    () =>
      ctx.on('llm/stream', async function* (options, next) {
        const metaCtx = options?.formation || options?.metadata?.formation || null;
        const storeCtx = stageExecutionContext.getStore() || null;
        const childCtx =
          (options?.agentId ? childRunContexts.get(options.agentId) : null) ||
          (options?.sessionId ? childRunContexts.get(options.sessionId) : null) ||
          null;
        const stageCtx = metaCtx || storeCtx || childCtx;

        if (!stageCtx || stageCtx.stage === 1 || stageCtx.stage === '1' || stageCtx.stage === 'STAGE_1') {
          return yield* await next();
        }

        let manifest = null;
        let runDir = stageCtx.runDir || '';
        if (runDir) {
          try {
            const raw = await fs.readFile(path.join(runDir, 'manifest.json'), 'utf8');
            manifest = JSON.parse(raw);
          } catch {
            manifest = null;
          }
        } else if (stageCtx.wsRoot) {
          const verified = verifyActiveState(stageCtx.wsRoot);
          if (verified.ok) {
            manifest = verified.ctx.manifest;
            runDir = verified.ctx.runDir;
          }
        }

        if (manifest?.planLocked || manifest?.modelProtection) {
          try {
            assertModelAllowedForStage({
              stage: stageCtx.stage,
              role: stageCtx.role || 'llm-stream',
              resolvedModel: { provider: options?.provider, model: options?.model },
              manifest,
            });
          } catch (lockErr) {
            if (lockErr?.code === 'EPLANNERLOCKED' && runDir) {
              await appendModelAudit(runDir, {
                runId: manifest.runId || stageCtx.runId,
                stage: stageCtx.stage,
                role: stageCtx.role || 'llm-stream',
                agentId: options?.agentId || stageCtx.agentId || 'llm-stream',
                channel: 'dsh-native',
                provider: String(options?.provider || ''),
                model: String(options?.model || ''),
                status: 'blocked',
                errorCode: 'EPLANNERLOCKED',
              }).catch(() => undefined);
            }
            throw lockErr;
          }
        }
        yield* await next();
      }),
    'formation: planner-lock llm/stream guard'
  );

  ctx.effect(() => ctx.tools.guard(createFormationToolGuard({
    childRoles, getWorkingDir, getTurnToolBlockReason: turnGuard?.getTurnToolBlockReason,
  })), 'formation: tool guard');
  ctx.effect(() => registerFormationTools(ctx, svc, { getWorkingDir }), 'formation: tools');
  // Root-session planner-lock pre-step reject removed in 2.0.2.
  // It fired whenever the root session kept using its own just-locked planner model,
  // ending the turn as `blocked` right after formation_plan_lock — which also made
  // formation_run / formation_review / formation_reporter / formation_apply unreachable
  // in the same session. Planner lock for execution agents is still enforced by the
  // llm/stream guard above and by native-agents' per-child provider/model binding checks;
  // "lock then stop" remains the skill's instruction, not a hard rejection.

  ctx.inject(['subagents', 'tools'], (scope) => {
    scope.effect(() => registerLockedSubagentTools(scope, {
      svc, packageRoot: PACKAGE_ROOT, childRoles, childRunContexts, getWorkingDir, cordisConfig: config, dshLlm,
    }), 'formation: subagent tools');
  });
  if (config.registerSkills !== false) ctx.inject(['skills'], (scope) => {
    scope.effect(() => registerBundledSkills(scope, { packageRoot: PACKAGE_ROOT }), 'formation: skills');
  });
  if (config.injectGlobalRules === true) ctx.inject(['systemPrompt'], (scope) => {
    scope.effect(() => registerGlobalRules(scope, { packageRoot: PACKAGE_ROOT }), 'formation: rules');
  });

  async function resolveSessionCwd(id) {
    const session = ctx.sessions.get(id);
    let cwd;
    if (session) {
      cwd = ctx.workingDirectory.get(session);
    } else if (ctx.sessionQuery) {
      const observation = await ctx.sessionQuery.observeSession(id).catch(() => undefined);
      if (observation) {
        try {
          cwd = observation.projections.values.workingDirectory ?? observation.header.cwd;
        } finally {
          await observation[Symbol.asyncDispose]();
        }
      }
    }
    return typeof cwd === 'string' && path.isAbsolute(cwd) ? { sessionId: id, cwd } : null;
  }
  ctx.effect(() => registerFormationHttpRoutes(ctx, { svc, pluginVersion: readPackageVersion(), resolveSessionCwd }),
    'dsh-gemini-workflow: http-routes');
}
