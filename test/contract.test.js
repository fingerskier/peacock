import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ANALYSIS_SCHEMA,
  ContractError,
  createObservation,
  createSnapshotReducer,
} from '../src/contract.js';

const source = {
  path: 'service.log',
  generation: '1:2',
  fromOffset: 10,
  toOffset: 80,
  lineCount: 2,
  byteCount: 70,
};

test('createObservation produces a versioned, bounded consumer contract', () => {
  const observation = createObservation({
    summary: 'Two requests completed.',
    metrics: [{
      id: 'latency_ms',
      label: 'Latency',
      unit: 'ms',
      points: [{ at: '2026-07-18T12:00:00.000Z', value: 12.5 }],
    }],
    facts: [{ key: 'service', value: 'api' }],
    events: [{
      at: '2026-07-18T12:00:00.000Z',
      level: 'info',
      message: 'request complete',
    }],
  }, {
    generatedAt: '2026-07-18T12:00:01.000Z',
    source,
    generator: {
      kind: 'script',
      name: 'builtin',
      status: 'ok',
    },
  });

  assert.equal(observation.schemaVersion, 1);
  assert.equal(observation.kind, 'observation');
  assert.equal(observation.generator.name, 'builtin');
  assert.equal(observation.metrics[0].points[0].value, 12.5);
  assert.deepEqual(observation.diagnostics, []);
});

test('createObservation rejects unsafe or ambiguous candidate values', () => {
  assert.throws(() => createObservation({
    summary: 'bad',
    metrics: [{
      id: 'latency',
      label: 'Latency',
      points: [{ at: 'now', value: Number.POSITIVE_INFINITY }],
    }],
  }, {
    generatedAt: '2026-07-18T12:00:01.000Z',
    source,
    generator: { kind: 'model', name: 'claude', status: 'ok' },
  }), ContractError);

  assert.throws(() => createObservation({ facts: { service: 'api' } }, {
    generatedAt: '2026-07-18T12:00:01.000Z',
    source,
    generator: { kind: 'script', name: 'builtin', status: 'ok' },
  }), /facts must be an array/);

  assert.throws(() => createObservation({ unexpected: 'field' }, {
    generatedAt: '2026-07-18T12:00:01.000Z',
    source,
    generator: { kind: 'script', name: 'builtin', status: 'ok' },
  }), /unexpected field/);

  assert.throws(() => createObservation({
    metrics: [{ id: 'count', label: 'Count' }],
  }, {
    generatedAt: '2026-07-18T12:00:01.000Z',
    source,
    generator: { kind: 'script', name: 'builtin', status: 'ok' },
  }), /points must be an array/);
});

test('snapshot reducer merges observations deterministically and bounds history', () => {
  const reducer = createSnapshotReducer({
    sessionId: 'session-1',
    maxMetricPoints: 2,
    maxEvents: 2,
    now: () => '2026-07-18T12:00:03.000Z',
  });

  const first = createObservation({
    summary: 'healthy',
    metrics: [{
      id: 'latency_ms',
      label: 'Latency',
      unit: 'ms',
      points: [
        { at: '2026-07-18T12:00:00.000Z', value: 10 },
        { at: '2026-07-18T12:00:01.000Z', value: 11 },
      ],
    }],
    facts: [{ key: 'service', value: 'api' }],
    events: [
      { at: '2026-07-18T12:00:00.000Z', level: 'info', message: 'one' },
      { at: '2026-07-18T12:00:01.000Z', level: 'warn', message: 'two' },
    ],
  }, {
    generatedAt: '2026-07-18T12:00:01.000Z',
    source,
    generator: { kind: 'script', name: 'builtin', status: 'ok' },
  });

  const second = createObservation({
    summary: 'degraded',
    metrics: [{
      id: 'latency_ms',
      label: 'Latency',
      unit: 'ms',
      points: [{ at: '2026-07-18T12:00:02.000Z', value: 30 }],
    }],
    facts: [{ key: 'service', value: 'worker' }],
    events: [{ at: '2026-07-18T12:00:02.000Z', level: 'error', message: 'three' }],
  }, {
    generatedAt: '2026-07-18T12:00:02.000Z',
    source: { ...source, fromOffset: 80, toOffset: 120 },
    generator: { kind: 'model', name: 'claude', provider: 'claude', model: 'haiku', status: 'ok' },
  });

  reducer.apply(first);
  const { observation, snapshot } = reducer.apply(second);

  assert.equal(observation.sequence, 2);
  assert.equal(snapshot.sequence, 2);
  assert.equal(snapshot.summary.text, 'degraded');
  assert.equal(snapshot.summary.source, 'claude');
  assert.deepEqual(snapshot.metrics[0].points.map(point => point.value), [11, 30]);
  assert.deepEqual(snapshot.events.map(event => event.message), ['two', 'three']);
  assert.deepEqual(snapshot.facts.map(fact => [fact.key, fact.value]), [['service', 'worker']]);
  assert.equal(snapshot.status.state, 'ok');
});

