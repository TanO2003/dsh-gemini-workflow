import assert from 'node:assert/strict';
import test from 'node:test';

import { Config, apply as applyHost } from '../../lib/index.js';
import { createClientVmHarness } from './helpers/client-vm-harness.mjs';
import { buildPlan, mkE2eWorkspace } from './helpers/e2e-fixtures.mjs';
import { createMockDshHost } from './helpers/mock-dsh-host.mjs';

test('T1-EF12-01: formation_dashboard_get returns live nodes, edges, and multi-agent lanes with consistent asOfSeq', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: () => ({
      text: JSON.stringify({
        summary: 'ok',
        files: [
          { path: 'brief.json', content: '{}' },
          { path: 'core.py', content: 'def run():\n    return 1\n' },
          { path: 'summary.md', content: '# Done\n' },
        ],
      }),
    }),
  });
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '仪表盘编队拓扑与多 agent 泳道验证',
      plan: buildPlan('teamwork'),
    });
    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });

    const dashRes = await host.dispatchHttp({
      method: 'POST',
      url: '/formation/api/tool',
      actor: 'owner',
      body: {
        name: 'formation_dashboard_get',
        sessionId: host.session.id,
        arguments: { runId: locked.runId },
      },
    });
    assert.equal(dashRes.status, 200);
    const topology = dashRes.json.result.topology || dashRes.json.result.run?.topology;
    assert.ok(topology, 'Missing topology object in dashboard payload');
    assert.equal(typeof topology.asOfSeq, 'number');
    assert.ok(Array.isArray(topology.nodes) && topology.nodes.length >= 3);
    assert.ok(Array.isArray(topology.edges) && topology.edges.length >= 1);
    assert.ok(Array.isArray(topology.lanes) && topology.lanes.length >= 1);
    for (const lane of topology.lanes) {
      assert.ok(lane.laneId || lane.agentId, 'Lane missing identifier');
      assert.ok(lane.model, 'Lane missing model');
      assert.ok(lane.status, 'Lane missing status');
      assert.ok(Array.isArray(lane.events), 'Lane missing events array');
    }
  } finally {
    await dispose();
    await ws.cleanup();
  }
});

test('T1-EF12-02: lib/client.js loads cleanly in Node vm and registers DSH UI slots', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  let clientVm;
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    clientVm = await createClientVmHarness({ host, initialSessionId: host.session.id });

    assert.equal(clientVm.clientExports.name, 'dsh-gemini-workflow');
    const slotNames = clientVm.slotsRegistered.map((s) => s.desc.name);
    assert.ok(slotNames.includes('conversation.view'), 'Missing conversation.view slot');
    assert.ok(slotNames.includes('settings.section.icon'), 'Missing settings.section.icon slot');
    assert.ok(slotNames.includes('settings.section'), 'Missing settings.section slot');
  } finally {
    clientVm?.dispose();
    await dispose();
    await ws.cleanup();
  }
});

test('T1-EF12-03: Client Shadow-DOM renders Formation SVG Topology (<svg>, nodes, edges) from live /events and /tool', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: () => ({
      text: JSON.stringify({
        summary: 'ok',
        files: [
          { path: 'math.py', content: 'def add(a, b):\n    return a + b\n' },
          { path: 'notes.md', content: '# Notes\n' },
        ],
      }),
    }),
  });
  let clientVm;
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '前端 Shadow-DOM 编队 SVG 拓扑渲染验证',
      plan: buildPlan('full'),
    });
    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });

    clientVm = await createClientVmHarness({ host, initialSessionId: host.session.id });
    await clientVm.mountSlot('conversation.view', host.session.id);

    const svgSummary = clientVm.getSvgSummary();
    assert.ok(svgSummary.topologySvgs.length >= 1, 'Expected rendered Formation topology <svg> in Shadow-DOM');
    assert.ok(svgSummary.nodes.length >= 2, `Expected >= 2 SVG topology nodes, got ${svgSummary.nodes.length}`);
    assert.ok(svgSummary.edges.length >= 1, `Expected >= 1 SVG topology edge, got ${svgSummary.edges.length}`);
  } finally {
    clientVm?.dispose();
    await dispose();
    await ws.cleanup();
  }
});

