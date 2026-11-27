// DSH monotonic ToolGuard enforcing:
// 1. Claude final-step text-only enforcement (from turn-guard).
// 2. Hard-locked subagent role permissions (scout / local-verifier / gemini-reporter).
// 3. Cryptographic 4-stage formation permissions across ALL DSH file & shell tools.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';
const FORMATION_CMD_RE = /(?:^|[\s"'/\\=:])\.formation(?:$|[\s"'/\\;:,])/i;
const RUN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const READ_ONLY_TOOL_NAMES = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'list_files',
  'find_by_name',
  'grep_search',
  'view_file',
]);

export const FILE_MUTATION_TOOL_NAMES = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'write_file',
  'edit_file',
]);

export const SHELL_TOOL_NAMES = new Set([
  'bash',
  'pwsh',
  'run_command',
  'terminal_open',
  'terminal_send',
  'run_code',
]);

const SCOUT_ALLOWED_TOOL_NAMES = new Set([
  ...READ_ONLY_TOOL_NAMES,
  ...FILE_MUTATION_TOOL_NAMES,
]);

export const NATIVE_EXECUTOR_TOOL_NAMES = Object.freeze([
  'formation_stage_file', 'formation_run_test', 'formation_message', 'blackboard_read', 'blackboard_post',
]);
const EXECUTOR_TOOLS = new Set(NATIVE_EXECUTOR_TOOL_NAMES);

const ACTIVE_WORKSPACE_TOOLS = new Set([
  'skill', 'ask_user', 'todo', 'present',
  'formation_plan_lock', 'formation_run', 'formation_resume', 'formation_review',
  'formation_apply', 'formation_status', 'formation_cancel', 'formation_close',
  'formation_settings', 'formation_scout', 'formation_local_verifier', 'formation_reporter', 'formation_supervise',
]);

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buf(fs.readFileSync(filePath));
}

export function resolveNonexistentSafe(p) {
  let cur = path.resolve(p);
  const suffix = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    suffix.push(path.basename(cur));
    cur = parent;
  }
  let base = cur;
  try {
    base = fs.realpathSync(cur);
  } catch {
    base = path.resolve(cur);
  }
  for (let i = suffix.length - 1; i >= 0; i--) {
    base = path.join(base, suffix[i]);
  }
  return base;
}

export function isInside(parent, child) {
  const p = IS_WIN ? parent.toLowerCase() : parent;
  const c = IS_WIN ? child.toLowerCase() : child;
  const rel = path.relative(p, c);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function hasFormationSegment(target) {
  return String(target || '')
    .split(/[\\/]+/)
    .some((part) => {
      const name = IS_WIN ? part.split(':')[0].replace(/[ .]+$/g, '') : part;
      return name.toLowerCase() === '.formation';
    });
}

function hasUnsafeWindowsSegment(lexical) {
  if (!IS_WIN) return false;
  const parsed = path.parse(lexical);
  const tail = lexical.slice(parsed.root.length);
  return tail
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((part) => part.includes(':') || /[ .]$/.test(part));
}

/**
 * Parse every target file path referenced by a DSH `apply_patch` payload.
 * Fails closed when the patch contains no file headers or cannot be parsed.
 */
export function extractApplyPatchPaths(inputText) {
  if (typeof inputText !== 'string' || !inputText.trim()) {
    return { ok: false, err: 'apply_patch input 为空（fail-closed）' };
  }
  const paths = [];
  const lines = inputText.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('*** Add File:')) {
      const p = line.slice('*** Add File:'.length).trim();
      if (p) paths.push(p);
    } else if (line.startsWith('*** Update File:')) {
      const p = line.slice('*** Update File:'.length).trim();
      if (p) paths.push(p);
    } else if (line.startsWith('*** Delete File:')) {
      const p = line.slice('*** Delete File:'.length).trim();
      if (p) paths.push(p);
    } else if (line.startsWith('*** Move to:')) {
      const p = line.slice('*** Move to:'.length).trim();
      if (p) paths.push(p);
    }
  }
  if (paths.length === 0) {
    return { ok: false, err: 'apply_patch 未解析到任何目标文件路径（fail-closed）' };
  }
  return { ok: true, paths };
}

