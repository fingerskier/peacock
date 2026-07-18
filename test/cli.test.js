import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const packageJson = require('../package.json');
const cli = join(process.cwd(), packageJson.bin.vulgarian);

test('package exposes only the vulgarian executable', () => {
  assert.equal(packageJson.name, 'vulgarian');
  assert.deepEqual(packageJson.bin, { vulgarian: './bin/vulgarian.js' });
});

test('CLI help and version work without loading a log file', async () => {
  const help = await execFileAsync(process.execPath, [cli, '--help'], { timeout: 5_000 });
  assert.match(help.stdout, /incremental log analysis as validated JSONL/);
  assert.match(help.stdout, /^vulgarian /);
  assert.match(help.stdout, /--providers/);

  const version = await execFileAsync(process.execPath, [cli, '--version'], { timeout: 5_000 });
  assert.match(version.stdout, /^0\.2\.0\s*$/);
});

test('CLI reports usage errors without contaminating stdout', async () => {
  await assert.rejects(
    execFileAsync(process.execPath, [cli, '--wat'], { timeout: 5_000 }),
    error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /unknown option: --wat/);
      assert.match(error.stderr, /Try vulgarian --help/);
      return true;
    },
  );
});

test('CLI once mode emits only canonical JSONL on stdout', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'peacock-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const logPath = join(directory, 'service.log');
  await writeFile(logPath, '2026-07-18T12:00:00Z INFO service=api latency_ms=9\n');

  const result = await execFileAsync(process.execPath, [
    cli,
    logPath,
    '--once',
    '--no-server',
    '--from-start',
    '--providers', 'none',
  ], { timeout: 5_000 });

  const lines = result.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  const observation = JSON.parse(lines[0]);
  assert.equal(observation.schemaVersion, 1);
  assert.equal(observation.kind, 'observation');
  assert.equal(observation.generator.name, 'builtin');
  assert.match(result.stderr, /Providers: deterministic only/);
});
