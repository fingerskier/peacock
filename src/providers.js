import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

const PROVIDER_DEFINITIONS = [
  {
    id: 'claude',
    label: 'Claude',
    commandKeys: ['claude'],
    defaultModel: 'fable',
    modelEnvironmentKeys: ['VULGARIAN_CLAUDE_MODEL', 'PEACOCK_CLAUDE_MODEL'],
    versionPattern: /claude/i,
  },
  {
    id: 'codex',
    label: 'Codex',
    commandKeys: ['codex'],
    defaultModel: 'gpt-5.3-codex-spark',
    modelEnvironmentKeys: ['VULGARIAN_CODEX_MODEL', 'PEACOCK_CODEX_MODEL'],
    versionPattern: /codex/i,
  },
  {
    id: 'grok',
    label: 'Grok',
    commandKeys: ['grok', 'agent'],
    defaultModel: 'grok-build',
    modelEnvironmentKeys: ['VULGARIAN_GROK_MODEL', 'PEACOCK_GROK_MODEL'],
    versionPattern: /grok/i,
  },
];

/**
 * Discover installed provider CLIs without making a model request.
 *
 * `commands`, `models`, `env`, `fileExists`, and `probe` are injectable so
 * callers and tests can provide deterministic discovery. The returned
 * descriptors contain data only and are safe to serialize into snapshot
 * metadata.
 */
export function discoverProviders(options = {}) {
  const commands = options.commands ?? {};
  const models = options.models ?? {};
  const env = options.env ?? process.env;
  const fileExists = options.fileExists ?? existsSync;
  const probe = options.probe ?? probeInvocation;
  const probeTimeoutMs = positiveInteger(options.probeTimeoutMs, 3_000);
  const platform = options.platform ?? process.platform;
  const providers = [];

  for (const definition of PROVIDER_DEFINITIONS) {
    const candidates = commandCandidates(definition, commands);

    for (const candidate of candidates) {
      const invocation = resolveInvocation(candidate.value, {
        defaultCommand: candidate.defaultCommand,
        env,
        fileExists,
        platform,
        providerId: definition.id,
      });
      if (!invocation) continue;

      let probeResult;
      try {
        probeResult = normalizeProbeResult(probe(invocation, definition, {
          env,
          timeoutMs: probeTimeoutMs,
        }));
      } catch {
        continue;
      }

      if (!probeResult.available) continue;

      const model = String(
        models[definition.id]
          ?? firstEnvironmentValue(env, definition.modelEnvironmentKeys)
          ?? definition.defaultModel,
      );

      providers.push({
        id: definition.id,
        label: definition.label,
        model,
        version: probeResult.version,
        sourceCommand: candidate.key,
        command: invocation.command,
        commandArgs: [...invocation.commandArgs],
      });
      break;
    }
  }

  return providers;
}

function firstEnvironmentValue(env, keys) {
  for (const key of keys) {
    if (env[key] !== undefined) return env[key];
  }
  return undefined;
}

/** Create a stable round-robin selector over a snapshot of providers. */
export function createProviderRotator(providers) {
  const available = Array.isArray(providers) ? providers.slice() : [];
  let index = 0;
  let lastProvider = null;

  return {
    next() {
      if (available.length === 0) return null;
      const provider = available[index];
      index = (index + 1) % available.length;
      lastProvider = provider?.id ?? null;
      return provider;
    },
    state() {
      return {
        available: available.map((provider) => provider?.id).filter(Boolean),
        lastProvider,
        nextProvider: available.length === 0 ? null : available[index]?.id ?? null,
      };
    },
  };
}

/**
 * Run one provider with a non-command-line prompt and bounded process resources.
 * Claude and Codex consume stdin. Grok uses its documented private prompt-file
 * headless mode because its CLI does not document stdin as a prompt source.
 * Process, timeout, output, and parse failures are returned as data.
 */
