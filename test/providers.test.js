import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtureMarker = process.argv.indexOf('--provider-fixture');

if (fixtureMarker !== -1) {
  await runFixture(process.argv[fixtureMarker + 1], process.argv[fixtureMarker + 2]);
} else {
  await registerTests();
}

async function registerTests() {
  const { test } = await import('node:test');
  const {
    createProviderRotator,
    discoverProviders,
    resolveWindowsTaskkill,
    runProvider,
  } = await import('../src/providers.js');

  const fixtureFile = fileURLToPath(import.meta.url);

  function fixtureCommand(mode, label = mode) {
    return {
      command: process.execPath,
      commandArgs: [fixtureFile, '--provider-fixture', mode, label],
    };
  }

  function fixtureProvider(id, mode, model = `${id}-fast`) {
    return {
      id,
      label: id[0].toUpperCase() + id.slice(1),
      model,
      version: `${id} fixture`,
      ...fixtureCommand(mode),
    };
  }

  test('discoverProviders probes commands, skips unavailable tools, and preserves provider order', () => {
    const providers = discoverProviders({
      commands: {
        claude: fixtureCommand('probe-ok', 'claude'),
        codex: fixtureCommand('probe-fail', 'codex'),
        grok: fixtureCommand('probe-fail', 'not-grok'),
        agent: fixtureCommand('probe-ok', 'grok-agent'),
      },
      env: {},
      models: {
        claude: 'claude-test-fast',
        grok: 'grok-test-fast',
      },
    });

    assert.deepEqual(providers.map(({ id }) => id), ['claude', 'grok']);
    assert.equal(providers[0].model, 'claude-test-fast');
    assert.equal(providers[1].model, 'grok-test-fast');
    assert.equal(providers[1].sourceCommand, 'agent');
    assert.match(providers[1].version, /grok-agent/);
    assert.deepEqual(JSON.parse(JSON.stringify(providers)), providers);
  });

  test('discoverProviders prefers Vulgarian model environment overrides with legacy fallback', () => {
    const seen = [];
    const providers = discoverProviders({
      commands: {
        claude: 'fixture-claude',
        codex: 'fixture-codex',
        grok: null,
        agent: null,
      },
      env: {
        VULGARIAN_CLAUDE_MODEL: 'env-claude-fast',
        PEACOCK_CLAUDE_MODEL: 'legacy-claude-ignored',
        PEACOCK_CODEX_MODEL: 'legacy-codex-fast',
      },
      probe(invocation, definition) {
        seen.push([definition.id, invocation.command]);
        return { available: true, version: `${definition.id} injected` };
      },
    });

    assert.deepEqual(seen, [
      ['claude', 'fixture-claude'],
      ['codex', 'fixture-codex'],
    ]);
    assert.deepEqual(providers.map(({ id, model }) => [id, model]), [
      ['claude', 'env-claude-fast'],
      ['codex', 'legacy-codex-fast'],
    ]);
  });

  test('default Windows commands resolve only from absolute PATH directories', () => {
    const probed = [];
    const checked = [];
    const providers = discoverProviders({
      commands: { codex: null, grok: null, agent: null },
      env: {
        PATH: '.;relative-bin;C:\\Trusted\\bin;C:\\Other\\bin',
        PATHEXT: '.EXE;.CMD',
      },
      platform: 'win32',
      fileExists(candidate) {
        checked.push(candidate);
        return candidate.toLowerCase() === 'c:\\trusted\\bin\\claude.exe';
      },
      probe(invocation) {
        probed.push(invocation.command);
        return { available: true, version: 'claude fixture' };
      },
    });

    assert.deepEqual(probed, ['C:\\Trusted\\bin\\claude.EXE']);
    assert.deepEqual(providers.map(provider => provider.id), ['claude']);
    assert.ok(checked.every(candidate => path.win32.isAbsolute(candidate)));
    assert.ok(checked.every(candidate => !candidate.includes('relative-bin')));
  });

  test('default Windows Codex PATH resolution still uses the package shim', () => {
    const nodeDirectory = 'C:\\Program Files\\FixtureNode';
    const packageEntry = path.win32.join(
      nodeDirectory,
      'node_modules',
      '@openai',
      'codex',
      'bin',
      'codex.js',
    );
    const siblingNode = path.win32.join(nodeDirectory, 'node.exe');
    const probed = [];
    const providers = discoverProviders({
      commands: { claude: null, grok: null, agent: null },
      env: { PATH: nodeDirectory, PATHEXT: '.EXE;.CMD' },
      platform: 'win32',
      fileExists(candidate) {
        return [
          path.win32.join(nodeDirectory, 'codex.CMD'),
          packageEntry,
          siblingNode,
        ].some(expected => candidate.toLowerCase() === expected.toLowerCase());
      },
      probe(invocation) {
        probed.push(invocation);
        return { available: true, version: 'codex fixture' };
      },
    });

    assert.equal(providers[0].id, 'codex');
    assert.equal(probed[0].command, siblingNode);
    assert.deepEqual(probed[0].commandArgs, [packageEntry]);
  });

  test('createProviderRotator cycles a stable snapshot and handles no providers', () => {
    const providers = [{ id: 'claude' }, { id: 'codex' }, { id: 'grok' }];
    const rotator = createProviderRotator(providers);
    providers.reverse();

    assert.deepEqual(rotator.state(), {
      available: ['claude', 'codex', 'grok'],
      lastProvider: null,
      nextProvider: 'claude',
    });
    assert.equal(rotator.next().id, 'claude');
    assert.deepEqual(rotator.state(), {
      available: ['claude', 'codex', 'grok'],
      lastProvider: 'claude',
      nextProvider: 'codex',
    });
    assert.equal(rotator.next().id, 'codex');
    assert.equal(rotator.next().id, 'grok');
    assert.equal(rotator.next().id, 'claude');
    assert.equal(createProviderRotator([]).next(), null);
    assert.deepEqual(createProviderRotator([]).state(), {
      available: [],
      lastProvider: null,
      nextProvider: null,
    });
  });

  test('Windows tree termination resolves taskkill from absolute System32 only', () => {
    assert.equal(
      resolveWindowsTaskkill({ SystemRoot: 'C:\\Windows' }),
      'C:\\Windows\\System32\\taskkill.exe',
    );
    assert.equal(resolveWindowsTaskkill({ SystemRoot: '.\\untrusted-repo' }), null);
    assert.equal(resolveWindowsTaskkill({}), null);
  });

  test('runProvider sends prompts only over stdin and parses direct structured JSON', async () => {
    const schema = {
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    };
    const result = await runProvider(fixtureProvider('claude', 'echo-request', 'fable'), {
      prompt: 'analyze secret-looking log input',
      schema,
      timeoutMs: 1_000,
      maxOutputBytes: 32_000,
    });

    assert.equal(result.ok, true);
    assert.match(result.candidate.received, /analyze secret-looking log input/);
    assert.equal(result.candidate.argv.includes('analyze secret-looking log input'), false);
    assert.notEqual(result.candidate.cwd, process.cwd());
    assert.equal(existsSync(result.candidate.cwd), false, 'Claude isolated cwd is removed');
    assert.deepEqual(result.candidate.argv.slice(-2, -1), ['--no-session-persistence']);
    assert.ok(result.candidate.argv.includes('--json-schema'));
    assert.deepEqual(result.provenance, {
      provider: 'claude',
      model: 'fable',
      version: 'claude fixture',
    });
    assert.equal(Number.isFinite(result.durationMs), true);
    assert.ok(result.durationMs >= 0);
  });

  test('runProvider unwraps Claude structured output and string results', async () => {
    const structured = await runProvider(fixtureProvider('claude', 'claude-structured'), {
      prompt: 'input',
      schema: { type: 'object' },
      timeoutMs: 1_000,
      maxOutputBytes: 4_096,
    });
    const resultString = await runProvider(fixtureProvider('claude', 'claude-result'), {
      prompt: 'input',
      schema: { type: 'object' },
      timeoutMs: 1_000,
      maxOutputBytes: 4_096,
    });

    assert.deepEqual(structured.candidate, { summary: 'structured' });
    assert.deepEqual(resultString.candidate, { summary: 'result-string' });
  });

  test('runProvider extracts the final Codex agent message from JSONL', async () => {
    const result = await runProvider(fixtureProvider('codex', 'codex-jsonl', 'gpt-fast'), {
      prompt: 'input',
      schema: { type: 'object' },
      timeoutMs: 1_000,
      maxOutputBytes: 8_192,
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.candidate, { summary: 'codex-final' });
  });

  test('runProvider places Codex global safety options before the exec subcommand', async () => {
    const result = await runProvider(fixtureProvider('codex', 'echo-request', 'gpt-fast'), {
      prompt: 'input',
      schema: { type: 'object' },
      timeoutMs: 1_000,
      maxOutputBytes: 8_192,
    });

    const execIndex = result.candidate.argv.indexOf('exec');
    assert.ok(execIndex > 0);
    assert.ok(result.candidate.argv.indexOf('--ask-for-approval') < execIndex);
    const cwdIndex = result.candidate.argv.indexOf('-C');
    assert.ok(cwdIndex > 0 && cwdIndex < execIndex);
    assert.equal(result.candidate.argv[cwdIndex + 1], result.candidate.cwd);
    assert.notEqual(result.candidate.cwd, process.cwd());
    assert.ok(result.candidate.argv.indexOf('--ephemeral') > execIndex);
    assert.ok(result.candidate.argv.indexOf('--ignore-user-config') > execIndex);
    assert.equal(existsSync(result.candidate.cwd), false, 'isolated cwd is removed after the run');
  });

  test('runProvider invokes Grok headlessly through a private prompt file', async () => {
    const prompt = 'analyze log input without exposing it in argv';
    const result = await runProvider(fixtureProvider('grok', 'echo-request', 'grok-build'), {
      prompt,
      schema: { type: 'object' },
      timeoutMs: 1_000,
      maxOutputBytes: 8_192,
    });

    assert.equal(result.ok, true);
    const promptFileIndex = result.candidate.argv.indexOf('--prompt-file');
    assert.ok(promptFileIndex >= 0);
    assert.equal(result.candidate.received, '');
    assert.match(result.candidate.promptFileContents, /analyze log input/);
    assert.equal(result.candidate.argv.includes(prompt), false);
    assert.equal(existsSync(result.candidate.argv[promptFileIndex + 1]), false);
  });

  test('runProvider returns structured nonzero and invalid JSON errors', async () => {
    const nonzero = await runProvider(fixtureProvider('grok', 'nonzero'), {
      prompt: 'input',
      schema: { type: 'object' },
      timeoutMs: 1_000,
      maxOutputBytes: 4_096,
    });
    const invalid = await runProvider(fixtureProvider('grok', 'invalid-json'), {
      prompt: 'input',
      schema: { type: 'object' },
      timeoutMs: 1_000,
      maxOutputBytes: 4_096,
    });

    assert.equal(nonzero.ok, false);
    assert.equal(nonzero.error.code, 'exit_nonzero');
    assert.equal(nonzero.error.exitCode, 23);
    assert.match(nonzero.error.stderr, /fixture failed/);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error.code, 'invalid_json');
  });

  test('runProvider enforces timeout and output limits', async () => {
    const timedOut = await runProvider(fixtureProvider('claude', 'hang'), {
      prompt: 'input',
      schema: { type: 'object' },
      timeoutMs: 40,
      maxOutputBytes: 4_096,
    });
    const tooLarge = await runProvider(fixtureProvider('claude', 'large-output'), {
      prompt: 'input',
      schema: { type: 'object' },
      timeoutMs: 1_000,
      maxOutputBytes: 128,
    });

    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error.code, 'timeout');
    assert.equal(tooLarge.ok, false);
    assert.equal(tooLarge.error.code, 'output_limit');
  });

  test('runProvider honors an already-aborted signal without spawning', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runProvider(fixtureProvider('claude', 'must-not-run'), {
      prompt: 'input',
      schema: { type: 'object' },
      timeoutMs: 1_000,
      maxOutputBytes: 4_096,
      signal: controller.signal,
    });

    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'aborted');
  });

  test('isolated prompt runtime is removed after a spawn failure', async () => {
    const before = providerRuntimeDirectories('grok');
    const result = await runProvider({
      ...fixtureProvider('grok', 'must-not-run'),
      command: path.join(tmpdir(), 'peacock-tail-command-does-not-exist.exe'),
    }, {
      prompt: 'sensitive log input',
      schema: { type: 'object' },
      timeoutMs: 1_000,
      maxOutputBytes: 4_096,
    });

    assert.equal(result.error.code, 'spawn_failed');
    assert.deepEqual(providerRuntimeDirectories('grok'), before);
  });

  test('runProvider timeout terminates a Windows descendant process', {
    timeout: 5_000,
    skip: process.platform !== 'win32',
  }, async (t) => {
    let descendantPid;
    t.after(() => {
      if (descendantPid && processExists(descendantPid)) {
        try { process.kill(descendantPid, 'SIGKILL'); } catch {}
      }
    });

    const result = await runProvider(fixtureProvider('claude', 'tree-hang'), {
      prompt: 'input',
      schema: { type: 'object' },
      timeoutMs: 500,
      maxOutputBytes: 4_096,
    });

    assert.equal(result.error.code, 'timeout');
    descendantPid = Number(result.error.stderr.match(/descendant-pid=(\d+)/)?.[1]);
    assert.ok(Number.isSafeInteger(descendantPid));
    await waitForProcessExit(descendantPid);
    assert.equal(processExists(descendantPid), false);
  });
}

