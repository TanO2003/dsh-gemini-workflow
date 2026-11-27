// Durable append-only event ledger for a single formation run.
//
// The ledger is deliberately small and dependency-free: every committed event
// is one JSON object on its own line in <runDir>/ledger.jsonl. A process-local
// queue serializes appends, reads, and tail repair for each run directory so a
// sequence number is never handed out twice in this process. Restarted
// processes recover their cursor from the file.
//
// Public shape:
//   const ledger = createRunLedger(runDir);
//   await ledger.append({ type: 'stage-change', stage: 'PLANNED' });
//   await ledger.read(0); // { events, lastSeq, nextCursor }
//   const unsubscribe = ledger.subscribe((event) => { ... });

import fs from 'node:fs/promises';
import path from 'node:path';

export const RUN_LEDGER_FILE = 'ledger.jsonl';
export const RUN_LEDGER_VERSION = 1;

const DEFAULT_MAX_RECORD_BYTES = 1024 * 1024;
const MAX_TYPE_CHARS = 128;
const MAX_JSON_DEPTH = 64;
const RESERVED_EVENT_FIELDS = new Set(['v', 'seq', 'ts']);

// Keyed by the normalized absolute run directory. Sharing this state means two
// ledger instances for the same run use one ordering queue and one live
// subscriber set, while different runs remain fully independent.
const runStates = new Map();

function ledgerError(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function resolveRunDir(runDir) {
  if (typeof runDir !== 'string' || runDir.trim() === '') {
    throw ledgerError('EINVALIDRUN', 'runDir must be a non-empty directory path');
  }
  if (runDir.includes('\0')) {
    throw ledgerError('EINVALIDRUN', 'runDir must not contain NUL characters');
  }
  return path.resolve(runDir);
}

function stateKey(runDir) {
  return process.platform === 'win32' ? runDir.toLowerCase() : runDir;
}

function stateFor(runDir) {
  const key = stateKey(runDir);
  let state = runStates.get(key);
  if (!state) {
    state = {
      runDir,
      ledgerFile: path.join(runDir, RUN_LEDGER_FILE),
      queue: Promise.resolve(),
      subscribers: new Set(),
      events: [],
      lastSeq: 0,
      validEnd: 0,
      fileSize: -1,
      fileMtimeMs: -1,
      needsNewline: false,
      loaded: false,
    };
    runStates.set(key, state);
  }
  return state;
}

function enqueue(state, task) {
  const result = state.queue.then(task, task);
  // Keep the queue alive after a failed operation. The rejected result is still
  // returned to the caller, while this tail prevents cascading unhandled errors.
  state.queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertJsonValue(value, seen, depth, label) {
  if (depth > MAX_JSON_DEPTH) {
    throw ledgerError('EINVALIDEVENT', `${label} exceeds the maximum JSON nesting depth`);
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw ledgerError('EINVALIDEVENT', `${label} contains a non-finite number`);
    }
    return;
  }
  if (typeof value !== 'object') {
    throw ledgerError('EINVALIDEVENT', `${label} contains a non-JSON value (${typeof value})`);
  }
  if (seen.has(value)) {
    throw ledgerError('EINVALIDEVENT', `${label} contains a circular reference`);
  }
  seen.add(value);
  try {
    const toJsonDescriptor = Object.getOwnPropertyDescriptor(value, 'toJSON');
    if (toJsonDescriptor) {
      throw ledgerError('EINVALIDEVENT', `${label} must not define toJSON`);
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        if (!Object.prototype.hasOwnProperty.call(value, index)) {
          throw ledgerError('EINVALIDEVENT', `${label} contains a sparse array`);
        }
        assertJsonValue(value[index], seen, depth + 1, `${label}[${index}]`);
      }
      return;
    }
    if (!isPlainObject(value)) {
      throw ledgerError('EINVALIDEVENT', `${label} contains a non-plain object`);
    }
    for (const key of Object.keys(value)) {
      if (key === '__proto__') {
        throw ledgerError('EINVALIDEVENT', `${label} contains a forbidden "__proto__" key`);
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && (descriptor.get || descriptor.set)) {
        throw ledgerError('EINVALIDEVENT', `${label}.${key} must be a data property`);
      }
      assertJsonValue(value[key], seen, depth + 1, `${label}.${key}`);
    }
  } finally {
    seen.delete(value);
  }
}

