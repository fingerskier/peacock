import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runApp } from '../src/app.js';
import { parseArgs } from '../src/options.js';

test('one-shot deterministic mode writes canonical JSONL and latest snapshot', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'peacock-app-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logPath = join(directory, 'service.log');
  const jsonlPath = join(directory, 'observations.jsonl');
  const snapshotPath = join(directory, 'latest.json');
  await writeFile(
    logPath,
    '{"timestamp":"2026-07-18T12:00:00Z","level":"info","message":"ready","service":"api","latency_ms":7}\n',
  );

  const options = parseArgs([
    logPath,
    '--once',
    '--no-server',
    '--from-start',
    '--providers', 'none',
    '--jsonl', jsonlPath,
    '--snapshot', snapshotPath,
  ]);
  const result = await runApp(options);

  assert.equal(result.completed, true);
  assert.equal(result.providers.length, 0);
  assert.equal(result.snapshot.kind, 'snapshot');
  assert.equal(result.snapshot.sequence, 1);
  assert.equal(result.snapshot.facts.find(fact => fact.key === 'service').value, 'api');
  assert.equal(result.snapshot.metrics.find(metric => metric.id === 'latency_ms').points[0].value, 7);

  const observations = (await readFile(jsonlPath, 'utf8')).trimEnd().split('\n').map(JSON.parse);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].kind, 'observation');
  assert.deepEqual(JSON.parse(await readFile(snapshotPath, 'utf8')), result.snapshot);
});

test('provider selection filters discovered tools while retaining stable order', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'peacock-app-providers-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logPath = join(directory, 'empty.log');
  await writeFile(logPath, '');

  const options = parseArgs([
    logPath,
    '--once',
    '--no-server',
    '--no-jsonl',
    '--providers', 'grok,claude',
  ]);
  const discovered = [
    { id: 'claude', model: 'fast-claude' },
    { id: 'codex', model: 'fast-codex' },
    { id: 'grok', model: 'fast-grok' },
  ];
  const result = await runApp(options, {
    discoverProviders: () => discovered,
  });

  assert.deepEqual(result.providers.map(provider => provider.id), ['claude', 'grok']);
});

test('quiet-file API exposes discovered rotation before the first batch', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'peacock-app-rotation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logPath = join(directory, 'quiet.log');
  await writeFile(logPath, '');

  const options = parseArgs([
    logPath,
    '--from-end',
    '--no-jsonl',
    '--providers', 'claude',
    '--port', '0',
  ]);
  const app = await runApp(options, {
    discoverProviders: () => [{ id: 'claude', model: 'fast-claude' }],
  });
  t.after(() => app.close());

  const response = await fetch(`http://127.0.0.1:${app.address.port}/api/v1/snapshot`);
  const snapshot = await response.json();

  assert.equal(snapshot.sequence, 0);
  assert.deepEqual(snapshot.rotation, {
    available: ['claude'],
    lastProvider: null,
    nextProvider: 'claude',
  });
});

test('one-shot from-start mode drains all content present beyond one read chunk', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'peacock-app-drain-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logPath = join(directory, 'large.log');
  const line = `${'x'.repeat(299)}\n`;
  const contents = line.repeat(20);
  await writeFile(logPath, contents);

  const options = parseArgs([
    logPath,
    '--once',
    '--no-server',
    '--no-jsonl',
    '--providers', 'none',
    '--from-start',
    '--max-read-bytes', '1024',
  ]);
  const result = await runApp(options);

  assert.equal(result.completed, true);
  assert.equal(result.snapshot.source.toOffset, Buffer.byteLength(contents));
  assert.equal(result.snapshot.source.lineCount, 20);
  assert.equal(result.snapshot.events.length, 20);
});