async function runFixture(mode, label) {
  if (mode === 'probe-ok') {
    process.stdout.write(`${label} fixture 1.0\n`);
    return;
  }
  if (mode === 'probe-fail') {
    process.stderr.write(`${label} unavailable\n`);
    process.exitCode = 12;
    return;
  }
  if (mode === 'must-not-run') {
    process.exitCode = 99;
    return;
  }

  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const received = Buffer.concat(chunks).toString('utf8');
  const argv = process.argv.slice(fixtureMarker + 3);
  const promptFileIndex = argv.indexOf('--prompt-file');
  const promptFileContents = promptFileIndex === -1
    ? null
    : readFileSync(argv[promptFileIndex + 1], 'utf8');

  switch (mode) {
    case 'echo-request':
      process.stdout.write(JSON.stringify({
        received,
        argv,
        cwd: process.cwd(),
        promptFileContents,
      }));
      break;
    case 'claude-structured':
      process.stdout.write(JSON.stringify({
        type: 'result',
        subtype: 'success',
        structured_output: { summary: 'structured' },
      }));
      break;
    case 'claude-result':
      process.stdout.write(JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: '```json\n{"summary":"result-string"}\n```',
      }));
      break;
    case 'codex-jsonl':
      process.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'fixture' })}\n`);
      process.stdout.write(`${JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: '{"summary":"codex-final"}' },
      })}\n`);
      process.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: {} })}\n`);
      break;
    case 'nonzero':
      process.stderr.write('fixture failed safely\n');
      process.exitCode = 23;
      break;
    case 'invalid-json':
      process.stdout.write('this is not JSON');
      break;
    case 'large-output':
      process.stdout.write('x'.repeat(16_384));
      break;
    case 'hang':
      await new Promise(() => {});
      break;
    case 'tree-hang': {
      const descendant = spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)'],
        { stdio: 'ignore', windowsHide: true },
      );
      process.stderr.write(`descendant-pid=${descendant.pid}\n`);
      await new Promise(() => {});
      break;
    }
    default:
      process.stderr.write(`unknown fixture mode: ${mode}\n`);
      process.exitCode = 98;
  }
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitForProcessExit(pid, timeoutMs = 1_500) {
  const deadline = Date.now() + timeoutMs;
  while (processExists(pid) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function providerRuntimeDirectories(providerId) {
  return readdirSync(tmpdir())
    .filter(name => name.startsWith(`vulgarian-${providerId}-`))
    .sort();
}
