export function createBatchScheduler({
  intervalMs = 3000,
  maxBufferedBytes = 1024 * 1024,
  onFlush,
  onError = error => console.error('Analysis error:', error.message),
} = {}) {
  if (!Number.isFinite(intervalMs) || intervalMs < 0) throw new TypeError('intervalMs must be non-negative');
  if (!Number.isSafeInteger(maxBufferedBytes) || maxBufferedBytes <= 0) {
    throw new TypeError('maxBufferedBytes must be a positive integer');
  }
  if (typeof onFlush !== 'function') throw new TypeError('onFlush is required');

  let pending = [];
  let timer = null;
  let running = null;
  let stopped = false;

  function push(batch) {
    if (stopped) return false;
    const incoming = cloneBatch(batch);
    const last = pending.at(-1);
    if (last && canMerge(last, incoming)) {
      pending[pending.length - 1] = mergeBatches(last, incoming);
    } else {
      pending.push(incoming);
    }
    pending = limitPending(pending, maxBufferedBytes);
    schedule();
    return true;
  }

  function schedule(delay = intervalMs) {
    if (stopped || timer || running || pending.length === 0) return;
    timer = setTimeout(() => {
      timer = null;
      void runPending().catch(onError);
    }, delay);
  }

  async function runPending() {
    if (running) return running;
    if (pending.length === 0 || stopped) return undefined;
    const batch = pending.shift();
    running = Promise.resolve().then(() => onFlush(batch));
    try {
      return await running;
    } finally {
      running = null;
      schedule();
    }
  }

  async function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    while (running || pending.length > 0) {
      if (running) {
        await running;
      } else {
        await runPending();
      }
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  }

  async function stop({ flush: shouldFlush = true } = {}) {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (shouldFlush) await flush();
    stopped = true;
    pending = [];
    if (running) await running;
  }

  return { push, flush, stop };
}

function mergeBatches(left, right) {
  const incoming = cloneBatch(right);
  return {
    ...incoming,
    text: left.text + incoming.text,
    lines: [...left.lines, ...incoming.lines],
    source: {
      ...incoming.source,
      fromOffset: left.source.fromOffset,
    },
    byteCount: left.byteCount + incoming.byteCount,
    lineCount: left.lineCount + incoming.lineCount,
    droppedBytes: (left.droppedBytes ?? 0) + (incoming.droppedBytes ?? 0),
    resetReason: incoming.resetReason ?? left.resetReason,
  };
}

function canMerge(left, right) {
  return left.source.path === right.source.path
    && left.source.generation === right.source.generation
    && !right.resetReason;
}

function limitPending(batches, maxBytes) {
  const limited = [...batches];
  let total = limited.reduce((sum, batch) => sum + batch.byteCount, 0);
  let carriedDroppedBytes = 0;

  while (limited.length > 1 && total > maxBytes) {
    const removed = limited.shift();
    total -= removed.byteCount;
    carriedDroppedBytes += removed.byteCount + (removed.droppedBytes ?? 0);
  }

  if (limited.length > 0 && total > maxBytes) {
    limited[0] = limitBatch(limited[0], maxBytes);
  }
  if (limited.length > 0 && carriedDroppedBytes > 0) {
    limited[0] = {
      ...limited[0],
      droppedBytes: (limited[0].droppedBytes ?? 0) + carriedDroppedBytes,
    };
  }
  return limited;
}

function limitBatch(batch, maxBytes) {
  if (batch.byteCount <= maxBytes) return batch;
  const completeLines = batch.text.match(/[^\n]*\n/g) ?? [];
  let droppedBytes = batch.droppedBytes ?? 0;
  let droppedFromBatch = 0;
  let total = Buffer.byteLength(completeLines.join(''));
  while (completeLines.length > 1 && total > maxBytes) {
    const removed = completeLines.shift();
    const bytes = Buffer.byteLength(removed);
    total -= bytes;
    droppedBytes += bytes;
    droppedFromBatch += bytes;
  }
  if (completeLines.length === 1 && total > maxBytes) {
    droppedBytes += total;
    droppedFromBatch += total;
    completeLines.length = 0;
    total = 0;
  }
  const text = completeLines.join('');
  const lines = completeLines.map(line => line.endsWith('\r\n') ? line.slice(0, -2) : line.slice(0, -1));
  return {
    ...batch,
    text,
    lines,
    source: {
      ...batch.source,
      fromOffset: Math.min(
        batch.source.toOffset,
        batch.source.fromOffset + droppedFromBatch,
      ),
    },
    byteCount: total,
    lineCount: lines.length,
    droppedBytes,
  };
}

function cloneBatch(batch) {
  if (!batch || typeof batch !== 'object') throw new TypeError('batch must be an object');
  return {
    ...batch,
    text: String(batch.text ?? ''),
    lines: [...(batch.lines ?? [])],
    source: { ...batch.source },
    byteCount: Number.isSafeInteger(batch.byteCount) ? batch.byteCount : Buffer.byteLength(batch.text ?? ''),
    lineCount: Number.isSafeInteger(batch.lineCount) ? batch.lineCount : (batch.lines ?? []).length,
  };
}
