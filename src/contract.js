import { randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 1;

export const ANALYSIS_LIMITS = Object.freeze({
  maxMetrics: 64,
  maxMetricPoints: 512,
  maxFacts: 256,
  maxEvents: 256,
  maxDiagnostics: 64,
});

const NON_BLANK_PATTERN = '.*\\S.*';
const ISO_TIMESTAMP_PATTERN = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})$';

export const ANALYSIS_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'Vulgarian analysis observation candidate',
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string', maxLength: 8000 },
    metrics: {
      type: 'array',
      maxItems: ANALYSIS_LIMITS.maxMetrics,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'label', 'points'],
        properties: {
          id: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' },
          label: {
            type: 'string',
            minLength: 1,
            maxLength: 160,
            pattern: NON_BLANK_PATTERN,
          },
          unit: {
            type: ['string', 'null'],
            maxLength: 32,
            pattern: NON_BLANK_PATTERN,
          },
          points: {
            type: 'array',
            maxItems: ANALYSIS_LIMITS.maxMetricPoints,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['value'],
              properties: {
                at: { type: ['string', 'null'], pattern: ISO_TIMESTAMP_PATTERN },
                value: { type: 'number' },
              },
            },
          },
        },
      },
    },
    facts: {
      description: 'Tracked key/value variables extracted from the batch for display and change tracking.',
      type: 'array',
      maxItems: ANALYSIS_LIMITS.maxFacts,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'value'],
        properties: {
          key: {
            description: 'Stable identifier for the tracked variable.',
            type: 'string',
            maxLength: 128,
            pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$',
          },
          value: {
            description: 'Primitive value evidenced by the current log batch.',
            type: ['string', 'number', 'boolean', 'null'],
            maxLength: 2048,
          },
        },
      },
    },
    events: {
      type: 'array',
      maxItems: ANALYSIS_LIMITS.maxEvents,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['level', 'message'],
        properties: {
          at: { type: ['string', 'null'], pattern: ISO_TIMESTAMP_PATTERN },
          level: { enum: ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] },
          message: {
            type: 'string',
            minLength: 1,
            maxLength: 4000,
            pattern: NON_BLANK_PATTERN,
          },
        },
      },
    },
    diagnostics: {
      type: 'array',
      maxItems: ANALYSIS_LIMITS.maxDiagnostics,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['level', 'code', 'message'],
        properties: {
          at: { type: ['string', 'null'], pattern: ISO_TIMESTAMP_PATTERN },
          level: { enum: ['info', 'warn', 'error'] },
          code: {
            type: 'string',
            maxLength: 120,
            pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$',
          },
          message: {
            type: 'string',
            minLength: 1,
            maxLength: 2000,
            pattern: NON_BLANK_PATTERN,
          },
        },
      },
    },
  },
};

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
const DIAGNOSTIC_LEVELS = new Set(['info', 'warn', 'error']);
const GENERATOR_KINDS = new Set(['script', 'model']);
const GENERATOR_STATUSES = new Set(['ok', 'error', 'unavailable']);

export class ContractError extends Error {
  constructor(message, path = '') {
    super(path ? `${path}: ${message}` : message);
    this.name = 'ContractError';
    this.path = path;
  }
}

export function createObservation(candidate = {}, metadata = {}) {
  expectPlainObject(candidate, 'observation');
  expectPlainObject(metadata, 'metadata');
  expectKnownKeys(candidate, ['summary', 'metrics', 'facts', 'events', 'diagnostics'], 'observation');
  expectKnownKeys(metadata, ['generatedAt', 'source', 'generator'], 'metadata');
  const generatedAt = normalizeTimestamp(metadata.generatedAt ?? new Date().toISOString(), 'metadata.generatedAt');
  const source = normalizeSource(metadata.source);
  const generator = normalizeGenerator(metadata.generator);

  const summary = optionalString(candidate.summary, 'summary', 8000);
  const metrics = normalizeArray(candidate.metrics, 'metrics', ANALYSIS_LIMITS.maxMetrics, (metric, index) => (
    normalizeMetric(metric, index, generatedAt)
  ));
  const facts = normalizeArray(candidate.facts, 'facts', ANALYSIS_LIMITS.maxFacts, normalizeFact);
  const events = normalizeArray(candidate.events, 'events', ANALYSIS_LIMITS.maxEvents, (event, index) => (
    normalizeEvent(event, index, generatedAt)
  ));
  const diagnostics = normalizeArray(candidate.diagnostics, 'diagnostics', ANALYSIS_LIMITS.maxDiagnostics, (diagnostic, index) => (
    normalizeDiagnostic(diagnostic, index, generatedAt)
  ));

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: 'observation',
    generatedAt,
    source,
    generator,
    summary,
    metrics,
    facts,
    events,
    diagnostics,
  };
}

