import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';

import {
  createAtomicJsonSink,
  createJsonlFileSink,
  createJsonlSink,
} from '../src/output.js';

test('JSONL sink writes exactly one compact JSON object per line', async () => {
  const stream = new PassThrough();
  let output = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => { output += chunk; });
  const sink = createJsonlSink(stream);

  await sink.write({ schemaVersion: 1, kind: 'observation', sequence: 1 });
  await sink.write({ schemaVersion: 1, kind: 'observation', sequence: 2 });

  assert.equal(output.split('\n').filter(Boolean).length, 2);
  assert.deepEqual(output.trimEnd().split('\n').map(JSON.parse), [
    { schemaVersion: 1, kind: 'observation', sequence: 1 },
    { schemaVersion: 1, kind: 'observation', sequence: 2 },
  ]);
});

test('JSONL backpressure waits do not retain stale stream listeners', async () => {
  class BackpressuredStream extends Writable {
    constructor() {
      super({ highWaterMark: 1 });
    }

    _write(_chunk, _encoding, callback) {
      setImmediate(callback);
    }
  }

  const stream = new BackpressuredStream();
  const sink = createJsonlSink(stream);
  const baselineErrorListeners = stream.listenerCount('error');
  for (let index = 0; index < 20; index += 1) {
    await sink.write({ sequence: index });
  }

  assert.equal(stream.listenerCount('drain'), 0);
  assert.equal(stream.listenerCount('error'), baselineErrorListeners);
});

test('JSONL sink rejects an accepted write that fails asynchronously', async () => {
  const observedErrors = [];
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      setImmediate(() => callback(new Error('late write failure')));
    },
  });
  stream.on('error', error => observedErrors.push(error));
  const sink = createJsonlSink(stream);

  await assert.rejects(sink.write({ sequence: 1 }), /late write failure/);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(observedErrors.length, 1);
});

test('atomic JSON sink replaces the latest complete snapshot', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'peacock-output-'));
  const path = join(directory, 'latest.json');
  try {
    const sink = createAtomicJsonSink(path);
    await sink.write({ sequence: 1, summary: 'first' });
    await sink.write({ sequence: 2, summary: 'second' });

    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
      sequence: 2,
      summary: 'second',
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('JSONL file sink appends complete records across sessions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'peacock-jsonl-'));
  const path = join(directory, 'observations.jsonl');
  try {
    const first = await createJsonlFileSink(path);
    await first.write({ sequence: 1 });
    await first.close();
    const second = await createJsonlFileSink(path);
    await second.write({ sequence: 2 });
    await second.close();

    const values = (await readFile(path, 'utf8')).trimEnd().split('\n').map(JSON.parse);
    assert.deepEqual(values, [{ sequence: 1 }, { sequence: 2 }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
