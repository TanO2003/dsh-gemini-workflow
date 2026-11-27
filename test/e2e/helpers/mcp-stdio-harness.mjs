// MCP Stdio JSON-RPC Harness spawning `node mcp/server.mjs` over stdio pipes
// with clean lifecycle, NDJSON & Content-Length framing, timeout handling,
// and re-exported `createFormationService` for embedded-vs-stdio parity tests.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export { createFormationService } from '../../../mcp/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..', '..', '..');

/**
 * Spawns `mcp/server.mjs` as a child process over stdio JSON-RPC.
 */
export function createMcpStdioClient({
  cwd = PKG_ROOT,
  env = process.env,
  dataDir = null,
  framing = 'ndjson',
  timeoutMs = 15000,
  serverPath = path.join(PKG_ROOT, 'mcp', 'server.mjs'),
  nodePath = process.execPath,
} = {}) {
  const childEnv = { ...env };
  if (dataDir) {
    childEnv.DSH_GEMINI_WORKFLOW_DATA = dataDir;
  }

  const child = spawn(nodePath, [serverPath], {
    cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let nextId = 1;
  let stdoutBuf = Buffer.alloc(0);
  const stderrChunks = [];
  const pending = new Map(); // id -> { resolve, reject, timer, method }
  let closed = false;
  let exited = false;
  let exitInfo = null;

  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      exited = true;
      exitInfo = { code, signal };
      for (const [id, entry] of pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`MCP server exited (${code ?? signal}) while awaiting "${entry.method}" (#${id})`));
      }
      pending.clear();
      resolve(exitInfo);
    });
  });

  child.on('error', (err) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  });

  child.stderr.on('data', (chunk) => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
  });

  function dispatchParsedMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || 'JSON-RPC error');
        err.code = msg.error.code;
        err.data = msg.error.data;
        err.rpcResponse = msg;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  function drainStdout() {
    while (stdoutBuf.length > 0) {
      const head = stdoutBuf.subarray(0, Math.min(stdoutBuf.length, 64)).toString('ascii');
      if (/^Content-Length:/i.test(head)) {
        const sepIdx = stdoutBuf.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const headerText = stdoutBuf.subarray(0, sepIdx).toString('ascii');
        const m = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          stdoutBuf = stdoutBuf.subarray(sepIdx + 4);
          continue;
        }
        const len = Number(m[1]);
        const total = sepIdx + 4 + len;
        if (stdoutBuf.length < total) return;
        const body = stdoutBuf.subarray(sepIdx + 4, total).toString('utf8');
        stdoutBuf = stdoutBuf.subarray(total);
        try {
          dispatchParsedMessage(JSON.parse(body));
        } catch {
          // ignore malformed stdout frame
        }
        continue;
      }

      const nlIdx = stdoutBuf.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = stdoutBuf.subarray(0, nlIdx).toString('utf8').trim();
      stdoutBuf = stdoutBuf.subarray(nlIdx + 1);
      if (!line) continue;
      try {
        dispatchParsedMessage(JSON.parse(line));
      } catch {
        // ignore non-JSON stdout line
      }
    }
  }

  child.stdout.on('data', (chunk) => {
    stdoutBuf = Buffer.concat([stdoutBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    drainStdout();
  });

  function writeFrame(payload) {
    if (closed || exited) {
      throw new Error('Cannot write to closed MCP stdio client');
    }
    const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
    if (framing === 'content-length') {
      const bytes = Buffer.byteLength(json, 'utf8');
      child.stdin.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      child.stdin.write(json.endsWith('\n') ? json : `${json}\n`);
    }
  }

  function request(method, params, opts = {}) {
    const id = opts.id !== undefined ? opts.id : nextId++;
    const reqTimeout = opts.timeoutMs ?? timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request "${method}" (#${id}) timed out after ${reqTimeout}ms`));
      }, reqTimeout);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer, method });
      try {
        writeFrame({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  function notify(method, params) {
    writeFrame({ jsonrpc: '2.0', method, params });
  }

  function sendRaw(rawStr) {
    if (closed || exited) throw new Error('Cannot write to closed MCP stdio client');
    child.stdin.write(rawStr);
  }

  async function initialize(clientInfo = { name: 'e2e-harness', version: '1.0.0' }) {
    const res = await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo,
    });
    notify('notifications/initialized', {});
    return res;
  }

  async function listTools() {
    return await request('tools/list', {});
  }

  async function callTool(name, args = {}, opts = {}) {
    const res = await request('tools/call', { name, arguments: args }, opts);
    let parsed = res?.structuredContent;
    if (parsed === undefined && Array.isArray(res?.content)) {
      const txt = res.content.find((c) => c.type === 'text')?.text;
      if (txt) {
        try {
          parsed = JSON.parse(txt);
        } catch {
          parsed = txt;
        }
      }
    }
    return { raw: res, isError: Boolean(res?.isError), data: parsed };
  }

  async function listResources() {
    return await request('resources/list', {});
  }

  async function readResource(uri) {
    return await request('resources/read', { uri });
  }

  async function ping() {
    return await request('ping', {});
  }

  async function close() {
    if (closed) return exitInfo;
    closed = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('MCP stdio client closed'));
    }
    pending.clear();
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (!exited) {
      const done = await Promise.race([
        exitPromise,
        new Promise((r) => setTimeout(() => r(null), 500)),
      ]);
      if (!done && !exited) {
        child.kill('SIGTERM');
        const sigDone = await Promise.race([
          exitPromise,
          new Promise((r) => setTimeout(() => r(null), 500)),
        ]);
        if (!sigDone && !exited) {
          child.kill('SIGKILL');
          await exitPromise;
        }
      }
    }
    return exitInfo;
  }

  return {
    child,
    get stderr() {
      return stderrChunks.join('');
    },
    get exited() {
      return exited;
    },
    request,
    notify,
    sendRaw,
    initialize,
    listTools,
    callTool,
    listResources,
    readResource,
    ping,
    close,
  };
}