export async function runProvider(provider, request = {}) {
  const startedAt = performance.now();
  const provenance = providerProvenance(provider);
  const fail = (error) => failureResult(provenance, startedAt, error);

  if (!provider || typeof provider !== 'object' || typeof provider.command !== 'string') {
    return fail({
      code: 'invalid_provider',
      message: 'Provider must include a command.',
    });
  }
  if (!['claude', 'codex', 'grok'].includes(provider.id)) {
    return fail({
      code: 'unsupported_provider',
      message: `Unsupported provider: ${String(provider.id)}`,
    });
  }

  const timeoutMs = positiveInteger(request.timeoutMs, DEFAULT_TIMEOUT_MS);
  const maxOutputBytes = positiveInteger(
    request.maxOutputBytes,
    DEFAULT_MAX_OUTPUT_BYTES,
  );
  const abortSignal = request.signal;

  if (abortSignal?.aborted) {
    return fail({ code: 'aborted', message: 'Provider run was aborted.' });
  }

  let schemaText;
  try {
    schemaText = request.schema === undefined
      ? null
      : JSON.stringify(request.schema);
  } catch {
    return fail({
      code: 'invalid_schema',
      message: 'Provider schema must be JSON-serializable.',
    });
  }

  const prompt = String(request.prompt ?? '');
  const input = buildStdinInput(prompt, schemaText);
  let runtime;
  try {
    runtime = createProviderRuntime(provider, input);
  } catch (error) {
    return fail({
      code: 'runtime_setup_failed',
      message: `Could not prepare provider runtime: ${error.message}`,
      causeCode: error.code,
    });
  }
  let args;
  try {
    args = buildProviderArgs(provider, schemaText, runtime);
  } catch (error) {
    runtime.cleanup();
    return fail({
      code: 'invalid_provider_configuration',
      message: `Could not configure provider invocation: ${error.message}`,
      causeCode: error.code,
    });
  }

  return new Promise((resolve) => {
    let child;
    let settled = false;
    let stopError = null;
    let forceKillTimer = null;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(forceKillTimer);
      abortSignal?.removeEventListener('abort', onAbort);
      runtime.cleanup();
      resolve(result);
    };

    const stop = (error) => {
      if (stopError) return;
      stopError = error;
      terminateProcessTree(child);
      forceKillTimer = setTimeout(() => {
        if (!settled && child?.exitCode === null) terminateProcessTree(child, 'SIGKILL');
      }, 1_000);
      forceKillTimer.unref?.();
    };

    const onAbort = () => stop({
      code: 'aborted',
      message: 'Provider run was aborted.',
    });

    const capture = (target, kind) => (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const used = stdoutBytes + stderrBytes;
      const remaining = Math.max(0, maxOutputBytes - used);
      if (remaining > 0) target.push(buffer.subarray(0, remaining));
      if (kind === 'stdout') stdoutBytes += Math.min(buffer.length, remaining);
      else stderrBytes += Math.min(buffer.length, remaining);

      if (buffer.length > remaining) {
        stop({
          code: 'output_limit',
          message: `Provider output exceeded ${maxOutputBytes} bytes.`,
          maxOutputBytes,
        });
      }
    };

    const timeout = setTimeout(() => stop({
      code: 'timeout',
      message: `Provider timed out after ${timeoutMs} ms.`,
      timeoutMs,
    }), timeoutMs);
    timeout.unref?.();

    try {
      child = spawn(provider.command, args, {
        cwd: runtime.cwd,
        env: process.env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish(fail({
        code: 'spawn_failed',
        message: error.message,
        causeCode: error.code,
      }));
      return;
    }

    child.stdout.on('data', capture(stdoutChunks, 'stdout'));
    child.stderr.on('data', capture(stderrChunks, 'stderr'));
    child.on('error', (error) => finish(fail({
      code: 'spawn_failed',
      message: error.message,
      causeCode: error.code,
    })));
    child.on('close', (exitCode, exitSignal) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');

      if (stopError) {
        finish(fail({ ...stopError, stderr: stderr.trim() || undefined }));
        return;
      }
      if (exitCode !== 0) {
        finish(fail({
          code: 'exit_nonzero',
          message: `Provider exited with code ${exitCode ?? 'unknown'}.`,
          exitCode,
          signal: exitSignal ?? undefined,
          stderr: stderr.trim() || undefined,
        }));
        return;
      }

      const candidate = parseCandidate(stdout);
      if (candidate === undefined) {
        finish(fail({
          code: 'invalid_json',
          message: 'Provider did not return a JSON candidate.',
          stderr: stderr.trim() || undefined,
        }));
        return;
      }

      finish({
        ok: true,
        candidate,
        provenance,
        durationMs: elapsedMilliseconds(startedAt),
      });
    });

    child.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE') {
        stop({
          code: 'stdin_failed',
          message: error.message,
          causeCode: error.code,
        });
      }
    });

    abortSignal?.addEventListener('abort', onAbort, { once: true });
    if (abortSignal?.aborted) onAbort();
    child.stdin.end(runtime.stdin, 'utf8');
  });
}

