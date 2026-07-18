import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createWriteStream } from 'node:fs';

let temporaryCounter = 0;

export function createJsonlSink(stream = process.stdout) {
  let streamError = null;
  let writeQueue = Promise.resolve();
  const captureError = (error) => {
    streamError ??= error;
  };
  stream.on('error', captureError);

  return {
    async write(value) {
      const line = `${JSON.stringify(value)}\n`;
      const operation = writeQueue.then(() => writeChunk(stream, line, {
        getError: () => streamError,
        setError: captureError,
      }));
      writeQueue = operation.catch(() => {});
      await operation;
    },
    async close() {
      await writeQueue;
      if (!streamError) stream.off('error', captureError);
    },
  };
}

export async function createJsonlFileSink(path) {
  if (typeof path !== 'string' || path.trim() === '') throw new TypeError('path is required');
  await mkdir(dirname(path), { recursive: true });
  const stream = createWriteStream(path, { encoding: 'utf8', flags: 'a' });
  await waitForEventOrError(stream, 'open');
  const sink = createJsonlSink(stream);
  let closed = false;
  return {
    async write(value) {
      if (closed) throw new Error('JSONL file sink is closed');
      await sink.write(value);
    },
    async close() {
      if (closed) return;
      closed = true;
      await sink.close();
      if (stream.closed) return;
      const streamClosed = waitForEventOrError(stream, 'close');
      stream.end();
      await streamClosed;
    },
  };
}

export function createAtomicJsonSink(path) {
  if (typeof path !== 'string' || path.trim() === '') throw new TypeError('path is required');
  return {
    async write(value) {
      const directory = dirname(path);
      await mkdir(directory, { recursive: true });
      const temporaryPath = `${path}.${process.pid}.${Date.now()}.${temporaryCounter++}.tmp`;
      try {
        await writeFile(temporaryPath, `${JSON.stringify(value)}\n`, 'utf8');
        await rename(temporaryPath, path);
      } catch (error) {
        await rm(temporaryPath, { force: true }).catch(() => {});
        throw error;
      }
    },
    async close() {},
  };
}

export function createCompositeSink(sinks = []) {
  return {
    async write(value) {
      await Promise.all(sinks.map(sink => sink.write(value)));
    },
    async close() {
      await Promise.all(sinks.map(sink => sink.close?.()));
    },
  };
}

function waitForEventOrError(stream, eventName) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off(eventName, onEvent);
      stream.off('error', onError);
    };
    const onEvent = () => {
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };

    stream.once(eventName, onEvent);
    stream.once('error', onError);
  });
}

function writeChunk(stream, line, { getError, setError }) {
  const existingError = getError();
  if (existingError) return Promise.reject(existingError);

  return new Promise((resolve, reject) => {
    let settled = false;
    const complete = (error) => {
      if (settled) return;
      settled = true;
      if (error) {
        setError(error);
        reject(error);
      } else {
        resolve();
      }
    };

    try {
      stream.write(line, complete);
    } catch (error) {
      complete(error);
    }
  });
}
