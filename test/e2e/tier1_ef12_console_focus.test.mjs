import assert from 'node:assert/strict';
import test from 'node:test';

import { createClientVmHarness } from './helpers/client-vm-harness.mjs';

// Focused console regression against the implemented dashboard/SSE/apply contract.
// The host is a deterministic stub so the test does not depend on formationMode or
// unfinished blackboard tooling elsewhere in the suite.

const SESSION_ID = 'sess-ui-focus';
const WORKSPACE = '/workspace/ui-focus';
const CLIENT_BUNDLE_OVERRIDE = process.env.DSH_CLIENT_BUNDLE || '';

function jsonResponse(status, payload) {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    text: JSON.stringify(payload),
    json: payload,
  };
}

function dashboardPayload() {
  const nodes = [
    { id: 'scout', role: 'research', status: 'completed', dependsOn: [], outputs: [], declaredOutputs: [] },
    {
      id: 'impl',
      role: 'code',
      status: 'completed',
      dependsOn: ['scout'],
      outputs: [{ path: 'src/app.js', bytes: 64 }],
      declaredOutputs: ['src/app.js'],
    },
    { id: 'draft', role: 'write', status: 'completed', dependsOn: ['impl'], outputs: [], declaredOutputs: [] },
  ];
  const lanes = [
    ['lane-scout', 'scout', 'research', 'child-sess-001'],
    ['lane-impl', 'impl', 'code', ''],
    ['lane-draft', 'draft', 'write', ''],
  ].map(([id, name, role, sessionId], index) => ({
    id,
    name,
    role,
    ...(sessionId ? { sessionId } : {}),
    model: 'dsh-native/glm-5.3',
    status: 'completed',
    events: [{ seq: index + 1, type: 'agent-end', message: `${name} finished` }],
  }));

  return {
    ok: true,
    workspaceRoot: WORKSPACE,
    recentWorkspaces: [WORKSPACE],
    activeRunId: 'run-ui-focus',
    recentRuns: [{ runId: 'run-ui-focus', name: 'UI focus run', stage: 'REVIEW_PASSED', active: true }],
    topology: {
      asOfSeq: 2,
      nodes,
      edges: [
        { from: 'scout', to: 'impl', kind: 'dependency' },
        { from: 'impl', to: 'draft', kind: 'dependency' },
      ],
      lanes,
    },
    run: {
      runId: 'run-ui-focus',
      name: 'UI focus run',
      stage: 'REVIEW_PASSED',
      isActive: true,
      isInflight: false,
      allowedApplyTargets: ['src/app.js'],
      allowedReportOutputs: ['report.md'],
      reportOutputs: [{ path: 'report.md', targetPath: 'report.md', bytes: 120 }],
      budget: { calls: 3, inputBytes: 1024, outputTokensReserved: 2048 },
      limits: { maxCalls: 12, maxTotalInputBytes: 655360, maxTotalReservedOutputTokens: 131072 },
      nodes,
      blackboard: [
        { seq: 1, type: 'blackboard-update', author: 'scout', text: 'spec locked', kind: 'finding' },
        { seq: 2, type: 'blackboard-update', author: 'impl', text: 'core ready', kind: 'artifact' },
      ],
      review: { verdict: 'PASS', summary: 'review ok', blocking_issues: [] },
    },
  };
}

function settingsPayload() {
  return {
    ok: true,
    settingsFile: '/data/settings.json',
    channels: {
      'dsh-native': { type: 'dsh-native', label: 'DSH 原生' },
      paratera: { type: 'openai-codex-cli', label: 'Paratera', codexPath: '', reasoningEffort: 'high' },
    },
    roles: {
      code: { channel: 'dsh-native', model: 'dsh-native/glm-5.3' },
      write: { channel: 'dsh-native', model: 'dsh-native/glm-5.3' },
      research: { channel: 'dsh-native', model: 'dsh-native/glm-5.3' },
      figure: { channel: 'dsh-native', model: 'dsh-native/glm-5.3' },
      review: { channel: 'dsh-native', model: 'dsh-native/glm-5.3' },
    },
    hostRoles: {
      plan: { channel: 'dsh-native', model: 'dsh-native/glm-5.3' },
      report: { channel: 'dsh-native', model: 'dsh-native/glm-5.3' },
    },
    supervisor: { channel: 'dsh-native', model: 'qwen-token-plan-cn/glm-5.3' },
    supervisorPresets: ['qwen-token-plan-cn/glm-5.3'],
    defaultTier: 'heavy',
    defaultStages: [4],
    nativeModels: ['Claude Opus 5.5 (High)'],
    dshProviders: [{ id: 'dsh-native', label: 'DSH', models: [{ id: 'glm-5.3', name: 'GLM', route: 'dsh-native/glm-5.3' }] }],
    dshModels: ['dsh-native/glm-5.3'],
  };
}