function commandCandidates(definition, commands) {
  return definition.commandKeys.flatMap((key) => {
    const hasConfiguredCommand = Object.hasOwn(commands, key);
    const configured = hasConfiguredCommand ? commands[key] : key;
    if (configured === null || configured === false) return [];
    const values = Array.isArray(configured) ? configured : [configured];
    return values.map((value) => ({
      key,
      value,
      defaultCommand: !hasConfiguredCommand,
    }));
  });
}

function resolveInvocation(value, {
  defaultCommand,
  env,
  fileExists,
  platform,
  providerId,
}) {
  const invocation = typeof value === 'string'
    ? { command: value, commandArgs: [] }
    : {
        command: value?.command,
        commandArgs: value?.commandArgs ?? value?.args ?? [],
      };

  if (typeof invocation.command !== 'string' || invocation.command.length === 0) {
    return null;
  }
  if (!Array.isArray(invocation.commandArgs)) return null;

  let normalized = {
    command: invocation.command,
    commandArgs: invocation.commandArgs.map(String),
  };

  if (platform === 'win32' && defaultCommand) {
    const command = resolveDefaultWindowsCommand(normalized.command, env, fileExists);
    if (!command) return null;
    normalized = { ...normalized, command };
  }

  if (platform === 'win32' && providerId === 'codex') {
    return resolveWindowsCodexShim(normalized, env, fileExists) ?? normalized;
  }
  return normalized;
}

function resolveDefaultWindowsCommand(command, env, fileExists) {
  if (path.win32.isAbsolute(command)) {
    return fileExists(command) ? path.win32.normalize(command) : null;
  }
  if (path.win32.dirname(command) !== '.') return null;

  const extensions = windowsCommandExtensions(command, env);
  for (const directory of splitPath(env, 'win32')) {
    if (!path.win32.isAbsolute(directory)) continue;
    for (const extension of extensions) {
      const candidate = path.win32.join(directory, `${command}${extension}`);
      if (fileExists(candidate)) return candidate;
    }
  }
  return null;
}

function windowsCommandExtensions(command, env) {
  if (path.win32.extname(command)) return [''];
  const configured = env.PATHEXT ?? env.Pathext ?? env.pathext
    ?? '.COM;.EXE;.BAT;.CMD';
  return [...new Set(String(configured)
    .split(';')
    .map(extension => extension.trim())
    .filter(Boolean)
    .map(extension => (
      extension.startsWith('.') ? extension : `.${extension}`
    )))];
}