function resolveCandidateRoots(sessionCwd, extraDir) {
  const candidates = [];
  if (typeof sessionCwd === 'string' && sessionCwd.trim()) {
    candidates.push(sessionCwd.trim());
  }
  if (typeof extraDir === 'string' && extraDir.trim()) {
    candidates.push(extraDir.trim());
  }
  const roots = [];
  const seen = new Set();
  for (const c of candidates) {
    let cur;
    try {
      cur = fs.realpathSync(c);
    } catch {
      cur = resolveNonexistentSafe(c);
    }
    // Walk up from candidate dir so nested workdirs still discover workspace `.formation/active_run.json`
    while (cur) {
      const key = IS_WIN ? cur.toLowerCase() : cur;
      if (!seen.has(key)) {
        seen.add(key);
        roots.push(cur);
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return roots;
}

function findActiveWorkspace(sessionCwd, targetPath) {
  const sessionRoots = resolveCandidateRoots(sessionCwd, null);
  for (const r of sessionRoots) {
    if (fs.existsSync(path.join(r, '.formation', 'active_run.json'))) {
      if (!targetPath || isInside(r, targetPath)) {
        return r;
      }
      return r;
    }
  }
  if (targetPath) {
    const targetRoots = resolveCandidateRoots(path.dirname(targetPath), null);
    for (const r of targetRoots) {
      if (fs.existsSync(path.join(r, '.formation', 'active_run.json'))) {
        return r;
      }
    }
  }
  return null;
}

export function verifyActiveState(root) {
  const activeFile = path.join(root, '.formation', 'active_run.json');
  let active;
  try {
    active = JSON.parse(fs.readFileSync(activeFile, 'utf8'));
  } catch (e) {
    return { ok: false, err: `active_run.json 损坏或无法读取（fail-closed）：${e.message}` };
  }

  const runId = active?.runId;
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) {
    return { ok: false, err: 'active_run.json 中的 runId 非法（fail-closed）' };
  }

  const runDir = path.join(root, '.formation', 'runs', runId);
  const manifestFile = path.join(runDir, 'manifest.json');
  const planFile = path.join(runDir, 'plan.json');

  let manifest;
  let planHashActual;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    planHashActual = sha256File(planFile);
  } catch (e) {
    return { ok: false, err: `编队 manifest/plan 缺失或损坏（fail-closed）：${e.message}` };
  }

  if (planHashActual !== manifest.planHash || planHashActual !== active.planHash) {
    return { ok: false, err: 'plan.json 哈希校验失败，疑似被篡改，已硬阻断' };
  }
  if (manifest.stage !== active.stage) {
    return { ok: false, err: 'active_run.json 与 manifest.json 阶段不一致，疑似被篡改，已硬阻断' };
  }

  return { ok: true, ctx: { active, manifest, runDir } };
}

export function verifyReviewGate(runDir, manifest, active) {
  const gateFile = path.join(runDir, 'review_gate.json');
  const stateFile = path.join(runDir, 'state.json');
  if (!fs.existsSync(gateFile)) {
    return { ok: false, err: '缺少 review_gate.json，禁止越过独立 Review' };
  }

  let gateBytes;
  let gate;
  try {
    gateBytes = fs.readFileSync(gateFile);
    gate = JSON.parse(gateBytes.toString('utf8'));
  } catch (e) {
    return { ok: false, err: `review_gate.json 损坏：${e.message}` };
  }

  const gateHash = sha256Buf(gateBytes);
  if (gateHash !== manifest.reviewGateHash || gateHash !== active.reviewGateHash) {
    return { ok: false, err: 'review_gate.json 哈希与锁定记录不一致，禁止绕过审查闸门' };
  }
  if (gate.verdict !== 'PASS' || gate.status !== 'REVIEW_PASSED') {
    return { ok: false, err: `独立 Review 尚未通过（verdict=${gate.verdict}），禁止写最终报告` };
  }
  if (gate.planHash !== manifest.planHash) {
    return { ok: false, err: 'review_gate.json 对应的 planHash 与当前计划不一致' };
  }

  let state;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch (e) {
    return { ok: false, err: `state.json 缺失或损坏：${e.message}` };
  }

  const cmpAscii = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const entries = [];
  const tasks = Object.entries(state.nodes || {}).sort(([a], [b]) => cmpAscii(a, b));
  for (const [taskId, node] of tasks) {
    if (node.status !== 'completed') {
      return { ok: false, err: `节点 ${taskId} 未完成（status=${node.status}），禁止进入阶段 4` };
    }
    const dir = path.join(runDir, 'tasks', taskId);
    const evidenceFile = path.join(dir, '.sandbox_evidence.json');
    if (node.sandboxEvidenceHash) {
      try {
        const est = fs.lstatSync(evidenceFile);
        if (est.isSymbolicLink() || !est.isFile()) {
          return { ok: false, err: `沙箱取证文件异常：${taskId}/.sandbox_evidence.json` };
        }
        if (sha256Buf(fs.readFileSync(evidenceFile)) !== node.sandboxEvidenceHash) {
          return { ok: false, err: `沙箱取证文件 ${taskId}/.sandbox_evidence.json 已被篡改，已硬阻断` };
        }
      } catch {
        return { ok: false, err: `沙箱取证文件缺失或异常：${taskId}/.sandbox_evidence.json` };
      }
    }
    const outputs = [...(node.outputs || [])].sort((a, b) => cmpAscii(a.path || '', b.path || ''));
    for (const out of outputs) {
      const rel = out.path || '';
      const art = path.join(runDir, 'tasks', taskId, ...rel.split('/'));
      let st;
      try {
        st = fs.lstatSync(art);
      } catch {
        return { ok: false, err: `隔离区产物缺失或异常：${taskId}/${rel}` };
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, err: `隔离区产物缺失或异常：${taskId}/${rel}` };
      }
      const raw = fs.readFileSync(art);
      const actual = sha256Buf(raw);
      if (actual !== out.sha256) {
        return { ok: false, err: `隔离区产物 ${taskId}/${rel} 在 Review 后被篡改，已硬阻断` };
      }
      entries.push({ taskId, path: rel, sha256: actual, bytes: raw.length });
    }
  }

  const artifactsHash = sha256Buf(Buffer.from(JSON.stringify(entries), 'utf8'));
  if (artifactsHash !== gate.artifactsHash) {
    return { ok: false, err: '产物集合哈希与 review_gate.json 不匹配，已硬阻断' };
  }

  return { ok: true };
}

