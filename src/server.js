import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const publicDirectory = join(moduleDirectory, 'public');
const require = createRequire(import.meta.url);
const defaultChartAssetPath = resolveChartAsset();

const commonHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

async function readOptionalAsset(path) {
  if (!path) return null;

  try {
    return await readFile(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function resolveChartAsset() {
  try {
    return join(dirname(require.resolve('chart.js')), 'chart.umd.js');
  } catch {
    return null;
  }
}

function send(res, statusCode, body, headers = {}) {
  res.writeHead(statusCode, { ...commonHeaders, ...headers });
  res.end(body);
}

function sendJson(res, value) {
  send(res, 200, JSON.stringify(value ?? null), {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  });
}

function sseMessage(snapshot) {
  const sequence = Number.isSafeInteger(snapshot?.sequence)
    ? `id: ${snapshot.sequence}\n`
    : '';
  return `${sequence}event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
}

/**
 * Start the local Vulgarian HTTP/SSE server.
 *
 * The positional signature remains compatible with the original server. New
 * callers should use publish(snapshot) for every committed canonical snapshot.
 */
export async function startServer(port = 2025, getState = () => null, options = {}) {
  const host = options.host ?? '127.0.0.1';
  const indexHtml = await readFile(join(publicDirectory, 'index.html'));
  const appJavaScript = await readFile(join(publicDirectory, 'app.js'));
  const chartAssetPath = Object.hasOwn(options, 'chartAssetPath')
    ? options.chartAssetPath
    : defaultChartAssetPath;
  const chartJavaScript = await readOptionalAsset(chartAssetPath);
  const clients = new Set();
  let latestSnapshot = await getState?.() ?? null;

  const server = createServer((req, res) => {
    const method = req.method ?? 'GET';
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;

    if (method !== 'GET') {
      send(res, 405, 'Method not allowed', {
        Allow: 'GET',
        'Content-Type': 'text/plain; charset=utf-8',
      });
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      send(res, 200, indexHtml, {
        'Cache-Control': 'no-cache',
        'Content-Security-Policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self' 'unsafe-inline'",
        'Content-Type': 'text/html; charset=utf-8',
      });
      return;
    }

    if (pathname === '/app.js') {
      send(res, 200, appJavaScript, {
        'Cache-Control': 'no-cache',
        'Content-Type': 'text/javascript; charset=utf-8',
      });
      return;
    }

    if (pathname === '/vendor/chart.js') {
      if (!chartJavaScript) {
        send(res, 404, 'Chart.js is not installed; metric tables remain available.', {
          'Content-Type': 'text/plain; charset=utf-8',
        });
        return;
      }

      send(res, 200, chartJavaScript, {
        'Cache-Control': 'public, max-age=3600',
        'Content-Type': 'text/javascript; charset=utf-8',
      });
      return;
    }

    if (pathname === '/api/v1/snapshot' || pathname === '/api/state') {
      sendJson(res, latestSnapshot);
      return;
    }

    if (pathname === '/api/v1/events') {
      res.writeHead(200, {
        ...commonHeaders,
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Content-Type': 'text/event-stream; charset=utf-8',
      });
      res.flushHeaders?.();
      res.write(': connected\n\n');
      clients.add(res);

      if (latestSnapshot) {
        res.write(sseMessage(latestSnapshot));
      }

      req.on('close', () => {
        clients.delete(res);
      });
      return;
    }

    send(res, 404, 'Not found', {
      'Content-Type': 'text/plain; charset=utf-8',
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };

    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  function publish(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') {
      throw new TypeError('publish(snapshot) requires a snapshot object');
    }

    const message = sseMessage(snapshot);
    latestSnapshot = snapshot;

    for (const client of clients) {
      if (!client.destroyed) client.write(message);
    }

    return snapshot;
  }

  async function close() {
    const endingClients = [...clients].map(endSseClient);
    clients.clear();

    if (!server.listening) {
      await Promise.all(endingClients);
      return;
    }
    const serverClosed = new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    await Promise.all(endingClients);
    server.closeIdleConnections?.();
    await serverClosed;
  }

  return {
    address: server.address(),
    broadcast: publish,
    close,
    publish,
    server,
  };
}

function endSseClient(client) {
  if (client.destroyed || client.writableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      client.off('finish', done);
      client.off('close', done);
      client.off('error', done);
      resolve();
    };
    client.once('finish', done);
    client.once('close', done);
    client.once('error', done);
    client.end();
  });
}