function prepareRecord(record, maxRecordBytes) {
  if (!isPlainObject(record)) {
    throw ledgerError('EINVALIDEVENT', 'append() requires a plain object');
  }
  const type = record.type;
  if (typeof type !== 'string' || type.trim() === '') {
    throw ledgerError('EINVALIDEVENT', 'append() requires a non-empty string "type"');
  }
  if (type !== type.trim()) {
    throw ledgerError('EINVALIDEVENT', 'event "type" must not have leading or trailing whitespace');
  }
  if (type.length > MAX_TYPE_CHARS) {
    throw ledgerError('EINVALIDEVENT', `event "type" exceeds ${MAX_TYPE_CHARS} characters`);
  }
  if (/[\u0000-\u001f\u007f]/.test(type)) {
    throw ledgerError('EINVALIDEVENT', 'event "type" must not contain control characters');
  }

  const payload = Object.create(null);
  for (const key of Object.keys(record)) {
    if (key === 'type' || RESERVED_EVENT_FIELDS.has(key)) continue;
    if (key === '__proto__') {
      throw ledgerError('EINVALIDEVENT', 'event field "__proto__" is not allowed');
    }
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor && (descriptor.get || descriptor.set)) {
      throw ledgerError('EINVALIDEVENT', `event field "${key}" must be a data property`);
    }
    payload[key] = record[key];
  }

  assertJsonValue(payload, new WeakSet(), 0, 'event');
  let payloadText;
  try {
    payloadText = JSON.stringify(payload);
  } catch (error) {
    throw ledgerError('EINVALIDEVENT', 'event payload is not JSON-serializable', error);
  }
  if (Buffer.byteLength(payloadText, 'utf8') > maxRecordBytes) {
    throw ledgerError('EINVALIDEVENT', `event payload exceeds maxRecordBytes ${maxRecordBytes}`);
  }

  // Snapshot the payload before it enters the queue so later caller mutations
  // cannot change what is eventually written.
  return { type, payload: JSON.parse(payloadText) };
}

function cloneEvent(event) {
  return JSON.parse(JSON.stringify(event));
}

function normalizeCursor(after) {
  if (after === undefined) return 0;
  let cursor = after;
  if (typeof cursor === 'string' && /^[0-9]+$/.test(cursor)) cursor = Number(cursor);
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    throw ledgerError('EINVALIDCURSOR', 'read() cursor must be a non-negative safe integer');
  }
  return cursor;
}

function parseStoredEvent(line, lastSeq, lineNumber) {
  let event;
  try {
    event = JSON.parse(line);
  } catch (error) {
    throw ledgerError('ECORRUPT', `ledger line ${lineNumber} is not valid JSON`, error);
  }
  if (!isPlainObject(event)) {
    throw ledgerError('ECORRUPT', `ledger line ${lineNumber} is not a JSON object`);
  }
  if (event.v !== RUN_LEDGER_VERSION) {
    throw ledgerError('ECORRUPT', `ledger line ${lineNumber} has an unsupported version`);
  }
  if (!Number.isSafeInteger(event.seq) || event.seq <= 0) {
    throw ledgerError('ECORRUPT', `ledger line ${lineNumber} has an invalid sequence number`);
  }
  if (event.seq <= lastSeq) {
    throw ledgerError('ECORRUPT', `ledger line ${lineNumber} is out of sequence`);
  }
  if (typeof event.ts !== 'string' || event.ts === '') {
    throw ledgerError('ECORRUPT', `ledger line ${lineNumber} has an invalid timestamp`);
  }
  if (typeof event.type !== 'string' || event.type.trim() === '') {
    throw ledgerError('ECORRUPT', `ledger line ${lineNumber} has an invalid event type`);
  }
  return event;
}

