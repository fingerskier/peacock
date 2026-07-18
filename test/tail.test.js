import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createTail } from '../src/tail.js';

const TEST_TIMEOUT_MS = 2_000;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'peacock-tail-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  return join(directory, 'application.log');
}

async function eventually(predicate, message = 'condition was not met') {
  const deadline = Date.now() + TEST_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  assert.fail(message);
}

function collect(filePath, options = {}) {
  const batches = [];
  const tail = createTail(
    filePath,
    { pollIntervalMs: 10, ...options },
    async batch => batches.push(batch),
  );

  return { batches, tail };
}

test('validates watcher options before starting', () => {
  const callback = () => {};

  assert.throws(() => createTail('', {}, callback), /filePath/);
  assert.throws(() => createTail('app.log', null, callback), /options/);
  assert.throws(() => createTail('app.log', {}, undefined), /onBatch/);
  assert.throws(() => createTail('app.log', { pollIntervalMs: 0 }, callback), /pollIntervalMs/);
  assert.throws(() => createTail('app.log', { initialBytes: -1 }, callback), /initialBytes/);
  assert.throws(() => createTail('app.log', { maxReadBytes: 0 }, callback), /maxReadBytes/);
  assert.throws(() => createTail('app.log', { startAt: 'middle' }, callback), /startAt/);
});

test('tails a bounded initial window once and emits complete line batches', async t => {
  const filePath = await fixture(t);
  await writeFile(filePath, 'drop-me\none\n\u4e8c\n');

  const { batches, tail } = collect(filePath, {
    initialBytes: 11,
    maxReadBytes: 3,
  });
  t.after(() => tail.stop());

  await eventually(
    () => batches.flatMap(batch => batch.lines).length === 2,
    'initial tail lines were not delivered',
  );
  await tail.flush();

  assert.deepEqual(batches.flatMap(batch => batch.lines), ['one', '\u4e8c']);
  assert.equal(batches.map(batch => batch.text).join(''), 'one\n\u4e8c\n');

  for (const batch of batches) {
    assert.equal(batch.byteCount, Buffer.byteLength(batch.text));
    assert.equal(batch.lineCount, batch.lines.length);
    assert.equal(batch.source.path, filePath);
    assert.equal(batch.source.generation, 0);
    assert.equal(typeof batch.observedAt, 'string');
    assert.ok(!Number.isNaN(Date.parse(batch.observedAt)));
  }

  assert.equal(batches[0].source.fromOffset, 8);
  assert.equal(batches.at(-1).source.toOffset, Buffer.byteLength('drop-me\none\n\u4e8c\n'));

  const delivered = batches.length;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(batches.length, delivered, 'initial content must not be duplicated');
});

test('preserves UTF-8 code points and line fragments across reads and appends', async t => {
  const filePath = await fixture(t);
  await writeFile(filePath, '');

  const { batches, tail } = collect(filePath, {
    startAt: 'end',
    maxReadBytes: 2,
  });
  t.after(() => tail.stop());
  await tail.flush();

  const emoji = Buffer.from('\ud83e\udda9');
  await appendFile(filePath, emoji.subarray(0, 2));
  await tail.flush();
  assert.equal(batches.length, 0);

  await appendFile(filePath, Buffer.concat([emoji.subarray(2), Buffer.from(' value=1')]));
  await tail.flush();
  assert.equal(batches.length, 0);

  await appendFile(filePath, '\nlater');
  await eventually(() => batches.length === 1);
  assert.deepEqual(batches[0].lines, ['\ud83e\udda9 value=1']);
  assert.equal(batches[0].text, '\ud83e\udda9 value=1\n');

  await appendFile(filePath, '\n');
  await eventually(() => batches.length === 2);
  assert.deepEqual(batches[1].lines, ['later']);
});

test('reports truncation, resets offsets, and advances the generation', async t => {
  const filePath = await fixture(t);
  await writeFile(filePath, 'old\n');

  const { batches, tail } = collect(filePath, { startAt: 'end' });
  t.after(() => tail.stop());
  await tail.flush();

  await appendFile(filePath, 'next\n');
  await eventually(() => batches.length === 1);
  assert.deepEqual(batches[0].lines, ['next']);
  assert.equal(batches[0].source.generation, 0);

  await writeFile(filePath, 'fresh\n');
  await eventually(() => batches.length === 2);

  assert.deepEqual(batches[1].lines, ['fresh']);
  assert.equal(batches[1].resetReason, 'truncated');
  assert.equal(batches[1].source.generation, 1);
  assert.equal(batches[1].source.fromOffset, 0);
  assert.equal(batches[1].source.toOffset, 6);
});

