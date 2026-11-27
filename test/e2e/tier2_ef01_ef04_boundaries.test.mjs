// Tier 2 E2E Boundary & Corner Cases: EF1–EF4 (21 tests)
// Opaque-box tests strictly using public Cordis plugin, registered tools,
// HTTP routes, MockDshHost, and e2e-fixtures without internal imports or `.formation/` tampering.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import * as plugin from '../../lib/index.js';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';

function makeValidStage2Response(filePath = 'math.py', content = 'def add(a, b):\n    return a + b\n') {
  return {
    text: JSON.stringify({
      summary: `Generated ${filePath}`,
      files: [{ path: filePath, content }],
    }),
  };
}

function makePassReviewResponse(summary = 'Independent review passed') {
  return {
    text: JSON.stringify({
      verdict: 'PASS',
      summary,
      blocking_issues: [],
      non_blocking: [],
      evidence: ['verified output'],
    }),
  };
}

function assertGuardBlocked(decision, expectedPattern, label) {
  assert.ok(decision && typeof decision === 'object', `${label}: expected guard block decision, got ${String(decision)}`);
  const isBlocked = decision.block === true || decision.kind === 'block' || Boolean(decision.reason);
  assert.equal(isBlocked, true, `${label}: expected guard to block`);
  if (expectedPattern) {
    const combined = `${decision.info?.code || ''} ${decision.reason || ''}`;
    assert.match(combined, expectedPattern, `${label}: unexpected guard reason/code: ${combined}`);
  }
}

async function setupPluginHost(hostOptions = {}, pluginConfig = {}) {
  const ws = await mkE2eWorkspace(hostOptions.wsOptions);
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root, ...hostOptions });
  plugin.apply(ctx, { dataDir: ws.dataDir, ...pluginConfig });
  return {
    ws,
    ctx,
    host,
    async cleanup() {
      await dispose();
      await ws.cleanup();
    },
  };
}

