// Shadow-DOM-scoped Formation Console UI for DeepSeek Harness (DSH).
// Adapted from mcp/ui/src/app.js: zero global document.getElementById collisions,
// supports multiple mounted instances (Sidebar Panel + Conversation View Tab), and
// adds native `dsh-native` channel integration.

const CUSTOM_SENTINEL = '__custom__';

const CHANNEL_PRESETS = [
  { id: 'deepseek', label: 'DeepSeek 官方', baseUrl: 'https://api.deepseek.com/v1' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'gemini-api', label: 'Google Gemini (OpenAI 兼容)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  { id: 'siliconflow', label: '硅基流动 SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1' },
];

const RECOMMENDED_MODELS = {
  paratera: ['DeepSeek-V4.1-Flash-1017', 'DeepSeek-V4.1-Flash'],
  'openai-codex-cli': ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-sol'],
};

const PIPELINE_STAGES = [
  {
    badge: 'Stage 1',
    kind: 'host',
    title: '规划与拆解',
    desc: '可在下方选择规划通道与模型；默认跟随当前 DSH 对话模型',
    hostTip: '建议在 DSH 对话区选用规划模型提出需求、先派发 formation_scout 摸底，确认后调用 formation_plan_lock 锁完即停。',
    roles: [
      { key: 'plan', name: '规划主控', duty: '拆解任务步骤，明确输入输出边界与验收口径' },
    ],
  },
  {
    badge: 'Stage 2',
    kind: 'mcp',
    title: '隔离执行',
    desc: '执行模型在隔离区并发落盘，不直接修改业务源文件',
    roles: [
      { key: 'code', name: '代码与数据', duty: '编写代码、数据处理脚本与计算实现', defaultChannel: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017' },
      { key: 'write', name: '写作节点', duty: '起草章节初稿、技术说明与段落改写', defaultChannel: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017' },
      { key: 'research', name: '资料分析', duty: '提炼文献要点、对比数据与整理材料', defaultChannel: 'paratera', defaultModel: 'DeepSeek-V4.1-Flash-1017' },
    ],
  },
  {
    badge: 'Stage 3',
    kind: 'mcp',
    title: '独立审查',
    desc: '只读沙箱独立核验并签署放行闸门',
    roles: [
      { key: 'review', name: '独立审查', duty: '核对产物正确性、数据口径与边界问题，决定是否放行', defaultChannel: 'openai-codex-cli', defaultModel: 'gpt-6.2-sol' },
      { key: 'figure', name: '图表与视觉', duty: '生成图表结构或核查成品图的排版与标注', defaultChannel: 'openai-codex-cli', defaultModel: 'gpt-6.2-sol' },
    ],
  },
  {
    badge: 'Stage 4',
    kind: 'host',
    title: '报告交付',
    desc: '可在下方选择报告通道与模型；默认跟随当前 DSH 对话模型',
    hostTip: '独立审查通过后，建议在 DSH 切回低成本/高性价比模型（如 Gemini / DeepSeek）汇总已审产物并完成中文成稿。',
    roles: [
      { key: 'report', name: '报告撰写', duty: '汇总已审产物，按中文学术规范整理最终成稿' },
    ],
  },
];

const ICONS = {
  layers: '<svg class="ico" viewBox="0 0 24 24"><path d="M12 2 2 7l10 5 10-5-10-5Z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/></svg>',
  activity: '<svg class="ico" viewBox="0 0 24 24"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
  sliders: '<svg class="ico" viewBox="0 0 24 24"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>',
  refresh: '<svg class="ico" viewBox="0 0 24 24"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>',
  folder: '<svg class="ico" viewBox="0 0 24 24"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>',
  play: '<svg class="ico" viewBox="0 0 24 24"><polygon points="6 3 20 12 6 21 6 3"/></svg>',
  stop: '<svg class="ico" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>',
  rotate: '<svg class="ico" viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
  shield: '<svg class="ico" viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/></svg>',
  export: '<svg class="ico" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>',
  unlock: '<svg class="ico" viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>',
  file: '<svg class="ico" viewBox="0 0 24 24"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>',
  copy: '<svg class="ico" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  check: '<svg class="ico" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>',
  x: '<svg class="ico" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  eye: '<svg class="ico" viewBox="0 0 24 24"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
  eyeOff: '<svg class="ico" viewBox="0 0 24 24"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>',
  plus: '<svg class="ico" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
  trash: '<svg class="ico" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  wrench: '<svg class="ico" viewBox="0 0 24 24"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
  alert: '<svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  info: '<svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
  checkCircle: '<svg class="ico" viewBox="0 0 24 24"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
  save: '<svg class="ico" viewBox="0 0 24 24"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>',
  plug: '<svg class="ico" viewBox="0 0 24 24"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>',
};

function icon(name, extraClass = '') {
  const svg = ICONS[name] || '';
  if (!extraClass) return svg;
  return svg.replace('class="ico"', `class="ico ${extraClass}"`);
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function stageStepIndex(stage) {
  if (stage === 'PLANNED') return 1;
  if (stage === 'RUNNING' || stage === 'PAUSED' || stage === 'FAILED' || stage === 'CANCELLED') return 2;
  if (stage === 'EXECUTED' || stage === 'REVIEWING' || stage === 'REVIEW_BLOCKED') return 3;
  if (stage === 'REVIEW_PASSED' || stage === 'REPORT_READY' || stage === 'CLOSED') return 4;
  return 0;
}

function stageBadgeClass(stage) {
  if (stage === 'REVIEW_PASSED' || stage === 'REPORT_READY' || stage === 'CLOSED' || stage === 'completed') return 'badge-ok';
  if (stage === 'RUNNING' || stage === 'REVIEWING' || stage === 'running' || stage === 'EXECUTED') return 'badge-info';
  if (stage === 'REVIEW_BLOCKED' || stage === 'FAILED' || stage === 'failed') return 'badge-danger';
  if (stage === 'CANCELLED' || stage === 'PAUSED' || stage === 'paused') return 'badge-warn';
  return 'badge-muted';
}

function nodeAccentClass(status) {
  if (status === 'completed') return 'node-ok';
  if (status === 'running') return 'node-run';
  if (status === 'failed') return 'node-err';
  return 'node-pending';
}

function formatStageLabel(stage) {
  const map = {
    PLANNED: '已锁定',
    RUNNING: '执行中',
    PAUSED: '已暂停待续跑',
    EXECUTED: '待审查',
    REVIEWING: '审查中',
    REVIEW_BLOCKED: '审查阻断',
    REVIEW_PASSED: '审查通过',
    REPORT_READY: '报告已就绪',
    FAILED: '执行失败',
    CANCELLED: '已取消',
    CLOSED: '已归档',
    completed: '已完成',
    running: '运行中',
    paused: '已暂停',
    failed: '失败',
    pending: '待执行',
  };
  return map[stage] ? `${map[stage]} · ${stage}` : stage;
}

function formatElapsed(isoStart) {
  const startedAt = Date.parse(isoStart);
  if (!Number.isFinite(startedAt)) return '';
  const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function renderMetricBar(label, valueText, used, max) {
  const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
  const tone = pct >= 90 ? 'bar-danger' : pct >= 75 ? 'bar-warn' : 'bar-ok';
  return `
    <div class="metric-item">
      <div class="metric-top">
        <span class="metric-label">${esc(label)}</span>
        <span class="metric-val">${esc(valueText)}</span>
      </div>
      <div class="metric-track"><div class="metric-fill ${tone}" style="width:${pct}%"></div></div>
    </div>
  `;
}

const TIER_OPTIONS = ['compact', 'standard', 'heavy', 'intensive'];

let consoleInstanceSeq = 0;

const STAGE_MODE_OPTIONS = [
  { value: 'full', label: '全流程 Stage 1-4' },
  { value: 'exec-2-3', label: '执行与审查 Stage 2+3' },
  { value: 'report-4', label: '仅报告 Stage 4' },
];

const LIVE_EVENT_TYPES = [
  'stage-change',
  'blackboard-update',
  'budget-update',
  'budget-paused',
  'budget-grant',
  'supervisor-action',
  'monitor-action',
  'agent-start',
  'agent-end',
  'agent-error',
  'agent-progress',
  'agent-message',
  'agent-usage',
  'test-result',
  'apply-completed',
  'apply-partial',
  'task-start',
  'task-done',
  'task-failed',
  'call-start',
  'call-end',
  'tool-workflow/run-start',
  'tool-workflow/agent-start',
  'tool-workflow/agent-end',
  'tool-workflow/run-end',
];

function stageModeStages(mode) {
  if (mode === 'exec-2-3') return [2, 3];
  if (mode === 'report-4') return [4];
  return [1, 2, 3, 4];
}

function stageModeFromStages(stages) {
  const list = Array.isArray(stages) ? stages.map(Number).filter(Number.isFinite) : [];
  if (list.length === 1 && list[0] === 4) return 'report-4';
  if (list.includes(2) && list.includes(3) && !list.includes(1)) return 'exec-2-3';
  return 'full';
}

function briefTemplate(mode, tier = 'standard') {
  const base = {
    version: 1,
    name: '',
    tier,
    tierReason: '',
    enabledStages: stageModeStages(mode),
    tasks: [],
  };
  if (mode === 'report-4') {
    base.name = '仅 Stage 4 报告成稿';
    base.tierReason = '仅执行报告成稿与落盘';
    base.tasks = [
      {
        id: 'report-draft',
        role: 'write',
        instruction: '按已确认的材料整理最终报告并落盘。',
        inputs: [{ from: 'workspace', path: '_work/draft_notes.md' }],
        outputs: [{ path: 'report.md', format: 'text' }],
      },
    ];
  } else if (mode === 'exec-2-3') {
    base.name = '执行与审查闭环';
    base.tierReason = '隔离执行与独立审查闭环';
    base.tasks = [
      {
        id: 'impl',
        role: 'code',
        instruction: '按已确认的要求实现并产出文件。',
        inputs: [{ from: 'workspace', path: '_work/spec.md' }],
        outputs: [{ path: 'impl.py', format: 'python' }],
      },
    ];
  } else {
    base.name = '四阶段执行与报告';
    base.tierReason = '标准四阶段实现、审查与成稿任务';
    base.tasks = [
      {
        id: 'impl',
        role: 'code',
        instruction: '按已确认的要求实现并产出文件。',
        inputs: [{ from: 'workspace', path: '_work/spec.md' }],
        outputs: [{ path: 'impl.py', format: 'python' }],
      },
      {
        id: 'draft',
        role: 'write',
        dependsOn: ['impl'],
        instruction: '整理实现说明与结论。',
        inputs: [{ from: 'task', task: 'impl', path: 'impl.py' }],
        outputs: [{ path: 'draft.md', format: 'text' }],
      },
    ];
  }
  return JSON.stringify(base, null, 2);
}

function toBlackboardItem(raw, fallbackSeq = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const payload = raw.payload !== undefined ? raw.payload : raw.data !== undefined ? raw.data : null;
  let text = raw.text ?? raw.message ?? raw.summary ?? '';
  if (!text && payload !== null && payload !== undefined) {
    text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  }
  const seq = Number(raw.seq);
  return {
    seq: Number.isFinite(seq) ? seq : fallbackSeq,
    revision: Number.isFinite(Number(raw.revision)) ? Number(raw.revision) : undefined,
    ts: raw.ts || raw.at || raw.timestamp || '',
    kind: raw.kind || raw.topic || raw.type || 'note',
    topic: raw.topic || '',
    key: raw.key || '',
    author: raw.author || raw.authorAgent || 'agent',
    role: raw.role || raw.authorRole || '',
    round: raw.round,
    text: String(text ?? ''),
  };
}

function mergeBlackboard(existing, incoming) {
  const map = new Map();
  for (const item of [...(existing || []), ...(incoming || [])]) {
    if (!item) continue;
    const key =
      Number.isFinite(item.seq) && item.seq > 0
        ? `s:${item.seq}`
        : `t:${item.ts}|${item.topic}|${item.key}|${item.text}`;
    const prev = map.get(key);
    map.set(key, prev ? { ...prev, ...item } : item);
  }
  return [...map.values()]
    .sort((a, b) => (a.seq || 0) - (b.seq || 0) || String(a.ts).localeCompare(String(b.ts)))
    .slice(-200);
}

function collectBlackboard(data) {
  const run = data?.run || {};
  const sources = [];
  if (Array.isArray(run.blackboard)) sources.push(...run.blackboard);
  if (Array.isArray(run.blackboardEntries)) sources.push(...run.blackboardEntries);
  if (Array.isArray(data?.blackboard)) sources.push(...data.blackboard);
  if (Array.isArray(data?.blackboard?.entries)) sources.push(...data.blackboard.entries);
  const out = [];
  sources.forEach((raw, index) => {
    const item = toBlackboardItem(raw, index + 1);
    if (item) out.push(item);
  });
  return mergeBlackboard([], out);
}

function laneModelFromNodes(role, nodes) {
  for (const node of nodes || []) {
    if ((node.role || '') !== role || !node.route) continue;
    const provider = node.route.provider || '';
    const model = node.route.model || '';
    return provider && model ? `${provider}/${model}` : model || provider;
  }
  return '';
}

function deriveTopology(run) {
  if (!run || !Array.isArray(run.nodes)) return { asOfSeq: 0, nodes: [], edges: [], lanes: [] };
  const nodes = run.nodes.map((node) => ({
    id: String(node.id),
    label: node.id,
    role: node.role || '',
    status: node.status || 'pending',
  }));
  const nodeIds = new Set(nodes.map((node) => node.id));
  const edges = [];
  const seen = new Set();
  for (const node of run.nodes) {
    for (const dep of node.dependsOn || []) {
      const from = String(dep);
      const to = String(node.id);
      const key = `${from}->${to}`;
      if (!nodeIds.has(from) || !nodeIds.has(to) || seen.has(key)) continue;
      seen.add(key);
      edges.push({ from, to, kind: 'dependency' });
    }
  }
  const groups = new Map();
  for (const node of run.nodes) {
    const role = node.role || 'agent';
    if (!groups.has(role)) groups.set(role, []);
    groups.get(role).push(node);
  }
  const lanes = [...groups.entries()].map(([role, items]) => ({
    id: `lane-${role}`,
    laneId: `lane-${role}`,
    name: role,
    role,
    model: laneModelFromNodes(role, run.nodes),
    status: items.every((item) => item.status === 'completed')
      ? 'completed'
      : items.some((item) => item.status === 'failed')
        ? 'failed'
        : items.some((item) => item.status === 'running')
          ? 'running'
          : 'pending',
    events: items.flatMap((item) =>
      (item.outputs || []).slice(0, 2).map((output) => ({ type: 'artifact', taskId: item.id, message: output.path }))
    ),
  }));
  return { asOfSeq: 0, nodes, edges, lanes };
}

function normalizeTopology(data) {
  const run = data?.run || null;
  const derived = deriveTopology(run);
  const raw = data?.topology || run?.topology || null;
  if (!raw || typeof raw !== 'object') return derived;
  const nodes =
    Array.isArray(raw.nodes) && raw.nodes.length
      ? raw.nodes.map((node) => ({
          ...node,
          id: String(node?.id ?? ''),
          label: node?.label || node?.name || node?.id,
          role: node?.role || '',
          status: node?.status || 'pending',
        }))
      : derived.nodes;
  const ids = new Set(nodes.map((node) => node.id));
  let edges = Array.isArray(raw.edges) ? raw.edges : derived.edges;
  edges = edges
    .filter((edge) => edge && ids.has(String(edge.from)) && ids.has(String(edge.to)))
    .map((edge) => ({ ...edge, from: String(edge.from), to: String(edge.to), kind: edge.kind || 'dependency' }));
  if (edges.length === 0) edges = derived.edges;
  let lanes =
    Array.isArray(raw.lanes) && raw.lanes.length
      ? raw.lanes.map((lane, index) => {
          const role = lane.role || '';
          return {
            ...lane,
            id: String(lane.id || lane.laneId || lane.agentId || `lane-${index + 1}`),
            name: String(lane.name || lane.label || role || `lane ${index + 1}`),
            role,
            model: String(lane.model || laneModelFromNodes(role, run?.nodes) || ''),
            status: String(lane.status || 'pending'),
            events: Array.isArray(lane.events)
              ? lane.events.map((event) => (typeof event === 'string' ? { type: 'event', message: event } : { ...event }))
              : [],
          };
        })
      : derived.lanes;
  if (lanes.length === 0) lanes = derived.lanes;
  return { asOfSeq: Number(raw.asOfSeq) || 0, nodes, edges, lanes };
}

function buildTopologySvg(topology, instanceId) {
  const nodes = Array.isArray(topology?.nodes) ? topology.nodes.filter((node) => node && node.id) : [];
  if (nodes.length === 0) return '';
  const ids = new Set(nodes.map((node) => String(node.id)));
  const edges = (Array.isArray(topology.edges) ? topology.edges : []).filter(
    (edge) => edge && ids.has(String(edge.from)) && ids.has(String(edge.to))
  );
  const incoming = new Map(nodes.map((node) => [String(node.id), []]));
  for (const edge of edges) incoming.get(String(edge.to)).push(String(edge.from));
  const depthMemo = new Map();
  const visiting = new Set();
  const depthOf = (id) => {
    if (depthMemo.has(id)) return depthMemo.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let depth = 0;
    for (const from of incoming.get(id) || []) depth = Math.max(depth, depthOf(from) + 1);
    visiting.delete(id);
    depthMemo.set(id, depth);
    return depth;
  };
  const levels = new Map();
  for (const node of nodes) {
    const depth = depthOf(String(node.id));
    if (!levels.has(depth)) levels.set(depth, []);
    levels.get(depth).push(node);
  }
  const maxDepth = Math.max(0, ...[...levels.keys()]);
  const maxCount = Math.max(1, ...[...levels.values()].map((items) => items.length));
  const colW = 210;
  const rowH = 76;
  const padX = 36;
  const padY = 34;
  const boxW = 166;
  const boxH = 46;
  const width = padX * 2 + boxW + maxDepth * colW;
  const height = padY * 2 + maxCount * rowH - 18;
  const positions = new Map();
  for (const [depth, items] of levels) {
    const columnH = items.length * rowH;
    const offset = (height - columnH) / 2;
    items.forEach((node, index) => {
      positions.set(String(node.id), { x: padX + depth * colW, y: offset + index * rowH + 10 });
    });
  }
  const edgeSvg = edges
    .map((edge) => {
      const from = positions.get(String(edge.from));
      const to = positions.get(String(edge.to));
      if (!from || !to) return '';
      const x1 = from.x + boxW;
      const y1 = from.y + boxH / 2;
      const x2 = to.x;
      const y2 = to.y + boxH / 2;
      const mid = (x1 + x2) / 2;
      return `<path class="formation-edge edge" data-edge="${esc(edge.from)}->${esc(edge.to)}" d="M${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}" marker-end="url(#${instanceId}-arrow)"/>`;
    })
    .join('');
  const nodeSvg = nodes
    .map((node) => {
      const position = positions.get(String(node.id));
      const status = String(node.status || 'pending');
      const label = String(node.label || node.name || node.id);
      const role = node.role ? String(node.role) : '';
      const shortLabel = label.length > 22 ? `${label.slice(0, 21)}…` : label;
      const subText = role.length > 24 ? `${role.slice(0, 23)}…` : role || status;
      return `<g class="formation-node node ${nodeAccentClass(status)}" data-node-id="${esc(node.id)}" transform="translate(${position.x},${position.y})"><rect class="topo-box" width="${boxW}" height="${boxH}" rx="8"/><circle class="topo-dot" cx="14" cy="16" r="4"/><text class="topo-id" x="26" y="20">${esc(shortLabel)}</text><text class="topo-sub" x="14" y="36">${esc(subText)}</text></g>`;
    })
    .join('');
  return `<svg class="topology-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Formation topology"><defs><marker id="${instanceId}-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path class="edge-arrow" d="M0,0 L8,4 L0,8 z"/></marker></defs>${edgeSvg}${nodeSvg}</svg>`;
}

function enabledStagesOf(run) {
  const value = run?.plan?.enabledStages ?? run?.enabledStages ?? run?.modular?.enabledStages;
  return Array.isArray(value) ? value.map(Number).filter(Number.isFinite) : [];
}

function isReportOnlyPlanned(run) {
  const stages = enabledStagesOf(run);
  return run?.stage === 'PLANNED' && stages.length === 1 && stages[0] === 4;
}

function buildApplyCandidates(run) {
  const applyTargets = [...new Set((run?.allowedApplyTargets || []).map(String))];
  const reportTargets = [...new Set((run?.allowedReportOutputs || []).map(String))];
  const out = [];
  const seen = new Set();
  const add = (taskId, outputPath, options, explicitTarget = '') => {
    const rel = String(outputPath || '').replace(/^\/+/, '');
    if (!rel || options.length === 0) return;
    const key = `${taskId}|${rel}`;
    if (seen.has(key)) return;
    seen.add(key);
    const targetPath =
      explicitTarget && options.includes(explicitTarget) ? explicitTarget : options.includes(rel) ? rel : '';
    out.push({ key, taskId, outputPath: rel, options, targetPath });
  };
  for (const node of run?.nodes || []) {
    for (const output of node.outputs || []) add(node.id, output.path, applyTargets);
  }
  for (const raw of Array.isArray(run?.reportOutputs) ? run.reportOutputs : []) {
    const output = typeof raw === 'string' ? { path: raw } : raw || {};
    add('report', output.path, reportTargets, output.targetPath || '');
  }
  return out;
}

function mappingsFromCandidates(candidates) {
  return (candidates || [])
    .filter((candidate) => candidate.targetPath)
    .map((candidate) => ({
      taskId: candidate.taskId,
      outputPath: candidate.outputPath,
      targetPath: candidate.targetPath,
    }));
}

export function mountFormationConsole(rootEl, bridge, options = {}) {
  const sessionBound = bridge.sessionBound === true;
  const shadow = typeof rootEl.getRootNode === 'function' ? rootEl.getRootNode() : null;
  const $ = (id) => rootEl.querySelector(`#${id}`);
  const instanceId = `fc${consoleInstanceSeq += 1}`;

  const state = {
    activeTab: options?.initialTab === 'settings' ? 'settings' : 'dashboard',
    settingsFile: '',
    channels: {},
    roles: {},
    hostRoles: {
      plan: { channel: 'antigravity-native', model: 'Claude Opus 5.5 (Medium)' },
      report: { channel: 'antigravity-native', model: 'Gemini 4 Neon (Medium)' },
    },
    dshProviders: [],
    dshModels: [],
    channelModels: {},
    modelLoading: {},
    modelErrors: {},
    customInputMode: {},
    draftKeys: {},
    clearKeys: {},
    keyVisible: {},
    testResults: {},
    settingsDirty: false,
    busy: false,
    banner: null,
    uiOpen: {
      help: false,
      addChannel: false,
      brief: false,
    },
    dashLoading: false,
    dashBusy: false,
    dashAutoRefresh: true,
    dashWorkspace: bridge.getInitialCwd?.() || '',
    dashWorkspaceInput: bridge.getInitialCwd?.() || '',
    dashWsExpanded: false,
    dashRecentWorkspaces: [],
    dashRecentRuns: [],
    dashPinnedRunId: '',
    dashRun: null,
    dashShowArchived: false,
    dashFingerprint: '',
    dashReviewEffort: 'high',
    dashManualRepair: false,
    dashRepairKey: '',
    dashConfirmClose: null,
    dashRepairChecked: Object.create(null),
    dashRepairFeedback: Object.create(null),
    dashArtifactPreview: null,
    copiedPreview: false,
    copiedStage4: false,
    dashLastUpdated: '',
    supervisor: { channel: 'dsh-native', model: '' },
    supervisorPresets: [],
    nativeModels: [],
    defaultTier: 'standard',
    enabledStages: 'full',
    dashTopology: null,
    dashBlackboard: [],
    dashBlackboardLoadedFor: '',
    dashMonitorLog: [],
    dashBudgetLive: null,
    dashLive: { connected: false, sinceSeq: 0, runId: '', attempts: 0, error: '' },
    dashApply: null,
    dashApplyBusy: false,
    dashReportBusy: false,
    dashReportTask: '',
    dashBudgetDraft: { calls: 2, inputKb: 64, outputTokens: 65536, taskId: '' },
    brief: {
      mode: 'exec-2-3',
      confirm: false,
      goal: '',
      planText: '',
      reportOutputs: '',
      applyTargets: '',
      planDirty: false,
      modeDirty: false,
    },
  };

  state.brief.planText = briefTemplate(state.brief.mode, state.defaultTier);

  let pollTimer = null;
  let reviewClockTimer = null;
  let copyTimer = null;
  let stage4Timer = null;
  let sseSource = null;
  let sseRetryTimer = null;
  let liveRenderTimer = null;
  let sseKey = '';
  let liveNeedsRefresh = false;
  const seenLiveEvents = new Set();
  let dashboardRead = null;
  let disposed = false;

  function updateReviewElapsed() {
    const elapsed = $('dash-review-elapsed');
    if (elapsed) elapsed.textContent = formatElapsed(state.dashRun?.reviewProgress?.startedAt);
  }

  function setBanner(type, text) {
    state.banner = text ? { type, text } : null;
    render();
  }

  function markSettingsDirty() {
    if (!state.settingsDirty) {
      state.settingsDirty = true;
      const saveBtn = $('btn-save');
      if (saveBtn && !saveBtn.dataset.dirty) {
        saveBtn.dataset.dirty = '1';
        saveBtn.classList.add('btn-dirty');
      }
      const settingsTab = rootEl.querySelector('[data-tab="settings"]');
      if (settingsTab && !settingsTab.querySelector('.tab-dot-warn')) {
        const dot = document.createElement('span');
        dot.className = 'tab-dot tab-dot-warn';
        dot.title = '有未保存的更改';
        settingsTab.appendChild(dot);
      }
    }
  }

  function isInputFocused() {
    const active = shadow?.activeElement || document.activeElement;
    return Boolean(
      active &&
        typeof active.matches === 'function' &&
        active.matches(
          '#dash-ws-input, [data-repair-text], .action-bar select, #dash-ws-select, #dash-run-select, #brief-plan, #brief-goal, [data-brief]'
        )
    );
  }

  function canPollDashboard() {
    return (
      !disposed &&
      state.dashAutoRefresh &&
      state.activeTab === 'dashboard' &&
      !state.dashBusy &&
      !document.hidden &&
      !isInputFocused()
    );
  }

  function pollDashboard() {
    if (state.dashLive.connected) return;
    if (canPollDashboard()) void refreshDashboard(true);
  }

  function applyServerData(data) {
    if (!data || typeof data !== 'object' || !data.channels) return;
    state.settingsFile = data.settingsFile || '';
    state.channels = JSON.parse(JSON.stringify(data.channels || {}));
    state.roles = JSON.parse(JSON.stringify(data.roles || {}));
    if (data.hostRoles) {
      state.hostRoles = JSON.parse(JSON.stringify(data.hostRoles));
    }
    if (Array.isArray(data.dshProviders)) {
      state.dshProviders = data.dshProviders;
    }
    if (Array.isArray(data.dshModels)) {
      state.dshModels = data.dshModels;
      state.channelModels['dsh-native'] = [...data.dshModels];
    }
    if (Array.isArray(data.nativeModels)) state.nativeModels = data.nativeModels;
    if (data.supervisor && typeof data.supervisor === 'object') {
      state.supervisor = {
        channel: data.supervisor.channel || state.supervisor.channel || 'dsh-native',
        model: data.supervisor.model || state.supervisor.model || '',
      };
    }
    if (Array.isArray(data.supervisorPresets)) state.supervisorPresets = data.supervisorPresets;
    if (typeof data.defaultTier === 'string' && TIER_OPTIONS.includes(data.defaultTier)) {
      state.defaultTier = data.defaultTier;
    }
    if (Array.isArray(data.defaultStages) && data.defaultStages.length > 0) {
      const mode = stageModeFromStages(data.defaultStages);
      if (!state.brief.modeDirty) state.brief.mode = mode;
      state.enabledStages = mode;
    }
    if (!state.brief.planDirty) {
      state.brief.planText = briefTemplate(state.brief.mode, state.defaultTier);
    }
    state.draftKeys = {};
    state.clearKeys = {};
    state.settingsDirty = false;
    render();
  }

  async function fetchModelsForChannel(channelId, silent = false) {
    const ch = state.channels[channelId];
    if (!ch) return;
    state.modelLoading[channelId] = true;
    state.modelErrors[channelId] = '';
    render();
    try {
      if (!silent && (state.draftKeys[channelId]?.trim() || state.clearKeys[channelId])) {
        await saveAll(false);
      }
      const data = await bridge.callTool('formation_settings_models', { channelId });
      if (disposed) return;
      if (data.ok && Array.isArray(data.models)) {
        state.channelModels[channelId] = data.models;
        if (Array.isArray(data.providers)) state.dshProviders = data.providers;
        state.modelErrors[channelId] = '';
      } else {
        const msg = data.error?.message || '拉取模型列表失败';
        if (!silent) state.modelErrors[channelId] = msg;
      }
    } catch (e) {
      if (!silent && !disposed) state.modelErrors[channelId] = e.message;
    } finally {
      if (!disposed) {
        state.modelLoading[channelId] = false;
        render();
      }
    }
  }

  async function prefetchAllConfiguredChannels() {
    const targets = Object.entries(state.channels)
      .filter(([, ch]) => ch.type === 'dsh-native' || ch.type === 'openai-codex-cli' || ch.hasApiKey)
      .map(([id]) => id);
    for (let i = 0; i < targets.length; i += 2) {
      if (disposed) return;
      await Promise.all(targets.slice(i, i + 2).map((id) => fetchModelsForChannel(id, true)));
    }
  }

  async function refreshDashboard(silent = false) {
    if (disposed) return;
    if (sessionBound && !state.dashWorkspace) return;
    if (silent && dashboardRead) return;
    dashboardRead?.abort();
    const request = new AbortController();
    dashboardRead = request;
    if (!silent) {
      state.dashLoading = true;
      render();
    }
    try {
      const args = {};
      if (state.dashWorkspace) args.workspaceRoot = state.dashWorkspace;
      if (state.dashPinnedRunId) args.runId = state.dashPinnedRunId;
      const data = await bridge.callTool('formation_dashboard_get', args, {
        signal: request.signal,
        timeout: 10_000,
      });
      if (disposed || dashboardRead !== request || (silent && !canPollDashboard())) return;
      if (data.ok === false) {
        if (!silent) setBanner('error', data.error?.message || '读取编队状态失败');
        return;
      }

      const nextFingerprint = JSON.stringify({
        w: data.workspaceRoot || '',
        rw: data.recentWorkspaces || [],
        rr: data.recentRuns || [],
        r: data.run || null,
        t: data.topology || data.run?.topology || null,
        bb: data.run?.blackboard || data.blackboard || null,
      });
      const changed = nextFingerprint !== state.dashFingerprint;
      const prevRunId = state.dashRun?.runId || '';
      const nextRunId = data.run?.runId || '';
      const wsChanged = (data.workspaceRoot || '') !== state.dashWorkspace;

      state.dashFingerprint = nextFingerprint;
      state.dashWorkspace = data.workspaceRoot || '';
      if (!state.dashWorkspaceInput || !silent) {
        state.dashWorkspaceInput = state.dashWorkspace;
      }
      state.dashRecentWorkspaces = Array.isArray(data.recentWorkspaces) ? data.recentWorkspaces : [];
      state.dashRecentRuns = Array.isArray(data.recentRuns) ? data.recentRuns : [];
      state.dashRun = data.run || null;
      state.dashTopology = normalizeTopology(data);
      state.dashBlackboard = mergeBlackboard(state.dashBlackboard, collectBlackboard(data));
      if (data.run?.budget) {
        state.dashBudgetLive = { ...(state.dashBudgetLive || {}), ...data.run.budget };
      }
      if (wsChanged || prevRunId !== nextRunId) {
        state.dashArtifactPreview = null;
        state.dashApply = null;
        state.dashReportTask = '';
        if (prevRunId !== nextRunId) {
          state.dashBlackboard = [];
          state.dashBlackboardLoadedFor = '';
          state.dashMonitorLog = [];
          state.dashLive.sinceSeq = 0;
        }
      }
      state.dashLastUpdated = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      syncEventStream();
      void maybeLoadBlackboard(state.dashRun);

      const repairKey =
        data.run?.stage === 'REVIEW_BLOCKED' && data.run.review
          ? JSON.stringify([data.workspaceRoot, nextRunId, data.run.review])
          : '';
      if (state.dashRepairKey !== repairKey) {
        state.dashRepairKey = repairKey;
        state.dashManualRepair = false;
        state.dashRepairChecked = Object.create(null);
        state.dashRepairFeedback = Object.create(null);
        const suggestions = Array.isArray(data.run?.suggestedRepairs) ? data.run.suggestedRepairs : [];
        for (const item of suggestions) {
          if (!item?.id || !item.feedback) continue;
          state.dashRepairChecked[item.id] = true;
          state.dashRepairFeedback[item.id] = item.feedback;
        }
      }

      if (!silent || changed) {
        render();
      } else {
        const tsEl = $('dash-updated-at');
        if (tsEl) tsEl.textContent = `更新于 ${state.dashLastUpdated}`;
      }
    } catch (e) {
      if (!disposed && dashboardRead === request && !silent && e.name !== 'AbortError') {
        setBanner('error', `读取编队状态失败：${e.message}`);
      }
    } finally {
      if (dashboardRead === request) {
        dashboardRead = null;
        if (!silent && !disposed) {
          state.dashLoading = false;
          render();
        }
      }
    }
  }

  function syncPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (disposed || !state.dashAutoRefresh || state.activeTab !== 'dashboard') return;
    pollTimer = setInterval(pollDashboard, 2500);
  }

  function queueRender() {
    if (disposed || liveRenderTimer) return;
    liveRenderTimer = setTimeout(() => {
      liveRenderTimer = null;
      if (disposed || state.activeTab !== 'dashboard' || isInputFocused()) return;
      const needsRefresh = liveNeedsRefresh;
      liveNeedsRefresh = false;
      render();
      if (needsRefresh) void refreshDashboard(true);
    }, 60);
  }

  function closeEventStream() {
    if (sseRetryTimer) {
      clearTimeout(sseRetryTimer);
      sseRetryTimer = null;
    }
    if (sseSource) {
      try {
        sseSource.close();
      } catch {
        /* best effort */
      }
      sseSource = null;
    }
  }

  function scheduleSseReconnect() {
    if (disposed || sseRetryTimer) return;
    const delay = Math.min(15000, 1200 * Math.max(1, state.dashLive.attempts + 1));
    sseRetryTimer = setTimeout(() => {
      sseRetryTimer = null;
      syncEventStream(true);
    }, delay);
  }

  function syncEventStream(force = false) {
    if (disposed) return;
    if (state.activeTab !== 'dashboard') return;
    if (typeof EventSource !== 'function' || typeof bridge.eventsUrl !== 'function') return;
    const runId = state.dashRun?.runId || state.dashPinnedRunId || '';
    const key = `${state.dashWorkspace}|${runId}`;
    if (!force && key === sseKey && sseSource) return;
    sseKey = key;
    if (state.dashLive.runId !== runId) {
      state.dashLive.runId = runId;
      state.dashLive.sinceSeq = 0;
      state.dashLive.catchUp = true;
    }
    openEventStream();
  }

  function openEventStream() {
    if (disposed) return;
    if (typeof EventSource !== 'function' || typeof bridge.eventsUrl !== 'function') return;
    closeEventStream();
    const url = bridge.eventsUrl(state.dashRun?.runId || state.dashPinnedRunId || '', state.dashLive.sinceSeq || 0);
    if (!url) return;
    let source;
    try {
      source = new EventSource(url);
    } catch {
      state.dashLive.attempts += 1;
      scheduleSseReconnect();
      return;
    }
    sseSource = source;
    source.onopen = () => {
      if (disposed || sseSource !== source) return;
      state.dashLive.connected = true;
      state.dashLive.attempts = 0;
      state.dashLive.error = '';
      if (state.dashLive.catchUp) {
        state.dashLive.catchUp = false;
        void refreshDashboard(true);
      }
      queueRender();
    };
    source.onmessage = onLiveFrame;
    for (const type of LIVE_EVENT_TYPES) {
      source.addEventListener?.(type, onLiveFrame);
    }
    source.onerror = () => {
      if (sseSource !== source) return;
      try {
        source.close();
      } catch {
        /* best effort */
      }
      sseSource = null;
      state.dashLive.connected = false;
      state.dashLive.attempts += 1;
      state.dashLive.catchUp = true;
      queueRender();
      scheduleSseReconnect();
    };
  }

  function onLiveFrame(event) {
    if (disposed || !event) return;
    let payload = null;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    const type = String(payload.type || event.type || 'message');
    const seq = Number(payload.seq);
    if (Number.isFinite(seq)) state.dashLive.sinceSeq = Math.max(state.dashLive.sinceSeq, seq);
    const eventKey = `${type}|${Number.isFinite(seq) ? seq : ''}|${payload.taskId || payload.childId || ''}`;
    if (Number.isFinite(seq)) {
      if (seenLiveEvents.has(eventKey)) return;
      seenLiveEvents.add(eventKey);
      if (seenLiveEvents.size > 600) seenLiveEvents.clear();
    }
    if (payload.runId && state.dashRun?.runId && payload.runId !== state.dashRun.runId) return;

    if (type === 'stage-change' || type === 'run-start' || type === 'run-end') {
      if (payload.stage && state.dashRun) state.dashRun.stage = payload.stage;
      liveNeedsRefresh = true;
    } else if (type === 'blackboard-update') {
      const raw = payload.entry || payload.data || payload;
      const item = toBlackboardItem(raw, Number.isFinite(seq) ? seq : state.dashBlackboard.length + 1);
      if (item) state.dashBlackboard = mergeBlackboard(state.dashBlackboard, [item]);
    } else if (type === 'budget-update') {
      const budget = payload.budget || payload;
      const live = { ...(state.dashBudgetLive || {}) };
      for (const key of ['calls', 'inputBytes', 'outputTokensReserved']) {
        if (Number.isFinite(Number(budget?.[key]))) live[key] = Number(budget[key]);
      }
      if (payload.limits && typeof payload.limits === 'object' && state.dashRun) {
        state.dashRun.limits = { ...(state.dashRun.limits || {}), ...payload.limits };
      }
      state.dashBudgetLive = live;
    } else if (
      type === 'supervisor-action' ||
      type === 'monitor-action' ||
      type === 'monitor' ||
      type === 'budget-paused' ||
      type === 'budget-grant' ||
      type === 'apply-completed' ||
      type === 'apply-partial'
    ) {
      state.dashMonitorLog = [
        ...state.dashMonitorLog,
        {
          seq: Number.isFinite(seq) ? seq : 0,
          ts: payload.ts || payload.at || '',
          type,
          decision:
            payload.decision ||
            payload.status ||
            (type === 'budget-paused'
              ? 'BUDGET_PAUSED'
              : type === 'budget-grant'
                ? 'BUDGET_GRANT'
                : type.startsWith('apply-')
                  ? type.toUpperCase()
                  : ''),
          message:
            payload.message ||
            payload.summary ||
            payload.reason ||
            (type === 'budget-grant'
              ? `+${payload.addCalls || 0} calls / +${payload.addInputBytes || 0} bytes / +${payload.addOutputTokens || 0} tokens`
              : ''),
        },
      ].slice(-30);
      if (type.startsWith('apply-') || type === 'budget-grant') liveNeedsRefresh = true;
    } else if (
      type.startsWith('tool-workflow/') ||
      type === 'agent-progress' ||
      type === 'agent-message' ||
      type === 'agent-start' ||
      type === 'agent-end' ||
      type === 'agent-error' ||
      type === 'agent-usage' ||
      type === 'test-result' ||
      type === 'task-start' ||
      type === 'task-done' ||
      type === 'task-failed'
    ) {
      const taskId = payload.taskId || payload.childId || '';
      const role = payload.role || '';
      const lanes = state.dashTopology?.lanes || [];
      const lane =
        lanes.find((item) => item.id === taskId || item.laneId === taskId || item.agentId === taskId) ||
        lanes.find((item) => role && item.role === role);
      if (lane) {
        lane.events = [
          ...(lane.events || []),
          { seq: Number.isFinite(seq) ? seq : 0, ts: payload.ts || '', type, message: payload.message || '', taskId },
        ].slice(-50);
        const laneStatus =
          payload.status ||
          (type === 'task-start' || type === 'agent-start'
            ? 'running'
            : type === 'task-done' || type === 'agent-end'
              ? 'completed'
              : type === 'task-failed' || type === 'agent-error'
                ? 'failed'
                : '');
        if (laneStatus) lane.status = laneStatus;
      }
      if (type === 'agent-usage') {
        const live = { ...(state.dashBudgetLive || {}) };
        for (const key of ['calls', 'inputBytes', 'outputTokensReserved']) {
          if (Number.isFinite(Number(payload[key]))) live[key] = Number(payload[key]);
        }
        state.dashBudgetLive = live;
      }
      const nodeStatus =
        payload.status ||
        (type === 'task-start' ? 'running' : type === 'task-done' ? 'completed' : type === 'task-failed' ? 'failed' : '');
      if (taskId && nodeStatus) {
        const node = state.dashTopology?.nodes?.find((item) => String(item.id) === String(taskId));
        if (node) node.status = nodeStatus;
        const runNode = state.dashRun?.nodes?.find((item) => String(item.id) === String(taskId));
        if (runNode) runNode.status = nodeStatus;
      }
      if (
        type === 'tool-workflow/agent-end' ||
        type === 'tool-workflow/run-end' ||
        type === 'task-done' ||
        type === 'task-failed' ||
        type === 'budget-paused'
      ) {
        liveNeedsRefresh = true;
      }
    }
    queueRender();
  }

  async function maybeLoadBlackboard(run) {
    if (disposed || !run?.runId || state.dashBlackboard.length > 0) return;
    if (state.dashBlackboardLoadedFor === run.runId) return;
    state.dashBlackboardLoadedFor = run.runId;
    try {
      const data = await bridge.callTool('blackboard_read', { runId: run.runId, sinceSeq: 0 }, { timeout: 8000 });
      if (disposed || !data || data.ok === false) return;
      if (Array.isArray(data.entries)) {
        state.dashBlackboard = mergeBlackboard(state.dashBlackboard, collectBlackboard({ blackboard: data.entries }));
        queueRender();
      }
    } catch {
      /* blackboard is optional on older hosts */
    }
  }

  async function runIntervention(action) {
    const run = state.dashRun;
    if (!run || !state.dashWorkspace || state.dashBusy) return;
    const workspaceRoot = state.dashWorkspace;
    state.dashBusy = true;
    state.banner = null;
    render();
    let invoked = false;
    try {
      let toolName = '';
      const args = { workspaceRoot, runId: run.runId };
      let okMsg = '';

      if (action === 'run') {
        toolName = 'formation_run';
        args.async = true;
        okMsg = 'Stage 2 已在后台启动，看板将自动实时更新进度。';
      } else if (action === 'cancel') {
        toolName = 'formation_cancel';
        okMsg = '已发送暂停信号。';
      } else if (action === 'resume') {
        toolName = 'formation_resume';
        args.async = true;
        okMsg = '已接续执行，看板将自动实时更新进度。';
      } else if (action === 'auto-repair') {
        toolName = 'formation_resume';
        args.async = true;
        args.autoRoute = true;
        args.autoReview = true;
        args.maxAutoRounds = 2;
        args.reasoningEffort = state.dashReviewEffort || 'high';
        okMsg = '自动修复并复审闭环已在后台启动（最多 2 轮），看板将自动更新进度。';
      } else if (action === 'repair') {
        const repairTasks = (run.nodes || [])
          .filter((n) => state.dashRepairChecked[n.id])
          .map((n) => ({ id: n.id, feedback: String(state.dashRepairFeedback[n.id] || '').trim() }))
          .filter((x) => x.feedback);
        if (repairTasks.length === 0) {
          setBanner('error', '请至少勾选一个节点并填写修改意见后再提交手动修复。');
          return;
        }
        toolName = 'formation_resume';
        args.repairTasks = repairTasks;
        args.async = true;
        okMsg = `手动修复重跑已在后台启动（${repairTasks.map((t) => t.id).join(', ')}），看板将自动实时更新。`;
      } else if (action === 'review') {
        toolName = 'formation_review';
        args.reasoningEffort = state.dashReviewEffort || 'high';
        args.async = true;
        okMsg = 'Stage 3 独立审查已在后台启动，完成后看板将自动刷新结论。';
      } else if (action === 'preview') {
        const mappings = [];
        for (const n of run.nodes || []) {
          for (const o of n.outputs || []) {
            mappings.push({ taskId: n.id, outputPath: o.path });
          }
        }
        if (mappings.length === 0) {
          setBanner('error', '当前没有可导出的隔离区产物。');
          return;
        }
        toolName = 'formation_apply';
        args.previewToWork = true;
        args.dryRun = false;
        args.confirmApply = true;
        args.mappings = mappings;
        okMsg = `已安全导出 ${mappings.length} 个产物到 _work/preview/${run.runId}/。`;
      } else if (action === 'report') {
        toolName = 'formation_report';
        if (state.dashReportTask) args.task = state.dashReportTask;
        okMsg = 'Stage 4 报告生成已启动，完成后看板将自动刷新产物。';
      } else if (action === 'close') {
        toolName = 'formation_close';
        args.reason = 'closed from Formation Console';
        okMsg = '编队已结束，工作区写锁已释放。';
      }

      invoked = true;
      const data = await bridge.callTool(toolName, args, {
        timeout: toolName === 'formation_report' ? 600_000 : 30_000,
      });
      if (disposed) return;
      if (data.ok === false && data.verdict !== 'BLOCK') {
        setBanner('error', data.error?.message || `操作 ${toolName} 失败`);
      } else if (action === 'cancel' && data.cancelled === false) {
        setBanner('info', data.message || '当前没有正在执行的任务。');
      } else if (action === 'report' && Array.isArray(data.reportOutputs)) {
        setBanner(
          'success',
          `Stage 4 报告已生成并通过校验（${data.reportOutputs.length} 个文件，stage ${data.stage || 'REPORT_READY'}）。`
        );
      } else if (data.async && data.stage) {
        if (state.dashWorkspace === workspaceRoot && state.dashRun?.runId === run.runId) {
          state.dashRun.stage = data.stage;
          state.dashRun.isInflight = true;
        }
        setBanner('info', okMsg);
      } else if (action === 'review' && data.verdict === 'BLOCK') {
        setBanner('info', `独立审查结论为 BLOCK（${(data.blocking_issues || []).length} 项阻断问题），可点「自动修复并复审」或展开「手动调整」。`);
      } else {
        if (action === 'close') state.dashConfirmClose = null;
        setBanner('success', okMsg);
      }
    } catch (e) {
      if (!disposed) setBanner('error', `操作失败：${e.message}`);
    } finally {
      if (!disposed) {
        state.dashBusy = false;
        if (invoked) {
          await refreshDashboard(false);
        } else {
          render();
        }
      }
    }
  }

  function splitPathList(value) {
    return String(value || '')
      .split(/[,\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  async function approveBudgetAndResume() {
    const run = state.dashRun;
    if (!run || run.stage !== 'PAUSED' || state.dashBusy) return;
    const draft = state.dashBudgetDraft;
    const addCalls = Math.max(0, Number.parseInt(draft.calls, 10) || 0);
    const addInputBytes = Math.max(0, Math.round((Number(draft.inputKb) || 0) * 1024));
    const addOutputTokens = Math.max(0, Number.parseInt(draft.outputTokens, 10) || 0);
    if (addCalls === 0 && addInputBytes === 0 && addOutputTokens === 0) {
      setBanner('error', '请至少追加一项预算（调用次数、输入字节或输出 tokens）。');
      return;
    }
    state.dashBusy = true;
    state.banner = null;
    render();
    try {
      const args = { runId: run.runId, addCalls, addInputBytes, addOutputTokens };
      if (draft.taskId) args.taskId = draft.taskId;
      const added = await bridge.callTool('formation_budget_add', args, { timeout: 30_000 });
      if (disposed) return;
      if (added.ok === false) {
        setBanner('error', added.error?.message || '追加预算失败');
        return;
      }
      const resumed = await bridge.callTool(
        'formation_resume',
        { runId: run.runId, async: true },
        { timeout: 30_000 }
      );
      if (disposed) return;
      if (resumed.ok === false) {
        setBanner('error', resumed.error?.message || '预算已追加，但续跑请求失败');
      } else {
        setBanner('success', '预算已追加，续跑请求已发送。');
        await refreshDashboard(false);
      }
    } catch (error) {
      if (!disposed) setBanner('error', `预算追加失败：${error.message}`);
    } finally {
      if (!disposed) {
        state.dashBusy = false;
        render();
      }
    }
  }

  async function lockBriefPlan() {
    if (state.dashBusy) return;
    if (!state.brief.confirm) {
      setBanner('error', '请先勾选确认框再锁定计划。');
      return;
    }
    let plan;
    try {
      plan = JSON.parse(String(state.brief.planText || '').trim());
    } catch (error) {
      setBanner('error', `计划 JSON 解析失败：${error.message}`);
      return;
    }
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
      setBanner('error', '计划 JSON 必须是对象。');
      return;
    }
    if (state.brief.mode === 'report-4') {
      const tasks = Array.isArray(plan.tasks) ? plan.tasks : [];
      if (!tasks.some((task) => task && (task.role === 'write' || task.role === 'report'))) {
        setBanner('error', '仅 Stage 4 计划需要包含 write 或 report 任务。');
        return;
      }
      plan.enabledStages = [4];
    } else if (state.brief.mode === 'exec-2-3') {
      plan.enabledStages = [2, 3];
    } else {
      delete plan.enabledStages;
    }

    state.dashBusy = true;
    state.banner = null;
    render();
    try {
      const data = await bridge.callTool(
        'formation_plan_lock',
        {
          userGoal: state.brief.goal || '',
          plan,
          allowedReportOutputs: splitPathList(state.brief.reportOutputs),
          allowedApplyTargets: splitPathList(state.brief.applyTargets),
        },
        { timeout: 60_000 }
      );
      if (disposed) return;
      if (data.ok === false) {
        setBanner('error', data.error?.message || '计划锁定失败');
      } else {
        state.brief.confirm = false;
        state.dashPinnedRunId = '';
        setBanner('success', `计划已锁定：${data.runId || plan.name || ''}。`);
        await refreshDashboard(false);
      }
    } catch (error) {
      if (!disposed) setBanner('error', `计划锁定失败：${error.message}`);
    } finally {
      if (!disposed) {
        state.dashBusy = false;
        render();
      }
    }
  }

  async function openApplyDialog() {
    if (!state.dashRun || state.dashApplyBusy) return;
    const run = state.dashRun;
    const candidates = buildApplyCandidates(run);
    state.dashApply = { candidates, mappings: [], preview: null, previewKey: '', error: '', loading: false };
    if (candidates.length === 0) {
      state.dashApply.error = '当前计划没有显式授权的写回目标（allowedApplyTargets / allowedReportOutputs）。';
      render();
      return;
    }
    if (candidates.some((candidate) => !candidate.targetPath)) {
      state.dashApply.error = '请先为每个产物选择已授权的写回目标，再生成预览。';
      render();
      return;
    }
    await requestApplyPreview();
  }

  async function requestApplyPreview() {
    const run = state.dashRun;
    const dialog = state.dashApply;
    if (!run || !dialog || state.dashApplyBusy) return;
    const mappings = mappingsFromCandidates(dialog.candidates);
    dialog.mappings = mappings;
    dialog.preview = null;
    dialog.previewKey = '';
    if (mappings.length === 0) {
      dialog.error = '请至少选择一个已授权的写回目标。';
      render();
      return;
    }
    dialog.loading = true;
    dialog.error = '';
    render();
    try {
      const data = await bridge.callTool(
        'formation_apply',
        { runId: run.runId, mappings, dryRun: true },
        { timeout: 30_000 }
      );
      if (disposed) return;
      if (!state.dashApply) return;
      if (data.ok === false) {
        state.dashApply.error = data.error?.message || '预览失败';
      } else {
        state.dashApply.preview = data;
        state.dashApply.previewKey = JSON.stringify(mappings);
      }
    } catch (error) {
      if (!disposed && state.dashApply) state.dashApply.error = `预览失败：${error.message}`;
    } finally {
      if (!disposed && state.dashApply) {
        state.dashApply.loading = false;
        render();
      }
    }
  }

  async function confirmApply() {
    const run = state.dashRun;
    const dialog = state.dashApply;
    if (!run || !dialog || !dialog.mappings?.length || state.dashApplyBusy) return;
    if (!dialog.preview || dialog.previewKey !== JSON.stringify(dialog.mappings)) {
      setBanner('error', '请先生成与当前选择一致的写回预览。');
      return;
    }
    state.dashApplyBusy = true;
    render();
    try {
      const args = {
        runId: run.runId,
        mappings: dialog.mappings,
        dryRun: false,
        confirmApply: true,
      };
      if (dialog.preview?.previewToken) args.previewToken = dialog.preview.previewToken;
      const data = await bridge.callTool('formation_apply', args, { timeout: 120_000 });
      if (disposed) return;
      if (data.ok === false) {
        setBanner('error', data.error?.message || '写回失败');
      } else {
        const appliedCount = Array.isArray(data.applied) ? data.applied.length : dialog.mappings.length;
        state.dashApply = null;
        setBanner('success', `已确认写回 ${appliedCount} 个文件。`);
        await refreshDashboard(false);
      }
    } catch (error) {
      if (!disposed) setBanner('error', `写回失败：${error.message}`);
    } finally {
      if (!disposed) {
        state.dashApplyBusy = false;
        render();
      }
    }
  }

  function closeApplyDialog() {
    state.dashApply = null;
    render();
  }

  async function pickFolder() {
    state.dashBusy = true;
    state.banner = null;
    render();
    try {
      const data = await bridge.callTool('formation_dashboard_pick_dir', {});
      if (disposed) return;
      if (data.ok === false) {
        setBanner('error', data.error?.message || '打开文件夹选择框失败');
      } else if (!data.cancelled && data.workspaceRoot) {
        state.dashWorkspace = data.workspaceRoot;
        state.dashWorkspaceInput = data.workspaceRoot;
        state.dashPinnedRunId = '';
        state.dashShowArchived = false;
        state.dashArtifactPreview = null;
        if (Array.isArray(data.recentWorkspaces)) state.dashRecentWorkspaces = data.recentWorkspaces;
        await refreshDashboard(false);
      }
    } catch (e) {
      if (!disposed) setBanner('error', `选择文件夹失败：${e.message}`);
    } finally {
      if (!disposed) {
        state.dashBusy = false;
        render();
      }
    }
  }

  async function openArtifactPreview(taskId, outputPath) {
    if (!state.dashRun || !state.dashWorkspace) return;
    const reqWs = state.dashWorkspace;
    const reqRunId = state.dashRun.runId;
    try {
      const data = await bridge.callTool('formation_dashboard_artifact', {
        workspaceRoot: reqWs,
        runId: reqRunId,
        taskId,
        outputPath,
      });
      if (disposed || state.dashWorkspace !== reqWs || state.dashRun?.runId !== reqRunId) return;
      if (data.ok === false) {
        setBanner('error', data.error?.message || '读取产物预览失败');
        return;
      }
      state.dashArtifactPreview = data;
      state.copiedPreview = false;
      render();
      $('artifact-preview-card')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    } catch (e) {
      if (!disposed) setBanner('error', `读取产物预览失败：${e.message}`);
    }
  }

  async function copyText(text) {
    if (typeof bridge.copyText === 'function') {
      await bridge.copyText(text);
      return;
    }
    await navigator.clipboard.writeText(text);
  }

  async function copyStage4Prompt() {
    if (!state.dashRun || !state.dashWorkspace) return;
    const prompt = `工作区在 ${state.dashWorkspace}，Stage 3 独立审查已通过（runId: ${state.dashRun.runId}），请按 formation-pipeline 核对 formation_status、调用 formation_reporter 完成 Stage 4 报告撰写与本地质检，全部通过后执行 formation_apply 与 formation_close 解锁。`;
    try {
      await copyText(prompt);
      state.copiedStage4 = true;
      render();
      if (stage4Timer) clearTimeout(stage4Timer);
      stage4Timer = setTimeout(() => {
        if (disposed) return;
        state.copiedStage4 = false;
        render();
      }, 1800);
    } catch {
      setBanner('error', '当前环境不支持剪贴板写入，请手动告知对话工作区路径与 runId。');
    }
  }

  async function copyPreviewContent() {
    const content = state.dashArtifactPreview?.content;
    if (content == null) return;
    try {
      await copyText(content);
      state.copiedPreview = true;
      render();
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        if (disposed) return;
        state.copiedPreview = false;
        render();
      }, 1600);
    } catch {
      setBanner('error', '当前环境不支持剪贴板写入，请手动选中复制。');
    }
  }

  async function refreshFromServer() {
    state.busy = true;
    render();
    try {
      const data = await bridge.callTool('formation_settings_get', {});
      if (disposed) return;
      if (data.ok === false) {
        setBanner('error', data.error?.message || '读取配置失败');
      } else {
        applyServerData(data);
      }
    } catch (e) {
      if (!disposed) setBanner('error', `读取配置失败：${e.message}`);
    } finally {
      if (!disposed) {
        state.busy = false;
        render();
      }
    }
    if (!sessionBound) await prefetchAllConfiguredChannels();
  }

  async function saveAll(reset = false) {
    state.busy = true;
    state.banner = null;
    render();
    try {
      let args;
      if (reset) {
        args = { reset: true };
      } else {
        const channelsPayload = {};
        for (const [id, ch] of Object.entries(state.channels)) {
          if (ch.type === 'openai-compatible') {
            channelsPayload[id] = {
              type: 'openai-compatible',
              label: ch.label || id,
              baseUrl: ch.baseUrl || '',
              ...(state.draftKeys[id]?.trim() ? { apiKey: state.draftKeys[id].trim() } : {}),
              ...(state.clearKeys[id] ? { clearApiKey: true } : {}),
            };
          } else if (ch.type === 'dsh-native') {
            channelsPayload[id] = {
              type: 'dsh-native',
              label: ch.label || 'DSH 已配置渠道（复用 DSH 模型配置）',
            };
          } else if (ch.type === 'antigravity-native') {
            channelsPayload[id] = {
              type: 'antigravity-native',
              label: ch.label || 'Antigravity 原生模型（无需 API Key）',
            };
          } else {
            channelsPayload[id] = {
              type: 'openai-codex-cli',
              label: ch.label || 'OpenAI Codex CLI',
              codexPath: ch.codexPath || '',
              reasoningEffort: ch.reasoningEffort || 'high',
            };
          }
        }
        args = {
          channels: channelsPayload,
          roles: state.roles,
          hostRoles: state.hostRoles,
          supervisor: {
            channel: state.supervisor.channel || 'dsh-native',
            model: state.supervisor.model || '',
          },
          defaultTier: state.defaultTier,
          defaultStages: stageModeStages(state.enabledStages),
        };
      }

      const data = await bridge.callTool('formation_settings_save', args);
      if (disposed) return;
      if (data.ok === false) {
        setBanner('error', data.error?.message || '保存失败');
      } else {
        applyServerData(data);
        setBanner('success', reset ? '已恢复默认渠道与模型配置。' : '配置已保存到本地（密钥仅存于 $DSH_HOME/gemini-workflow，不进入模型上下文）。');
      }
    } catch (e) {
      if (!disposed) setBanner('error', `保存失败：${e.message}`);
    } finally {
      if (!disposed) {
        state.busy = false;
        render();
      }
    }
  }

  async function testChannel(channelId) {
    state.testResults[channelId] = { loading: true };
    render();
    try {
      const ch = state.channels[channelId];
      if (state.draftKeys[channelId]?.trim() || state.clearKeys[channelId]) {
        await saveAll(false);
      }
      const roleEntry = Object.values(state.roles).find((r) => r.channel === channelId);
      const data = await bridge.callTool('formation_settings_test', {
        channelId,
        model: roleEntry?.model || '',
      });
      if (disposed) return;
      if (data.ok) {
        const detail =
          ch?.type === 'dsh-native'
            ? `${data.model} 返回 "${data.reply}" (${data.latencyMs}ms)`
            : ch?.type === 'openai-codex-cli'
              ? `${data.version || 'codex'} · ${data.loginStatus || '已登录'} (${data.latencyMs}ms)`
              : `${data.model} 返回 "${data.reply}" (${data.latencyMs}ms)`;
        state.testResults[channelId] = { ok: true, text: `连通正常：${detail}` };
      } else {
        state.testResults[channelId] = {
          ok: false,
          text: `失败：${data.error?.message || data.error || '未知错误'}`,
        };
      }
    } catch (e) {
      if (!disposed) {
        state.testResults[channelId] = { ok: false, text: `失败：${e.message}` };
      }
    }
    if (!disposed) render();
  }

  function applyPreset(presetId) {
    const p = CHANNEL_PRESETS.find((x) => x.id === presetId);
    if (!p) return;
    const idEl = $('new-ch-id');
    const labelEl = $('new-ch-label');
    const urlEl = $('new-ch-url');
    if (idEl) idEl.value = p.id;
    if (labelEl) labelEl.value = p.label;
    if (urlEl) urlEl.value = p.baseUrl;
    $('new-ch-key')?.focus();
  }

  function addCustomChannel() {
    const idEl = $('new-ch-id');
    const labelEl = $('new-ch-label');
    const urlEl = $('new-ch-url');
    const keyEl = $('new-ch-key');

    const id = (idEl?.value || '').trim().toLowerCase();
    const label = (labelEl?.value || '').trim() || id;
    const baseUrl = (urlEl?.value || '').trim();
    const apiKey = (keyEl?.value || '').trim();

    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) {
      setBanner('error', '渠道 ID 仅支持小写字母、数字、- 和 _（例如 deepseek、openrouter）。');
      return;
    }
    if (state.channels[id]) {
      setBanner('error', `渠道 "${id}" 已存在。`);
      return;
    }
    if (!/^https?:\/\/\S+$/i.test(baseUrl)) {
      setBanner('error', '请输入有效的 http(s) Base URL（例如 https://api.deepseek.com/v1）。');
      return;
    }

    state.channels[id] = {
      type: 'openai-compatible',
      label,
      baseUrl: baseUrl.replace(/\/+$/, ''),
      hasApiKey: Boolean(apiKey),
      apiKeySource: apiKey ? 'settings' : 'none',
      apiKeyPreview: apiKey ? '待保存' : '',
    };
    if (apiKey) state.draftKeys[id] = apiKey;
    state.settingsDirty = true;
    if (idEl) idEl.value = '';
    if (labelEl) labelEl.value = '';
    if (urlEl) urlEl.value = '';
    if (keyEl) keyEl.value = '';
    setBanner('info', `已添加渠道 "${id}"，请点击右上角「保存配置」并拉取模型列表。`);
  }

  function removeCustomChannel(id) {
    if (id === 'dsh-native' || id === 'antigravity-native' || id === 'paratera' || id === 'openai-codex-cli') return;
    const usedBy = Object.entries(state.roles)
      .filter(([, r]) => r.channel === id)
      .map(([k]) => k);
    if (usedBy.length > 0) {
      setBanner('error', `无法删除渠道 "${id}"：当前被角色 ${usedBy.join(', ')} 使用，请先切换它们的渠道。`);
      return;
    }
    delete state.channels[id];
    delete state.draftKeys[id];
    delete state.clearKeys[id];
    delete state.testResults[id];
    delete state.channelModels[id];
    state.settingsDirty = true;
    setBanner('info', `已移除渠道 "${id}"，请点击「保存配置」生效。`);
  }

  function buildModelOptionsHtml(channelId, currentModel) {
    const ch = state.channels[channelId];
    if (ch?.type === 'dsh-native' && state.dshProviders.length > 0) {
      const known = new Set(state.dshModels || []);
      let html = '';
      if (currentModel && !known.has(currentModel)) {
        html += `<optgroup label="当前已选"><option value="${esc(currentModel)}" selected>${esc(currentModel)}</option></optgroup>`;
      }
      for (const p of state.dshProviders) {
        if (!Array.isArray(p.models) || p.models.length === 0) continue;
        html += `<optgroup label="${esc(p.label || p.id)} (${esc(p.id)})">${p.models
          .map((m) => `<option value="${esc(m.route)}" ${currentModel === m.route ? 'selected' : ''}>${esc(m.name || m.id)} (${esc(m.id)})</option>`)
          .join('')}</optgroup>`;
      }
      html += `<option value="${CUSTOM_SENTINEL}">手动输入自定义模型...</option>`;
      return html;
    }

    if (ch?.type === 'antigravity-native') {
      const native = state.nativeModels || [];
      let html = '';
      if (currentModel && !native.includes(currentModel)) {
        html += `<optgroup label="当前已选"><option value="${esc(currentModel)}" selected>${esc(currentModel)}</option></optgroup>`;
      }
      if (native.length > 0) {
        html += `<optgroup label="原生模型">${native
          .map(
            (model) =>
              `<option value="${esc(model)}" ${currentModel === model ? 'selected' : ''}>${esc(model)}</option>`
          )
          .join('')}</optgroup>`;
      }
      html += `<option value="${CUSTOM_SENTINEL}">手动输入自定义模型...</option>`;
      return html;
    }

    const recommended = RECOMMENDED_MODELS[channelId] || [];
    const fetched = state.channelModels[channelId] || [];
    const recSet = new Set(recommended);
    const rest = fetched.filter((m) => !recSet.has(m));
    const allKnown = new Set([...recommended, ...fetched]);
    const hasCustomCurrent = currentModel && !allKnown.has(currentModel);

    let html = '';
    if (hasCustomCurrent) {
      html += `<optgroup label="当前已选"><option value="${esc(currentModel)}" selected>${esc(currentModel)}</option></optgroup>`;
    }
    if (recommended.length > 0) {
      html += `<optgroup label="推荐模型">${recommended
        .map((m) => `<option value="${esc(m)}" ${currentModel === m ? 'selected' : ''}>${esc(m)}</option>`)
        .join('')}</optgroup>`;
    }
    if (rest.length > 0) {
      html += `<optgroup label="渠道全部可用模型 (${fetched.length})">${rest
        .map((m) => `<option value="${esc(m)}" ${currentModel === m ? 'selected' : ''}>${esc(m)}</option>`)
        .join('')}</optgroup>`;
    }
    html += `<option value="${CUSTOM_SENTINEL}">手动输入自定义模型...</option>`;
    return html;
  }

  function renderBriefHtml() {
    const modeOptions = STAGE_MODE_OPTIONS.map(
      (mode) => `<option value="${esc(mode.value)}" ${state.brief.mode === mode.value ? 'selected' : ''}>${esc(mode.label)}</option>`
    ).join('');
    return `
      <details class="card add-box brief-card" id="details-brief" ${state.uiOpen.brief ? 'open' : ''}>
        <summary>${icon('play')}<span>执行简报 · 手动锁定计划（2+3 / 仅 4）</span></summary>
        <div class="brief-grid">
          <label class="field">
            <span class="field-label">目标与验收（userGoal）</span>
            <textarea data-brief="goal" id="brief-goal" rows="2" placeholder="用一两句话说明目标、输入边界与验收口径">${esc(state.brief.goal)}</textarea>
          </label>
          <label class="field">
            <span class="field-label">执行模式</span>
            <select data-brief="mode" id="brief-mode">${modeOptions}</select>
          </label>
        </div>
        <div class="brief-grid">
          <label class="field">
            <span class="field-label">allowedReportOutputs（逗号分隔）</span>
            <input data-brief="reportOutputs" id="brief-report-out" value="${esc(state.brief.reportOutputs)}" placeholder="如 report.md, figure.png" />
          </label>
          <label class="field">
            <span class="field-label">allowedApplyTargets（逗号分隔）</span>
            <input data-brief="applyTargets" id="brief-apply-targets" value="${esc(state.brief.applyTargets)}" placeholder="如 src/app.js" />
          </label>
        </div>
        <label class="field">
          <span class="field-label">计划 JSON（plan，可粘贴已审计划）</span>
          <textarea class="mono brief-plan" data-brief="planText" id="brief-plan" rows="12" spellcheck="false">${esc(state.brief.planText)}</textarea>
        </label>
        <label class="check-row">
          <input type="checkbox" data-brief="confirm" id="brief-confirm" ${state.brief.confirm ? 'checked' : ''} />
          <span>我确认按此 JSON 计划锁定，执行与审查会产生模型调用</span>
        </label>
        <div class="actions" style="margin-top:10px">
          <button type="button" class="btn btn-sm" id="btn-brief-template">${icon('file')}<span>载入模板</span></button>
          <button type="button" class="btn btn-sm btn-primary" id="btn-brief-lock" ${state.brief.confirm ? '' : 'disabled'}>${icon('unlock')}<span>锁定计划</span></button>
        </div>
        <p class="meta-text" style="margin:8px 0 0">仅 Stage 4 模式需要计划包含 write/report 任务；Stage 2+3 使用 plan.enabledStages=[2,3]。</p>
      </details>
    `;
  }

  function renderTopologyHtml() {
    const topology = state.dashTopology;
    if (!topology || !Array.isArray(topology.nodes) || topology.nodes.length === 0) return '';
    const svg = buildTopologySvg(topology, `${instanceId}-topo`);
    if (!svg) return '';
    const seqText = topology.asOfSeq ? `asOfSeq ${topology.asOfSeq}` : '';
    return `
      <section class="sec topology-section">
        <div class="sec-head">
          <h2>编队拓扑</h2>
          <span class="meta-text">${esc(seqText)}${seqText ? ' · ' : ''}${state.dashLive.connected ? 'SSE 实时' : '轮询同步'}</span>
        </div>
        <div class="card topology-card">${svg}</div>
      </section>
    `;
  }

  function renderLanesHtml() {
    const lanes = state.dashTopology?.lanes || [];
    if (lanes.length === 0) return '';
    const lanesHtml = lanes
      .map((lane) => {
        const events = (Array.isArray(lane.events) ? lane.events : []).slice(-6).reverse();
        const laneSessionId = String(lane.sessionId || lane.childSessionId || '');
        const eventHtml = events.length
          ? events
              .map(
                (event) =>
                  `<div class="lane-event">${event.ts ? `<span class="lane-time">${esc(String(event.ts).slice(11, 19) || event.ts)}</span>` : ''}<span class="tag tag-subtle">${esc(event.type || 'event')}</span><span>${esc(event.message || event.taskId || '')}</span></div>`
              )
              .join('')
          : '<div class="lane-event lane-empty">暂无事件</div>';
        return `
          <div class="swimlane" data-lane-id="${esc(lane.id || lane.laneId || lane.agentId || lane.name)}" data-swimlane="${esc(lane.name || '')}">
            <div class="swimlane-head">
              <div class="head-left">
                <strong>${esc(lane.name || lane.id)}</strong>
                ${lane.role ? `<code class="tag">${esc(lane.role)}</code>` : ''}
                <span class="badge ${stageBadgeClass(lane.status)}">${esc(lane.status || 'pending')}</span>
              </div>
              <div class="lane-actions">
                <span class="meta-text mono" title="${esc(lane.model || '')}">${esc(lane.model || '未绑定模型')}</span>
                ${laneSessionId ? `<code class="tag lane-session" title="子会话 ID：${esc(laneSessionId)}">${esc(laneSessionId.length > 16 ? `${laneSessionId.slice(0, 16)}…` : laneSessionId)}</code>` : ''}
                ${laneSessionId ? `<button type="button" class="btn btn-sm btn-ghost lane-open" data-lane-open="${esc(lane.id)}" title="在 DSH 中打开该子会话；不支持时会复制会话 ID">${icon('plug')}<span>打开子会话</span></button>` : ''}
              </div>
            </div>
            <div class="lane-events">${eventHtml}</div>
          </div>
        `;
      })
      .join('');
    return `
      <section class="sec">
        <div class="sec-head"><h2>Agent 泳道</h2><span class="meta-text">${lanes.length} 条泳道</span></div>
        <div class="lanes">${lanesHtml}</div>
      </section>
    `;
  }

  function renderBlackboardHtml() {
    const items = state.dashBlackboard;
    if (!Array.isArray(items) || items.length === 0) return '';
    const listHtml = items
      .slice(-12)
      .reverse()
      .map(
        (item) => `
        <div class="blackboard-item" data-blackboard-seq="${esc(item.seq)}">
          <div class="bb-head">
            <span class="badge badge-muted">${esc(item.kind || 'note')}</span>
            <strong class="mono">${esc(item.key || item.topic || 'note')}</strong>
            <span class="meta-text">${esc(item.author || 'agent')}${item.role ? ` · ${esc(item.role)}` : ''}${item.seq ? ` · #${esc(item.seq)}` : ''}</span>
          </div>
          <div class="bb-text">${esc(item.text)}</div>
        </div>
      `
      )
      .join('');
    return `
      <section class="sec">
        <div class="sec-head"><h2>共享黑板</h2><span class="meta-text">${items.length} 条记录</span></div>
        <div class="card blackboard-card"><div class="blackboard-list">${listHtml}</div></div>
      </section>
    `;
  }

  function renderMonitorHtml() {
    const budget = state.dashBudgetLive || state.dashRun?.budget || null;
    const log = state.dashMonitorLog.slice(-8).reverse();
    if (!budget && log.length === 0) return '';
    const fmt = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
    const budgetHtml = budget
      ? `
        <div class="monitor-grid">
          <span class="monitor-chip">调用 <strong>${fmt(budget.calls)}</strong></span>
          <span class="monitor-chip">输入 <strong>${(fmt(budget.inputBytes) / 1024).toFixed(1)} KB</strong></span>
          <span class="monitor-chip">输出预留 <strong>${fmt(budget.outputTokensReserved)}</strong> tok</span>
        </div>`
      : '';
    const logHtml = log.length
      ? log
          .map(
            (entry) =>
              `<div class="monitor-event"><span class="tag tag-subtle">${esc(entry.decision || entry.type)}</span><span>${esc(entry.message || '')}</span>${entry.ts ? `<span class="meta-text">${esc(entry.ts)}</span>` : ''}</div>`
          )
          .join('')
      : '<div class="monitor-event lane-empty">等待 budget-update / supervisor-action 事件</div>';
    return `
      <section class="sec">
        <div class="sec-head"><h2>预算与主控监视</h2><span class="meta-text">${state.dashLive.connected ? '实时事件' : '轮询兜底'}</span></div>
        <div class="card monitor-card">${budgetHtml}<div class="monitor-log">${logHtml}</div></div>
      </section>
    `;
  }

  function renderBudgetApprovalHtml() {
    const run = state.dashRun;
    if (!run || run.stage !== 'PAUSED') return '';
    const draft = state.dashBudgetDraft;
    const taskOptions = `<option value="">全运行预算</option>${(run.nodes || [])
      .map(
        (node) =>
          `<option value="${esc(node.id)}" ${draft.taskId === node.id ? 'selected' : ''}>${esc(node.id)}</option>`
      )
      .join('')}`;
    return `
      <section class="sec" id="budget-approval">
        <div class="card budget-card">
          <div class="card-head">
            <div class="head-left">${icon('save')}<strong>预算追加与续跑</strong><span class="badge badge-warn">PAUSED</span></div>
            <span class="meta-text">确认追加后才会继续执行</span>
          </div>
          <div class="grid-2">
            <label class="field"><span class="field-label">追加调用次数</span><input type="number" min="0" max="1000" data-budget="calls" value="${esc(draft.calls)}" /></label>
            <label class="field"><span class="field-label">追加输入（KB）</span><input type="number" min="0" data-budget="inputKb" value="${esc(draft.inputKb)}" /></label>
            <label class="field"><span class="field-label">追加输出预留（tokens）</span><input type="number" min="0" data-budget="outputTokens" value="${esc(draft.outputTokens)}" /></label>
            <label class="field"><span class="field-label">作用任务（可选）</span><select data-budget="taskId">${taskOptions}</select></label>
          </div>
          <div class="actions" style="margin-top:10px">
            <button type="button" class="btn btn-sm btn-primary" id="btn-budget-approve" ${state.dashBusy ? 'disabled' : ''}>${icon('save')}<span>批准追加预算并续跑</span></button>
          </div>
        </div>
      </section>
    `;
  }

  function renderApplyHtml() {
    const dialog = state.dashApply;
    if (!dialog) return '';
    const rows = dialog.candidates
      .map(
        (candidate) =>
          `<div class="apply-row"><code class="mono">${esc(candidate.taskId)}/${esc(candidate.outputPath)}</code><select data-apply-target="${esc(candidate.key)}"><option value="">— 不写回 —</option>${candidate.options
            .map(
              (target) =>
                `<option value="${esc(target)}" ${candidate.targetPath === target ? 'selected' : ''}>${esc(target)}</option>`
            )
            .join('')}</select></div>`
      )
      .join('');
    const currentMappings = mappingsFromCandidates(dialog.candidates);
    const previewReady =
      Boolean(dialog.preview) && dialog.previewKey === JSON.stringify(currentMappings);
    return `
      <section class="sec" id="apply-panel">
        <div class="card apply-card">
          <div class="card-head">
            <div class="head-left">${icon('export')}<strong>确认写回工作区</strong><span class="tag">${currentMappings.length} / ${dialog.candidates.length} 个已选</span></div>
            <div class="actions"><button type="button" class="btn btn-sm btn-ghost" id="btn-apply-cancel">${icon('x')}<span>取消</span></button></div>
          </div>
          ${rows || '<div class="meta-text">没有显式授权的写回映射。</div>'}
          ${dialog.loading ? '<div class="callout callout-info">正在生成写回预览...</div>' : ''}
          ${dialog.error ? `<div class="callout callout-err">${icon('alert')}<span>${esc(dialog.error)}</span></div>` : ''}
          ${previewReady ? `<div class="callout callout-ok">${icon('checkCircle')}<span>预览已生成，请核对目标路径后确认写回。</span></div>` : ''}
          <div class="actions" style="margin-top:10px">
            <button type="button" class="btn btn-sm" id="btn-apply-preview" ${state.dashApplyBusy || dialog.loading || currentMappings.length === 0 ? 'disabled' : ''}>${icon('refresh')}<span>生成写回预览</span></button>
            <button type="button" class="btn btn-sm btn-danger" id="btn-apply-confirm" ${state.dashApplyBusy || dialog.loading || !previewReady ? 'disabled' : ''}>${icon('save')}<span>确认写回</span></button>
          </div>
        </div>
      </section>
    `;
  }

  function renderDashboardHtml() {
    const run = state.dashRun;
    const wsOptions = state.dashRecentWorkspaces
      .map((p) => `<option value="${esc(p)}" ${p === state.dashWorkspace ? 'selected' : ''}>${esc(p)}</option>`)
      .join('');
    const runOptions = state.dashRecentRuns
      .map(
        (r) =>
          `<option value="${esc(r.runId)}" ${r.runId === state.dashPinnedRunId ? 'selected' : ''}>${esc(r.name)} (${esc(r.stage)}${r.active ? ' · 活跃' : ''})</option>`
      )
      .join('');
    const briefCard = renderBriefHtml();

    const selectorCard = sessionBound && !state.dashWorkspace
      ? ''
      : state.dashWorkspace && (sessionBound || !state.dashWsExpanded)
        ? `
      <div class="card card-compact ws-bar">
        <div class="ws-bar-path">${icon('folder')}<span class="mono" title="${esc(state.dashWorkspace)}">${esc(state.dashWorkspace)}</span></div>
        <div class="actions">
          ${runOptions ? `<select id="dash-run-select" class="select-sm"><option value="" ${!state.dashPinnedRunId ? 'selected' : ''}>跟随当前运行</option>${runOptions}</select>` : ''}
          ${sessionBound ? '' : `<button type="button" class="btn btn-sm btn-ghost" id="btn-ws-expand" title="更换工作区">${icon('refresh')}<span>更换</span></button>`}
        </div>
      </div>
    `
        : `
      <div class="card card-compact ws-card">
        <div class="ws-grid">
          <div class="field">
            <span class="field-label">工作区目录</span>
            <div class="input-group">
              <input id="dash-ws-input" type="text" value="${esc(state.dashWorkspaceInput)}" placeholder="选择文件夹或粘贴工作区路径，回车加载" />
              <button type="button" class="btn btn-sm" id="btn-dash-pick" title="选择本地文件夹" ${state.dashBusy ? 'disabled' : ''}>${icon('folder')}<span>浏览</span></button>
              <button type="button" class="btn btn-sm" id="btn-dash-load" ${state.dashLoading ? 'disabled' : ''}>加载</button>
            </div>
          </div>
          <div class="field">
            <span class="field-label">快速切换</span>
            <div class="input-group">
              <select id="dash-ws-select" style="flex:1.15">
                <option value="">${wsOptions ? '最近工作区...' : '暂无已保存工作区'}</option>
                ${wsOptions}
              </select>
              ${runOptions ? `<select id="dash-run-select" style="flex:1"><option value="" ${!state.dashPinnedRunId ? 'selected' : ''}>跟随当前运行</option>${runOptions}</select>` : ''}
            </div>
          </div>
        </div>
      </div>
    `;

    const guideCard = `
      <div class="card guide-card">
        <div class="guide-head">
          <span class="section-icon">${icon('layers')}</span>
          <div>
            <div class="guide-title">${state.dashWorkspace ? '当前工作区暂无活跃编队' : '如何开始使用 Formation Console'}</div>
            <div class="guide-sub">在对话区发起任务，锁定计划后本看板会自动同步进度与产物</div>
          </div>
        </div>
        <div class="guide-steps">
          <div class="guide-step">
            <span class="guide-num">1</span>
            <div>
              <strong>规划并锁定即停（只花规划主控）</strong>
              <p>在 DSH 对话框用规划模型对齐方案、派发 <code class="tag">formation_scout</code> 摸底并调用 <code class="tag">formation_plan_lock</code> 锁定计划，锁完即停。</p>
            </div>
          </div>
          <div class="guide-step">
            <span class="guide-num">2</span>
            <div>
              <strong>控制台一键跑执行与审查（0 对话消耗）</strong>
              <p>在此看板直接点按钮启动 Stage 2、预览产物、触发独立 Review 或局部修复，不消耗主对话上下文。</p>
            </div>
          </div>
          <div class="guide-step">
            <span class="guide-num">3</span>
            <div>
              <strong>切回报告模型轻装成稿</strong>
              <p>审查通过后切换或新开报告模型对话，一键复制 Stage 4 接手指令完成质检、合并与解锁。</p>
            </div>
          </div>
        </div>
      </div>
    `;

    if (!run) {
      return `${selectorCard}${briefCard}${guideCard}`;
    }

    const isArchivedRun = !run.isActive || run.stage === 'CLOSED';
    if (isArchivedRun && !state.dashShowArchived) {
      const totalRuns = state.dashRecentRuns.length || 1;
      return `
        ${selectorCard}
        ${briefCard}
        ${guideCard}
        <div class="card card-compact archive-bar">
          <div class="head-left">
            <span class="badge badge-muted">已归档</span>
            <strong>${esc(run.name)}</strong>
            <code class="tag">${esc(run.runId)}</code>
            <span class="meta-text">共 ${totalRuns} 条历史记录</span>
          </div>
          <button type="button" class="btn btn-sm" id="btn-expand-archived">展开查看详情</button>
        </div>
      `;
    }

    const stepIdx = stageStepIndex(run.stage);
    const steps = [
      { idx: 1, label: 'Stage 1', title: '规划锁定' },
      { idx: 2, label: 'Stage 2', title: '隔离执行' },
      { idx: 3, label: 'Stage 3', title: '独立审查' },
      { idx: 4, label: 'Stage 4', title: '报告落盘' },
    ];
    const stepperHtml = steps
      .map((s) => {
        const isDone = stepIdx > s.idx || (run.stage === 'CLOSED' && s.idx === 4);
        const isCurrent = !isDone && stepIdx === s.idx;
        const isErr = isCurrent && (run.stage === 'REVIEW_BLOCKED' || run.stage === 'FAILED');
        let cls = 'step-item';
        if (isDone) cls += ' step-done';
        else if (isErr) cls += ' step-err';
        else if (isCurrent) cls += ' step-active';

        const marker = isDone ? icon('check') : isErr ? icon('x') : `<span>${s.idx}</span>`;
        return `
          <div class="${cls}">
            <span class="step-num">${marker}</span>
            <div class="step-text">
              <span class="step-kicker">${esc(s.label)}</span>
              <span class="step-title">${esc(s.title)}</span>
            </div>
          </div>
        `;
      })
      .join('');

    const b = state.dashBudgetLive ? { ...(run.budget || {}), ...state.dashBudgetLive } : run.budget || {};
    const lim = run.limits || {};
    const kbUsed = Number(((b.inputBytes || 0) / 1024).toFixed(1));
    const kbMax = Math.round((lim.maxTotalInputBytes || 655360) / 1024);
    const outUsed = b.outputTokensReserved || 0;
    const outMax = lim.maxTotalReservedOutputTokens || 0;
    const fmtTok = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
    const outMaxLabel = outMax > 0 ? fmtTok(outMax) : '—';

    const maxRepairs = Number(run.maxReviewRepairs || 3);
    const suggestedRepairs = Array.isArray(run.suggestedRepairs) ? run.suggestedRepairs : [];
    const canRepair = run.stage === 'REVIEW_BLOCKED' && (run.reviewRepairs || 0) < maxRepairs && suggestedRepairs.length > 0;
    const selectedRepairCount = (run.nodes || []).filter(
      (n) => state.dashRepairChecked[n.id] && String(state.dashRepairFeedback[n.id] || '').trim()
    ).length;

    const leftCtrls = [];
    const rightCtrls = [];
    const canReport = run.stage === 'REVIEW_PASSED' || isReportOnlyPlanned(run);
    const reportTasks = (run.nodes || []).filter(
      (node) => node.role === 'write' || node.role === 'report' || /report/i.test(String(node.id || ''))
    );
    const reportTaskSelect =
      canReport && reportTasks.length > 1
        ? `<select id="dash-report-task" class="select-sm" title="选择报告任务"><option value="">报告任务：自动</option>${reportTasks
            .map(
              (node) =>
                `<option value="${esc(node.id)}" ${state.dashReportTask === node.id ? 'selected' : ''}>${esc(node.id)}</option>`
            )
            .join('')}</select>`
        : '';
    const reportButton = `<button class="btn btn-sm btn-primary" data-dash-act="report" ${state.dashBusy || run.isInflight ? 'disabled' : ''}>${icon('file')}<span>生成 Stage 4 报告</span></button>`;

    if (run.stage === 'PLANNED') {
      if (isReportOnlyPlanned(run)) {
        leftCtrls.push(reportTaskSelect);
        leftCtrls.push(reportButton);
      } else {
        leftCtrls.push(`<button class="btn btn-sm btn-primary" data-dash-act="run" ${state.dashBusy || run.isInflight ? 'disabled' : ''}>${icon('play')}<span>启动 Stage 2 执行</span></button>`);
      }
    }
    if (run.stage === 'PAUSED' || run.stage === 'FAILED' || run.stage === 'CANCELLED') {
      leftCtrls.push(`<button class="btn btn-sm btn-primary" data-dash-act="resume" ${state.dashBusy || run.isInflight ? 'disabled' : ''}>${icon('rotate')}<span>${run.stage === 'PAUSED' ? '继续执行' : '断点续跑'}</span></button>`);
    }
    if (run.stage === 'EXECUTED' || run.stage === 'REVIEW_BLOCKED') {
      leftCtrls.push(`
        <select id="dash-effort-select" class="select-sm" title="独立审查推理深度">
          ${['low', 'medium', 'high', 'xhigh', 'max'].map((e) => `<option value="${e}" ${state.dashReviewEffort === e ? 'selected' : ''}>审查深度: ${e}</option>`).join('')}
        </select>
      `);
      if (run.stage === 'REVIEW_BLOCKED' && canRepair) {
        leftCtrls.push(`<button class="btn btn-sm btn-primary" data-dash-act="auto-repair" ${state.dashBusy || run.isInflight ? 'disabled' : ''}>${icon('wrench')}<span>自动修复并复审</span></button>`);
        leftCtrls.push(`<button class="btn btn-sm" id="btn-toggle-manual-repair" type="button">${state.dashManualRepair ? '收起手动调整' : '手动调整'}</button>`);
        if (state.dashManualRepair) {
          leftCtrls.push(`<button class="btn btn-sm btn-accent" data-dash-act="repair" ${state.dashBusy || run.isInflight ? 'disabled' : ''}>${icon('wrench')}<span id="dash-submit-repair-label">提交手动修复${selectedRepairCount > 0 ? ` (${selectedRepairCount})` : ''}</span></button>`);
        }
        leftCtrls.push(`<button class="btn btn-sm" data-dash-act="review" ${state.dashBusy || run.isInflight ? 'disabled' : ''}>${icon('shield')}<span>仅重新审查</span></button>`);
      } else {
        leftCtrls.push(`<button class="btn btn-sm btn-primary" data-dash-act="review" ${state.dashBusy || run.isInflight ? 'disabled' : ''}>${icon('shield')}<span>触发独立 Review</span></button>`);
      }
      leftCtrls.push(`<button class="btn btn-sm" data-dash-act="preview" ${state.dashBusy || run.isInflight ? 'disabled' : ''}>${icon('export')}<span>导出到 _work/preview</span></button>`);
    }
    if (run.stage === 'REVIEW_PASSED') {
      leftCtrls.push(`<button class="btn btn-sm" data-dash-act="preview" ${state.dashBusy || run.isInflight ? 'disabled' : ''}>${icon('export')}<span>导出到 _work/preview</span></button>`);
      leftCtrls.push(`<button type="button" class="btn btn-sm" id="btn-apply-changes" ${state.dashBusy || run.isInflight ? 'disabled' : ''}>${icon('export')}<span>应用写回…</span></button>`);
      leftCtrls.push(reportTaskSelect);
      leftCtrls.push(reportButton);
    }
    if (run.stage === 'REPORT_READY') {
      leftCtrls.push(`<button class="btn btn-sm" data-dash-act="preview" ${state.dashBusy || run.isInflight ? 'disabled' : ''}>${icon('export')}<span>导出到 _work/preview</span></button>`);
      leftCtrls.push(`<button type="button" class="btn btn-sm" id="btn-apply-changes" ${state.dashBusy || run.isInflight ? 'disabled' : ''}>${icon('export')}<span>应用写回…</span></button>`);
    }
    if (run.canCancel ?? run.isInflight) {
      rightCtrls.push(`<button class="btn btn-sm" data-dash-act="cancel" ${state.dashBusy ? 'disabled' : ''}>${icon('stop')}<span>暂停（保留进度）</span></button>`);
    }
    if (run.isActive && run.stage !== 'CLOSED') {
      const armed = state.dashConfirmClose === run.runId;
      rightCtrls.push(
        armed
          ? `<button class="btn btn-sm btn-danger" data-dash-act="close" ${state.dashBusy ? 'disabled' : ''}>${icon('unlock')}<span>确认永久结束并解锁</span></button>`
          : `<button class="btn btn-sm btn-danger-subtle" id="btn-arm-close" type="button" ${state.dashBusy ? 'disabled' : ''}>${icon('unlock')}<span>结束并解锁</span></button>`
      );
    }

    let nextStepText = '';
    let nextStepTone = 'callout-info';
    let elapsedHtml = '';
    if (run.stage === 'PLANNED') {
      nextStepText = '下一步：确认节点与声明产物后，点击「启动 Stage 2 执行」。';
    } else if (run.stage === 'RUNNING') {
      if (run.autoRepair?.active) {
        const targets = (Array.isArray(run.autoRepair.targetTasks) ? run.autoRepair.targetTasks.join('、') : '') || '受影响节点';
        nextStepText = `自动修复闭环第 ${run.autoRepair.round}/${run.autoRepair.maxRounds} 轮 · 正在接续沙箱增量修复：${targets}（未受影响节点自动复用）。`;
      } else {
        nextStepText = 'Stage 2 正在并行执行中，完成后即可提交独立审查。';
      }
    } else if (run.stage === 'PAUSED') {
      nextStepText = '这一步工作量较大，已稳步推进并保存检查点；点击「继续执行」即可接着收尾，前面完成的节点不会重跑。';
    } else if (run.stage === 'EXECUTED') {
      nextStepText = 'Stage 2 产物已全部就绪。下一步：点击「触发独立 Review」交由独立模型只读复核。';
      nextStepTone = 'callout-ok';
    } else if (run.stage === 'REVIEWING') {
      const elapsed = formatElapsed(run.reviewProgress?.startedAt);
      const act = run.reviewProgress?.lastAction || '正在读取审查包并核验产物…';
      const prefix = run.autoRepair?.active ? `自动修复闭环第 ${run.autoRepair.round}/${run.autoRepair.maxRounds} 轮 · ` : '';
      nextStepText = `${prefix}正在独立审查：${act}`;
      if (elapsed) elapsedHtml = `（已用时 <span id="dash-review-elapsed">${esc(elapsed)}</span>）`;
    } else if (run.stage === 'REVIEW_BLOCKED') {
      const cnt = (run.review?.blocking_issues || []).length;
      const targets = suggestedRepairs.map((r) => r.id).join('、');
      if (canRepair) {
        nextStepText = `已定位 ${cnt} 项阻断问题${targets ? `（涉及 ${targets}）` : ''}。推荐直接点「自动修复并复审」，系统将接续沙箱成果增量修改并自动复审。`;
      } else if ((run.reviewRepairs || 0) >= maxRepairs) {
        nextStepText = `已用完本轮 ${maxRepairs} 次审查修复机会，请查看下方阻断项并决定是否重新规划。`;
        nextStepTone = 'callout-err';
      } else {
        nextStepText = '当前阻断意见不可用，请重新审查后再发起修复。';
      }
    } else if (run.stage === 'REVIEW_PASSED') {
      nextStepText = '独立审查已通过！下一步：切回或新开 Gemini 会话完成 Stage 4 质检、成稿与落盘。';
      nextStepTone = 'callout-ok';
    } else if (run.stage === 'FAILED' || run.stage === 'CANCELLED') {
      nextStepText = '执行已中断，已完成的节点与沙箱成果已保留；点击「断点续跑」可从断点继续。';
    }
    const reviewEventsHtml =
      run.stage === 'REVIEWING' && Array.isArray(run.reviewProgress?.events) && run.reviewProgress.events.length
        ? `<div class="meta-text" style="margin-top:6px;line-height:1.5">${run.reviewProgress.events
            .filter((ev) => typeof ev?.action === 'string' && ev.action)
            .slice(-4)
            .map((ev) => `<div>· ${esc(ev.action)}</div>`)
            .join('')}</div>`
        : '';
    const nextStepBarHtml = nextStepText
      ? `<div class="callout ${nextStepTone}" style="margin:10px 0 8px;flex-direction:column;align-items:flex-start;gap:2px"><div><strong>${esc(nextStepText)}${elapsedHtml}</strong></div>${reviewEventsHtml}</div>`
      : '';

    const allNodes = run.nodes || [];
    const completedCount = allNodes.filter((n) => n.status === 'completed').length;

    const nodesHtml = allNodes
      .map((n) => {
        const routeStr = n.route ? `${n.route.provider} / ${n.route.model}` : '未配置';
        const depStr = (n.dependsOn || []).length ? `依赖: ${n.dependsOn.join(', ')}` : '无前置依赖';
        const filesHtml = (n.outputs || []).length
          ? n.outputs
              .map((o) => {
                const isOpen =
                  state.dashArtifactPreview &&
                  state.dashArtifactPreview.taskId === n.id &&
                  state.dashArtifactPreview.outputPath === o.path;
                return `<button type="button" class="chip-btn ${isOpen ? 'chip-active' : ''}" data-preview-task="${esc(n.id)}" data-preview-path="${esc(o.path)}">${icon('file')}<span>${esc(o.path)}</span><span class="chip-meta">${(o.bytes / 1024).toFixed(1)} KB</span></button>`;
              })
              .join('')
          : `<span class="tag">声明输出: ${(n.declaredOutputs || []).map((p) => esc(p)).join(', ')}</span>`;

        const isPausedErr = n.status === 'paused' || n.error?.code === 'EPAUSED';
        const errHtml = n.error
          ? isPausedErr
            ? `<div class="callout callout-info">${icon('rotate')}<span>${esc(n.error.message)}</span></div>`
            : `<div class="callout callout-err">${icon('alert')}<span>[${esc(n.error.code)}] ${esc(n.error.message)}</span></div>`
          : '';
        const sumHtml = n.summary ? `<div class="role-duty" style="margin:6px 0 4px">${esc(n.summary)}</div>` : '';
        const repairBox =
          canRepair && state.dashManualRepair
            ? `
            <div class="repair-box">
              <label class="check-row" style="margin-top:0">
                <input type="checkbox" data-repair-check="${esc(n.id)}" ${state.dashRepairChecked[n.id] ? 'checked' : ''} />
                <span>勾选局部重跑 <code>${esc(n.id)}</code>（未勾选节点直接复用缓存）</span>
              </label>
              <textarea rows="2" data-repair-text="${esc(n.id)}" placeholder="填写针对该节点的修改意见（已自动从 Review 阻断项预填）">${esc(state.dashRepairFeedback[n.id] || '')}</textarea>
            </div>
          `
          : '';

        return `
          <div class="node-card ${nodeAccentClass(n.status)}">
            <div class="role-card-head">
              <div class="head-left">
                <strong class="role-name mono">${esc(n.id)}</strong>
                <code class="tag">${esc(n.role)}</code>
                <span class="badge ${stageBadgeClass(n.status)}">${n.status === 'running' ? '<span class="pulse-dot"></span>' : ''}${esc(n.status)}</span>
                <span class="tag tag-subtle">${esc(routeStr)}</span>
              </div>
              <span class="meta-text">${esc(depStr)} · ${esc(n.attempts)} 次</span>
            </div>
            ${sumHtml}
            <div class="chip-row">${filesHtml}</div>
            ${errHtml}
            ${repairBox}
          </div>
        `;
      })
      .join('');

    let reviewHtml = '';
    if (run.review) {
      const rev = run.review;
      const blockingIssues = Array.isArray(rev.blocking_issues) ? rev.blocking_issues.filter(Boolean) : [];
      const blockingHtml = blockingIssues.length
        ? `<div class="issue-list">${blockingIssues
            .map(
              (x) => `
                <div class="issue-item">
                  <div class="issue-head">
                    <code class="tag">${esc(x.location)}</code>
                    <span class="issue-title">${esc(x.issue)}</span>
                  </div>
                  <div class="issue-meta"><strong>影响：</strong>${esc(x.impact)}</div>
                  <div class="issue-meta"><strong>建议：</strong>${esc(x.fix)}</div>
                </div>
              `
            )
            .join('')}</div>`
        : rev.verdict === 'PASS'
          ? `<div class="callout callout-ok">${icon('checkCircle')}<span>无阻断问题，所有核验项已通过。</span></div>`
          : '';
      const truncHtml =
        Array.isArray(rev.truncated) && rev.truncated.length
          ? `<div class="callout callout-err">${icon('alert')}<span>审查截断告警：${esc(rev.truncated.join('；'))}</span></div>`
          : '';
      reviewHtml = `
        <section class="sec">
          <div class="sec-head">
            <h2>独立审查结果 (Stage 3)</h2>
          </div>
          <div class="card">
            <div class="card-head">
              <div class="head-left">
                <span class="badge ${rev.verdict === 'PASS' ? 'badge-ok' : 'badge-danger'}">${esc(rev.verdict)}</span>
                <code class="tag">${esc(rev.reviewer || '')}</code>
              </div>
              <span class="meta-text">${esc(rev.reviewedAt || '')}</span>
            </div>
            <div class="review-summary">${esc(rev.summary || '')}</div>
            ${truncHtml}
            ${blockingHtml}
          </div>
        </section>
      `;
    }

    let previewHtml = '';
    if (state.dashArtifactPreview) {
      const p = state.dashArtifactPreview;
      const lineCount = String(p.content || '').split(/\r?\n/).length;
      previewHtml = `
        <section class="sec" id="artifact-preview-card">
          <div class="card preview-card">
            <div class="card-head">
              <div class="head-left">
                ${icon('file')}
                <strong class="mono">${esc(p.taskId)}/${esc(p.outputPath)}</strong>
                <span class="tag">${(p.bytes / 1024).toFixed(1)} KB · ${lineCount} 行${p.truncated ? '（已截断前 24 KB）' : ''}</span>
              </div>
              <div class="actions">
                <button type="button" class="btn btn-sm" id="btn-copy-preview">${state.copiedPreview ? `${icon('check')}<span>已复制</span>` : `${icon('copy')}<span>复制</span>`}</button>
                <button type="button" class="btn btn-sm btn-ghost" id="btn-close-preview">${icon('x')}<span>关闭</span></button>
              </div>
            </div>
            <pre class="code-preview">${esc(p.content)}</pre>
          </div>
        </section>
      `;
    }

    const stage4Hint =
      run.stage === 'REVIEW_PASSED'
        ? `<div class="callout callout-ok" style="margin-bottom:12px;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
             <div class="head-left" style="flex:1;min-width:220px">${icon('checkCircle')}<span>独立审查已通过，闸门已解锁。可在 DSH 切至报告模型轻装完成 Stage 4 成稿、质检与解锁。</span></div>
             <button type="button" class="btn btn-sm" id="btn-copy-stage4">${state.copiedStage4 ? `${icon('check')}<span>已复制接手指令</span>` : `${icon('copy')}<span>复制 Stage 4 接手指令</span>`}</button>
           </div>`
        : run.stage === 'REPORT_READY'
          ? `<div class="callout callout-ok" style="margin-bottom:12px">
               ${icon('checkCircle')}<span>报告已生成（REPORT_READY）。核对报告产物后，可在上方「应用写回…」确认写回授权路径。</span>
             </div>`
          : '';

    const reportOutputs = Array.isArray(run.reportOutputs) ? run.reportOutputs : [];
    const reportOutputsHtml = reportOutputs.length
      ? `
        <section class="sec">
          <div class="sec-head"><h2>报告产物（Stage 4）</h2><span class="meta-text">${reportOutputs.length} 个文件</span></div>
          <div class="card"><div class="chip-row">${reportOutputs
            .map((raw) => {
              const output = typeof raw === 'string' ? { path: raw } : raw || {};
              const bytes = Number(output.bytes) || 0;
              return `<button type="button" class="chip-btn" data-preview-task="report" data-preview-path="${esc(output.path)}">${icon('file')}<span>${esc(output.path)}</span>${bytes ? `<span class="chip-meta">${(bytes / 1024).toFixed(1)} KB</span>` : ''}</button>`;
            })
            .join('')}</div></div>
        </section>
      `
      : '';

    return `
      ${selectorCard}
      ${briefCard}
      <div class="card run-hero">
        <div class="card-head">
          <div class="head-left">
            <strong class="run-title">${esc(run.name)}</strong>
            <code class="tag">${esc(run.runId)}</code>
            <span class="badge ${stageBadgeClass(run.stage)}">${run.stage === 'RUNNING' ? '<span class="pulse-dot"></span>' : ''}${esc(formatStageLabel(run.stage))}</span>
          </div>
          <div class="actions">
            <span class="meta-text" id="dash-updated-at">${state.dashLastUpdated ? `更新于 ${esc(state.dashLastUpdated)}` : ''}</span>
            ${isArchivedRun ? `<button type="button" class="btn btn-sm btn-ghost" id="btn-collapse-archived">收起历史记录</button>` : ''}
          </div>
        </div>
        <div class="stepper">${stepperHtml}</div>
        <div class="metrics-grid">
          ${renderMetricBar('节点调用', `${b.calls || 0} / ${lim.maxCalls || 12}`, b.calls || 0, lim.maxCalls || 12)}
          ${renderMetricBar('累计输入', `${kbUsed} / ${kbMax} KB`, kbUsed, kbMax)}
          ${renderMetricBar('输出预留', `${fmtTok(outUsed)} / ${outMaxLabel}`, outUsed, outMax || 1)}
          ${renderMetricBar('审查修复', `${run.reviewRepairs || 0} / ${maxRepairs}`, run.reviewRepairs || 0, maxRepairs)}
        </div>
        ${nextStepBarHtml}
        ${run.lastError && !allNodes.some((n) => n.error) ? `<div class="callout callout-err">${esc(run.lastError)}</div>` : ''}
        ${
          leftCtrls.length || rightCtrls.length
            ? `<div class="action-bar">
                <div class="actions">${leftCtrls.join('')}</div>
                <div class="actions">${rightCtrls.join('')}</div>
              </div>`
            : ''
        }
      </div>
      ${stage4Hint}
      ${renderApplyHtml()}
      ${renderTopologyHtml()}
      ${renderLanesHtml()}
      ${renderBlackboardHtml()}
      ${renderMonitorHtml()}
      ${renderBudgetApprovalHtml()}
      <section class="sec">
        <div class="sec-head">
          <h2>DAG 节点与产物</h2>
          <span class="meta-text">${completedCount} / ${allNodes.length} 已完成</span>
        </div>
        <div class="node-list">${nodesHtml}</div>
      </section>
      ${reportOutputsHtml}
      ${previewHtml}
      ${reviewHtml}
    `;
  }

  function buildSupervisorOptionsHtml(current) {
    const presets = state.supervisorPresets || [];
    const models = state.dshModels || [];
    const known = new Set([...presets, ...models]);
    let html = '';
    if (current && !known.has(current)) {
      html += `<optgroup label="当前已选"><option value="${esc(current)}" selected>${esc(current)}</option></optgroup>`;
    }
    if (presets.length > 0) {
      html += `<optgroup label="主控预设">${presets
        .map((model) => `<option value="${esc(model)}" ${current === model ? 'selected' : ''}>${esc(model)}</option>`)
        .join('')}</optgroup>`;
    }
    if (models.length > 0) {
      html += `<optgroup label="DSH 可用模型">${models
        .map((model) => `<option value="${esc(model)}" ${current === model ? 'selected' : ''}>${esc(model)}</option>`)
        .join('')}</optgroup>`;
    }
    html += `<option value="${CUSTOM_SENTINEL}">手动输入自定义模型...</option>`;
    return html;
  }

  function renderSettingsHtml() {
    const callableChannelIds = Object.keys(state.channels).filter(
      (id) => state.channels[id]?.type !== 'antigravity-native'
    );
    const hostChannelIds = Object.keys(state.channels);

    const channelsHtml = callableChannelIds
      .map((id) => {
        const ch = state.channels[id];
        const testRes = state.testResults[id];
        const isBuiltin = id === 'dsh-native' || id === 'antigravity-native' || id === 'paratera' || id === 'openai-codex-cli';
        const fetchedCount = (state.channelModels[id] || []).length;
        const isLoadingModels = Boolean(state.modelLoading[id]);
        const modelErr = state.modelErrors[id];
        const showKey = Boolean(state.keyVisible[id]);

        const modelsBadge = isLoadingModels
          ? `<span class="badge badge-muted">拉取模型中...</span>`
          : fetchedCount > 0
            ? `<span class="badge badge-info">${fetchedCount} 个模型</span>`
            : '';

        const testHtml = testRes
          ? testRes.loading
            ? `<div class="callout callout-muted">正在测试连通性...</div>`
            : `<div class="callout ${testRes.ok ? 'callout-ok' : 'callout-err'}">${icon(testRes.ok ? 'checkCircle' : 'alert')}<span>${esc(testRes.text)}</span></div>`
          : '';
        const errHtml = modelErr ? `<div class="callout callout-err">${icon('alert')}<span>${esc(modelErr)}</span></div>` : '';

        if (ch.type === 'dsh-native') {
          return `
            <div class="card card-compact">
              <div class="card-head" style="margin-bottom:${errHtml || testHtml ? '8px' : '0'}">
                <div class="head-left">
                  <strong>${esc(ch.label || id)}</strong>
                  <code class="tag">${esc(id)}</code>
                  <span class="badge badge-host">DSH 原生 · 复用 DSH 密钥</span>
                  ${modelsBadge}
                </div>
                <div class="actions">
                  <button class="btn btn-sm" data-action="fetch-models" data-ch="${esc(id)}" ${state.busy || isLoadingModels ? 'disabled' : ''}>${icon('refresh', isLoadingModels ? 'spin' : '')}<span>刷新 DSH 模型</span></button>
                  <button class="btn btn-sm" data-action="test" data-ch="${esc(id)}" ${state.busy ? 'disabled' : ''}>${icon('plug')}<span>测试连通</span></button>
                </div>
              </div>
              ${errHtml}
              ${testHtml}
            </div>
          `;
        }

        if (ch.type === 'openai-compatible') {
          const keyBadge = ch.hasApiKey
            ? `<span class="badge badge-ok">已配置 · ${esc(ch.apiKeyPreview || ch.apiKeySource)}</span>`
            : `<span class="badge badge-warn">未配置 Key</span>`;
          return `
            <div class="card">
              <div class="card-head">
                <div class="head-left">
                  <strong>${esc(ch.label || id)}</strong>
                  <code class="tag">${esc(id)}</code>
                  ${keyBadge}
                  ${modelsBadge}
                </div>
                <div class="actions">
                  <button class="btn btn-sm" data-action="fetch-models" data-ch="${esc(id)}" ${state.busy || isLoadingModels ? 'disabled' : ''}>${icon('refresh', isLoadingModels ? 'spin' : '')}<span>拉取模型</span></button>
                  <button class="btn btn-sm" data-action="test" data-ch="${esc(id)}" ${state.busy ? 'disabled' : ''}>${icon('plug')}<span>测试连通</span></button>
                  ${!isBuiltin ? `<button class="btn btn-sm btn-danger-subtle" data-action="remove" data-ch="${esc(id)}">${icon('trash')}<span>删除</span></button>` : ''}
                </div>
              </div>
              <div class="grid-2">
                <label class="field">
                  <span class="field-label">Base URL</span>
                  <input type="text" data-bind="ch-url" data-ch="${esc(id)}" value="${esc(ch.baseUrl || '')}" placeholder="https://llmapi.paratera.com/v1" />
                </label>
                <label class="field">
                  <span class="field-label">API Key</span>
                  <div class="input-group">
                    <input type="${showKey ? 'text' : 'password'}" data-bind="ch-key" data-ch="${esc(id)}" value="${esc(state.draftKeys[id] || '')}" placeholder="${ch.hasApiKey ? '已保存，输入新密钥可覆盖' : '填入 API Key'}" />
                    <button type="button" class="btn btn-sm btn-icon" data-action="toggle-key" data-ch="${esc(id)}" title="${showKey ? '隐藏密钥' : '显示密钥'}">${icon(showKey ? 'eyeOff' : 'eye')}</button>
                  </div>
                </label>
              </div>
              ${ch.hasApiKey && ch.apiKeySource === 'settings' ? `
                <label class="check-row">
                  <input type="checkbox" data-bind="ch-clear" data-ch="${esc(id)}" ${state.clearKeys[id] ? 'checked' : ''} />
                  <span>保存时清除当前渠道已存密钥</span>
                </label>
              ` : ''}
              ${errHtml}
              ${testHtml}
            </div>
          `;
        }

        return `
          <div class="card">
            <div class="card-head">
              <div class="head-left">
                <strong>${esc(ch.label || id)}</strong>
                <code class="tag">${esc(id)}</code>
                <span class="badge badge-info">只读沙箱</span>
                ${modelsBadge}
              </div>
              <div class="actions">
                <button class="btn btn-sm" data-action="fetch-models" data-ch="${esc(id)}" ${state.busy || isLoadingModels ? 'disabled' : ''}>${icon('refresh', isLoadingModels ? 'spin' : '')}<span>刷新模型</span></button>
                <button class="btn btn-sm" data-action="test" data-ch="${esc(id)}" ${state.busy ? 'disabled' : ''}>${icon('plug')}<span>检测登录</span></button>
              </div>
            </div>
            <div class="grid-2">
              <label class="field">
                <span class="field-label">默认推理深度 (reasoningEffort)</span>
                <select data-bind="ch-effort" data-ch="${esc(id)}">
                  ${['low', 'medium', 'high', 'xhigh', 'max'].map((e) => `<option value="${e}" ${ch.reasoningEffort === e ? 'selected' : ''}>${e}</option>`).join('')}
                </select>
              </label>
              <label class="field">
                <span class="field-label">Codex 路径（可选，留空自动检测）</span>
                <input type="text" data-bind="ch-codex" data-ch="${esc(id)}" value="${esc(ch.codexPath || '')}" placeholder="留空自动查找 codex" />
              </label>
            </div>
            ${errHtml}
            ${testHtml}
          </div>
        `;
      })
      .join('');

    const presetsHtml = CHANNEL_PRESETS.map(
      (p) => `<button type="button" class="chip-btn" data-preset="${esc(p.id)}">${esc(p.label)}</button>`
    ).join('');

    const stagesHtml = PIPELINE_STAGES.map((stage) => {
      if (stage.kind === 'host') {
        const r = stage.roles[0];
        const cur = state.hostRoles[r.key] || {
          channel: r.defaultChannel || 'antigravity-native',
          model: r.defaultModel || '',
        };
        const chOptions = hostChannelIds
          .map(
            (cid) =>
              `<option value="${esc(cid)}" ${cur.channel === cid ? 'selected' : ''}>${esc(state.channels[cid]?.label || cid)}</option>`
          )
          .join('');
        const isManual = Boolean(state.customInputMode[r.key]);
        const modelSelectHtml = isManual
          ? `<div class="input-group"><input type="text" data-bind="role-model-input" data-scope="host" data-role="${esc(r.key)}" value="${esc(cur.model || '')}" placeholder="输入模型 ID" /><button type="button" class="btn btn-sm" data-action="back-to-select" data-role="${esc(r.key)}">列表</button></div>`
          : `<select data-bind="role-model-select" data-scope="host" data-role="${esc(r.key)}">${buildModelOptionsHtml(cur.channel, cur.model)}</select>`;
        return `
          <div class="stage-group">
            <div class="stage-head">
              <span class="stage-pill stage-pill-host">${esc(stage.badge)}</span>
              <span class="stage-title">${esc(stage.title)}</span>
              <span class="stage-desc">${esc(stage.desc)}</span>
            </div>
            <div class="role-card">
              <div class="role-card-head">
                <div class="head-left">
                  <span class="role-name">${esc(r.name)}</span>
                  <code class="tag">${esc(r.key)}</code>
                </div>
                <span class="badge badge-muted">${isManual ? '自定义模型' : '默认跟随 DSH 对话模型'}</span>
              </div>
              <div class="role-duty">${esc(stage.hostTip || r.duty)}</div>
              <div class="grid-2">
                <label class="field">
                  <span class="field-label">通道</span>
                  <select data-bind="role-ch" data-scope="host" data-role="${esc(r.key)}">${chOptions}</select>
                </label>
                <label class="field">
                  <span class="field-label">模型</span>
                  ${modelSelectHtml}
                </label>
              </div>
            </div>
          </div>
        `;
      }

      const cardsHtml = stage.roles
        .map((r) => {
          const cur = state.roles[r.key] || { channel: r.defaultChannel, model: r.defaultModel };
          const isCustom = cur.channel !== r.defaultChannel || cur.model !== r.defaultModel;
          const chOptions = callableChannelIds
            .map(
              (cid) =>
                `<option value="${esc(cid)}" ${cur.channel === cid ? 'selected' : ''}>${esc(state.channels[cid]?.label || cid)}</option>`
            )
            .join('');
          const isManual = Boolean(state.customInputMode[r.key]);
          const modelSelectHtml = isManual
            ? `<div class="input-group">
                 <input type="text" data-bind="role-model-input" data-scope="mcp" data-role="${esc(r.key)}" value="${esc(cur.model || '')}" placeholder="输入任意模型 ID" />
                 <button type="button" class="btn btn-sm" data-action="back-to-select" data-role="${esc(r.key)}">列表</button>
               </div>`
            : `<select data-bind="role-model-select" data-scope="mcp" data-role="${esc(r.key)}">${buildModelOptionsHtml(cur.channel, cur.model)}</select>`;

          return `
            <div class="role-card">
              <div class="role-card-head">
                <div class="head-left">
                  <span class="role-name">${esc(r.name)}</span>
                  <code class="tag">${esc(r.key)}</code>
                </div>
                ${isCustom ? '<span class="badge badge-info">已自定义</span>' : '<span class="badge badge-muted">默认</span>'}
              </div>
              <div class="role-duty">${esc(r.duty)}</div>
              <div class="grid-2">
                <label class="field">
                  <span class="field-label">渠道</span>
                  <select data-bind="role-ch" data-scope="mcp" data-role="${esc(r.key)}">${chOptions}</select>
                </label>
                <label class="field">
                  <span class="field-label">模型</span>
                  ${modelSelectHtml}
                </label>
              </div>
            </div>
          `;
        })
        .join('');

      return `
        <div class="stage-group">
          <div class="stage-head">
            <span class="stage-pill">${esc(stage.badge)}</span>
            <span class="stage-title">${esc(stage.title)}</span>
            <span class="stage-desc">${esc(stage.desc)}</span>
          </div>
          <div class="role-grid">${cardsHtml}</div>
        </div>
      `;
    }).join('');

    const supChannelOptions =
      callableChannelIds
        .map(
          (cid) =>
            `<option value="${esc(cid)}" ${state.supervisor.channel === cid ? 'selected' : ''}>${esc(state.channels[cid]?.label || cid)}</option>`
        )
        .join('') || '<option value="dsh-native">dsh-native</option>';
    const supIsManual = Boolean(state.customInputMode.supervisor);
    const supModelHtml = supIsManual
      ? `<div class="input-group"><input type="text" data-bind="sup-model-input" value="${esc(state.supervisor.model || '')}" placeholder="输入主控模型 ID" /><button type="button" class="btn btn-sm" data-action="sup-back-to-select">列表</button></div>`
      : `<select data-bind="sup-model">${buildSupervisorOptionsHtml(state.supervisor.model)}</select>`;
    const tierOptions = TIER_OPTIONS.map(
      (tier) => `<option value="${tier}" ${state.defaultTier === tier ? 'selected' : ''}>${tier}</option>`
    ).join('');
    const stageOptions = STAGE_MODE_OPTIONS.map(
      (mode) => `<option value="${mode.value}" ${state.enabledStages === mode.value ? 'selected' : ''}>${esc(mode.label)}</option>`
    ).join('');

    return `
      <details class="card card-compact help-box" id="details-help" ${state.uiOpen.help ? 'open' : ''}>
        <summary>${icon('info')}<span>快速上手说明</span></summary>
        <ol class="help-list">
          <li>Stage 2 / 3 可直接切换为 <code class="tag">dsh-native</code> 复用你在 DSH 中已配置好的任何模型（Paratera / Qwen / DeepSeek / Antigravity 等），也可单独填 API Key 或用本机 Codex CLI。</li>
          <li>在对话区锁完计划后，「运行看板」会自动同步当前工作区的阶段、预算与产物。</li>
        </ol>
      </details>
      <section class="sec">
        <div class="sec-head">
          <h2>1. 执行与审查渠道</h2>
          <span class="meta-text">${callableChannelIds.length} 个渠道</span>
        </div>
        ${channelsHtml}
        <details class="card add-box" id="details-add-ch" ${state.uiOpen.addChannel ? 'open' : ''}>
          <summary>${icon('plus')}<span>添加自定义 OpenAI 兼容渠道</span></summary>
          <div class="preset-row">
            <span class="preset-label">快捷预设：</span>
            ${presetsHtml}
          </div>
          <div class="grid-2" style="margin-top:10px">
            <label class="field"><span class="field-label">渠道 ID</span><input id="new-ch-id" placeholder="例如 openrouter" /></label>
            <label class="field"><span class="field-label">显示名称</span><input id="new-ch-label" placeholder="例如 OpenRouter" /></label>
            <label class="field"><span class="field-label">Base URL</span><input id="new-ch-url" placeholder="https://openrouter.ai/api/v1" /></label>
            <label class="field"><span class="field-label">API Key</span><input id="new-ch-key" type="password" placeholder="sk-..." /></label>
          </div>
          <div style="margin-top:10px"><button class="btn btn-sm btn-primary" id="btn-add-ch">${icon('plus')}<span>添加到渠道列表</span></button></div>
        </details>
      </section>
      <section class="sec">
        <div class="sec-head">
          <h2>2. 各环节模型分配</h2>
          <div class="actions">
            <button type="button" class="btn btn-sm" id="btn-use-dsh-gemini" title="将 Stage 2 与 Stage 3 全部切换到 DSH 原生 Gemini/已配模型（免外部 Key / 免 GPT 审核）">${icon('plug')}<span>一键全切 DSH 模型（免 GPT 审核）</span></button>
            <span class="meta-text">Stage 1 / 4 跟随 DSH 对话模型，Stage 2 / 3 在此配置</span>
          </div>
        </div>
        ${stagesHtml}
      </section>
      <section class="sec">
        <div class="sec-head"><h2>3. 主控与监视模型</h2><span class="meta-text">Supervisor / Monitor</span></div>
        <div class="card">
          <div class="card-head">
            <div class="head-left"><strong>主控监视模型</strong><span class="badge badge-info">supervisor</span></div>
            <span class="meta-text">用于停滞诊断、轮次扩展与异常干预</span>
          </div>
          <div class="grid-2">
            <label class="field"><span class="field-label">通道</span><select data-bind="sup-ch">${supChannelOptions}</select></label>
            <label class="field"><span class="field-label">模型</span>${supModelHtml}</label>
          </div>
        </div>
      </section>
      <section class="sec">
        <div class="sec-head"><h2>4. 运行档位与模块化</h2><span class="meta-text">Tier / Modular</span></div>
        <div class="grid-2">
          <label class="field"><span class="field-label">档位 Tier 预设</span><select data-bind="default-tier">${tierOptions}</select></label>
          <label class="field"><span class="field-label">模块化 Stage</span><select data-bind="enabled-stages">${stageOptions}</select></label>
        </div>
        <div class="callout callout-muted" style="margin-top:8px"><span>模块化：full 全流程 / exec 仅 Stage 2+3 / report-only 仅 Stage 4（enabledStages 会在执行简报锁定计划时写入 plan）。</span></div>
      </section>
    `;
  }

  function render() {
    if (disposed) return;
    const channelIds = Object.keys(state.channels);
    const hasActiveRun = Boolean(state.dashRun && state.dashRun.isActive && state.dashRun.stage !== 'CLOSED');

    const bannerIcon = state.banner?.type === 'success' ? 'checkCircle' : state.banner?.type === 'error' ? 'alert' : 'info';
    const bannerHtml = state.banner
      ? `
        <div class="banner banner-${esc(state.banner.type)}" role="status">
          <div class="banner-body">${icon(bannerIcon)}<span>${esc(state.banner.text)}</span></div>
          <button type="button" class="banner-close" id="btn-dismiss-banner" title="关闭提示">${icon('x')}</button>
        </div>
      `
      : '';

    const headerActionsHtml =
      state.activeTab === 'dashboard'
        ? `
          <span class="badge ${state.dashLive.connected ? 'badge-ok' : 'badge-muted'}" title="${state.dashLive.connected ? 'SSE 已连接，事件实时推送' : 'SSE 未连接，使用轮询兜底'}">${state.dashLive.connected ? 'SSE 实时' : '轮询兜底'}</span>
          <label class="toggle-chip" title="每 2.5 秒静默同步状态（输入时不打断）">
            <input type="checkbox" id="chk-auto-refresh" ${state.dashAutoRefresh ? 'checked' : ''} />
            <span>自动同步</span>
          </label>
          <button class="btn btn-sm" id="btn-dash-refresh" ${state.dashLoading ? 'disabled' : ''}>${icon('refresh', state.dashLoading ? 'spin' : '')}<span>${state.dashLoading ? '刷新中' : '刷新'}</span></button>
        `
        : `
          <button class="btn btn-sm" id="btn-reset" ${state.busy ? 'disabled' : ''}>${icon('rotate')}<span>恢复默认</span></button>
          <button class="btn btn-sm btn-primary ${state.settingsDirty ? 'btn-dirty' : ''}" id="btn-save" ${state.busy ? 'disabled' : ''}>${icon('save')}<span>${state.busy ? '保存中...' : state.settingsDirty ? '保存配置 *' : '保存配置'}</span></button>
        `;

    const bodyHtml = state.activeTab === 'dashboard' ? renderDashboardHtml() : renderSettingsHtml();

    rootEl.innerHTML = `
      <header class="topbar">
        <div class="topbar-inner">
          <div class="head-left">
            <div class="brand">
              <span class="brand-mark">${icon('layers')}</span>
              <h1>Formation Console</h1>
            </div>
            <div class="tab-bar" role="tablist">
              ${sessionBound && options.initialTab === 'settings' ? '' : `<button type="button" role="tab" class="tab-btn ${state.activeTab === 'dashboard' ? 'tab-active' : ''}" data-tab="dashboard">
                ${icon('activity')}
                <span>运行看板</span>
                ${hasActiveRun ? '<span class="tab-dot tab-dot-live" title="存在活跃编队"></span>' : ''}
              </button>`}
              <button type="button" role="tab" class="tab-btn ${state.activeTab === 'settings' ? 'tab-active' : ''}" data-tab="settings">
                ${icon('sliders')}
                <span>渠道与模型</span>
                ${state.settingsDirty ? '<span class="tab-dot tab-dot-warn" title="有未保存更改"></span>' : ''}
              </button>
            </div>
          </div>
          <div class="actions">${headerActionsHtml}</div>
        </div>
      </header>
      <main class="shell">
        ${bannerHtml}
        ${bodyHtml}
      </main>
    `;

    $('btn-dismiss-banner')?.addEventListener('click', () => {
      state.banner = null;
      render();
    });

    rootEl.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.dataset.tab;
        syncPolling();
        render();
        if (state.activeTab === 'dashboard') {
          syncEventStream(true);
          void refreshDashboard(false);
        }
      });
    });

    $('details-help')?.addEventListener('toggle', (e) => {
      state.uiOpen.help = e.target.open;
    });
    $('details-add-ch')?.addEventListener('toggle', (e) => {
      state.uiOpen.addChannel = e.target.open;
    });
    $('details-brief')?.addEventListener('toggle', (e) => {
      state.uiOpen.brief = e.target.open;
    });

    $('chk-auto-refresh')?.addEventListener('change', (e) => {
      state.dashAutoRefresh = e.target.checked;
      syncPolling();
      if (state.dashAutoRefresh) pollDashboard();
    });
    $('btn-dash-refresh')?.addEventListener('click', () => refreshDashboard(false));
    $('btn-dash-pick')?.addEventListener('click', pickFolder);
    $('btn-ws-expand')?.addEventListener('click', () => {
      state.dashWsExpanded = true;
      render();
      $('dash-ws-input')?.focus();
    });

    const loadWorkspaceFromInput = () => {
      const val = $('dash-ws-input')?.value?.trim() || '';
      state.dashWorkspace = val;
      state.dashWorkspaceInput = val;
      state.dashWsExpanded = false;
      state.dashPinnedRunId = '';
      state.dashRun = null;
      state.dashShowArchived = false;
      state.dashArtifactPreview = null;
      void refreshDashboard(false);
    };
    $('btn-dash-load')?.addEventListener('click', loadWorkspaceFromInput);
    const wsInput = $('dash-ws-input');
    wsInput?.addEventListener('input', (e) => {
      state.dashWorkspaceInput = e.target.value;
    });
    wsInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        loadWorkspaceFromInput();
      }
    });

    $('dash-ws-select')?.addEventListener('change', (e) => {
      if (!e.target.value) return;
      state.dashWorkspace = e.target.value;
      state.dashWorkspaceInput = e.target.value;
      state.dashPinnedRunId = '';
      state.dashRun = null;
      state.dashShowArchived = false;
      state.dashArtifactPreview = null;
      void refreshDashboard(false);
    });
    $('dash-run-select')?.addEventListener('change', (e) => {
      state.dashPinnedRunId = e.target.value;
      state.dashShowArchived = Boolean(e.target.value);
      state.dashArtifactPreview = null;
      void refreshDashboard(false);
    });
    $('btn-expand-archived')?.addEventListener('click', () => {
      state.dashShowArchived = true;
      render();
    });
    $('btn-collapse-archived')?.addEventListener('click', () => {
      state.dashShowArchived = false;
      state.dashArtifactPreview = null;
      render();
    });
    $('dash-effort-select')?.addEventListener('change', (e) => {
      state.dashReviewEffort = e.target.value;
    });
    $('btn-toggle-manual-repair')?.addEventListener('click', () => {
      state.dashManualRepair = !state.dashManualRepair;
      render();
    });
    $('btn-arm-close')?.addEventListener('click', () => {
      state.dashConfirmClose = state.dashRun?.runId || null;
      render();
    });
    $('btn-copy-preview')?.addEventListener('click', copyPreviewContent);
    $('btn-copy-stage4')?.addEventListener('click', copyStage4Prompt);
    $('btn-close-preview')?.addEventListener('click', () => {
      state.dashArtifactPreview = null;
      render();
    });

    rootEl.querySelectorAll('[data-brief]').forEach((el) => {
      const field = el.dataset.brief;
      const handler = () => {
        if (field === 'confirm') {
          state.brief.confirm = Boolean(el.checked);
          const lockBtn = $('btn-brief-lock');
          if (lockBtn) lockBtn.disabled = !state.brief.confirm;
          return;
        }
        state.brief[field] = el.value;
        if (field === 'planText') state.brief.planDirty = true;
        if (field === 'mode') state.brief.modeDirty = true;
      };
      el.addEventListener(field === 'confirm' || field === 'mode' ? 'change' : 'input', handler);
    });
    $('brief-mode')?.addEventListener('change', () => {
      state.brief.planText = briefTemplate(state.brief.mode, state.defaultTier);
      state.brief.planDirty = false;
      state.brief.modeDirty = true;
      const planEl = $('brief-plan');
      if (planEl) planEl.value = state.brief.planText;
    });
    $('btn-brief-template')?.addEventListener('click', () => {
      state.brief.planText = briefTemplate(state.brief.mode, state.defaultTier);
      state.brief.planDirty = false;
      const planEl = $('brief-plan');
      if (planEl) planEl.value = state.brief.planText;
    });
    $('btn-brief-lock')?.addEventListener('click', lockBriefPlan);
    rootEl.querySelectorAll('[data-budget]').forEach((el) => {
      el.addEventListener('input', () => {
        state.dashBudgetDraft[el.dataset.budget] = el.value;
      });
      el.addEventListener('change', () => {
        state.dashBudgetDraft[el.dataset.budget] = el.value;
      });
    });
    $('btn-budget-approve')?.addEventListener('click', approveBudgetAndResume);
    $('btn-apply-changes')?.addEventListener('click', openApplyDialog);
    $('btn-apply-preview')?.addEventListener('click', requestApplyPreview);
    rootEl.querySelectorAll('[data-apply-target]').forEach((el) => {
      el.addEventListener('change', () => {
        const dialog = state.dashApply;
        if (!dialog) return;
        const candidate = dialog.candidates.find((item) => item.key === el.dataset.applyTarget);
        if (!candidate) return;
        candidate.targetPath = el.value;
        dialog.mappings = mappingsFromCandidates(dialog.candidates);
        dialog.preview = null;
        dialog.previewKey = '';
        dialog.error = dialog.mappings.length ? '' : '请至少选择一个已授权的写回目标。';
        render();
      });
    });
    $('btn-apply-confirm')?.addEventListener('click', confirmApply);
    $('btn-apply-cancel')?.addEventListener('click', closeApplyDialog);
    $('dash-report-task')?.addEventListener('change', (e) => {
      state.dashReportTask = e.target.value;
    });

    rootEl.querySelectorAll('[data-bind="sup-ch"]').forEach((el) => {
      el.addEventListener('change', () => {
        state.supervisor.channel = el.value;
        state.settingsDirty = true;
        render();
      });
    });
    rootEl.querySelectorAll('[data-bind="sup-model"]').forEach((el) => {
      el.addEventListener('change', () => {
        if (el.value === CUSTOM_SENTINEL) {
          state.customInputMode.supervisor = true;
          render();
          return;
        }
        state.supervisor.model = el.value;
        state.settingsDirty = true;
        render();
      });
    });
    rootEl.querySelectorAll('[data-bind="sup-model-input"]').forEach((el) => {
      el.addEventListener('input', () => {
        state.supervisor.model = el.value;
        markSettingsDirty();
      });
    });
    rootEl.querySelectorAll('[data-action="sup-back-to-select"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.customInputMode.supervisor = false;
        render();
      });
    });
    rootEl.querySelectorAll('[data-bind="default-tier"]').forEach((el) => {
      el.addEventListener('change', () => {
        state.defaultTier = el.value;
        markSettingsDirty();
      });
    });
    rootEl.querySelectorAll('[data-bind="enabled-stages"]').forEach((el) => {
      el.addEventListener('change', () => {
        state.enabledStages = el.value;
        markSettingsDirty();
      });
    });

    rootEl.querySelectorAll('[data-lane-open]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const lane = (state.dashTopology?.lanes || []).find((item) => item.id === btn.dataset.laneOpen);
        const childSessionId = lane?.sessionId || lane?.childSessionId || '';
        if (!childSessionId) return;
        const parentSessionId = options.sessionId || '';
        let opened = false;
        try {
          opened = bridge.openSession?.({ parentSessionId, childSessionId, mode: 'unknown' }) === true;
        } catch {
          opened = false;
        }
        if (opened) return;
        try {
          await bridge.copyText?.(childSessionId);
          setBanner('info', `已复制子会话 ID：${childSessionId}。当前 DSH 界面未提供直接导航入口。`);
        } catch {
          setBanner('info', `子会话 ID：${childSessionId}`);
        }
      });
    });

    rootEl.querySelectorAll('[data-dash-act]').forEach((btn) => {
      btn.addEventListener('click', () => runIntervention(btn.dataset.dashAct));
    });
    rootEl.querySelectorAll('[data-preview-task]').forEach((btn) => {
      btn.addEventListener('click', () => openArtifactPreview(btn.dataset.previewTask, btn.dataset.previewPath));
    });
    rootEl.querySelectorAll('[data-repair-check]').forEach((el) => {
      el.addEventListener('change', () => {
        state.dashRepairChecked[el.dataset.repairCheck] = el.checked;
        render();
      });
    });
    rootEl.querySelectorAll('[data-repair-text]').forEach((el) => {
      el.addEventListener('input', () => {
        state.dashRepairFeedback[el.dataset.repairText] = el.value;
        const count = Object.keys(state.dashRepairChecked).filter(
          (id) => state.dashRepairChecked[id] && state.dashRepairFeedback[id]?.trim()
        ).length;
        const label = $('dash-submit-repair-label');
        if (label) label.textContent = count ? `提交手动修复 (${count})` : '提交手动修复';
      });
    });

    $('btn-use-dsh-gemini')?.addEventListener('click', async () => {
      if (!Array.isArray(state.dshModels) || state.dshModels.length === 0) {
        await fetchModelsForChannel('dsh-native', false);
      }
      const models = state.dshModels || [];
      const pick =
        models.find((m) => /gemini.*(?:flash|hydrogen|carbon|pro)/i.test(m)) ||
        models.find((m) => /gemini/i.test(m)) ||
        models[0] ||
        '';
      if (!pick) {
        setBanner('error', '未检测到可用 DSH 模型，请先在 DSH 模型设置中配置至少一个可用模型后再切换。');
        return;
      }
      for (const rk of ['code', 'write', 'research', 'figure', 'review']) {
        state.roles[rk] = { channel: 'dsh-native', model: pick };
        state.customInputMode[rk] = false;
      }
      state.settingsDirty = true;
      setBanner('info', `已将 Stage 2 与 Stage 3 全部切换为 DSH 原生模型 (${pick})，请点击右上角「保存配置」生效。`);
    });

    $('btn-save')?.addEventListener('click', () => saveAll(false));
    $('btn-reset')?.addEventListener('click', () => saveAll(true));
    $('btn-add-ch')?.addEventListener('click', addCustomChannel);

    rootEl.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
    });
    rootEl.querySelectorAll('[data-action="fetch-models"]').forEach((btn) => {
      btn.addEventListener('click', () => fetchModelsForChannel(btn.dataset.ch, false));
    });
    rootEl.querySelectorAll('[data-action="test"]').forEach((btn) => {
      btn.addEventListener('click', () => testChannel(btn.dataset.ch));
    });
    rootEl.querySelectorAll('[data-action="remove"]').forEach((btn) => {
      btn.addEventListener('click', () => removeCustomChannel(btn.dataset.ch));
    });
    rootEl.querySelectorAll('[data-action="toggle-key"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.ch;
        state.keyVisible[id] = !state.keyVisible[id];
        render();
      });
    });
    rootEl.querySelectorAll('[data-action="back-to-select"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.customInputMode[btn.dataset.role] = false;
        render();
      });
    });
    rootEl.querySelectorAll('[data-bind="ch-url"]').forEach((el) => {
      el.addEventListener('input', () => {
        state.channels[el.dataset.ch].baseUrl = el.value;
        markSettingsDirty();
      });
    });
    rootEl.querySelectorAll('[data-bind="ch-key"]').forEach((el) => {
      el.addEventListener('input', () => {
        state.draftKeys[el.dataset.ch] = el.value;
        markSettingsDirty();
      });
    });
    rootEl.querySelectorAll('[data-bind="ch-clear"]').forEach((el) => {
      el.addEventListener('change', () => {
        state.clearKeys[el.dataset.ch] = el.checked;
        markSettingsDirty();
      });
    });
    rootEl.querySelectorAll('[data-bind="ch-effort"]').forEach((el) => {
      el.addEventListener('change', () => {
        state.channels[el.dataset.ch].reasoningEffort = el.value;
        markSettingsDirty();
      });
    });
    rootEl.querySelectorAll('[data-bind="ch-codex"]').forEach((el) => {
      el.addEventListener('input', () => {
        state.channels[el.dataset.ch].codexPath = el.value;
        markSettingsDirty();
      });
    });
    rootEl.querySelectorAll('[data-bind="role-ch"]').forEach((el) => {
      el.addEventListener('change', () => {
        const store = el.dataset.scope === 'host' ? state.hostRoles : state.roles;
        const nextCh = el.value;
        const rec =
          nextCh === 'dsh-native'
            ? state.dshModels || []
            : RECOMMENDED_MODELS[nextCh] || state.channelModels[nextCh] || [];
        if (!store[el.dataset.role]) {
          store[el.dataset.role] = { channel: nextCh, model: rec[0] || '' };
        } else {
          store[el.dataset.role].channel = nextCh;
          const known = new Set([...rec, ...(state.channelModels[nextCh] || [])]);
          if (rec.length > 0 && !known.has(store[el.dataset.role].model)) {
            store[el.dataset.role].model = rec[0];
          }
        }
        state.customInputMode[el.dataset.role] = false;
        state.settingsDirty = true;
        render();
        if (
          !state.channelModels[nextCh] &&
          (state.channels[nextCh]?.hasApiKey ||
            state.channels[nextCh]?.type === 'openai-codex-cli' ||
            state.channels[nextCh]?.type === 'dsh-native')
        ) {
          void fetchModelsForChannel(nextCh, true);
        }
      });
    });
    rootEl.querySelectorAll('[data-bind="role-model-select"]').forEach((el) => {
      el.addEventListener('change', () => {
        if (el.value === CUSTOM_SENTINEL) {
          state.customInputMode[el.dataset.role] = true;
          render();
          return;
        }
        const store = el.dataset.scope === 'host' ? state.hostRoles : state.roles;
        if (!store[el.dataset.role]) store[el.dataset.role] = { channel: channelIds[0] || 'paratera', model: el.value };
        else store[el.dataset.role].model = el.value;
        state.settingsDirty = true;
        render();
      });
    });
    rootEl.querySelectorAll('[data-bind="role-model-input"]').forEach((el) => {
      el.addEventListener('input', () => {
        const store = el.dataset.scope === 'host' ? state.hostRoles : state.roles;
        if (!store[el.dataset.role]) store[el.dataset.role] = { channel: channelIds[0] || 'paratera', model: el.value };
        else store[el.dataset.role].model = el.value;
        markSettingsDirty();
      });
    });
  }

  const onKeyDown = (e) => {
    if (e.key === 'Escape' && state.dashArtifactPreview) {
      state.dashArtifactPreview = null;
      render();
    }
  };
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('visibilitychange', pollDashboard);

  const offCwdSub = bridge.subscribeCwd?.((nextCwd) => {
    if (disposed || !nextCwd) return;
    if (!state.dashWorkspace || (!state.dashRun?.isActive && !isInputFocused())) {
      if (nextCwd !== state.dashWorkspace) {
        state.dashWorkspace = nextCwd;
        state.dashWorkspaceInput = nextCwd;
        state.dashPinnedRunId = '';
        void refreshDashboard(false);
      }
    }
  });

  render();
  syncPolling();
  syncEventStream(true);
  reviewClockTimer = setInterval(updateReviewElapsed, 1000);

  void (async () => {
    try {
      const ctxData = await bridge.getContext?.();
      if (disposed) return;
      if (ctxData?.sessionCwd && !state.dashWorkspace) {
        state.dashWorkspace = ctxData.sessionCwd;
        state.dashWorkspaceInput = ctxData.sessionCwd;
      }
      if (Array.isArray(ctxData?.dshProviders)) state.dshProviders = ctxData.dshProviders;
      if (Array.isArray(ctxData?.dshModels)) {
        state.dshModels = ctxData.dshModels;
        state.channelModels['dsh-native'] = [...ctxData.dshModels];
      }
    } catch (error) {
      if (sessionBound && !disposed) setBanner('error', error.message);
    }
    if (!disposed) {
      await Promise.all([
        (!sessionBound || state.dashWorkspace) ? refreshDashboard(false) : undefined,
        refreshFromServer(),
      ]);
    }
  })();

  return function dispose() {
    disposed = true;
    if (pollTimer) clearInterval(pollTimer);
    if (reviewClockTimer) clearInterval(reviewClockTimer);
    if (copyTimer) clearTimeout(copyTimer);
    if (stage4Timer) clearTimeout(stage4Timer);
    if (liveRenderTimer) clearTimeout(liveRenderTimer);
    closeEventStream();
    dashboardRead?.abort();
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('visibilitychange', pollDashboard);
    offCwdSub?.();
  };
}