export function createSnapshotReducer(options = {}) {
  const sessionId = options.sessionId ?? randomUUID();
  const maxMetrics = positiveInteger(options.maxMetrics ?? 64, 'maxMetrics');
  const maxMetricPoints = positiveInteger(options.maxMetricPoints ?? 120, 'maxMetricPoints');
  const maxFacts = positiveInteger(options.maxFacts ?? 256, 'maxFacts');
  const maxEvents = positiveInteger(options.maxEvents ?? 256, 'maxEvents');
  const maxDiagnostics = positiveInteger(options.maxDiagnostics ?? 128, 'maxDiagnostics');
  const now = options.now ?? (() => new Date().toISOString());

  let state = {
    schemaVersion: SCHEMA_VERSION,
    kind: 'snapshot',
    sessionId,
    sequence: 0,
    generatedAt: normalizeTimestamp(now(), 'now()'),
    status: {
      state: 'waiting',
      lastSuccessAt: null,
      lastErrorAt: null,
    },
    source: null,
    rotation: {
      available: [],
      lastProvider: null,
      nextProvider: null,
    },
    summary: {
      text: '',
      format: 'plain',
      source: null,
      updatedAt: null,
    },
    metrics: [],
    facts: [],
    events: [],
    diagnostics: [],
    lastGenerator: null,
  };

  function apply(input) {
    validateObservationEnvelope(input);
    const sequence = state.sequence + 1;
    const observation = clone({
      ...input,
      id: `${sessionId}:${sequence}`,
      sequence,
    });
    const sourceName = observation.generator.provider ?? observation.generator.name;

    const metricMap = new Map(state.metrics.map(metric => [metric.id, clone(metric)]));
    for (const metric of observation.metrics) {
      const existing = metricMap.get(metric.id);
      const points = [
        ...(existing?.points ?? []),
        ...metric.points.map(point => ({ ...point, source: sourceName })),
      ].slice(-maxMetricPoints);
      metricMap.delete(metric.id);
      metricMap.set(metric.id, {
        id: metric.id,
        label: metric.label,
        unit: metric.unit,
        points,
        updatedAt: observation.generatedAt,
      });
    }

    const factMap = new Map(state.facts.map(fact => [fact.key, clone(fact)]));
    for (const fact of observation.facts) {
      factMap.delete(fact.key);
      factMap.set(fact.key, {
        ...fact,
        source: sourceName,
        updatedAt: observation.generatedAt,
      });
    }
    const facts = [...factMap.values()].slice(-maxFacts);

    const events = [
      ...state.events,
      ...observation.events.map(event => ({ ...event, source: sourceName })),
    ].slice(-maxEvents);
    const diagnostics = [
      ...state.diagnostics,
      ...observation.diagnostics.map(diagnostic => ({ ...diagnostic, source: sourceName })),
    ].slice(-maxDiagnostics);

    const succeeded = observation.generator.status === 'ok';
    const summary = succeeded && observation.summary
      ? {
          text: observation.summary,
          format: 'plain',
          source: sourceName,
          updatedAt: observation.generatedAt,
        }
      : state.summary;

    state = {
      ...state,
      sequence,
      generatedAt: observation.generatedAt,
      source: clone(observation.source),
      status: {
        state: succeeded ? 'ok' : 'degraded',
        lastSuccessAt: succeeded ? observation.generatedAt : state.status.lastSuccessAt,
        lastErrorAt: succeeded ? state.status.lastErrorAt : observation.generatedAt,
      },
      summary,
      metrics: [...metricMap.values()].slice(-maxMetrics),
      facts,
      events,
      diagnostics,
      lastGenerator: clone(observation.generator),
    };

    return { observation: clone(observation), snapshot: clone(state) };
  }

  function setRotation(rotation) {
    expectPlainObject(rotation, 'rotation');
    const available = rotation.available ?? [];
    if (!Array.isArray(available) || available.some(value => typeof value !== 'string')) {
      throw new ContractError('available must be an array of strings', 'rotation');
    }
    state = {
      ...state,
      rotation: {
        available: [...available],
        lastProvider: nullableString(rotation.lastProvider, 'rotation.lastProvider'),
        nextProvider: nullableString(rotation.nextProvider, 'rotation.nextProvider'),
      },
    };
    return clone(state);
  }

  return {
    apply,
    getSnapshot: () => clone(state),
    setRotation,
  };
}

