import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  RUN_LEDGER_FILE,
  createRunLedger,
  ledgerPath,
} from '../../src/core/run-ledger.mjs';

async function makeRunDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'run-ledger-'));
}

async function readJsonLines(file) {
  const raw = await fs.readFile(file, 'utf8');
  return raw.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
}

function storedEvent(seq, type, extra = {}) {
  return {
    v: 1,
    seq,
    ts: '2026-01-01T00:00:00.000Z',
    type,
    ...extra,
  };
}

test('append assigns sequence and version, persists JSONL, and read supports cursors', async () => {
  const runDir = await makeRunDir();
  const ledger = createRunLedger(runDir);

  const first = await ledger.append({
    type: 'stage-change',
    stage: 'PLANNED',
    seq: 999,
    ts: 'spoofed',
    v: 99,
  });
  assert.equal(first.v, 1);
  assert.equal(first.seq, 1);
  assert.equal(first.type, 'stage-change');
  assert.equal(first.stage, 'PLANNED');
  assert.notEqual(first.ts, 'spoofed');
  assert.match(first.ts, /^\d{4}-\d{2}-\d{2}T/);

  const second = await ledger.append({
    type: 'blackboard-update',
    topic: 'findings',
    key: 'metric',
    payload: { accuracy: 94.2 },
  });
  assert.equal(second.seq, 2);

  const all = await ledger.read();
  assert.deepEqual(Object.keys(all), ['events', 'lastSeq', 'nextCursor']);
  assert.equal(all.events.length, 2);
  assert.equal(all.lastSeq, 2);
  assert.equal(all.nextCursor, 2);
  assert.equal(all.entries, all.events);
  assert.equal(all.asOfSeq, 2);

  const delta = await ledger.read(1);
  assert.deepEqual(delta.events.map((event) => event.seq), [2]);
  assert.equal(delta.lastSeq, 2);

  const fromStringCursor = await ledger.read('1');
  assert.deepEqual(fromStringCursor.events.map((event) => event.seq), [2]);

  const beyond = await ledger.read(100);
  assert.deepEqual(beyond.events, []);
  assert.equal(beyond.lastSeq, 2);
  assert.equal(beyond.nextCursor, 2);

  const lines = await readJsonLines(ledgerPath(runDir));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], first);
  assert.equal(path.basename(ledgerPath(runDir)), RUN_LEDGER_FILE);

  first.stage = 'mutated-after-return';
  const stored = await ledger.read();
  assert.equal(stored.events[0].stage, 'PLANNED');
});

test('a second process recovers the cursor from disk and appends without duplicating seq', async () => {
  const runDir = await makeRunDir();
  const ledger = createRunLedger(runDir);
  await ledger.append({ type: 'one' });
  await ledger.append({ type: 'two' });

  const moduleUrl = pathToFileURL(path.resolve('src/core/run-ledger.mjs')).href;
  const script = [
    `import { createRunLedger } from ${JSON.stringify(moduleUrl)};`,
    `const ledger = createRunLedger(process.env.RUN_LEDGER_TEST_DIR);`,
    `const event = await ledger.append({ type: 'from-child', taskId: 'task-a' });`,
    `process.stdout.write(JSON.stringify(event));`,
  ].join('\n');
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
    env: { ...process.env, RUN_LEDGER_TEST_DIR: runDir },
  });
  const childEvent = JSON.parse(output);
  assert.equal(childEvent.seq, 3);

  const restarted = createRunLedger(runDir);
  const replay = await restarted.read();
  assert.deepEqual(replay.events.map((event) => event.seq), [1, 2, 3]);
  assert.equal(replay.events[2].type, 'from-child');
  assert.equal(replay.events[2].taskId, 'task-a');

  const next = await restarted.append({ type: 'after-restart' });
  assert.equal(next.seq, 4);
});

