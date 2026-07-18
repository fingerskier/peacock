import assert from 'node:assert/strict';
import test from 'node:test';

import { HELP_TEXT, UsageError, parseArgs } from '../src/options.js';

test('parses the log path in any position and applies safe defaults', () => {
  const first = parseArgs(['--port', '4567', 'service.log']);
  const second = parseArgs(['service.log', '--port', '4567']);
  const defaults = parseArgs(['service.log']);

  assert.equal(first.logFile, 'service.log');
  assert.equal(second.logFile, 'service.log');
  assert.equal(first.port, 4567);
  assert.equal(defaults.port, 2025);
  assert.match(HELP_TEXT, /port \(default: 2025\)/);
  assert.equal(first.host, '127.0.0.1');
  assert.equal(first.startAt, 'tail');
  assert.equal(first.initialBytes, 64 * 1024);
  assert.equal(first.jsonl, '-');
  assert.deepEqual(first.providers, ['auto']);
});

test('parses output, startup, provider, and model controls', () => {
  const options = parseArgs([
    '--from-start',
    '--once',
    '--no-server',
    '--jsonl', 'observations.jsonl',
    '--snapshot', 'latest.json',
    '--providers', 'claude,codex,grok',
    '--model-claude', 'haiku',
    '--model-codex', 'fast',
    '--model-grok', 'fast',
    '--analysis-interval', '2500',
    'service.log',
  ]);

  assert.equal(options.startAt, 'start');
  assert.equal(options.once, true);
  assert.equal(options.server, false);
  assert.equal(options.jsonl, 'observations.jsonl');
  assert.equal(options.snapshot, 'latest.json');
  assert.deepEqual(options.providers, ['claude', 'codex', 'grok']);
  assert.deepEqual(options.models, { claude: 'haiku', codex: 'fast', grok: 'fast' });
  assert.equal(options.analysisIntervalMs, 2500);
});

test('supports deterministic-only and no-JSONL modes', () => {
  const options = parseArgs(['service.log', '--providers', 'none', '--no-jsonl']);
  assert.deepEqual(options.providers, []);
  assert.equal(options.jsonl, null);
});

test('rejects missing paths, conflicting modes, unknown options, and invalid numbers', () => {
  for (const argv of [
    [],
    ['one.log', 'two.log'],
    ['--unknown', 'one.log'],
    ['--port', 'nope', 'one.log'],
    ['--port', '70000', 'one.log'],
    ['--analysis-interval', '0', 'one.log'],
    ['--from-start', '--from-end', 'one.log'],
    ['--providers', 'claude,wat', 'one.log'],
  ]) {
    assert.throws(() => parseArgs(argv), UsageError, argv.join(' '));
  }
});

test('help and version do not require a log path', () => {
  assert.deepEqual(parseArgs(['--help']), { help: true });
  assert.deepEqual(parseArgs(['--version']), { version: true });
});
