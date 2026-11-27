// E2E Test Fixtures, Public-Surface Plan Builders, and Opaque-Box Self-Audit Helper.
// Strictly zero internal imports (`src/*`, `mcp/core|providers|sandbox_agent`)
// and zero direct `.formation/` precondition mutations.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..', '..', '..');

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

/**
 * Creates an isolated temporary workspace outside the repo with standard seed files
 * (`src/app.js`, `_work/spec.md`, `_work/draft_notes.md`, `_plugin_data/`) and
 * returns `{ root, dataDir, cleanup }`.
 */
export async function mkE2eWorkspace(options = {}) {
  const prefix = options.prefix || 'dsh-gw-e2e-';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, '_plugin_data');

  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.mkdir(path.join(root, '_work'), { recursive: true });
  await fs.mkdir(path.join(root, 'docs'), { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });

  await fs.writeFile(path.join(root, 'src', 'app.js'), 'export const version = 1;\n', 'utf8');
  await fs.writeFile(path.join(root, '_work', 'spec.md'), '口径：保留两位小数，所有指标需可复现。\n', 'utf8');
  await fs.writeFile(path.join(root, '_work', 'draft_notes.md'), '# 初步实验记录\n- 准确率: 94.20%\n- 延迟: 12.50ms\n', 'utf8');

  if (options.files && typeof options.files === 'object') {
    for (const [relPath, content] of Object.entries(options.files)) {
      const abs = path.join(root, relPath);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, 'utf8');
    }
  }

  return {
    root,
    dataDir,
    async cleanup() {
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

const PLAN_PRESETS = {
  'v1-legacy': {
    version: 1,
    name: '标准四阶段代码与文档编队',
    tasks: [
      {
        id: 'impl',
        role: 'code',
        instruction: '根据 _work/spec.md 生成纯函数 add(a, b) 并写入 math.py。',
        inputs: [{ from: 'workspace', path: '_work/spec.md' }],
        outputs: [{ path: 'math.py', format: 'python', mustContain: ['def add'] }],
      },
    ],
  },
  full: {
    version: 1,
    name: '全流程四阶段研发与交付编队',
    tier: 'standard',
    tierReason: '标准四阶段实现、审查与成稿任务',
    formationMode: 'pipeline',
    enabledStages: [1, 2, 3, 4],
    tasks: [
      {
        id: 'impl',
        role: 'code',
        instruction: '根据 _work/spec.md 生成计算模块 math.py。',
        inputs: [{ from: 'workspace', path: '_work/spec.md' }],
        outputs: [{ path: 'math.py', format: 'python', mustContain: ['def add'] }],
      },
      {
        id: 'summary',
        role: 'write',
        dependsOn: ['impl'],
        instruction: '整理实现说明与数据摘要写入 notes.md。',
        inputs: [{ from: 'task', taskId: 'impl', path: 'math.py' }],
        outputs: [{ path: 'notes.md', format: 'text' }],
      },
    ],
  },
  'stage4-only': {
    version: 1,
    name: '仅 Stage 4 报告润色与成稿',
    tier: 'compact',
    tierReason: '仅执行 Stage 4 报告润色与输出',
    formationMode: 'pipeline',
    enabledStages: [4],
    tasks: [
      {
        id: 'polish',
        role: 'write',
        instruction: '基于 _work/draft_notes.md 润色整理最终报告要点。',
        inputs: [{ from: 'workspace', path: '_work/draft_notes.md' }],
        outputs: [{ path: 'polish_notes.md', format: 'text' }],
      },
    ],
  },
  'stage2-3-loop': {
    version: 1,
    name: 'Stage 2 与 Stage 3 迭代开发审查闭环',
    tier: 'standard',
    tierReason: '多轮代码执行与独立审查闭环',
    formationMode: 'pipeline',
    enabledStages: [2, 3],
    tasks: [
      {
        id: 'module-a',
        role: 'code',
        instruction: '实现核心函数并通过测试。',
        inputs: [{ from: 'workspace', path: '_work/spec.md' }],
        outputs: [{ path: 'module_a.py', format: 'python', mustContain: ['def compute'] }],
      },
    ],
  },
  swarm: {
    version: 1,
    name: '蜂群自认领并行研究与实现编队',
    tier: 'standard',
    tierReason: '多独立节点蜂群自认领协作',
    formationMode: 'swarm',
    enabledStages: [1, 2, 3, 4],
    tasks: [
      {
        id: 'worker-alpha',
        role: 'code',
        instruction: '实现算子模块 alpha.py 并通过黑板发布接口摘要。',
        inputs: [{ from: 'workspace', path: '_work/spec.md' }],
        outputs: [{ path: 'alpha.py', format: 'python', mustContain: ['def alpha'] }],
      },
      {
        id: 'worker-beta',
        role: 'research',
        instruction: '分析 _work/draft_notes.md 并将关键指标写入黑板。',
        inputs: [{ from: 'workspace', path: '_work/draft_notes.md' }],
        outputs: [{ path: 'beta.json', format: 'json' }],
      },
      {
        id: 'worker-gamma',
        role: 'write',
        instruction: '汇总方法与指标草稿。',
        inputs: [{ from: 'workspace', path: '_work/spec.md' }],
        outputs: [{ path: 'gamma.md', format: 'text' }],
      },
    ],
  },
  teamwork: {
    version: 1,
    name: '主控协同专家交接团队编队',
    tier: 'standard',
    tierReason: '主控与多角色专家对等消息及黑板协同',
    formationMode: 'teamwork',
    enabledStages: [1, 2, 3, 4],
    tasks: [
      {
        id: 'scout-brief',
        role: 'research',
        instruction: '摸底工作区现状并向团队黑板发送上下文摘要。',
        inputs: [{ from: 'workspace', path: '_work/spec.md' }],
        outputs: [{ path: 'brief.json', format: 'json' }],
      },
      {
        id: 'core-impl',
        role: 'code',
        dependsOn: ['scout-brief'],
        instruction: '接收摸底摘要后完成 core.py 实现。',
        inputs: [{ from: 'task', taskId: 'scout-brief', path: 'brief.json' }],
        outputs: [{ path: 'core.py', format: 'python', mustContain: ['def run'] }],
      },
      {
        id: 'doc-draft',
        role: 'write',
        dependsOn: ['core-impl'],
        instruction: '依据实现结果撰写交付说明。',
        inputs: [{ from: 'task', taskId: 'core-impl', path: 'core.py' }],
        outputs: [{ path: 'summary.md', format: 'text' }],
      },
    ],
  },
  compact: {
    version: 1,
    name: '轻量紧凑档位快速执行编队',
    tier: 'compact',
    tierReason: '轻量任务采用 compact 轮次与输入输出档位',
    formationMode: 'pipeline',
    enabledStages: [1, 2, 3, 4],
    tasks: [
      {
        id: 'quick-task',
        role: 'code',
        instruction: '在紧凑预算下完成快速计算脚本 quick.py。',
        inputs: [{ from: 'workspace', path: '_work/spec.md' }],
        outputs: [{ path: 'quick.py', format: 'python', mustContain: ['def quick'] }],
      },
    ],
  },
};

/**
 * Builds a validated plan object from a named preset:
 * `'full' | 'stage4-only' | 'stage2-3-loop' | 'swarm' | 'teamwork' | 'compact' | 'v1-legacy'`.
 */
export function buildPlan(preset = 'full', overrides = {}) {
  const template = PLAN_PRESETS[preset];
  if (!template) {
    throw new Error(`Unknown plan preset "${preset}". Expected one of: ${Object.keys(PLAN_PRESETS).join(', ')}`);
  }
  const base = clone(template);
  const merged = { ...base, ...clone(overrides) };
  if (overrides.tasks) {
    merged.tasks = clone(overrides.tasks);
  }
  return merged;
}

const FORBIDDEN_IMPORT_RE = /(?:^|[/\\])src(?:[/\\]|$)|(?:^|[/\\])mcp[/\\](?:core|providers|sandbox_agent)(?:\.mjs)?$/;
const FS_MUTATION_CALL_RE = /\b(?:fs(?:Promises)?\s*\.\s*(?:writeFile|writeFileSync|appendFile|appendFileSync|mkdir|mkdirSync|rm|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|cp|cpSync|open|openSync|createWriteStream)|(?:writeFile|writeFileSync|appendFile|appendFileSync|mkdir|mkdirSync|rm|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|cp|cpSync)\s*)\s*\(/;

function extractImportSpecifiers(source) {
  const specs = [];
  const lines = source.split('\n');
  const staticRe = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynamicRe = /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    let m;
    staticRe.lastIndex = 0;
    while ((m = staticRe.exec(line)) !== null) {
      specs.push({ line: i + 1, specifier: m[1], snippet: line.trim() });
    }
    dynamicRe.lastIndex = 0;
    while ((m = dynamicRe.exec(line)) !== null) {
      specs.push({ line: i + 1, specifier: m[1], snippet: line.trim() });
    }
  }
  return specs;
}

/**
 * Opaque-box self-audit assertion for an E2E test or helper file.
 * Verifies:
 * 1. Zero imports from `src/` or `mcp/core|providers|sandbox_agent`.
 * 2. Zero direct `.formation/` filesystem mutations (precondition faking).
 */
export async function assertOpaqueBoxTestFile(filePath) {
  const content = await fs.readFile(filePath, 'utf8');
  const violations = [];

  for (const imp of extractImportSpecifiers(content)) {
    const norm = imp.specifier.replace(/\\/g, '/');
    if (FORBIDDEN_IMPORT_RE.test(norm)) {
      violations.push({
        type: 'FORBIDDEN_INTERNAL_IMPORT',
        line: imp.line,
        detail: `Forbidden internal import "${imp.specifier}" (${imp.snippet})`,
      });
    }
  }

  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
    if (FS_MUTATION_CALL_RE.test(line)) {
      // Inspect current call window (up to next 4 lines) for direct `.formation` path target
      const windowText = lines.slice(i, Math.min(lines.length, i + 5)).join(' ');
      if (/['"`][^'"`]*\.formation(?:[/\\'"]|$)/.test(windowText)) {
        violations.push({
          type: 'DIRECT_FORMATION_MUTATION',
          line: i + 1,
          detail: `Direct .formation/ filesystem mutation forbidden in opaque-box E2E tests: ${trimmed}`,
        });
      }
    }
  }

  assert.equal(
    violations.length,
    0,
    `Opaque-box boundary violation(s) in ${filePath}:\n` +
      violations.map((v) => `  - [${v.type}] line ${v.line}: ${v.detail}`).join('\n')
  );
  return { ok: true, filePath, violations: [] };
}

/**
 * Audits all `.mjs` files under a directory recursively using `assertOpaqueBoxTestFile`.
 */
export async function assertOpaqueBoxDirectory(dirPath) {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const checked = [];
  for (const ent of entries) {
    const abs = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      checked.push(...(await assertOpaqueBoxDirectory(abs)));
    } else if (ent.isFile() && ent.name.endsWith('.mjs')) {
      await assertOpaqueBoxTestFile(abs);
      checked.push(abs);
    }
  }
  return checked;
}