test('concurrent appends through two instances share one ordered serializer', async () => {
  const runDir = await makeRunDir();
  const first = createRunLedger(runDir);
  const second = createRunLedger(runDir);

  const results = await Promise.all(
    Array.from({ length: 48 }, (_, index) =>
      (index % 2 === 0 ? first : second).append({
        type: 'agent-progress',
        agentId: `agent-${index % 4}`,
        taskId: `task-${index}`,
        progress: index,
      })),
  );

  assert.deepEqual(
    results.map((event) => event.seq).sort((a, b) => a - b),
    Array.from({ length: 48 }, (_, index) => index + 1),
  );
  const replay = await first.read();
  assert.deepEqual(
    replay.events.map((event) => event.seq),
    Array.from({ length: 48 }, (_, index) => index + 1),
  );
  assert.equal((await readJsonLines(ledgerPath(runDir))).length, 48);
});

test('append snapshots the caller payload before queuing', async () => {
  const runDir = await makeRunDir();
  const ledger = createRunLedger(runDir);
  const record = {
    type: 'budget-decision',
    decision: { action: 'extend', roundDelta: 1 },
    nested: { value: 'before' },
  };

  const pending = ledger.append(record);
  record.decision.action = 'stop';
  record.nested.value = 'after';
  const event = await pending;

  assert.equal(event.decision.action, 'extend');
  assert.equal(event.nested.value, 'before');
  const replay = await ledger.read();
  assert.equal(replay.events[0].decision.action, 'extend');
  assert.equal(replay.events[0].nested.value, 'before');
});

test('append repairs a torn tail instead of concatenating the next event', async () => {
  const runDir = await makeRunDir();
  const file = ledgerPath(runDir);
  const valid = JSON.stringify(storedEvent(1, 'run-start')) + '\n';
  await fs.writeFile(file, valid + '{"v":1,"seq":2,"type":"torn', 'utf8');

  const ledger = createRunLedger(runDir);
  const preview = await ledger.read();
  assert.deepEqual(preview.events.map((event) => event.seq), [1]);
  assert.equal(preview.lastSeq, 1);
  const event = await ledger.append({ type: 'run-end', status: 'ok' });
  assert.equal(event.seq, 2);

  const raw = await fs.readFile(file, 'utf8');
  assert.ok(!raw.includes('"type":"torn'), 'torn tail should be removed');
  const lines = await readJsonLines(file);
  assert.deepEqual(lines.map((line) => line.seq), [1, 2]);
  assert.equal(lines[1].type, 'run-end');
});

test('append repairs a torn tail that already contains a newline', async () => {
  const runDir = await makeRunDir();
  const file = ledgerPath(runDir);
  const valid = JSON.stringify(storedEvent(1, 'one')) + '\n';
  await fs.writeFile(file, valid + '{"v":1,"seq":2,', 'utf8');
  await fs.appendFile(file, '\n', 'utf8');

  const ledger = createRunLedger(runDir);
  const event = await ledger.append({ type: 'two' });
  assert.equal(event.seq, 2);
  const lines = await readJsonLines(file);
  assert.deepEqual(lines.map((line) => line.type), ['one', 'two']);
});

test('append preserves a valid final record without a newline', async () => {
  const runDir = await makeRunDir();
  const file = ledgerPath(runDir);
  await fs.writeFile(file, JSON.stringify(storedEvent(5, 'seeded')), 'utf8');

  const ledger = createRunLedger(runDir);
  const event = await ledger.append({ type: 'next' });
  assert.equal(event.seq, 6);
  const lines = await readJsonLines(file);
  assert.deepEqual(lines.map((line) => line.seq), [5, 6]);
});

test('malformed records in the middle of the file fail closed', async () => {
  const runDir = await makeRunDir();
  const file = ledgerPath(runDir);
  await fs.writeFile(
    file,
    [
      JSON.stringify(storedEvent(1, 'one')),
      'this is not json',
      JSON.stringify(storedEvent(2, 'two')),
      '',
    ].join('\n'),
    'utf8',
  );

  const ledger = createRunLedger(runDir);
  await assert.rejects(() => ledger.read(), (error) => error?.code === 'ECORRUPT');
  await assert.rejects(() => ledger.append({ type: 'three' }), (error) => error?.code === 'ECORRUPT');
});

