#!/usr/bin/env node

import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { runApp } from '../src/app.js';
import { HELP_TEXT, UsageError, parseArgs } from '../src/options.js';

const require = createRequire(import.meta.url);
const { version } = require('../package.json');

export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`Error: ${error.message}\nTry vulgarian --help for usage.\n`);
      return 2;
    }
    throw error;
  }

  if (options.help) {
    stdout.write(HELP_TEXT);
    return 0;
  }
  if (options.version) {
    stdout.write(`${version}\n`);
    return 0;
  }

  let app;
  try {
    app = await runApp(options, { stdout });
  } catch (error) {
    stderr.write(`Vulgarian failed: ${error.message}\n`);
    return 1;
  }

  if (app.providers.length === 0) {
    stderr.write('Providers: deterministic only\n');
  } else {
    stderr.write(`Providers: ${app.providers.map(provider => (
      `${provider.id}${provider.model ? `(${provider.model})` : ''}`
    )).join(' -> ')}\n`);
  }
  if (app.unavailableProviders.length > 0) {
    stderr.write(`Unavailable providers skipped: ${app.unavailableProviders.join(', ')}\n`);
  }

  if (app.completed) return 0;

  stderr.write(`Watching: ${resolve(options.logFile)}\n`);
  if (app.address && typeof app.address === 'object') {
    const host = String(app.address.address).includes(':')
      ? `[${app.address.address}]`
      : app.address.address;
    stderr.write(`Web UI: http://${host}:${app.address.port}\n`);
  }

  return new Promise((resolveExit) => {
    let shuttingDown = false;
    const shutdown = async (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      stderr.write(`Received ${signal}; shutting down...\n`);
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      try {
        await app.close();
        resolveExit(0);
      } catch (error) {
        stderr.write(`Shutdown failed: ${error.message}\n`);
        resolveExit(1);
      }
    };
    const onSigint = () => { void shutdown('SIGINT'); };
    const onSigterm = () => { void shutdown('SIGTERM'); };
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
  });
}

const entryUrl = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : null;
if (entryUrl === import.meta.url) {
  main().then((exitCode) => {
    process.exitCode = exitCode;
  }).catch((error) => {
    process.stderr.write(`Vulgarian failed: ${error.stack ?? error.message}\n`);
    process.exitCode = 1;
  });
}