test('T1-EF12-04: Client Shadow-DOM renders Multi-Agent Swimlanes and Blackboard live feed', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({
    cwd: ws.root,
    llmScript: () => ({
      text: JSON.stringify({
        summary: 'ok',
        files: [
          { path: 'brief.json', content: '{}' },
          { path: 'core.py', content: 'def run():\n    return 1\n' },
          { path: 'summary.md', content: '# Done\n' },
        ],
      }),
    }),
  });
  let clientVm;
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    const locked = await host.invokeTool('formation_plan_lock', {
      workspaceRoot: ws.root,
      userGoal: '前端多 agent 泳道与黑板实时信息流验证',
      plan: buildPlan('teamwork'),
    });
    await host.invokeTool('blackboard_post', {
      workspaceRoot: ws.root,
      runId: locked.runId,
      topic: 'findings',
      key: 'ui-feed-probe',
      payload: { msg: 'hello swimlane' },
      authorAgent: 'scout-brief',
      authorRole: 'research',
      round: 1,
    });
    await host.invokeTool('formation_run', { workspaceRoot: ws.root, runId: locked.runId, enableSandbox: false });

    clientVm = await createClientVmHarness({ host, initialSessionId: host.session.id });
    await clientVm.mountSlot('conversation.view', host.session.id);

    const lanes = clientVm.getSwimlanes();
    assert.ok(lanes.length >= 2, `Expected >= 2 rendered multi-agent swimlanes, got ${lanes.length}`);
    const feed = clientVm.getBlackboardFeed();
    assert.ok(feed.length >= 1, `Expected >= 1 rendered blackboard feed item, got ${feed.length}`);
  } finally {
    clientVm?.dispose();
    await dispose();
    await ws.cleanup();
  }
});

test('T1-EF12-05: Client Settings panel exposes editable Stage 1-4, Supervisor, Tier, and Modular controls and persists via /tool', async () => {
  const ws = await mkE2eWorkspace();
  const { ctx, host, dispose } = createMockDshHost({ cwd: ws.root });
  let clientVm;
  try {
    applyHost(ctx, Config({ dataDir: ws.dataDir }));
    clientVm = await createClientVmHarness({ host, initialSessionId: host.session.id });
    await clientVm.mountSlot('settings.section', host.session.id);

    const controls = clientVm.getSettingsControls();
    const shadow = clientVm.getShadowRoot();
    const visibleText = (shadow?.children || [])
      .filter((el) => el.tagName !== 'STYLE')
      .map((el) => el.textContent || '')
      .join('\n');

    assert.ok(
      controls.selects.length >= 8,
      `Expected >= 8 editable <select> controls (plan, code, write, research, figure, review, report, supervisor), got ${controls.selects.length}`
    );
    assert.equal(visibleText.includes('无需在此配置'), false, 'Stage 1 and Stage 4 must be editable in v2.0.0 settings UI');
    assert.match(visibleText, /supervisor|主控/i, 'Expected editable Supervisor settings in UI');
    assert.match(visibleText, /compact|standard|heavy|intensive|档位/i, 'Expected Tier preset settings in UI');
    assert.match(visibleText, /modular|stage4-only|enabledStages|模块化/i, 'Expected Modular Stage settings in UI');

    // Trigger save button and verify /formation/api/tool save call
    const saveBtn = controls.buttons.find((b) => /save|保存/i.test(b.textContent || b.id || ''));
    assert.ok(saveBtn, 'Expected a Save settings button in settings UI');
    saveBtn.click();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(
      clientVm.fetchCalls.some((c) => c.routeUrl.includes('/formation/api/tool') && c.method === 'POST'),
      'Expected settings Save action to call POST /formation/api/tool'
    );
  } finally {
    clientVm?.dispose();
    await dispose();
    await ws.cleanup();
  }
});