function normRel(relPath) {
  const posix = relPath.split(path.sep).join('/');
  return IS_WIN ? posix.toLowerCase() : posix;
}

function resolveRawTargetPath(rawPath, baseDir) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const trimmed = rawPath.trim();
  const abs = path.isAbsolute(trimmed)
    ? trimmed
    : baseDir
      ? path.resolve(baseDir, trimmed)
      : path.resolve(trimmed);
  return { lexical: path.resolve(abs), target: resolveNonexistentSafe(abs) };
}

function checkTargetWritePermission(target, rawPath, sessionCwd) {
  if (hasFormationSegment(target)) {
    return '硬权限拦截：禁止直接读写 .formation 内部状态与闸门文件，只能通过 formation_* 工具操作。';
  }
  const root = findActiveWorkspace(sessionCwd, target);
  if (!root) return undefined;

  const stateRes = verifyActiveState(root);
  if (!stateRes.ok) return stateRes.err;

  const { active, manifest, runDir } = stateRes.ctx;
  if (!isInside(root, target)) {
    return `编队激活期间禁止写入工作区外部路径：${rawPath}`;
  }

  const rel = path.relative(root, target);
  const parts = rel ? rel.split(path.sep) : [];
  const top = (parts[0] || '').toLowerCase();

  if (top === '.formation') {
    return '硬权限拦截：禁止直接读写 .formation 内部状态与闸门文件，只能通过 formation_* 工具操作。';
  }
  if (top === '_work') {
    return undefined;
  }

  const stage = manifest.stage;
  if (stage !== 'REVIEW_PASSED') {
    return `硬权限拦截：当前编队 runId=${manifest.runId} 处于阶段 ${stage}，尚未通过独立 Review（REVIEW_PASSED），禁止写入 ${rel.split(path.sep).join('/')}。请先执行 formation_run 与 formation_review，或仅将过程草稿写入 _work/。`;
  }

  const gateRes = verifyReviewGate(runDir, manifest, active);
  if (!gateRes.ok) return `硬权限拦截：${gateRes.err}`;
  if (manifest.nativeSessions) return '请先在编队控制台预览，并由用户确认写回。';

  const allowed = new Set(
    (manifest.allowedReportOutputs || []).map((p) => {
      const posix = String(p).replace(/\\/g, '/');
      return IS_WIN ? posix.toLowerCase() : posix;
    })
  );
  if (!allowed.has(normRel(rel))) {
    return `硬权限拦截：路径 ${rel.split(path.sep).join('/')} 不在已锁定计划的 allowedReportOutputs 白名单内。如需合并已审代码/产物到业务源码，请调用 formation_apply（受 allowedApplyTargets 白名单保护）。`;
  }
  return undefined;
}

