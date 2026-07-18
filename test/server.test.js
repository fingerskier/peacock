import assert from 'node:assert/strict';
import {
  Agent,
  createServer as createHttpServer,
  get as httpGet,
} from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { startServer } from '../src/server.js';
import {
  connectedStatusText,
  displayValue,
  shouldApplySnapshot,
  statusLabel,
  summaryText,
} from '../src/public/app.js';

function snapshot(sequence, overrides = {}) {
  const generatedAt = '2026-07-18T18:00:00.000Z';
  return {
    schemaVersion: 1,
    kind: 'snapshot',
    sessionId: 'test-session',
    sequence,
    generatedAt,
    status: {
      state: 'ok',
      lastSuccessAt: generatedAt,
      lastErrorAt: null,
    },
    source: {
      path: 'example.log',
      generation: '0',
      fromOffset: 0,
      toOffset: 42,
      lineCount: 1,
      byteCount: 42,
    },
    rotation: {
      available: ['claude', 'codex'],
      lastProvider: 'claude',
      nextProvider: 'codex',
    },
    summary: {
      text: 'Everything is nominal.',
      format: 'plain',
      source: 'claude',
      updatedAt: generatedAt,
    },
    metrics: [],
    facts: [],
    events: [],
    diagnostics: [],
    lastGenerator: {
      kind: 'model',
      name: 'claude',
      provider: 'claude',
      model: 'fable',
      status: 'ok',
      durationMs: 12,
    },
    ...overrides,
  };
}

async function withServer(options, run) {
  const initial = options.initial ?? snapshot(1);
  const instance = await startServer(
    0,
    () => initial,
    options,
  );

  try {
    const address = instance.server.address();
    await run(instance, `http://127.0.0.1:${address.port}`);
  } finally {
    await instance.close();
  }
}

test('serves the current canonical snapshot and local UI assets on loopback', async () => {
  await withServer({ chartAssetPath: null }, async ({ server }, baseUrl) => {
    assert.equal(server.address().address, '127.0.0.1');

    const response = await fetch(`${baseUrl}/api/v1/snapshot`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^application\/json/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), snapshot(1));

    const alias = await fetch(`${baseUrl}/api/state`);
    assert.deepEqual(await alias.json(), snapshot(1));

    const index = await fetch(`${baseUrl}/`);
    assert.equal(index.status, 200);
    const html = await index.text();
    assert.match(html, /\/vendor\/chart\.js/);
    assert.match(html, /\/app\.js/);
    assert.match(html, /Tracked Variables/);
    assert.doesNotMatch(html, /cdn\.jsdelivr\.net|marked\.parse|innerHTML/);

    const app = await fetch(`${baseUrl}/app.js`);
    assert.equal(app.status, 200);
    assert.match(app.headers.get('content-type'), /^text\/javascript/);
    const source = await app.text();
    assert.match(source, /EventSource/);
    assert.match(source, /textContent/);
    assert.match(source, /replaceChildren/);
    assert.doesNotMatch(source, /\.innerHTML\s*=/);

    const missingChart = await fetch(`${baseUrl}/vendor/chart.js`);
    assert.equal(missingChart.status, 404);
  });
});

test('UI helpers reject stale or malformed snapshots and stringify fact values', () => {
  assert.equal(shouldApplySnapshot(snapshot(8), 7), true);
  assert.equal(shouldApplySnapshot(snapshot(8), 8), false);
  assert.equal(shouldApplySnapshot(snapshot(7), 8), false);
  assert.equal(shouldApplySnapshot({ ...snapshot(9), schemaVersion: 2 }, 8), false);
  assert.equal(shouldApplySnapshot({ ...snapshot(9), kind: 'observation' }, 8), false);
  assert.equal(
    shouldApplySnapshot({ ...snapshot(1), sessionId: 'new-session' }, 8, 'old-session'),
    true,
  );
  assert.equal(displayValue({ ok: true }), '{"ok":true}');
  assert.equal(displayValue(null), 'null');
  assert.equal(summaryText({ text: 'Structured summary', source: 'claude' }), 'Structured summary');
  assert.equal(summaryText('Legacy summary'), 'Legacy summary');
  assert.equal(statusLabel({ state: 'degraded' }), 'degraded');
  assert.equal(statusLabel('watching'), 'watching');
});