function normalizeMetric(metric, index, fallbackAt) {
  const path = `metrics[${index}]`;
  expectPlainObject(metric, path);
  expectKnownKeys(metric, ['id', 'label', 'unit', 'points'], path);
  const id = requiredString(metric.id, `${path}.id`, 128);
  if (!IDENTIFIER.test(id)) {
    throw new ContractError('must be a stable identifier', `${path}.id`);
  }
  if (!Array.isArray(metric.points)) {
    throw new ContractError('points must be an array', path);
  }
  const points = normalizeArray(metric.points, `${path}.points`, ANALYSIS_LIMITS.maxMetricPoints, (point, pointIndex) => {
    const pointPath = `${path}.points[${pointIndex}]`;
    expectPlainObject(point, pointPath);
    expectKnownKeys(point, ['at', 'value'], pointPath);
    if (typeof point.value !== 'number' || !Number.isFinite(point.value)) {
      throw new ContractError('value must be a finite number', pointPath);
    }
    return {
      at: normalizeTimestamp(point.at ?? fallbackAt, `${pointPath}.at`),
      value: point.value,
    };
  });
  return {
    id,
    label: requiredString(metric.label, `${path}.label`, 160),
    unit: nullableString(metric.unit, `${path}.unit`, 32),
    points,
  };
}

function normalizeFact(fact, index) {
  const path = `facts[${index}]`;
  expectPlainObject(fact, path);
  expectKnownKeys(fact, ['key', 'value'], path);
  const key = requiredString(fact.key, `${path}.key`, 160);
  if (!IDENTIFIER.test(key)) {
    throw new ContractError('must be a stable identifier', `${path}.key`);
  }
  const value = fact.value;
  if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
    throw new ContractError('value must be a JSON primitive', `${path}.value`);
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new ContractError('value must be finite', `${path}.value`);
  }
  if (typeof value === 'string' && value.length > 2048) {
    throw new ContractError('value is too long', `${path}.value`);
  }
  return { key, value };
}

function normalizeEvent(event, index, fallbackAt) {
  const path = `events[${index}]`;
  expectPlainObject(event, path);
  expectKnownKeys(event, ['at', 'level', 'message'], path);
  const level = requiredString(event.level, `${path}.level`, 16).toLowerCase();
  if (!LEVELS.has(level)) {
    throw new ContractError(`unsupported level ${level}`, `${path}.level`);
  }
  return {
    at: normalizeTimestamp(event.at ?? fallbackAt, `${path}.at`),
    level,
    message: requiredString(event.message, `${path}.message`, 4000),
  };
}

function normalizeDiagnostic(diagnostic, index, fallbackAt) {
  const path = `diagnostics[${index}]`;
  expectPlainObject(diagnostic, path);
  expectKnownKeys(diagnostic, ['at', 'level', 'code', 'message'], path);
  const level = requiredString(diagnostic.level, `${path}.level`, 16).toLowerCase();
  if (!DIAGNOSTIC_LEVELS.has(level)) {
    throw new ContractError(`unsupported level ${level}`, `${path}.level`);
  }
  const code = requiredString(diagnostic.code, `${path}.code`, 120);
  if (!IDENTIFIER.test(code)) {
    throw new ContractError('must be a stable identifier', `${path}.code`);
  }
  return {
    at: normalizeTimestamp(diagnostic.at ?? fallbackAt, `${path}.at`),
    level,
    code,
    message: requiredString(diagnostic.message, `${path}.message`, 2000),
  };
}

