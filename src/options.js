const PROVIDER_IDS = new Set(['claude', 'codex', 'grok']);

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export const HELP_TEXT = `vulgarian - incremental log analysis as validated JSONL

Usage:
  vulgarian <logfile> [options]

Input:
  --poll-interval <ms>       File polling cadence (default: 250)
  --analysis-interval <ms>   Analysis batching cadence (default: 3000)
  --initial-bytes <bytes>    Initial bounded tail window (default: 65536)
  --max-read-bytes <bytes>   Maximum bytes read per poll (default: 65536)
  --max-buffer-bytes <bytes> Maximum pending analysis input (default: 1048576)
  --from-start               Start at byte zero
  --from-end                 Ignore existing content

Analysis:
  --providers <list>         auto, none, or comma-separated claude,codex,grok
  --model-claude <model>     Override Claude's fast-model alias
  --model-codex <model>      Override Codex's fast-model alias
  --model-grok <model>       Override Grok's fast-model alias
  --provider-timeout <ms>    Per-provider timeout (default: 60000)
  --max-provider-output <n>  Maximum combined provider output (default: 1048576)

Output:
  --jsonl <path|->           Observation JSONL destination (default: stdout)
  --no-jsonl                 Disable JSONL output
  --snapshot <path>          Atomically write the latest accumulated snapshot
  --once                     Analyze startup-selected content and exit
  --no-server                Disable the browser/API server
  --port <port>              Browser/API port (default: 2025)
  --host <host>              Browser/API host (default: 127.0.0.1)
  -h, --help                 Show help
  -v, --version              Show version
`;

export function parseArgs(argv) {
  if (!Array.isArray(argv)) throw new UsageError('arguments must be an array');
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  if (argv.includes('--version') || argv.includes('-v')) return { version: true };

  const options = {
    logFile: null,
    host: '127.0.0.1',
    port: 2025,
    pollIntervalMs: 250,
    analysisIntervalMs: 3000,
    initialBytes: 64 * 1024,
    maxReadBytes: 64 * 1024,
    maxBufferedBytes: 1024 * 1024,
    startAt: 'tail',
    providers: ['auto'],
    models: {},
    providerTimeoutMs: 60_000,
    maxProviderOutputBytes: 1024 * 1024,
    jsonl: '-',
    snapshot: null,
    once: false,
    server: true,
  };
  const positional = [];
  let startMode = null;
  let positionalOnly = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (positionalOnly) {
      positional.push(token);
      continue;
    }
    if (token === '--') {
      positionalOnly = true;
      continue;
    }
    if (!token.startsWith('-')) {
      positional.push(token);
      continue;
    }

    const take = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new UsageError(`${token} requires a value`);
      index += 1;
      return value;
    };

    switch (token) {
      case '--port':
        options.port = integer(take(), token, { minimum: 0, maximum: 65535 });
        break;
      case '--host':
        options.host = nonEmpty(take(), token);
        break;
      case '--poll-interval':
        options.pollIntervalMs = integer(take(), token, { minimum: 1 });
        break;
      case '--analysis-interval':
        options.analysisIntervalMs = integer(take(), token, { minimum: 1 });
        break;
      case '--initial-bytes':
        options.initialBytes = integer(take(), token, { minimum: 0 });
        break;
      case '--max-read-bytes':
        options.maxReadBytes = integer(take(), token, { minimum: 1 });
        break;
      case '--max-buffer-bytes':
        options.maxBufferedBytes = integer(take(), token, { minimum: 1 });
        break;
      case '--provider-timeout':
        options.providerTimeoutMs = integer(take(), token, { minimum: 1 });
        break;
      case '--max-provider-output':
        options.maxProviderOutputBytes = integer(take(), token, { minimum: 1 });
        break;
      case '--from-start':
        if (startMode && startMode !== 'start') throw new UsageError('--from-start conflicts with --from-end');
        startMode = 'start';
        options.startAt = 'start';
        break;
      case '--from-end':
        if (startMode && startMode !== 'end') throw new UsageError('--from-end conflicts with --from-start');
        startMode = 'end';
        options.startAt = 'end';
        break;
      case '--providers':
        options.providers = providerList(take());
        break;
      case '--model-claude':
        options.models.claude = nonEmpty(take(), token);
        break;
      case '--model-codex':
        options.models.codex = nonEmpty(take(), token);
        break;
      case '--model-grok':
        options.models.grok = nonEmpty(take(), token);
        break;
      case '--jsonl':
        options.jsonl = nonEmpty(take(), token);
        break;
      case '--no-jsonl':
        options.jsonl = null;
        break;
      case '--snapshot':
        options.snapshot = nonEmpty(take(), token);
        break;
      case '--once':
        options.once = true;
        break;
      case '--no-server':
        options.server = false;
        break;
      default:
        throw new UsageError(`unknown option: ${token}`);
    }
  }

  if (positional.length === 0) throw new UsageError('a log file path is required');
  if (positional.length > 1) throw new UsageError(`expected one log file path, received ${positional.length}`);
  options.logFile = positional[0];
  return options;
}

function providerList(raw) {
  const value = nonEmpty(raw, '--providers').toLowerCase();
  if (value === 'auto') return ['auto'];
  if (value === 'none') return [];
  const providers = [...new Set(value.split(',').map(item => item.trim()).filter(Boolean))];
  if (providers.length === 0 || providers.some(provider => !PROVIDER_IDS.has(provider))) {
    throw new UsageError('--providers must be auto, none, or a comma-separated subset of claude,codex,grok');
  }
  return providers;
}

function integer(raw, option, { minimum, maximum = Number.MAX_SAFE_INTEGER }) {
  if (!/^\d+$/.test(raw)) throw new UsageError(`${option} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new UsageError(`${option} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function nonEmpty(value, option) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new UsageError(`${option} requires a non-empty value`);
  }
  return value;
}