test('subscribe receives committed events in order and isolates listener failures', async () => {
  const runDir = await makeRunDir();
  const writer = createRunLedger(runDir);
  const reader = createRunLedger(runDir);
  const seen = [];
  const throwing = [];

  const unsubscribe = reader.subscribe((event) => {
    seen.push(event);
    event.type = 'mutated-in-listener';
  });
  const unsubscribeThrow = reader.subscribe((event) => {
    throwing.push(event.seq);
    throw new Error('listener failure must stay isolated');
  });

  await writer.append({ type: 'stage-change', stage: 'RUNNING' });
  await writer.append({ type: 'agent-progress', agentId: 'agent-1', taskId: 'task-1' });
  await writer.append({ type: 'supervisor-action', decision: 'INTERVENE_STALL' });

  assert.deepEqual(seen.map((event) => event.seq), [1, 2, 3]);
  assert.deepEqual(seen.map((event) => event.type), [
    'mutated-in-listener',
    'mutated-in-listener',
    'mutated-in-listener',
  ]);
  assert.deepEqual(throwing, [1, 2, 3]);

  const replay = await reader.read();
  assert.deepEqual(replay.events.map((event) => event.type), [
    'stage-change',
    'agent-progress',
    'supervisor-action',
  ]);

  unsubscribe();
  unsubscribeThrow();
  await writer.append({ type: 'run-end' });
  assert.equal(seen.length, 3);
  assert.equal(throwing.length, 3);
  assert.equal((await reader.read()).lastSeq, 4);
});

test('invalid records and cursors are rejected without consuming a sequence number', async () => {
  const runDir = await makeRunDir();
  const ledger = createRunLedger(runDir, { maxRecordBytes: 512 });
  const common = (code) => (error) => error?.code === code;

  assert.throws(() => createRunLedger(''), common('EINVALIDRUN'));
  assert.throws(() => createRunLedger('   '), common('EINVALIDRUN'));
  assert.throws(() => ledger.subscribe('not-a-function'), common('EINVALIDLISTENER'));

  await assert.rejects(() => ledger.append(null), common('EINVALIDEVENT'));
  await assert.rejects(() => ledger.append([]), common('EINVALIDEVENT'));
  await assert.rejects(() => ledger.append({}), common('EINVALIDEVENT'));
  await assert.rejects(() => ledger.append({ type: '' }), common('EINVALIDEVENT'));
  await assert.rejects(() => ledger.append({ type: 42 }), common('EINVALIDEVENT'));
  await assert.rejects(() => ledger.append({ type: ' padded ' }), common('EINVALIDEVENT'));
  await assert.rejects(() => ledger.append({ type: 'x', value: undefined }), common('EINVALIDEVENT'));
  await assert.rejects(() => ledger.append({ type: 'x', fn: () => 1 }), common('EINVALIDEVENT'));
  await assert.rejects(() => ledger.append({ type: 'x', big: 1n }), common('EINVALIDEVENT'));
  await assert.rejects(() => ledger.append({ type: 'x', number: Number.NaN }), common('EINVALIDEVENT'));
  await assert.rejects(() => ledger.append({ type: 'x', when: new Date() }), common('EINVALIDEVENT'));
  const sparse = [];
  sparse.length = 2;
  sparse[1] = 'x';
  await assert.rejects(() => ledger.append({ type: 'x', sparse }), common('EINVALIDEVENT'));

  const circular = { type: 'x', payload: {} };
  circular.payload.self = circular.payload;
  await assert.rejects(() => ledger.append(circular), common('EINVALIDEVENT'));

  const dangerous = JSON.parse('{"__proto__":{"polluted":true}}');
  await assert.rejects(() => ledger.append({ type: 'x', payload: dangerous }), common('EINVALIDEVENT'));
  const withToJson = { type: 'x', payload: {} };
  Object.defineProperty(withToJson.payload, 'toJSON', {
    enumerable: false,
    value: () => ({ changed: true }),
  });
  await assert.rejects(() => ledger.append(withToJson), common('EINVALIDEVENT'));

  await assert.rejects(
    () => ledger.append({ type: 'x', blob: 'X'.repeat(2048) }),
    common('EINVALIDEVENT'),
  );
  await assert.rejects(() => ledger.read(-1), common('EINVALIDCURSOR'));
  await assert.rejects(() => ledger.read(1.5), common('EINVALIDCURSOR'));
  await assert.rejects(() => ledger.read('not-a-cursor'), common('EINVALIDCURSOR'));

  const first = await ledger.append({ type: 'valid', ok: true });
  assert.equal(first.seq, 1);
  assert.equal((await ledger.read()).events.length, 1);
});
