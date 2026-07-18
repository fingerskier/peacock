import assert from 'node:assert/strict';
import test from 'node:test';

import { createBatchScheduler } from '../src/scheduler.js';

function makeBatch(text, fromOffset = 0) {
  return {
    text,
    lines: text.trimEnd().split('\n'),
    source: {
      path: 'service.log',
      generation: '1:1',
      fromOffset,
      toOffset: fromOffset + Buffer.byteLength(text),
    },
    observedAt: '2026-07-18T12:00:00.000Z',
    byteCount: Buffer.byteLength(text),
    lineCount: text.trimEnd().split('\n').length,
  };
}

test('scheduler coalesces pending batches and never overlaps flushes', async () => {
  let release;
  let active = 0;
  let maxActive = 0;
  const seen = [];
  const scheduler = createBatchScheduler({
    intervalMs: 1,
    maxBufferedBytes: 1024,
    onFlush: async value => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      seen.push(value.text);
      if (seen.length === 1) {
        await new Promise(resolve => { release = resolve; });
      }
      active -= 1;
    },
  });

  scheduler.push(makeBatch('one\n'));
  await new Promise(resolve => setTimeout(resolve, 10));
  scheduler.push(makeBatch('two\n', 4));
  scheduler.push(makeBatch('three\n', 8));
  release();
  await scheduler.flush();

  assert.equal(maxActive, 1);
  assert.deepEqual(seen, ['one\n', 'two\nthree\n']);
  await scheduler.stop();
});

test('scheduler drops oldest complete lines when its byte bound is exceeded', async () => {
  const seen = [];
  const scheduler = createBatchScheduler({
    intervalMs: 60_000,
    maxBufferedBytes: 8,
    onFlush: async value => seen.push(value),
  });

  scheduler.push(makeBatch('1111\n2222\n3333\n'));
  await scheduler.flush();

  assert.equal(seen[0].text, '3333\n');
  assert.ok(seen[0].droppedBytes >= 10);
  assert.equal(seen[0].source.fromOffset, 10);
  assert.equal(seen[0].source.toOffset - seen[0].source.fromOffset, seen[0].byteCount);
  await scheduler.stop();
});

test('scheduler never merges batches across file generations', async () => {
  const seen = [];
  const scheduler = createBatchScheduler({
    intervalMs: 60_000,
    maxBufferedBytes: 1024,
    onFlush: async value => seen.push(value),
  });
  const oldGeneration = makeBatch('old\n');
  const newGeneration = {
    ...makeBatch('new\n'),
    source: {
      ...makeBatch('new\n').source,
      generation: '2:1',
    },
    resetReason: 'replaced',
  };

  scheduler.push(oldGeneration);
  scheduler.push(newGeneration);
  await scheduler.flush();

  assert.deepEqual(seen.map(value => value.text), ['old\n', 'new\n']);
  assert.deepEqual(seen.map(value => value.source.generation), ['1:1', '2:1']);
  await scheduler.stop();
});
