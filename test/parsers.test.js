import assert from 'node:assert/strict';
import test from 'node:test';

import { parseDeterministic } from '../src/parsers.js';
import { ANALYSIS_LIMITS, createObservation } from '../src/contract.js';

function batch(text) {
  return {
    text,
    lines: text.trimEnd().split(/\r?\n/),
    source: {
      path: 'service.log',
      generation: '1:1',
      fromOffset: 0,
      toOffset: Buffer.byteLength(text),
    },
    observedAt: '2026-07-18T12:00:10.000Z',
    byteCount: Buffer.byteLength(text),
    lineCount: text.trimEnd().split(/\r?\n/).length,
  };
}

test('deterministic parser extracts JSON log fields, facts, metrics, and events', () => {
  const result = parseDeterministic(batch(
    '{"timestamp":"2026-07-18T12:00:00Z","level":"info","message":"request complete","service":"api","status":200,"latency_ms":12.5}\n',
  ));

  assert.match(result.summary, /1 new log line/);
  assert.deepEqual(result.facts.find(fact => fact.key === 'service'), { key: 'service', value: 'api' });
  assert.equal(result.metrics.find(metric => metric.id === 'status').points[0].value, 200);
  assert.equal(result.metrics.find(metric => metric.id === 'latency_ms').unit, 'ms');
  assert.deepEqual(result.events[0], {
    at: '2026-07-18T12:00:00.000Z',
    level: 'info',
    message: 'request complete',
  });
});

test('deterministic parser extracts text key/value values and severity', () => {
  const result = parseDeterministic(batch(
    '2026-07-18T12:00:00Z WARN service=worker latency=18ms healthy=false region=us-east-1 request failed\n',
  ));

  assert.equal(result.metrics.find(metric => metric.id === 'latency').unit, 'ms');
  assert.equal(result.metrics.find(metric => metric.id === 'latency').points[0].value, 18);
  assert.deepEqual(result.facts.find(fact => fact.key === 'healthy'), { key: 'healthy', value: false });
  assert.deepEqual(result.facts.find(fact => fact.key === 'region'), { key: 'region', value: 'us-east-1' });
  assert.equal(result.events[0].level, 'warn');
  assert.match(result.summary, /1 warning/);
});

test('deterministic parser groups repeated metrics into stable series', () => {
  const result = parseDeterministic(batch(
    '2026-07-18T12:00:00Z INFO latency_ms=10\n2026-07-18T12:00:01Z INFO latency_ms=12\n',
  ));

  const latency = result.metrics.find(metric => metric.id === 'latency_ms');
  assert.deepEqual(latency.points.map(point => point.value), [10, 12]);
  assert.deepEqual(latency.points.map(point => point.at), [
    '2026-07-18T12:00:00.000Z',
    '2026-07-18T12:00:01.000Z',
  ]);
});

test('deterministic parser ignores prototype-polluting keys', () => {
  const result = parseDeterministic(batch('__proto__=polluted constructor=bad safe=value\n'));
  assert.equal(result.facts.some(fact => fact.key === '__proto__'), false);
  assert.equal(result.facts.some(fact => fact.key === 'constructor'), false);
  assert.deepEqual(result.facts.find(fact => fact.key === 'safe'), { key: 'safe', value: 'value' });
});

test('deterministic parser bounds large batches before contract validation', () => {
  const lines = Array.from({ length: 600 }, (_, index) => JSON.stringify({
    timestamp: `2026-07-18T12:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}Z`,
    message: `line ${index}`,
    [`fact_${index}`]: `value ${index}`,
    [`metric_${index}`]: index,
    common_metric: index,
  }));
  const input = batch(`${lines.join('\n')}\n`);
  const result = parseDeterministic(input);

  assert.equal(result.events.length, ANALYSIS_LIMITS.maxEvents);
  assert.equal(result.facts.length, ANALYSIS_LIMITS.maxFacts);
  assert.equal(result.metrics.length, ANALYSIS_LIMITS.maxMetrics);
  assert.equal(
    result.metrics.find(metric => metric.id === 'common_metric').points.length,
    ANALYSIS_LIMITS.maxMetricPoints,
  );
  assert.match(result.summary, /600 new log lines/);
  assert.ok(result.diagnostics.some(diagnostic => diagnostic.code === 'parser_output_truncated'));

  assert.doesNotThrow(() => createObservation(result, {
    generatedAt: input.observedAt,
    source: input.source,
    generator: {
      kind: 'script',
      name: 'deterministic',
      provider: null,
      model: null,
      status: 'ok',
    },
  }));
});