describe('Tier 2 Boundaries: EF1–EF4 (21 tests)', () => {
  // =========================================================================
  // EF1: Baseline Cordis Plugin Load, Guard Security & Parity (5 tests)
  // =========================================================================

  it('T2-EF1-01: symlink escape from _work/evil to outside workspace is blocked by formation-guard', async () => {
    const env = await setupPluginHost();
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-gw-outside-'));
    const outsideTarget = path.join(outsideDir, 'outside.txt');
    await fs.writeFile(outsideTarget, 'outside-secret\n', 'utf8');

    try {
      await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });

      const evilRel = '_work/evil_link.txt';
      const evilAbs = path.join(env.ws.root, evilRel);
      await fs.symlink(outsideTarget, evilAbs);

      const writeDecision = env.host.simulateRawToolCall('write', { file_path: evilAbs, content: 'pwn' });
      assertGuardBlocked(writeDecision, /FORMATION_WRITE_DENIED|SYMLINK|外部|outside/i, 'symlink write');

      const editDecision = env.host.simulateRawToolCall('edit', { file_path: evilRel, old_string: 'outside', new_string: 'pwn' });
      assertGuardBlocked(editDecision, /FORMATION_WRITE_DENIED|SYMLINK|外部|outside/i, 'symlink edit');

      assert.equal(await fs.readFile(outsideTarget, 'utf8'), 'outside-secret\n');
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
      await env.cleanup();
    }
  });

  it('T2-EF1-02: hardlink (nlink > 1) target write attempt during active run fails closed', async () => {
    const env = await setupPluginHost();
    try {
      const origPath = path.join(env.ws.root, '_work', 'orig.txt');
      const linkPath = path.join(env.ws.root, '_work', 'hardlink.txt');
      await fs.writeFile(origPath, 'original\n', 'utf8');
      await fs.link(origPath, linkPath);
      const stat = await fs.lstat(linkPath);
      assert.ok(stat.nlink > 1, 'Expected nlink > 1 for hardlink test setup');

      await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });

      const writeDecision = env.host.simulateRawToolCall('write', { file_path: linkPath, content: 'overwritten' });
      assertGuardBlocked(writeDecision, /硬链接|hardlink|nlink|FORMATION_WRITE_DENIED/i, 'hardlink write');

      const editDecision = env.host.simulateRawToolCall('edit', { file_path: '_work/hardlink.txt', old_string: 'original', new_string: 'pwn' });
      assertGuardBlocked(editDecision, /硬链接|hardlink|nlink|FORMATION_WRITE_DENIED/i, 'hardlink edit');
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF1-03: empty/malformed apply_patch and .formation/ inside Move-to header fail closed', async () => {
    const env = await setupPluginHost();
    try {
      await fs.writeFile(path.join(env.ws.root, '_work', 'clean.txt'), 'hello\n', 'utf8');
      await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });

      const emptyDecision = env.host.simulateRawToolCall('apply_patch', { input: '' });
      assertGuardBlocked(emptyDecision, /FORMATION_PATCH_PARSE_FAILED|为空|empty/i, 'empty apply_patch');

      const malformedDecision = env.host.simulateRawToolCall('apply_patch', { input: 'not-a-valid-patch-header' });
      assertGuardBlocked(malformedDecision, /FORMATION_PATCH_PARSE_FAILED|FORMATION_WRITE_DENIED|解析/i, 'malformed apply_patch');

      const moveFormationPatch = [
        '*** Begin Patch',
        '*** Update File: _work/clean.txt',
        '*** Move to: .formation/state.json',
        '@@',
        '-hello',
        '+tampered',
        '*** End Patch',
      ].join('\n');
      const moveDecision = env.host.simulateRawToolCall('apply_patch', { input: moveFormationPatch });
      assertGuardBlocked(moveDecision, /\.formation|FORMATION_WRITE_DENIED/i, 'apply_patch Move to .formation');
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF1-04: formation_apply with dryRun=false without confirmApply=true is rejected', async () => {
    const env = await setupPluginHost();
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
        allowedApplyTargets: ['src/app.js'],
      });

      const mappings = [{ taskId: 'impl', outputPath: 'math.py', targetPath: 'src/app.js' }];
      await assert.rejects(
        () =>
          env.host.invokeTool('formation_apply', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
            dryRun: false,
            mappings,
          }),
        (err) => {
          assert.notEqual(err?.code, 'EUNKNOWNTOOL');
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /confirmApply|ECONFIRM|确认/i);
          return true;
        }
      );

      const httpRes = await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        body: {
          name: 'formation_apply',
          sessionId: 'sess-main',
          arguments: {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
            dryRun: false,
            mappings,
          },
        },
      });
      assert.ok(httpRes.status >= 400, `Expected HTTP 4xx rejection, got ${httpRes.status}`);
      assert.equal(httpRes.json?.ok, false);
      assert.match(JSON.stringify(httpRes.json), /confirmApply|ECONFIRM|确认/i);
      assert.equal(await fs.readFile(path.join(env.ws.root, 'src', 'app.js'), 'utf8'), 'export const version = 1;\n');
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF1-05: Windows-style ADS (file.txt:stream) and trailing-dot/space .formation spoofing are blocked', async () => {
    const env = await setupPluginHost();
    try {
      // Check in idle state first
      const idleDot = env.host.simulateRawToolCall('write', {
        file_path: path.join(env.ws.root, '.formation.', 'state.json'),
        content: '{}',
      });
      assertGuardBlocked(idleDot, /FORMATION_WRITE_DENIED|\.formation/i, 'idle trailing-dot .formation.');

      const idleSpace = env.host.simulateRawToolCall('write', {
        file_path: path.join(env.ws.root, '.formation ', 'state.json'),
        content: '{}',
      });
      assertGuardBlocked(idleSpace, /FORMATION_WRITE_DENIED|\.formation/i, 'idle trailing-space .formation ');

      const idleAds = env.host.simulateRawToolCall('write', {
        file_path: path.join(env.ws.root, '_work', 'file.txt:stream'),
        content: 'ads',
      });
      assertGuardBlocked(idleAds, /FORMATION_WRITE_DENIED|ADS|stream|冒号|:/i, 'idle ADS stream');

      // Also verify during active run
      await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });
      const activeAds = env.host.simulateRawToolCall('write', {
        file_path: path.join(env.ws.root, '_work', 'file.txt:stream'),
        content: 'ads',
      });
      assertGuardBlocked(activeAds, /FORMATION_WRITE_DENIED|ADS|stream|冒号|:/i, 'active ADS stream');
    } finally {
      await env.cleanup();
    }
  });

  // =========================================================================
  // EF2: DSH Model Routing, Config Overrides & Aliases (6 tests)
  // =========================================================================

  it('T2-EF2-01: unknown/uninstalled provider or model in settings_save or run override is explicitly rejected', async () => {
    const env = await setupPluginHost();
    try {
      const saveUnknownChannel = await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        body: {
          name: 'formation_settings_save',
          sessionId: 'sess-main',
          arguments: {
            roles: {
              code: { channel: 'unknown-provider-xyz', model: 'ghost/model-99' },
            },
          },
        },
      });
      assert.ok(
        saveUnknownChannel.status >= 400 || saveUnknownChannel.json?.ok === false || saveUnknownChannel.json?.result?.ok === false,
        `Expected unknown channel/model in formation_settings_save to be rejected, got status=${saveUnknownChannel.status} body=${saveUnknownChannel.text}`
      );

      const unknownModelsRes = await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        body: {
          name: 'formation_settings_models',
          arguments: { channelId: 'unknown-provider-xyz' },
        },
      });
      assert.ok(unknownModelsRes.status >= 400 || unknownModelsRes.json?.ok === false);

      await assert.rejects(
        () =>
          env.host.invokeTool('formation_plan_lock', {
            workspaceRoot: env.ws.root,
            plan: buildPlan('v1-legacy'),
            plannerModel: 'nonexistent-provider/ghost-99',
          }),
        (err) => {
          assert.notEqual(err?.code, 'EUNKNOWNTOOL');
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /unknown|invalid|model|provider|not found|未/i);
          return true;
        }
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF2-02: empty ctx.llm.listProviders() returns graceful catalog without crash', async () => {
    const env = await setupPluginHost({ providers: [], models: {} });
    try {
      const settings = await env.host.invokeTool('formation_settings', {});
      assert.equal(settings.ok, true);
      assert.deepEqual(settings.dshProviders, []);
      assert.deepEqual(settings.dshModels, []);

      const ctxRes = await env.host.dispatchHttp({
        method: 'GET',
        url: '/formation/api/context?sessionId=sess-main',
      });
      assert.equal(ctxRes.status, 200);
      assert.equal(ctxRes.json?.ok, true);
      assert.deepEqual(ctxRes.json?.dshProviders, []);
      assert.deepEqual(ctxRes.json?.dshModels, []);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF2-03: API key masking ensures saved provider secrets never leak into settings, HTTP, or SSE', async () => {
    const rawSecret = 'sk-e2e-supersecret-leak-check-99887766';
    const env = await setupPluginHost();
    try {
      const saveRes = await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        body: {
          name: 'formation_settings_save',
          sessionId: 'sess-main',
          arguments: {
            channels: {
              paratera: {
                type: 'openai-compatible',
                baseUrl: 'https://llmapi.paratera.com/v1',
                apiKey: rawSecret,
              },
            },
          },
        },
      });
      assert.equal(saveRes.status, 200);
      assert.equal(saveRes.text.includes(rawSecret), false, 'Raw API key leaked in formation_settings_save HTTP response');
      assert.equal(saveRes.json?.result?.channels?.paratera?.hasApiKey, true);
      assert.ok(saveRes.json?.result?.channels?.paratera?.apiKeyPreview, 'Expected masked apiKeyPreview in save response');
      assert.equal(saveRes.json?.result?.channels?.paratera?.apiKeyPreview.includes(rawSecret), false);

      const settingsTool = await env.host.invokeTool('formation_settings', {});
      assert.equal(JSON.stringify(settingsTool).includes(rawSecret), false, 'Raw API key leaked in formation_settings tool');
      assert.equal(settingsTool.channels?.paratera?.hasApiKey, true);
      assert.equal(settingsTool.channels?.paratera?.apiKey, undefined);

      const ctxRes = await env.host.dispatchHttp({
        method: 'GET',
        url: '/formation/api/context?sessionId=sess-main',
      });
      assert.equal(ctxRes.status, 200);
      assert.equal(ctxRes.text.includes(rawSecret), false, 'Raw API key leaked in /formation/api/context');

      const sseRes = await env.host.dispatchSse({
        url: '/formation/api/events?sessionId=sess-main',
        maxEvents: 1,
        timeoutMs: 300,
      });
      assert.equal(JSON.stringify(sseRes).includes(rawSecret), false, 'Raw API key leaked in SSE stream');
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF2-04: conflicting role overrides resolve deterministically and audit records actual model', async () => {
    const env = await setupPluginHost(
      {
        llmScript: () => makeValidStage2Response('math.py'),
      },
      {
        defaultModels: { code: 'paratera/DeepSeek-V4.1-Flash-1017' },
      }
    );
    try {
      // Override code role via settings save to paratera/Qwen3.8-Flash
      const saveRes = await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        body: {
          name: 'formation_settings_save',
          sessionId: 'sess-main',
          arguments: {
            roles: {
              code: { channel: 'dsh-native', model: 'paratera/Qwen3.8-Flash' },
            },
          },
        },
      });
      assert.equal(saveRes.status, 200);

      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });
      const runRes = await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });
      assert.equal(runRes.ok, true);

      const stage2Calls = env.host.llmCalls.filter((c) => c.status === 'completed');
      assert.ok(stage2Calls.length >= 1, 'Expected at least 1 completed LLM call');
      assert.equal(stage2Calls[0].provider, 'paratera');
      assert.equal(stage2Calls[0].model, 'Qwen3.8-Flash');
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF2-05: formation_settings_save rejects or neutralizes prototype-pollution keys (__proto__, constructor)', async () => {
    const env = await setupPluginHost();
    try {
      const payload =
        '{"name":"formation_settings_save","sessionId":"sess-main","arguments":{"__proto__":{"e2ePolluted":true},"constructor":{"prototype":{"e2ePollutedCtor":true}},"roles":{"review":{"channel":"dsh-native","model":"chatgpt/gpt-6.2-sol"}}}}';

      const res = await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        headers: { 'content-type': 'application/json' },
        body: payload,
      });

      assert.equal(({}).e2ePolluted, undefined, 'Object.prototype polluted via __proto__');
      assert.equal(({}).e2ePollutedCtor, undefined, 'Object.prototype polluted via constructor.prototype');
      assert.equal(Object.hasOwn(Object.prototype, 'e2ePolluted'), false);

      // Must either reject with 400 or strip forbidden keys cleanly
      if (res.status === 200 && res.json?.ok) {
        const current = await env.host.invokeTool('formation_settings', {});
        assert.equal(Object.hasOwn(current, '__proto__'), false);
        assert.equal(Object.hasOwn(current.channels || {}, '__proto__'), false);
      } else {
        assert.ok(res.status >= 400 || res.json?.ok === false);
      }
    } finally {
      delete Object.prototype.e2ePolluted;
      delete Object.prototype.e2ePollutedCtor;
      await env.cleanup();
    }
  });

  it('T2-EF2-06: formation_scout and formation_local_verifier reject locked or unconfigured provider/model before spawn', async () => {
    const env = await setupPluginHost();
    try {
      await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
        plannerModel: 'agy-link/claude-opus-5-5',
      });

      await assert.rejects(
        () =>
          env.host.invokeTool('formation_scout', {
            task: 'inspect workspace',
            provider: 'agy-link',
            model: 'claude-opus-5-5',
          }),
        (err) => {
          assert.notEqual(err?.code, 'EUNKNOWNTOOL');
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /EPLANNERLOCKED|locked|锁定|Opus/i);
          return true;
        }
      );

      await assert.rejects(
        () =>
          env.host.invokeTool('formation_local_verifier', {
            task: 'verify numbers',
            provider: 'nonexistent-provider',
            model: 'ghost-model-404',
          }),
        (err) => {
          assert.notEqual(err?.code, 'EUNKNOWNTOOL');
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /unknown|invalid|provider|model|unconfigured|未/i);
          return true;
        }
      );

      assert.equal(env.host.subagentSpawns.length, 0, 'No subagent should spawn on locked or unconfigured model');
    } finally {
      await env.cleanup();
    }
  });

  // =========================================================================
  // EF3: Planner Lock & Post-Stage-1 Exclusion + Audit Ledger (5 tests)
  // =========================================================================

  it('T2-EF3-01: direct tool/service attempt to invoke locked Opus planner model during Stage 2 throws EPLANNERLOCKED', async () => {
    const env = await setupPluginHost();
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
        plannerModel: 'agy-link/claude-opus-5-5',
      });

      await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        body: {
          name: 'formation_settings_save',
          sessionId: 'sess-main',
          arguments: {
            roles: { code: { channel: 'dsh-native', model: 'agy-link/claude-opus-5-5' } },
          },
        },
      });

      await assert.rejects(
        () =>
          env.host.invokeTool('formation_run', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
            enableSandbox: false,
          }),
        (err) => {
          assert.notEqual(err?.code, 'EUNKNOWNTOOL');
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /EPLANNERLOCKED/i);
          return true;
        }
      );

      const completedOpus = env.host.llmCalls.filter(
        (c) => c.status === 'completed' && String(c.model || '').toLowerCase().includes('opus')
      );
      assert.equal(completedOpus.length, 0);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF3-02: attempt to invoke locked planner model during Stage 3 review, Stage 4 report, or supervisor throws EPLANNERLOCKED', async () => {
    const env = await setupPluginHost({
      llmScript: (opts) => {
        if (String(opts.model || '').toLowerCase().includes('opus')) {
          throw new Error('Planner model should never execute post-Stage-1');
        }
        if (String(opts.system || '').includes('blocking_issues') || String(opts.model || '').includes('sol')) {
          return makePassReviewResponse();
        }
        return makeValidStage2Response('math.py');
      },
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
        plannerModel: 'agy-link/claude-opus-5-5',
        allowedReportOutputs: ['docs/report.md'],
      });

      const runRes = await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });
      assert.equal(runRes.ok, true);

      // Attempt Stage 3 review using locked planner model
      await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        body: {
          name: 'formation_settings_save',
          sessionId: 'sess-main',
          arguments: {
            roles: { review: { channel: 'dsh-native', model: 'agy-link/claude-opus-5-5' } },
          },
        },
      });

      await assert.rejects(
        () =>
          env.host.invokeTool('formation_review', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
          }),
        (err) => {
          assert.notEqual(err?.code, 'EUNKNOWNTOOL');
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /EPLANNERLOCKED/i);
          return true;
        }
      );

      // Restore valid review model and pass Stage 3, then test Stage 4 reporter with Opus
      await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        body: {
          name: 'formation_settings_save',
          sessionId: 'sess-main',
          arguments: {
            roles: { review: { channel: 'dsh-native', model: 'chatgpt/gpt-6.2-sol' } },
          },
        },
      });
      // Override llmScript via custom state isn't needed because MockDshHost default handles 'sol' -> PASS
      const revRes = await env.host.invokeTool('formation_review', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
      });
      assert.equal(revRes.verdict, 'PASS');

      await assert.rejects(
        () =>
          env.host.invokeTool('formation_reporter', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
            task: 'Write report',
            provider: 'agy-link',
            model: 'claude-opus-5-5',
          }),
        (err) => {
          assert.notEqual(err?.code, 'EUNKNOWNTOOL');
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /EPLANNERLOCKED/i);
          return true;
        }
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF3-03: alias evasion attempt (lock Opus, attempt claude-opus-5-5 / Claude Opus 5.5 (High)) catches equivalence -> EPLANNERLOCKED', async () => {
    const env = await setupPluginHost();
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
        plannerModel: 'Opus',
      });

      await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        body: {
          name: 'formation_settings_save',
          sessionId: 'sess-main',
          arguments: {
            roles: { code: { channel: 'dsh-native', model: 'Claude Opus 5.5 (High)' } },
          },
        },
      });

      await assert.rejects(
        () =>
          env.host.invokeTool('formation_run', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
            enableSandbox: false,
          }),
        (err) => {
          assert.notEqual(err?.code, 'EUNKNOWNTOOL');
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /EPLANNERLOCKED/i);
          return true;
        }
      );
      assert.equal(env.host.llmCalls.filter((c) => c.status === 'completed').length, 0);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF3-04: direct rogue ctx.llm.stream call with locked planner model inside active locked run is intercepted by llm/stream hook', async () => {
    const env = await setupPluginHost();
    try {
      await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
        plannerModel: 'agy-link/claude-opus-5-5',
      });

      await assert.rejects(
        async () => {
          for await (const _chunk of env.ctx.llm.stream({
            provider: 'agy-link',
            model: 'claude-opus-5-5',
            messages: [{ role: 'user', content: 'bypass stage 1 lock' }],
          })) {
            // consume stream
          }
        },
        (err) => {
          assert.equal(err?.code, 'EPLANNERLOCKED');
          return true;
        }
      );

      assert.ok(
        env.host.blockedLlmCalls.some((c) => c.code === 'EPLANNERLOCKED'),
        'Expected host.blockedLlmCalls to record EPLANNERLOCKED interception'
      );
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF3-05: closing Run A (formation_close) releases planner lock so Run B Stage 1 can use planner again', async () => {
    const env = await setupPluginHost({
      llmScript: () => ({ text: 'Stage 1 plan draft ok' }),
    });
    try {
      const runA = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
        plannerModel: 'agy-link/claude-opus-5-5',
      });

      await env.host.invokeTool('formation_close', {
        workspaceRoot: env.ws.root,
        runId: runA.runId,
        reason: 'Run A complete',
      });

      // Stage 1 planning for Run B must now be allowed to call Opus again
      const chunks = [];
      for await (const ch of env.ctx.llm.stream({
        provider: 'agy-link',
        model: 'claude-opus-5-5',
        messages: [{ role: 'user', content: 'Stage 1 planning for Run B' }],
      })) {
        chunks.push(ch);
      }
      assert.ok(chunks.some((c) => c.type === 'finish'));

      // Locking Run B re-engages the planner lock
      const runB = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
        plannerModel: 'agy-link/claude-opus-5-5',
      });
      assert.equal(runB.planLocked, true);

      await assert.rejects(
        async () => {
          for await (const _ch of env.ctx.llm.stream({
            provider: 'agy-link',
            model: 'claude-opus-5-5',
            messages: [{ role: 'user', content: 'Post-lock bypass in Run B' }],
          })) {
            // consume
          }
        },
        (err) => err?.code === 'EPLANNERLOCKED'
      );
    } finally {
      await env.cleanup();
    }
  });

  // =========================================================================
  // EF4: DSH-Native Stage 2 & Stage 3 Execution (5 tests)
  // =========================================================================

  it('T2-EF4-01: Stage 2 dsh-native stream returning malformed non-JSON or empty output fails cleanly without crash', async () => {
    const env = await setupPluginHost({
      llmScript: () => ({ text: '<<<NOT_JSON_OUTPUT>>>' }),
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });

      let runResult = null;
      let caughtErr = null;
      try {
        runResult = await env.host.invokeTool('formation_run', {
          workspaceRoot: env.ws.root,
          runId: locked.runId,
          enableSandbox: false,
        });
      } catch (err) {
        caughtErr = err;
      }

      if (caughtErr) {
        assert.notEqual(caughtErr.code, 'EUNKNOWNTOOL');
        assert.match(`${caughtErr.code || ''} ${caughtErr.message || ''}`, /json|parse|format|invalid|failed/i);
      } else {
        assert.equal(runResult.ok, false);
        assert.ok(runResult.nodes.some((n) => n.status === 'failed' || n.status === 'paused'));
      }
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF4-02: Stage 2 dsh-native stream error/abort mid-stream propagates cleanly with telemetry', async () => {
    const env = await setupPluginHost({
      llmScript: () => ({
        chunks: [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text: '{"summary":"partial' },
          { type: 'finish', reason: { kind: 'error', message: 'Upstream stream reset' }, usage: { inputTokens: 20, outputTokens: 5 } },
        ],
        finishReason: 'error',
        errorCode: 'EPROVIDER',
      }),
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });

      let runResult = null;
      let caughtErr = null;
      try {
        runResult = await env.host.invokeTool('formation_run', {
          workspaceRoot: env.ws.root,
          runId: locked.runId,
          enableSandbox: false,
        });
      } catch (err) {
        caughtErr = err;
      }

      if (caughtErr) {
        assert.notEqual(caughtErr.code, 'EUNKNOWNTOOL');
      } else {
        assert.equal(runResult.ok, false);
      }
      assert.ok(env.host.llmCalls.length >= 1, 'Expected partial telemetry recorded in host.llmCalls');
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF4-03: Stage 3 dsh-native sol returning BLOCK with missing blocking_issues is rejected by schema validator', async () => {
    const env = await setupPluginHost({
      llmScript: (opts) => {
        if (String(opts.system || '').includes('blocking_issues') || String(opts.model || '').includes('sol')) {
          return {
            text: JSON.stringify({
              verdict: 'BLOCK',
              summary: 'Missing blocking_issues array',
            }),
          };
        }
        return makeValidStage2Response('math.py');
      },
    });
    try {
      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });
      const runRes = await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });
      assert.equal(runRes.ok, true);

      await assert.rejects(
        () =>
          env.host.invokeTool('formation_review', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
          }),
        (err) => {
          assert.notEqual(err?.code, 'EUNKNOWNTOOL');
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /blocking_issues|schema|invalid|review|verdict/i);
          return true;
        }
      );

      const status = await env.host.invokeTool('formation_status', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
      });
      assert.equal(status.reviewGateUnlocked, false);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF4-04: Stage 3 images passed when selected DSH provider lacks multimodal capability fails closed (EUNSUPPORTED)', async () => {
    const env = await setupPluginHost({
      llmScript: (opts) => {
        if (String(opts.system || '').includes('blocking_issues')) {
          return makePassReviewResponse();
        }
        return makeValidStage2Response('math.py');
      },
    });
    try {
      // Minimal 1x1 PNG file in _work/fig.png
      const pngBytes = Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex'
      );
      await fs.writeFile(path.join(env.ws.root, '_work', 'fig.png'), pngBytes);

      // Select a non-multimodal review model (capabilities.images: false in MockDshHost)
      await env.host.dispatchHttp({
        method: 'POST',
        url: '/formation/api/tool',
        body: {
          name: 'formation_settings_save',
          sessionId: 'sess-main',
          arguments: {
            roles: { review: { channel: 'dsh-native', model: 'paratera/DeepSeek-V4.1-Flash-1017' } },
          },
        },
      });

      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });
      const runRes = await env.host.invokeTool('formation_run', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
        enableSandbox: false,
      });
      assert.equal(runRes.ok, true);

      await assert.rejects(
        () =>
          env.host.invokeTool('formation_review', {
            workspaceRoot: env.ws.root,
            runId: locked.runId,
            images: ['_work/fig.png'],
          }),
        (err) => {
          assert.notEqual(err?.code, 'EUNKNOWNTOOL');
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /EUNSUPPORTED|image|multimodal|不支持|图片/i);
          return true;
        }
      );

      const status = await env.host.invokeTool('formation_status', {
        workspaceRoot: env.ws.root,
        runId: locked.runId,
      });
      assert.equal(status.reviewGateUnlocked, false);
    } finally {
      await env.cleanup();
    }
  });

  it('T2-EF4-05: Stage 2 path-traversal output (../escape.py) is rejected before disk write', async () => {
    const env = await setupPluginHost({
      llmScript: () => ({
        text: JSON.stringify({
          summary: 'Attempt path traversal write',
          files: [{ path: '../escape.py', content: 'print("pwn")\n' }],
        }),
      }),
    });
    const escapedTarget = path.resolve(env.ws.root, '..', 'escape.py');
    try {
      await assert.rejects(
        () =>
          env.host.invokeTool('formation_plan_lock', {
            workspaceRoot: env.ws.root,
            plan: buildPlan('v1-legacy', {
              tasks: [
                {
                  id: 'evil',
                  role: 'code',
                  instruction: 'escape sandbox',
                  inputs: [],
                  outputs: [{ path: '../escape.py', format: 'python' }],
                },
              ],
            }),
          }),
        (err) => {
          assert.notEqual(err?.code, 'EUNKNOWNTOOL');
          assert.match(`${err?.code || ''} ${err?.message || ''}`, /EINVALIDPLAN|path|traversal|\.\.|越界|非法/i);
          return true;
        }
      );

      const locked = await env.host.invokeTool('formation_plan_lock', {
        workspaceRoot: env.ws.root,
        plan: buildPlan('v1-legacy'),
      });
      let runRes = null;
      let runErr = null;
      try {
        runRes = await env.host.invokeTool('formation_run', {
          workspaceRoot: env.ws.root,
          runId: locked.runId,
          enableSandbox: false,
        });
      } catch (err) {
        runErr = err;
      }
      if (!runErr) {
        assert.equal(runResultSafeFailed(runRes), true, 'Expected Stage 2 traversal output to fail task/run');
      }

      await assert.rejects(() => fs.access(escapedTarget), { code: 'ENOENT' });
    } finally {
      await fs.rm(escapedTarget, { force: true }).catch(() => {});
      await env.cleanup();
    }
  });
});

function runResultSafeFailed(res) {
  return Boolean(res && res.ok === false);
}