function collectMutationRawPaths(toolName, args) {
  if (toolName === 'write' || toolName === 'edit') {
    return { ok: true, paths: [args.file_path] };
  }
  if (toolName === 'write_file' || toolName === 'edit_file') {
    return { ok: true, paths: [args.Path || args.path] };
  }
  if (toolName === 'str_replace_editor') {
    if (String(args.command || '').toLowerCase() === 'view') {
      return { ok: true, paths: [] };
    }
    return { ok: true, paths: [args.path] };
  }
  if (toolName === 'apply_patch') {
    return extractApplyPatchPaths(args.input);
  }
  return { ok: true, paths: [] };
}

function checkScoutWriteRestriction(target, rawPath, sessionCwd) {
  if (!sessionCwd) {
    return `scout 子代理缺少会话工作区路径，拒绝写入：${rawPath}`;
  }
  const root = resolveNonexistentSafe(sessionCwd);
  if (!isInside(root, target)) {
    return `scout 硬权限拦截：禁止写入工作区外路径 ${rawPath}`;
  }
  const rel = path.relative(root, target);
  const top = (rel ? rel.split(path.sep)[0] : '').toLowerCase();
  if (top !== '_work') {
    return `scout 硬权限拦截：仅允许写入 _work/ 下的摸底摘要文件，禁止写入 ${rel.split(path.sep).join('/')}`;
  }
  return undefined;
}