function normalizeSource(source) {
  expectPlainObject(source, 'metadata.source');
  expectKnownKeys(source, [
    'path', 'generation', 'fromOffset', 'toOffset',
    'lineCount', 'byteCount', 'resetReason',
  ], 'metadata.source');
  const fromOffset = nonNegativeInteger(source.fromOffset, 'metadata.source.fromOffset');
  const toOffset = nonNegativeInteger(source.toOffset, 'metadata.source.toOffset');
  if (toOffset < fromOffset) {
    throw new ContractError('toOffset must not precede fromOffset', 'metadata.source');
  }
  const result = {
    path: requiredString(source.path, 'metadata.source.path', 4096),
    generation: requiredString(source.generation, 'metadata.source.generation', 256),
    fromOffset,
    toOffset,
  };
  for (const key of ['lineCount', 'byteCount']) {
    if (source[key] !== undefined) {
      result[key] = nonNegativeInteger(source[key], `metadata.source.${key}`);
    }
  }
  if (source.resetReason !== undefined && source.resetReason !== null) {
    result.resetReason = requiredString(source.resetReason, 'metadata.source.resetReason', 64);
  }
  return result;
}

function normalizeGenerator(generator) {
  expectPlainObject(generator, 'metadata.generator');
  expectKnownKeys(generator, [
    'kind', 'name', 'provider', 'model', 'status', 'durationMs',
  ], 'metadata.generator');
  const kind = requiredString(generator.kind, 'metadata.generator.kind', 16);
  const status = requiredString(generator.status, 'metadata.generator.status', 16);
  if (!GENERATOR_KINDS.has(kind)) {
    throw new ContractError(`unsupported kind ${kind}`, 'metadata.generator.kind');
  }
  if (!GENERATOR_STATUSES.has(status)) {
    throw new ContractError(`unsupported status ${status}`, 'metadata.generator.status');
  }
  const result = {
    kind,
    name: requiredString(generator.name, 'metadata.generator.name', 160),
    provider: nullableString(generator.provider, 'metadata.generator.provider', 160),
    model: nullableString(generator.model, 'metadata.generator.model', 160),
    status,
  };
  if (generator.durationMs !== undefined) {
    if (typeof generator.durationMs !== 'number' || !Number.isFinite(generator.durationMs) || generator.durationMs < 0) {
      throw new ContractError('must be a non-negative finite number', 'metadata.generator.durationMs');
    }
    result.durationMs = generator.durationMs;
  }
  return result;
}

function validateObservationEnvelope(observation) {
  expectPlainObject(observation, 'observation');
  if (observation.schemaVersion !== SCHEMA_VERSION || observation.kind !== 'observation') {
    throw new ContractError('unsupported observation envelope');
  }
}

function normalizeArray(value, path, maxLength, mapper) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ContractError(`${path} must be an array`);
  }
  if (value.length > maxLength) {
    throw new ContractError(`must contain at most ${maxLength} items`, path);
  }
  return value.map(mapper);
}

function expectPlainObject(value, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new ContractError('must be a plain object', path);
  }
}

function expectKnownKeys(value, allowed, path) {
  const known = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!known.has(key)) {
      throw new ContractError(`unexpected field ${key}`, path);
    }
  }
}

function requiredString(value, path, maxLength = 4096) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ContractError('must be a non-empty string', path);
  }
  if (value.length > maxLength) {
    throw new ContractError(`must be at most ${maxLength} characters`, path);
  }
  return value;
}

function optionalString(value, path, maxLength = 4096) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new ContractError('must be a string', path);
  }
  if (value.length > maxLength) {
    throw new ContractError(`must be at most ${maxLength} characters`, path);
  }
  return value;
}

function nullableString(value, path, maxLength = 4096) {
  if (value === undefined || value === null || value === '') return null;
  return requiredString(value, path, maxLength);
}

function normalizeTimestamp(value, path) {
  if (typeof value !== 'string') {
    throw new ContractError('must be an ISO timestamp string', path);
  }
  const time = new Date(value);
  if (Number.isNaN(time.valueOf())) {
    throw new ContractError('must be a valid timestamp', path);
  }
  return time.toISOString();
}

function nonNegativeInteger(value, path) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ContractError('must be a non-negative safe integer', path);
  }
  return value;
}

function positiveInteger(value, path) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ContractError('must be a positive safe integer', path);
  }
  return value;
}

function clone(value) {
  return structuredClone(value);
}