function parseLedgerBuffer(buffer) {
  const events = [];
  let lastSeq = 0;
  let validEnd = 0;
  let needsNewline = false;
  let repaired = false;
  let offset = 0;
  let lineNumber = 0;

  while (offset < buffer.length) {
    lineNumber += 1;
    const newline = buffer.indexOf(0x0a, offset);
    const lineEnd = newline === -1 ? buffer.length : newline;
    const hasNewline = newline !== -1;
    const line = buffer.subarray(offset, lineEnd).toString('utf8');

    if (line.trim() === '') {
      if (hasNewline) validEnd = lineEnd + 1;
      offset = hasNewline ? lineEnd + 1 : buffer.length;
      continue;
    }

    let event;
    try {
      event = parseStoredEvent(line, lastSeq, lineNumber);
    } catch (error) {
      // Only the final non-empty line may be a torn write. A malformed line in
      // the middle means the file was altered or corrupted, so fail closed.
      if (!hasNewline || onlyWhitespaceAfter(buffer, lineEnd + 1)) {
        repaired = true;
        break;
      }
      throw error;
    }

    events.push(event);
    lastSeq = event.seq;
    validEnd = hasNewline ? lineEnd + 1 : lineEnd;
    needsNewline = !hasNewline;
    offset = hasNewline ? lineEnd + 1 : buffer.length;
  }

  if (validEnd < buffer.length) repaired = true;
  return { events, lastSeq, validEnd, needsNewline, repaired };
}

function onlyWhitespaceAfter(buffer, start) {
  for (let index = start; index < buffer.length; index++) {
    const byte = buffer[index];
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) return false;
  }
  return true;
}

async function ensureRunDir(state) {
  try {
    await fs.mkdir(state.runDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw ledgerError('EINVALIDRUN', `runDir is not usable: ${state.runDir}`, error);
  }
  const stat = await fs.lstat(state.runDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw ledgerError('EESCAPE', `runDir must be a real directory: ${state.runDir}`);
  }
}

async function statLedgerFile(state) {
  try {
    const stat = await fs.lstat(state.ledgerFile);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw ledgerError('ETAMPER', `${RUN_LEDGER_FILE} must be a regular file`);
    }
    return stat;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function resetState(state) {
  state.events = [];
  state.lastSeq = 0;
  state.validEnd = 0;
  state.fileSize = 0;
  state.fileMtimeMs = -1;
  state.needsNewline = false;
  state.loaded = true;
}

async function syncFromDisk(state, { repair }) {
  await ensureRunDir(state);
  let stat = await statLedgerFile(state);
  if (!stat) {
    resetState(state);
    return;
  }

  const unchanged = state.loaded && stat.size === state.fileSize && stat.mtimeMs === state.fileMtimeMs;
  if (unchanged && !(repair && state.validEnd < state.fileSize)) return;

  const buffer = await fs.readFile(state.ledgerFile);
  const parsed = parseLedgerBuffer(buffer);

  if (repair && parsed.repaired) {
    await fs.truncate(state.ledgerFile, parsed.validEnd);
    stat = await statLedgerFile(state);
    if (!stat) {
      resetState(state);
      return;
    }
  }

  state.events = parsed.events;
  state.lastSeq = parsed.lastSeq;
  state.validEnd = parsed.validEnd;
  state.needsNewline = parsed.needsNewline;
  state.fileSize = stat.size;
  state.fileMtimeMs = stat.mtimeMs;
  state.loaded = true;
}

function makeReadResult(events, lastSeq) {
  const result = {
    events,
    lastSeq,
    nextCursor: lastSeq,
  };
  // Compatibility aliases for callers coming from blackboard_read's report
  // shape. They stay non-enumerable so the primary API remains the agreed one.
  Object.defineProperties(result, {
    entries: { value: events, enumerable: false },
    asOfSeq: { value: lastSeq, enumerable: false },
    cursor: { value: lastSeq, enumerable: false },
  });
  return result;
}

function notifySubscribers(state, event) {
  for (const subscription of [...state.subscribers]) {
    if (!subscription.active) continue;
    try {
      const result = subscription.listener(cloneEvent(event));
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => undefined);
      }
    } catch {
      // A foreground listener must never prevent a durable append.
    }
  }
}