function resolveWindowsCodexShim(invocation, env, fileExists = existsSync) {
  const basename = path.win32.basename(invocation.command).toLowerCase();
  if (!['codex', 'codex.cmd', 'codex.ps1'].includes(basename)) return null;

  const explicitDirectory = path.win32.dirname(invocation.command);
  const directories = explicitDirectory === '.'
    ? splitPath(env, 'win32')
    : [explicitDirectory];

  for (const directory of directories) {
    const packageEntry = path.win32.join(
      directory,
      'node_modules',
      '@openai',
      'codex',
      'bin',
      'codex.js',
    );
    if (!fileExists(packageEntry)) continue;

    const siblingNode = path.win32.join(directory, 'node.exe');
    return {
      command: fileExists(siblingNode) ? siblingNode : process.execPath,
      commandArgs: [packageEntry, ...invocation.commandArgs],
    };
  }
  return null;
}

function splitPath(env, platform = process.platform) {
  const value = env.PATH ?? env.Path ?? env.path ?? '';
  return String(value)
    .split(platform === 'win32' ? ';' : path.delimiter)
    .map((entry) => entry.replace(/^"|"$/g, ''))
    .filter(Boolean);
}

function probeInvocation(invocation, definition, { env, timeoutMs }) {
  const result = spawnSync(
    invocation.command,
    [...invocation.commandArgs, '--version'],
    {
      encoding: 'utf8',
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      windowsHide: true,
    },
  );

  if (result.error || result.status !== 0) return { available: false };
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  if (!definition.versionPattern.test(output)) return { available: false };

  return {
    available: true,
    version: output.split(/\r?\n/, 1)[0] || 'unknown',
  };
}

function normalizeProbeResult(result) {
  if (result === true) return { available: true, version: 'unknown' };
  if (typeof result === 'string') return { available: true, version: result };
  if (!result || result.available !== true) return { available: false };
  return {
    available: true,
    version: String(result.version ?? 'unknown'),
  };
}

function buildProviderArgs(provider, schemaText, runtime) {
  const args = Array.isArray(provider.commandArgs)
    ? provider.commandArgs.map(String)
    : [];
  const modelArgs = provider.model ? ['--model', String(provider.model)] : [];

  if (provider.id === 'claude') {
    args.push(
      '--print',
      '--output-format', 'json',
      ...modelArgs,
    );
    if (schemaText !== null) args.push('--json-schema', schemaText);
    args.push(
      '--tools', '',
      '--no-session-persistence',
      '--safe-mode',
    );
  } else if (provider.id === 'codex') {
    args.push(
      ...modelArgs,
      '--sandbox', 'read-only',
      '--ask-for-approval', 'never',
      '-C', runtime.cwd,
      'exec',
      '--ephemeral',
      '--ignore-user-config',
      '--ignore-rules',
      '--skip-git-repo-check',
      '--color', 'never',
      '-',
    );
  } else {
    args.push(
      ...modelArgs,
      '--output-format', 'json',
    );
    if (schemaText !== null) args.push('--json-schema', schemaText);
    args.push(
      '--prompt-file', runtime.promptFile,
      '--tools', '',
      '--no-memory',
      '--no-subagents',
      '--disable-web-search',
      '--max-turns', '1',
      '--permission-mode', 'dontAsk',
      '--no-plan',
      '--verbatim',
    );
  }

  if (Array.isArray(provider.extraArgs)) args.push(...provider.extraArgs.map(String));
  return args;
}