test('failed model observations retain last-good data and mark the snapshot degraded', () => {
  const reducer = createSnapshotReducer({ sessionId: 'session-2' });
  reducer.apply(createObservation({
    summary: 'last good',
    facts: [{ key: 'version', value: '1.2.3' }],
  }, {
    generatedAt: '2026-07-18T12:00:00.000Z',
    source,
    generator: { kind: 'script', name: 'builtin', status: 'ok' },
  }));

  const { snapshot } = reducer.apply(createObservation({
    diagnostics: [{ level: 'error', code: 'provider_timeout', message: 'timed out' }],
  }, {
    generatedAt: '2026-07-18T12:00:02.000Z',
    source,
    generator: { kind: 'model', name: 'codex', provider: 'codex', model: 'fast', status: 'error' },
  }));

  assert.equal(snapshot.summary.text, 'last good');
  assert.equal(snapshot.facts[0].value, '1.2.3');
  assert.equal(snapshot.status.state, 'degraded');
  assert.equal(snapshot.diagnostics.at(-1).code, 'provider_timeout');
});

test('snapshot reducer bounds metric cardinality and keeps recently updated facts', () => {
  const reducer = createSnapshotReducer({
    sessionId: 'session-bounds',
    maxMetrics: 2,
    maxFacts: 2,
  });
  const metadata = (at) => ({
    generatedAt: at,
    source,
    generator: { kind: 'script', name: 'builtin', status: 'ok' },
  });

  reducer.apply(createObservation({
    metrics: [
      { id: 'one', label: 'One', points: [{ value: 1 }] },
      { id: 'two', label: 'Two', points: [{ value: 2 }] },
    ],
    facts: [{ key: 'a', value: 1 }, { key: 'b', value: 2 }],
  }, metadata('2026-07-18T12:00:00.000Z')));
  reducer.apply(createObservation({
    metrics: [{ id: 'three', label: 'Three', points: [{ value: 3 }] }],
    facts: [{ key: 'a', value: 10 }],
  }, metadata('2026-07-18T12:00:01.000Z')));
  const { snapshot } = reducer.apply(createObservation({
    facts: [{ key: 'c', value: 3 }],
  }, metadata('2026-07-18T12:00:02.000Z')));

  assert.deepEqual(snapshot.metrics.map(metric => metric.id), ['two', 'three']);
  assert.deepEqual(snapshot.facts.map(fact => [fact.key, fact.value]), [['a', 10], ['c', 3]]);
});

test('model-facing schema enforces the runtime fact and diagnostic limits', () => {
  const properties = ANALYSIS_SCHEMA.properties;
  const factProperties = properties.facts.items.properties;
  const diagnosticProperties = properties.diagnostics.items.properties;

  assert.equal(factProperties.key.maxLength, 128);
  assert.equal(factProperties.key.pattern, properties.metrics.items.properties.id.pattern);
  assert.equal(factProperties.value.maxLength, 2048);
  assert.match(properties.facts.description, /tracked key\/value variables/i);
  assert.equal(diagnosticProperties.code.pattern, properties.metrics.items.properties.id.pattern);

  const nonBlankFields = [
    properties.metrics.items.properties.label,
    properties.metrics.items.properties.unit,
    properties.events.items.properties.message,
    diagnosticProperties.message,
  ];
  for (const field of nonBlankFields) {
    assert.match(field.pattern, /\\S/);
  }

  const timestampFields = [
    properties.metrics.items.properties.points.items.properties.at,
    properties.events.items.properties.at,
    diagnosticProperties.at,
  ];
  for (const field of timestampFields) {
    assert.match(field.pattern, /\\d\{4\}/);
  }
});