export function ledgerPath(runDir) {
  return path.join(resolveRunDir(runDir), RUN_LEDGER_FILE);
}

export function createRunLedger(runDir, options = {}) {
  const dir = resolveRunDir(runDir);
  const maxRecordBytes = options?.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES;
  if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes < 1) {
    throw ledgerError('EINVALIDOPTIONS', 'maxRecordBytes must be a positive safe integer');
  }
  const state = stateFor(dir);

  async function append(record) {
    const prepared = prepareRecord(record, maxRecordBytes);
    return enqueue(state, async () => {
      await syncFromDisk(state, { repair: true });
      if (state.lastSeq >= Number.MAX_SAFE_INTEGER) {
        throw ledgerError('ESEQOVERFLOW', 'ledger sequence number is exhausted');
      }
      const event = {
        v: RUN_LEDGER_VERSION,
        seq: state.lastSeq + 1,
        ts: new Date().toISOString(),
        type: prepared.type,
        ...prepared.payload,
      };
      let line;
      try {
        line = JSON.stringify(event);
      } catch (error) {
        throw ledgerError('EINVALIDEVENT', 'event is not JSON-serializable', error);
      }
      const bytes = Buffer.byteLength(line, 'utf8') + (state.needsNewline ? 1 : 0) + 1;
      if (bytes > maxRecordBytes) {
        throw ledgerError('EINVALIDEVENT', `event exceeds maxRecordBytes ${maxRecordBytes}`);
      }

      const prefix = state.needsNewline ? '\n' : '';
      let handle = null;
      try {
        handle = await fs.open(state.ledgerFile, 'a', 0o600);
        const openedStat = await handle.stat();
        if (!openedStat.isFile()) {
          throw ledgerError('ETAMPER', `${RUN_LEDGER_FILE} must be a regular file`);
        }
        await handle.writeFile(prefix + line + '\n', 'utf8');
        await handle.sync();
        const writtenStat = await handle.stat();
        state.fileSize = writtenStat.size;
        state.fileMtimeMs = writtenStat.mtimeMs;
        state.validEnd = writtenStat.size;
        state.needsNewline = false;
      } catch (error) {
        // Force a disk re-read before the next append so a partial write is
        // repaired rather than blindly extended.
        state.loaded = false;
        throw error;
      } finally {
        if (handle) await handle.close().catch(() => undefined);
      }

      state.events.push(event);
      state.lastSeq = event.seq;
      notifySubscribers(state, event);
      return cloneEvent(event);
    });
  }

  async function read(after = 0) {
    const cursor = normalizeCursor(after);
    return enqueue(state, async () => {
      await syncFromDisk(state, { repair: false });
      const events = cursor === 0
        ? state.events.map(cloneEvent)
        : state.events.filter((event) => event.seq > cursor).map(cloneEvent);
      return makeReadResult(events, state.lastSeq);
    });
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') {
      throw ledgerError('EINVALIDLISTENER', 'subscribe() requires a callback function');
    }
    const subscription = { listener, active: true };
    state.subscribers.add(subscription);
    const unsubscribe = () => {
      if (!subscription.active) return;
      subscription.active = false;
      state.subscribers.delete(subscription);
    };
    unsubscribe.unsubscribe = unsubscribe;
    unsubscribe.close = unsubscribe;
    return unsubscribe;
  }

  return Object.freeze({
    runDir: dir,
    path: state.ledgerFile,
    append,
    read,
    subscribe,
  });
}

export default createRunLedger;
