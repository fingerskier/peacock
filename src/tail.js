import { open } from 'node:fs/promises';

const DEFAULT_INITIAL_BYTES = 4 * 1024;
const DEFAULT_MAX_READ_BYTES = 64 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 250;
const BOUNDARY_FINGERPRINT_BYTES = 64;
const NEWLINE = 0x0a;

function integerOption(value, fallback, name, { allowZero = false } = {}) {
  const resolved = value ?? fallback;
  const minimum = allowZero ? 0 : 1;

  if (!Number.isSafeInteger(resolved) || resolved < minimum) {
    throw new TypeError(`${name} must be a safe integer greater than or equal to ${minimum}`);
  }

  return resolved;
}

function identityOf(stats) {
  if (stats.ino !== undefined && stats.ino !== 0) {
    return `inode:${stats.dev}:${stats.ino}`;
  }

  if (Number.isFinite(stats.birthtimeMs) && stats.birthtimeMs > 0) {
    return `birth:${stats.birthtimeMs}`;
  }

  return null;
}

function isMissingFileError(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

export function createTail(filePath, options = {}, onBatch) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new TypeError('filePath must be a non-empty string');
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object');
  }
  if (typeof onBatch !== 'function') {
    throw new TypeError('onBatch must be a function');
  }

  const pollIntervalMs = integerOption(
    options.pollIntervalMs,
    DEFAULT_POLL_INTERVAL_MS,
    'pollIntervalMs',
  );
  const initialBytes = integerOption(
    options.initialBytes,
    DEFAULT_INITIAL_BYTES,
    'initialBytes',
    { allowZero: true },
  );
  const maxReadBytes = integerOption(
    options.maxReadBytes,
    DEFAULT_MAX_READ_BYTES,
    'maxReadBytes',
  );
  const startAt = options.startAt ?? 'tail';

  if (!['tail', 'start', 'end'].includes(startAt)) {
    throw new TypeError("startAt must be one of 'tail', 'start', or 'end'");
  }

  let stopped = false;
  let timer;
  let work = Promise.resolve();
  let initialized = false;
  let missingAfterOpen = false;
  let identity = null;
  let generation = 0;
  let cursor = 0;
  let boundaryFingerprint = Buffer.alloc(0);
  let fragment = Buffer.alloc(0);
  let fragmentStartOffset = 0;
  let discardUntilNewline = false;
  let pendingResetReason;

  function clearLineState(offset = 0) {
    fragment = Buffer.alloc(0);
    fragmentStartOffset = offset;
    discardUntilNewline = false;
  }

  async function alignAt(fileHandle, offset) {
    clearLineState(offset);
    if (offset === 0) return;

    const previousByte = Buffer.allocUnsafe(1);
    const { bytesRead } = await fileHandle.read(previousByte, 0, 1, offset - 1);
    discardUntilNewline = bytesRead === 1 && previousByte[0] !== NEWLINE;
  }

  async function readBoundaryFingerprint(fileHandle, offset) {
    const length = Math.min(offset, BOUNDARY_FINGERPRINT_BYTES);
    if (length === 0) return Buffer.alloc(0);

    const fingerprint = Buffer.allocUnsafe(length);
    const { bytesRead } = await fileHandle.read(
      fingerprint,
      0,
      length,
      offset - length,
    );
    return Buffer.from(fingerprint.subarray(0, bytesRead));
  }

  async function boundaryChanged(fileHandle) {
    if (cursor === 0) return false;

    const currentFingerprint = await readBoundaryFingerprint(fileHandle, cursor);
    return !currentFingerprint.equals(boundaryFingerprint);
  }

  function rememberBoundary(bytes) {
    const combined = boundaryFingerprint.length === 0
      ? bytes
      : Buffer.concat([boundaryFingerprint, bytes]);
    boundaryFingerprint = Buffer.from(
      combined.subarray(Math.max(0, combined.length - BOUNDARY_FINGERPRINT_BYTES)),
    );
  }

  async function initialize(fileHandle, stats, nextIdentity) {
    if (startAt === 'start') {
      cursor = 0;
    } else if (startAt === 'end') {
      cursor = stats.size;
    } else {
      cursor = Math.max(0, stats.size - initialBytes);
    }

    await alignAt(fileHandle, cursor);
    boundaryFingerprint = await readBoundaryFingerprint(fileHandle, cursor);
    identity = nextIdentity;
    initialized = true;
    missingAfterOpen = false;
  }

  function reset(reason, nextIdentity) {
    generation += 1;
    cursor = 0;
    boundaryFingerprint = Buffer.alloc(0);
    clearLineState(0);
    identity = nextIdentity;
    missingAfterOpen = false;
    pendingResetReason = reason;
  }

  async function emitCompleteLines(bytes, fromOffset) {
    if (bytes.length === 0) return;

    let incoming = bytes;
    let incomingOffset = fromOffset;

    if (discardUntilNewline) {
      const newlineIndex = incoming.indexOf(NEWLINE);
      if (newlineIndex === -1) return;

      incomingOffset += newlineIndex + 1;
      incoming = incoming.subarray(newlineIndex + 1);
      discardUntilNewline = false;
      fragmentStartOffset = incomingOffset;
    }

    if (incoming.length === 0) return;

    if (fragment.length === 0) {
      fragmentStartOffset = incomingOffset;
    }

    const combined = fragment.length === 0
      ? incoming
      : Buffer.concat([fragment, incoming]);
    const lastNewline = combined.lastIndexOf(NEWLINE);

    if (lastNewline === -1) {
      fragment = Buffer.from(combined);
      return;
    }

    const complete = combined.subarray(0, lastNewline + 1);
    const completeFromOffset = fragmentStartOffset;
    const completeToOffset = completeFromOffset + complete.length;
    fragment = Buffer.from(combined.subarray(lastNewline + 1));
    fragmentStartOffset = completeToOffset;

    const text = complete.toString('utf8');
    const lines = text
      .split('\n')
      .slice(0, -1)
      .map(line => line.endsWith('\r') ? line.slice(0, -1) : line);
    const batch = {
      text,
      lines,
      source: {
        path: filePath,
        generation,
        fromOffset: completeFromOffset,
        toOffset: completeToOffset,
      },
      observedAt: new Date().toISOString(),
      byteCount: complete.length,
      lineCount: lines.length,
    };

    if (pendingResetReason !== undefined) {
      batch.resetReason = pendingResetReason;
      pendingResetReason = undefined;
    }

    if (!stopped) {
      await onBatch(batch);
    }
  }

  async function pollOnce({ maxOffset = Number.POSITIVE_INFINITY, expectedIdentity } = {}) {
    if (stopped) return;

    let fileHandle;
    try {
      fileHandle = await open(filePath, 'r');
    } catch (error) {
      if (isMissingFileError(error)) {
        if (initialized) missingAfterOpen = true;
        return;
      }
      throw error;
    }

    try {
      const stats = await fileHandle.stat();
      const nextIdentity = identityOf(stats);

      if (stopped) return;

      if (
        expectedIdentity !== undefined
        && expectedIdentity !== null
        && nextIdentity !== null
        && expectedIdentity !== nextIdentity
      ) {
        return;
      }

      if (!initialized) {
        await initialize(fileHandle, stats, nextIdentity);
      } else if (
        missingAfterOpen
        || (identity !== null && nextIdentity !== null && identity !== nextIdentity)
      ) {
        reset('replaced', nextIdentity);
      } else if (stats.size < cursor) {
        reset('truncated', nextIdentity);
      } else if (await boundaryChanged(fileHandle)) {
        reset('truncated', nextIdentity);
      }

      const bytesAvailable = Math.min(stats.size, maxOffset) - cursor;
      if (bytesAvailable <= 0 || stopped) return;

      const bytesToRead = Math.min(bytesAvailable, maxReadBytes);
      const buffer = Buffer.allocUnsafe(bytesToRead);
      const readOffset = cursor;
      const { bytesRead } = await fileHandle.read(buffer, 0, bytesToRead, readOffset);

      if (bytesRead === 0) return;

      cursor += bytesRead;
      const bytes = buffer.subarray(0, bytesRead);
      rememberBoundary(bytes);
      await emitCompleteLines(bytes, readOffset);
    } finally {
      await fileHandle.close();
    }
  }

  async function snapshotBoundary() {
    let fileHandle;
    try {
      fileHandle = await open(filePath, 'r');
    } catch (error) {
      if (isMissingFileError(error)) return null;
      throw error;
    }

    try {
      const stats = await fileHandle.stat();
      return {
        identity: identityOf(stats),
        offset: stats.size,
      };
    } finally {
      await fileHandle.close();
    }
  }

  async function drainCurrentFile() {
    const boundary = await snapshotBoundary();
    if (!boundary || stopped) return;

    let firstPoll = true;
    while (!stopped && (firstPoll || cursor < boundary.offset)) {
      firstPoll = false;
      const previousCursor = cursor;
      const previousGeneration = generation;
      await pollOnce({
        maxOffset: boundary.offset,
        expectedIdentity: boundary.identity,
      });

      if (cursor >= boundary.offset) return;
      if (cursor === previousCursor && generation === previousGeneration) return;
    }
  }

  function reportPollError(error) {
    if (!stopped) {
      console.error(`Tail error: ${error.message}`);
    }
  }

  function enqueuePoll({ reportErrors = true } = {}) {
    if (stopped) return work;

    const poll = work.then(() => stopped ? undefined : pollOnce());
    work = poll.catch(reportPollError);
    return reportErrors ? poll : work;
  }

  function enqueueDrain() {
    if (stopped) return work;

    const drain = work.then(() => stopped ? undefined : drainCurrentFile());
    work = drain.catch(reportPollError);
    return drain;
  }

  async function loop() {
    if (stopped) return;
    await enqueuePoll({ reportErrors: false });

    if (!stopped) {
      timer = setTimeout(() => {
        timer = undefined;
        void loop();
      }, pollIntervalMs);
    }
  }

  void loop();

  return {
    drain() {
      return enqueueDrain();
    },
    flush() {
      return enqueuePoll();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