test('detects same-sized file replacement using file identity', async t => {
  const filePath = await fixture(t);
  const rotatedPath = `${filePath}.1`;
  await writeFile(filePath, 'old\n');

  const { batches, tail } = collect(filePath, { startAt: 'end' });
  t.after(() => tail.stop());
  await tail.flush();

  await rename(filePath, rotatedPath);
  await writeFile(filePath, 'new\n');
  await eventually(() => batches.length === 1);

  assert.deepEqual(batches[0].lines, ['new']);
  assert.equal(batches[0].resetReason, 'replaced');
  assert.equal(batches[0].source.generation, 1);
  assert.equal(batches[0].source.fromOffset, 0);
});

test('detects an equal-sized same-inode rewrite behind the cursor', async t => {
  const filePath = await fixture(t);
  await writeFile(filePath, 'old1\nold2\n');

  const { batches, tail } = collect(filePath, { startAt: 'end' });
  t.after(() => tail.stop());
  await tail.flush();

  await writeFile(filePath, 'new1\nnew2\n');
  await tail.flush();

  assert.deepEqual(batches.flatMap(batch => batch.lines), ['new1', 'new2']);
  assert.equal(batches[0].resetReason, 'truncated');
  assert.equal(batches[0].source.generation, 1);
  assert.equal(batches[0].source.fromOffset, 0);
});

test('detects same-inode truncate and regrowth beyond the prior cursor', async t => {
  const filePath = await fixture(t);
  await writeFile(filePath, 'old\n');

  const { batches, tail } = collect(filePath, { startAt: 'end' });
  t.after(() => tail.stop());
  await tail.flush();

  await writeFile(filePath, 'new-first\nnew-second\n');
  await tail.flush();

  assert.deepEqual(batches.flatMap(batch => batch.lines), ['new-first', 'new-second']);
  assert.equal(batches[0].resetReason, 'truncated');
  assert.equal(batches[0].source.generation, 1);
  assert.equal(batches[0].source.fromOffset, 0);
});

test('does not reset for metadata changes or ordinary appends', async t => {
  const filePath = await fixture(t);
  await writeFile(filePath, 'old\n');

  const { batches, tail } = collect(filePath, { startAt: 'end' });
  t.after(() => tail.stop());
  await tail.flush();

  const touchedAt = new Date(Date.now() + 1_000);
  await utimes(filePath, touchedAt, touchedAt);
  await tail.flush();
  await appendFile(filePath, 'next\n');
  await tail.flush();

  assert.deepEqual(batches.flatMap(batch => batch.lines), ['next']);
  assert.equal(batches[0].resetReason, undefined);
  assert.equal(batches[0].source.generation, 0);
  assert.equal(batches[0].source.fromOffset, 4);
});

test('waits for a missing file and applies the requested startup mode when it appears', async t => {
  const filePath = await fixture(t);
  const { batches, tail } = collect(filePath, { startAt: 'start' });
  t.after(() => tail.stop());

  await tail.flush();
  assert.equal(batches.length, 0);

  await writeFile(filePath, 'born\n');
  await eventually(() => batches.length === 1);

  assert.deepEqual(batches[0].lines, ['born']);
  assert.equal(batches[0].source.generation, 0);
  assert.equal(batches[0].resetReason, undefined);
});

test('startAt end ignores an existing partial line', async t => {
  const filePath = await fixture(t);
  await writeFile(filePath, 'existing partial');

  const { batches, tail } = collect(filePath, { startAt: 'end' });
  t.after(() => tail.stop());
  await tail.flush();

  await appendFile(filePath, ' suffix\nfirst full\n');
  await eventually(() => batches.length > 0);

  assert.deepEqual(batches.flatMap(batch => batch.lines), ['first full']);
});

test('stop prevents callbacks from pending polls', async t => {
  const filePath = await fixture(t);
  const { batches, tail } = collect(filePath, { startAt: 'start' });

  await tail.stop();
  await writeFile(filePath, 'too late\n');
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(batches.length, 0);
});

test('drain snapshots an EOF boundary instead of chasing a growing file', async t => {
  const filePath = await fixture(t);
  const initialContents = Array.from(
    { length: 20 },
    (_, index) => `seed${String(index).padStart(3, '0')}\n`,
  ).join('');
  await writeFile(filePath, initialContents);

  const batches = [];
  let appended = 0;
  const tail = createTail(filePath, {
    startAt: 'start',
    maxReadBytes: 8,
    pollIntervalMs: 60_000,
  }, async batch => {
    batches.push(batch);
    const suffix = String(appended).padStart(3, '0');
    appended += 1;
    await appendFile(filePath, `grow${suffix}\n`);
  });
  t.after(() => tail.stop());

  let timeout;
  try {
    await Promise.race([
      tail.drain(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('drain chased live appends')), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    tail.stop();
  }

  const consumedOffset = batches.at(-1).source.toOffset;
  assert.equal(consumedOffset, Buffer.byteLength(initialContents) + 8);
  assert.ok((await stat(filePath)).size > consumedOffset);
});