function createStubHost() {
  const calls = [];
  const sseUrls = [];
  let frameListener = null;

  const host = {
    session: { id: SESSION_ID, header: { cwd: WORKSPACE } },
    calls,
    sseUrls,
    async dispatchHttp({ method = 'GET', url = '', body = null } = {}) {
      let parsed = null;
      if (body) {
        try {
          parsed = JSON.parse(body);
        } catch {
          parsed = null;
        }
      }
      calls.push({ method, url, body: parsed });

      if (url.startsWith('/formation/api/context')) {
        return jsonResponse(200, {
          ok: true,
          sessionId: SESSION_ID,
          sessionCwd: WORKSPACE,
          recentWorkspaces: [WORKSPACE],
          dshProviders: settingsPayload().dshProviders,
          dshModels: settingsPayload().dshModels,
        });
      }
      if (url.startsWith('/formation/api/tool')) {
        const name = parsed?.name || '';
        const args = parsed?.arguments || {};
        if (name === 'formation_dashboard_get') return jsonResponse(200, { ok: true, result: dashboardPayload() });
        if (name === 'formation_settings_get' || name === 'formation_settings' || name === 'formation_settings_save') {
          return jsonResponse(200, { ok: true, result: settingsPayload() });
        }
        if (name === 'blackboard_read') {
          return jsonResponse(200, { ok: true, result: { ok: true, asOfSeq: 2, entries: [] } });
        }
        if (name === 'formation_apply') {
          if (args.dryRun === false) {
            return jsonResponse(200, { ok: true, result: { ok: true, applied: (args.mappings || []).map((m) => ({ to: m.targetPath })) } });
          }
          return jsonResponse(200, {
            ok: true,
            result: {
              ok: true,
              dryRun: true,
              previewToken: 'preview-token-1',
              planned: (args.mappings || []).map((m) => ({ from: `${m.taskId}/${m.outputPath}`, to: m.targetPath })),
            },
          });
        }
        return jsonResponse(200, { ok: true, result: { ok: true } });
      }
      return jsonResponse(404, { ok: false, error: { code: 'ENOROUTE', message: `unexpected ${url}` } });
    },
    openSseStream({ url } = {}) {
      sseUrls.push(url);
      let resolveReady;
      const ready = new Promise((resolve) => {
        resolveReady = resolve;
      });
      const listeners = new Set();
      frameListener = (frame) => {
        for (const fn of [...listeners]) fn(frame);
      };
      resolveReady();
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        ready,
        onEvent(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        async close() {},
      };
    },
  };

  host.emit = (payload, id = '', eventType = 'message') => {
    frameListener?.({
      id: id || String(payload.seq || ''),
      event: eventType,
      rawData: JSON.stringify(payload),
      data: payload,
    });
  };

  return host;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('T1-EF12-UI-FOCUS: console renders live topology, lanes, blackboard, monitor, and confirmed apply', async () => {
  const host = createStubHost();
  const client = await createClientVmHarness({
    host,
    initialSessionId: SESSION_ID,
    sessions: [{ id: SESSION_ID, cwd: WORKSPACE }],
    ...(CLIENT_BUNDLE_OVERRIDE ? { clientPath: CLIENT_BUNDLE_OVERRIDE } : {}),
  });
  try {
    await client.mountSlot('conversation.view', SESSION_ID);
    await sleep(30);

    assert.ok(client.sseConnections.length >= 1, 'Expected the console to open /formation/api/events');
    assert.ok(
      host.sseUrls.some((url) => url.includes(`sessionId=${SESSION_ID}`)),
      'SSE request must be session-bound'
    );

    // Replay a small backlog over the live SSE channel.
    host.emit({ seq: 3, type: 'blackboard-update', author: 'verify', text: 'replayed finding', kind: 'finding' });
    host.emit({ seq: 4, type: 'budget-update', calls: 5, inputBytes: 2048, outputTokensReserved: 4096 });
    host.emit({ seq: 5, type: 'supervisor-action', decision: 'HEALTHY', message: 'no stall detected' });
    host.emit(
      { seq: 6, type: 'supervisor-action', decision: 'EXTEND_AND_RESUME', message: 'named event ok' },
      '6',
      'supervisor-action'
    );
    await sleep(180);

    const svg = client.getSvgSummary();
    assert.ok(svg.topologySvgs.length >= 1, 'Expected Formation topology <svg>');
    assert.ok(svg.nodes.length >= 3, `Expected >= 3 topology nodes, got ${svg.nodes.length}`);
    assert.ok(svg.edges.length >= 2, `Expected >= 2 topology edges, got ${svg.edges.length}`);

    const lanes = client.getSwimlanes();
    assert.ok(lanes.length >= 3, `Expected >= 3 swimlanes, got ${lanes.length}`);

    const feed = client.getBlackboardFeed();
    assert.ok(feed.length >= 3, `Expected replayed blackboard feed, got ${feed.length}`);
    const text = client.getShadowRoot()?.textContent || '';
    assert.match(text, /replayed finding/, 'Expected replayed blackboard text in Shadow-DOM');
    assert.match(text, /HEALTHY|no stall detected/, 'Expected supervisor/budget monitor event');
    assert.match(text, /EXTEND_AND_RESUME|named event ok/, 'Expected named SSE listener to apply events');

    const laneOpen = client.querySelector('[data-lane-open]');
    assert.ok(laneOpen, 'Expected a lane session opener when the lane exposes a child session');
    laneOpen.click();
    await sleep(80);
    assert.match(
      client.getShadowRoot()?.textContent || '',
      /已复制子会话 ID：child-sess-001|child-sess-001/,
      'Expected native navigation fallback to expose the child session ID'
    );

    const applyButton = client
      .getSettingsControls()
      .buttons.find((button) => /apply|写回/i.test(`${button.textContent} ${button.id}`));
    assert.ok(applyButton, 'Expected an explicit apply button');
    applyButton.click();
    await sleep(120);

    const dryCall = host.calls.find(
      (call) => call.body?.name === 'formation_apply' && call.body?.arguments?.dryRun === true
    );
    assert.ok(dryCall, 'Expected a dry-run preview before confirmation');
    assert.equal(dryCall.body.arguments.confirmApply, undefined, 'Dry preview must not carry confirmApply');

    const confirmButton = client
      .getSettingsControls()
      .buttons.find((button) => /确认写回/i.test(button.textContent || ''));
    assert.ok(confirmButton, 'Expected a confirmation button after preview');
    assert.equal(confirmButton.disabled, false, 'Confirmation should be enabled after preview');
    confirmButton.click();
    await sleep(150);

    const applyCall = host.calls.find(
      (call) => call.body?.name === 'formation_apply' && call.body?.arguments?.confirmApply === true
    );
    assert.ok(applyCall, 'Expected a confirmed formation_apply call');
    assert.equal(applyCall.body.arguments.previewToken, 'preview-token-1');
    const mappings = applyCall.body.arguments.mappings || [];
    assert.deepEqual(
      mappings.map((mapping) => `${mapping.taskId}:${mapping.outputPath}->${mapping.targetPath}`).sort(),
      ['impl:src/app.js->src/app.js', 'report:report.md->report.md']
    );

    // Persisted tier/stage defaults seed the brief, while manual edits survive settings refresh.
    const briefPlan = client.querySelector('#brief-plan');
    assert.ok(briefPlan, 'Expected the execution brief plan editor');
    assert.match(briefPlan.textContent, /"tier": "heavy"/);
    assert.match(briefPlan.textContent, /"enabledStages": \[\s*4\s*\]/);
    briefPlan.value = '{"version":1,"name":"edited-plan","tasks":[]}';
    briefPlan.dispatchEvent({ type: 'input', target: briefPlan });
    const settingsTab = client.querySelectorAll('[data-tab]').find((button) => button.dataset.tab === 'settings');
    settingsTab.click();
    await sleep(80);
    const inlineSave = client
      .getSettingsControls()
      .buttons.find((button) => /save|保存/i.test(`${button.textContent} ${button.id}`));
    inlineSave.click();
    await sleep(150);
    const dashboardTab = client.querySelectorAll('[data-tab]').find((button) => button.dataset.tab === 'dashboard');
    dashboardTab.click();
    await sleep(150);
    assert.match(client.querySelector('#brief-plan').textContent, /edited-plan/, 'Expected edited brief to survive settings refresh');

    // Settings load: supervisor + persisted tier/stages are consumed by the brief.
    await client.mountSlot('settings.section', SESSION_ID);
    const controls = client.getSettingsControls();
    assert.ok(controls.selects.length >= 12, `Expected editable Stage/Supervisor/Tier controls, got ${controls.selects.length}`);
    const settingsText = client.getShadowRoot()?.textContent || '';
    assert.match(settingsText, /supervisor|主控/i);
    assert.match(settingsText, /heavy|档位/i);
    assert.match(settingsText, /stage4-only|模块化/i);
    const saveButton = controls.buttons.find((button) => /save|保存/i.test(`${button.textContent} ${button.id}`));
    assert.ok(saveButton, 'Expected Save settings button');
    saveButton.click();
    await sleep(150);
    const saveCall = host.calls.find((call) => call.body?.name === 'formation_settings_save');
    assert.ok(saveCall, 'Expected settings save via /formation/api/tool');
    assert.equal(saveCall.body.arguments.supervisor.model, 'qwen-token-plan-cn/glm-5.3');
  } finally {
    client.dispose();
  }

  const counts = client.getResourceCounts();
  assert.equal(counts.timers, 0, 'Expected no leftover timers');
  assert.equal(counts.intervals, 0, 'Expected no leftover intervals');
  assert.equal(counts.eventSources, 0, 'Expected no leftover EventSource connections');
});

test('T1-EF12-SUPERVISOR-SAVE: changing the supervisor model persists the selected value (data-bind wiring)', async () => {
  const host = createStubHost();
  const client = await createClientVmHarness({
    host,
    initialSessionId: SESSION_ID,
    sessions: [{ id: SESSION_ID, cwd: WORKSPACE }],
    ...(CLIENT_BUNDLE_OVERRIDE ? { clientPath: CLIENT_BUNDLE_OVERRIDE } : {}),
  });
  try {
    await client.mountSlot('settings.section', SESSION_ID);
    await sleep(60);

    // The supervisor select is rendered with data-bind (no id). It must react to change.
    const supSelect = client.querySelector('[data-bind="sup-model"]');
    assert.ok(supSelect, 'Expected the supervisor model select');
    const target = 'dsh-native/glm-5.3'; // present in dshModels, distinct from the loaded preset
    assert.notEqual(supSelect.value, target, 'Fixture must start on a different supervisor model');
    supSelect.value = target;
    supSelect.dispatchEvent({ type: 'change', target: supSelect });
    await sleep(40);

    const saveButton = client
      .getSettingsControls()
      .buttons.find((button) => /save|保存/i.test(`${button.textContent} ${button.id}`));
    assert.ok(saveButton, 'Expected Save settings button');
    saveButton.click();
    await sleep(150);

    const saveCall = host.calls.find((call) => call.body?.name === 'formation_settings_save');
    assert.ok(saveCall, 'Expected a settings save call');
    assert.equal(
      saveCall.body.arguments.supervisor.model,
      target,
      'Supervisor selection must be sent on save, not reverted to the loaded default'
    );

    // Tier / stage selects share the same data-bind wiring and must also persist edits.
    const tierSelect = client.querySelector('[data-bind="default-tier"]');
    assert.ok(tierSelect, 'Expected the default tier select');
    tierSelect.value = 'compact';
    tierSelect.dispatchEvent({ type: 'change', target: tierSelect });
    await sleep(40);
    saveButton.click();
    await sleep(150);
    const tierCall = [...host.calls].reverse().find((call) => call.body?.name === 'formation_settings_save');
    assert.equal(tierCall.body.arguments.defaultTier, 'compact', 'Tier selection must persist on save');
  } finally {
    client.dispose();
  }
});
