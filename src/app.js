import { resolve } from 'node:path';

import { createSnapshotReducer } from './contract.js';
import {
  createAtomicJsonSink,
  createJsonlFileSink,
  createJsonlSink,
} from './output.js';
import { createAnalysisPipeline } from './pipeline.js';
import { discoverProviders as discoverInstalledProviders } from './providers.js';
import { createBatchScheduler } from './scheduler.js';
import { startServer } from './server.js';
import { createTail } from './tail.js';

export async function runApp(options, dependencies = {}) {
  if (!options || typeof options !== 'object') throw new TypeError('options are required');
  const cwd = dependencies.cwd ?? process.cwd();
  const stdout = dependencies.stdout ?? process.stdout;
  const discoverProviders = dependencies.discoverProviders ?? discoverInstalledProviders;
  const logFile = resolve(cwd, options.logFile);
  const requestedProviders = options.providers ?? ['auto'];
  const discovered = requestedProviders.length === 0
    ? []
    : discoverProviders({ models: options.models ?? {} });
  const providers = selectProviders(discovered, requestedProviders);
  const requestedIds = requestedProviders.includes('auto') ? providers.map(provider => provider.id) : requestedProviders;
  const unavailableProviders = requestedIds.filter(id => !providers.some(provider => provider.id === id));

  const jsonlSink = await outputSink(options.jsonl, cwd, stdout);
  const snapshotSink = options.snapshot
    ? createAtomicJsonSink(resolve(cwd, options.snapshot))
    : undefined;
  const reducer = createSnapshotReducer();
  let serverInstance = null;
  let pipeline = null;
  let scheduler = null;
  let tail = null;
  let closing = null;

  try {
    if (options.server) {
      serverInstance = await startServer(
        options.port,
        () => reducer.getSnapshot(),
        { host: options.host },
      );
    }

    pipeline = createAnalysisPipeline({
      providers,
      reducer,
      jsonlSink,
      snapshotSink,
      publish: serverInstance?.publish,
      providerTimeoutMs: options.providerTimeoutMs,
      maxProviderOutputBytes: options.maxProviderOutputBytes,
    });
    serverInstance?.publish(pipeline.getSnapshot());
    scheduler = createBatchScheduler({
      intervalMs: options.analysisIntervalMs,
      maxBufferedBytes: options.maxBufferedBytes,
      onFlush: batch => pipeline.processBatch(batch),
    });
    tail = createTail(logFile, {
      pollIntervalMs: options.pollIntervalMs,
      initialBytes: options.initialBytes,
      maxReadBytes: options.maxReadBytes,
      startAt: options.startAt,
    }, batch => scheduler.push(batch));

    async function close() {
      if (closing) return closing;
      closing = (async () => {
        tail?.stop();
        pipeline?.abort();
        await scheduler?.stop({ flush: true });
        await pipeline?.close();
        await serverInstance?.close();
      })();
      return closing;
    }

    if (options.once) {
      await tail.drain();
      tail.stop();
      await scheduler.flush();
      const snapshot = pipeline.getSnapshot();
      await close();
      return {
        completed: true,
        providers,
        unavailableProviders,
        snapshot,
      };
    }

    return {
      completed: false,
      providers,
      unavailableProviders,
      address: serverInstance?.address ?? null,
      close,
      getSnapshot: () => pipeline.getSnapshot(),
    };
  } catch (error) {
    tail?.stop();
    await scheduler?.stop({ flush: false }).catch(() => {});
    await pipeline?.close().catch(() => {});
    await jsonlSink?.close?.().catch(() => {});
    await serverInstance?.close().catch(() => {});
    throw error;
  }
}

function selectProviders(discovered, requested) {
  if (requested.length === 0) return [];
  if (requested.includes('auto')) return [...discovered];
  const allowed = new Set(requested);
  return discovered.filter(provider => allowed.has(provider.id));
}

async function outputSink(destination, cwd, stdout) {
  if (!destination) return undefined;
  if (destination === '-') return createJsonlSink(stdout);
  return createJsonlFileSink(resolve(cwd, destination));
}