export function createFormationToolGuard({
  childRoles = new Map(),
  getTurnToolBlockReason = null,
  getWorkingDir = null,
} = {}) {
  return function formationToolGuard(exec) {
    const toolName = String(exec?.name || '').toLowerCase();
    const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
    const agent = exec?.agent;
    const sessionCwd =
      (typeof getWorkingDir === 'function' ? getWorkingDir(agent) : '') ||
      agent?.session?.header?.cwd ||
      '';
    const code = (reason, key) => ({ reason, info: { name: 'FormationGuardError', code: key } });

    // 1. Claude final-step text-only enforcement
    if (typeof getTurnToolBlockReason === 'function') {
      const turnDenial = getTurnToolBlockReason(agent);
      if (turnDenial) {
        return {
          reason: turnDenial,
          info: { name: 'TurnGuardError', code: 'TURN_LIMIT_TEXT_ONLY' },
        };
      }
    }

    // 2. Subagent role hard locks (scout / local-verifier / gemini-reporter)
    const agentId = agent?.id || agent?.session?.id;
    const role = childRoles.get(agentId) ?? childRoles.get(agent?.session?.id);
    if (role === 'executor' || role === 'reviewer' || role === 'supervisor' || role === 'reporter') {
      if (role === 'executor' && EXECUTOR_TOOLS.has(toolName)) return undefined;
      return code(`工具 ${toolName} 不在本编队角色权限内。`, 'FORMATION_ROLE_DENIED');
    }
    if (role === 'local-verifier') {
      if (!READ_ONLY_TOOL_NAMES.has(toolName)) {
        return {
          reason: `硬权限拦截：local-verifier 为纯只读核验子代理，禁止调用 "${toolName}"。`,
          info: { name: 'RoleGuardError', code: 'ROLE_READ_ONLY' },
        };
      }
    } else if (role === 'gemini-reporter') {
      if (!READ_ONLY_TOOL_NAMES.has(toolName) && !FILE_MUTATION_TOOL_NAMES.has(toolName)) {
        return {
          reason: `硬权限拦截：formation_reporter 仅允许只读与写报告工具，禁止调用 "${toolName}"。`,
          info: { name: 'RoleGuardError', code: 'ROLE_REPORTER_LOCKED' },
        };
      }
    } else if (role === 'scout') {
      if (!SCOUT_ALLOWED_TOOL_NAMES.has(toolName)) {
        return {
          reason: `硬权限拦截：scout 摸底子代理禁止调用 "${toolName}"。`,
          info: { name: 'RoleGuardError', code: 'ROLE_SCOUT_LOCKED' },
        };
      }
    }

    // 3. File mutation guard (both scout _work/ constraint and active formation review gate)
    if (FILE_MUTATION_TOOL_NAMES.has(toolName)) {
      const collected = collectMutationRawPaths(toolName, args);
      if (!collected.ok) {
        const activeRoot = findActiveWorkspace(sessionCwd, null);
        if (activeRoot || role === 'scout' || role === 'gemini-reporter') {
          return {
            reason: `硬权限拦截：${collected.err}`,
            info: { name: 'FormationGuardError', code: 'FORMATION_PATCH_PARSE_FAILED' },
          };
        }
        return undefined;
      }
      if (collected.paths.length === 0) return undefined;

      for (const rawPath of collected.paths) {
        const resolved = resolveRawTargetPath(rawPath, sessionCwd);
        if (!resolved) return code('无法确定写入路径。', 'FORMATION_WRITE_DENIED');
        const { lexical, target } = resolved;
        if (role === 'gemini-reporter' && !isInside(path.join(sessionCwd, '_work'), target)) {
          return code('报告须先写入暂存区，再在编队控制台确认写回。', 'FORMATION_REPORT_PREVIEW');
        }

        if (hasUnsafeWindowsSegment(lexical)) {
          return {
            reason: `硬权限拦截：目标路径包含 Windows 路径别名或备用数据流：${rawPath}`,
            info: { name: 'FormationGuardError', code: 'FORMATION_WRITE_DENIED' },
          };
        }
        if (hasFormationSegment(lexical) || hasFormationSegment(target)) {
          return {
            reason: '硬权限拦截：禁止直接写入 .formation 内部状态与闸门文件，请使用 formation_* 工具。',
            info: { name: 'FormationGuardError', code: 'FORMATION_WRITE_DENIED' },
          };
        }
        try {
          const st = fs.statSync(target);
          if (st.isFile() && st.nlink > 1) {
            return {
              reason: `硬权限拦截：禁止直接写入具有多个硬链接的文件：${rawPath}`,
              info: { name: 'FormationGuardError', code: 'FORMATION_WRITE_DENIED' },
            };
          }
        } catch {
          /* non-existent target is fine */
        }

        if (role === 'scout') {
          const scoutErr = checkScoutWriteRestriction(target, rawPath, sessionCwd);
          if (scoutErr) {
            return {
              reason: scoutErr,
              info: { name: 'RoleGuardError', code: 'ROLE_SCOUT_WRITE_DENIED' },
            };
          }
        }

        const denial = checkTargetWritePermission(target, rawPath, sessionCwd);
        if (denial) {
          return {
            reason: denial,
            info: { name: 'FormationGuardError', code: 'FORMATION_WRITE_DENIED' },
          };
        }
      }
      return undefined;
    }

    // 4. Shell / Terminal / PTC run_code guard (always protect .formation + enforce active workspace lock)
    if (SHELL_TOOL_NAMES.has(toolName)) {
      const cmdText = String(
        args.command ??
          args.CommandLine ??
          args.input ??
          args.data ??
          args.text ??
          args.code ??
          args.script ??
          ''
      );
      if (FORMATION_CMD_RE.test(cmdText)) {
        return {
          reason: '硬权限拦截：禁止通过命令行或代码访问、修改、删除 .formation 目录中的状态与闸门文件。',
          info: { name: 'FormationGuardError', code: 'FORMATION_CMD_DENIED' },
        };
      }
      const extraDirObj =
        typeof args.workdir === 'string' && args.workdir.trim()
          ? resolveRawTargetPath(args.workdir, sessionCwd)
          : typeof args.cwd === 'string' && args.cwd.trim()
            ? resolveRawTargetPath(args.cwd, sessionCwd)
            : null;
      const extraDir = extraDirObj?.target || null;
      if (extraDir && hasFormationSegment(extraDir)) {
        return {
          reason: '硬权限拦截：禁止将命令/终端工作目录设在 .formation 内。',
          info: { name: 'FormationGuardError', code: 'FORMATION_CMD_DENIED' },
        };
      }
      const root = findActiveWorkspace(sessionCwd, extraDir);
      if (!root) return undefined;

      return code('编队运行期间暂停 Shell、终端和任意代码工具。请使用 DSH 文件工具或编队操作。', 'FORMATION_CMD_DENIED');
    }
    if (!READ_ONLY_TOOL_NAMES.has(toolName) && !ACTIVE_WORKSPACE_TOOLS.has(toolName) && findActiveWorkspace(sessionCwd, null)) {
      return code(`编队运行期间无法约束 ${toolName} 的写入范围。`, 'FORMATION_TOOL_DENIED');
    }

    return undefined;
  };
}