test('UI connection status preserves the rendered live sequence after reconnect', () => {
  assert.equal(connectedStatusText(-1), 'Connected · waiting for snapshots');
  assert.equal(connectedStatusText(8), 'Live · sequence 8 · stream connected');
});

test('publish updates the latest snapshot and sends canonical SSE events', async () => {
  await withServer({}, async ({ publish }, baseUrl) => {
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}/api/v1/events`, {
      signal: controller.signal,
    });

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    assert.equal(response.headers.get('cache-control'), 'no-cache, no-transform');

    const next = snapshot(2, {
      summary: {
        text: 'A newer snapshot.',
        format: 'plain',
        source: 'claude',
        updatedAt: '2026-07-18T18:00:01.000Z',
      },
    });
    publish(next);

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let body = '';

    while (!body.includes('"sequence":2')) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      body += decoder.decode(value, { stream: true });
    }

    assert.match(body, /event: snapshot/);
    assert.match(body, /id: 2/);
    assert.match(
      body,
      /data: \{"schemaVersion":1,"kind":"snapshot","sessionId":"test-session","sequence":2/,
    );

    const latest = await fetch(`${baseUrl}/api/v1/snapshot`);
    assert.deepEqual(await latest.json(), next);

    controller.abort();
  });
});

test('serves an explicitly configured local Chart.js asset', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'peacock-tail-chart-'));
  const chartAssetPath = join(directory, 'chart.js');
  await writeFile(chartAssetPath, 'globalThis.Chart = class Chart {};', 'utf8');

  try {
    await withServer({ chartAssetPath }, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/vendor/chart.js`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /^text\/javascript/);
      assert.equal(await response.text(), 'globalThis.Chart = class Chart {};');
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('resolves the installed Chart.js asset without using a CDN', async () => {
  await withServer({}, async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/vendor/chart.js`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/javascript/);
    assert.match(await response.text(), /Chart\.js/);
  });
});

test('server shutdown closes idle keep-alive sockets and ends SSE clients promptly', async () => {
  const instance = await startServer(0, () => snapshot(1));
  const { port } = instance.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const agent = new Agent({ keepAlive: true });
  let closePromise;
  let shutdownTimeout;

  try {
    await new Promise((resolve, reject) => {
      const request = httpGet(`${baseUrl}/api/v1/snapshot`, { agent }, response => {
        response.resume();
        response.once('end', resolve);
      });
      request.once('error', reject);
    });

    const sse = await fetch(`${baseUrl}/api/v1/events`);
    const reader = sse.body.getReader();
    await reader.read();

    closePromise = instance.close();
    const sseEnded = (async () => {
      while (!(await reader.read()).done) {
        // Drain until server shutdown closes the event stream.
      }
    })();
    await Promise.race([
      Promise.all([closePromise, sseEnded]),
      new Promise((_, reject) => {
        shutdownTimeout = setTimeout(
          () => reject(new Error('server shutdown exceeded 1500 ms')),
          1_500,
        );
      }),
    ]);
  } finally {
    clearTimeout(shutdownTimeout);
    agent.destroy();
    await closePromise?.catch(() => {});
    await instance.close();
  }
});

test('rejects startup when the requested loopback port cannot be bound', async () => {
  const occupyingServer = createHttpServer();
  await new Promise((resolve, reject) => {
    occupyingServer.once('error', reject);
    occupyingServer.listen(0, '127.0.0.1', resolve);
  });

  try {
    const { port } = occupyingServer.address();
    await assert.rejects(
      startServer(port, () => snapshot(1)),
      (error) => error?.code === 'EADDRINUSE',
    );
  } finally {
    await new Promise((resolve) => occupyingServer.close(resolve));
  }
});