function createProviderRuntime(provider, input) {
  const directory = mkdtempSync(path.join(tmpdir(), `vulgarian-${provider.id}-`));
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      rmSync(directory, { force: true, maxRetries: 2, recursive: true });
    } catch {
      // A failed best-effort cleanup must not mask the provider result.
    }
  };

  try {
    if (provider.id === 'grok') {
      const promptFile = path.join(directory, 'prompt.txt');
      writeFileSync(promptFile, input, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      return { cwd: directory, promptFile, stdin: '', cleanup };
    }
    return { cwd: directory, promptFile: null, stdin: input, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function resolveWindowsTaskkill(env = process.env) {
  const configuredRoot = env.SystemRoot
    ?? env.SYSTEMROOT
    ?? env.WINDIR
    ?? env.windir;
  if (typeof configuredRoot !== 'string') return null;
  const systemRoot = configuredRoot.trim().replace(/^"|"$/g, '');
  if (!path.win32.isAbsolute(systemRoot)) return null;
  return path.win32.join(systemRoot, 'System32', 'taskkill.exe');
}

function terminateProcessTree(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || !Number.isSafeInteger(child.pid)) return;

  if (process.platform !== 'win32') {
    try { child.kill(signal); } catch {}
    return;
  }

  const fallback = () => {
    if (child.exitCode !== null || child.killed) return;
    try { child.kill('SIGKILL'); } catch {}
  };

  const taskkill = resolveWindowsTaskkill();
  if (!taskkill) {
    fallback();
    return;
  }

  try {
    const killer = spawn(
      taskkill,
      ['/PID', String(child.pid), '/T', '/F'],
      {
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    killer.once('error', fallback);
    killer.once('close', (exitCode) => {
      if (exitCode !== 0) fallback();
    });
  } catch {
    fallback();
  }
}

function buildStdinInput(prompt, schemaText) {
  if (schemaText === null) return prompt;
  return `${prompt}\n\nReturn only one JSON object matching this JSON Schema:\n${schemaText}\n`;
}

function parseCandidate(stdout) {
  const text = stdout.trim();
  if (!text) return undefined;

  const whole = parseJsonText(text);
  if (whole !== undefined) return unwrapCandidate(whole);

  const lines = text.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index--) {
    const parsed = parseJsonText(lines[index]);
    if (parsed === undefined) continue;
    const candidate = unwrapCandidate(parsed);
    if (candidate !== undefined) return candidate;
  }
  return undefined;
}

function unwrapCandidate(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return undefined;
  if (typeof value === 'string') {
    const parsed = parseJsonText(value);
    return parsed === undefined ? undefined : unwrapCandidate(parsed, depth + 1);
  }
  if (typeof value !== 'object') return undefined;

  if (value.structured_output !== undefined) {
    const candidate = unwrapCandidate(value.structured_output, depth + 1);
    if (candidate !== undefined) return candidate;
  }
  if (value.item?.type === 'agent_message' && value.item.text !== undefined) {
    const candidate = unwrapCandidate(value.item.text, depth + 1);
    if (candidate !== undefined) return candidate;
  }

  for (const key of ['result', 'output', 'response']) {
    if (value[key] === undefined) continue;
    const candidate = unwrapCandidate(value[key], depth + 1);
    if (candidate !== undefined) return candidate;
  }

  if (value.message?.content !== undefined) {
    const candidate = unwrapCandidate(value.message.content, depth + 1);
    if (candidate !== undefined) return candidate;
  }

  if (isProviderEnvelope(value)) return undefined;
  return value;
}

function isProviderEnvelope(value) {
  return [
    'thread.started',
    'turn.started',
    'turn.completed',
    'turn.failed',
    'item.started',
    'item.completed',
    'error',
    'result',
  ].includes(value.type);
}

function parseJsonText(text) {
  const trimmed = String(text).trim();
  if (!trimmed) return undefined;

  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced ? fenced[1] : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

function providerProvenance(provider) {
  return {
    provider: typeof provider?.id === 'string' ? provider.id : 'unknown',
    model: provider?.model == null ? null : String(provider.model),
    version: provider?.version == null ? null : String(provider.version),
  };
}

function failureResult(provenance, startedAt, error) {
  return {
    ok: false,
    candidate: null,
    provenance,
    durationMs: elapsedMilliseconds(startedAt),
    error: withoutUndefined(error),
  };
}

function elapsedMilliseconds(startedAt) {
  return Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100);
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function withoutUndefined(value) {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  );
}
