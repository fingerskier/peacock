import { ANALYSIS_LIMITS } from './contract.js';

const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const RESERVED_FIELDS = new Set([
  'timestamp', 'time', 'ts', '@timestamp',
  'level', 'severity',
  'message', 'msg',
]);
const LEVEL_PATTERN = /\b(TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\b/i;
const TIMESTAMP_PATTERN = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/;
const KEY_VALUE_PATTERN = /(?:^|\s)([A-Za-z_][\w.:-]*)=("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,]+)/g;
const MEASUREMENT_PATTERN = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(ms|s|us|µs|ns|%|kb|mb|gb|b)?$/i;

export function parseDeterministic(batch) {
  const facts = new Map();
  const metrics = new Map();
  const events = [];
  const truncated = { events: 0, facts: 0, metrics: 0, metricPoints: 0 };
  let parsedLines = 0;
  let errors = 0;
  let warnings = 0;

  for (const rawLine of batch.lines ?? []) {
    const line = String(rawLine);
    if (line.trim() === '') continue;
    parsedLines += 1;
    const json = parseJsonObject(line);
    const at = extractTimestamp(json, line, batch.observedAt);
    const level = normalizeLevel(
      field(json, ['level', 'severity']) ?? line.match(LEVEL_PATTERN)?.[1] ?? 'info',
    );
    const message = String(field(json, ['message', 'msg']) ?? line.trim()).slice(0, 4000);

    if (level === 'error' || level === 'fatal') errors += 1;
    if (level === 'warn') warnings += 1;
    if (events.length >= ANALYSIS_LIMITS.maxEvents) {
      events.shift();
      truncated.events += 1;
    }
    events.push({ at, level, message });

    if (json) {
      for (const [key, value] of Object.entries(json)) {
        if (RESERVED_FIELDS.has(key.toLowerCase())) continue;
        collectValue(key, value, at, facts, metrics, truncated, 0);
      }
    } else {
      for (const match of line.matchAll(KEY_VALUE_PATTERN)) {
        const key = match[1];
        if (!safeKey(key)) continue;
        collectValue(key, parseToken(match[2]), at, facts, metrics, truncated, 0);
      }
    }
  }

  const observedAt = normalizeTimestamp(batch.observedAt) ?? new Date().toISOString();
  addMetric(metrics, 'log_lines', 'Log lines', 'lines', observedAt, parsedLines, truncated);
  if (warnings > 0) addMetric(metrics, 'log_warnings', 'Warnings', 'events', observedAt, warnings, truncated);
  if (errors > 0) addMetric(metrics, 'log_errors', 'Errors', 'events', observedAt, errors, truncated);

  const parts = [`${parsedLines} new log ${parsedLines === 1 ? 'line' : 'lines'}`];
  if (errors > 0) parts.push(`${errors} ${errors === 1 ? 'error' : 'errors'}`);
  if (warnings > 0) parts.push(`${warnings} ${warnings === 1 ? 'warning' : 'warnings'}`);

  const diagnostics = [];
  if (batch.droppedBytes > 0) {
    diagnostics.push({
      level: 'warn',
      code: 'scheduler_input_dropped',
      message: `${batch.droppedBytes} buffered bytes were dropped before analysis`,
    });
  }
  if (Object.values(truncated).some(count => count > 0)) {
    const omitted = [
      [truncated.events, 'events'],
      [truncated.facts, 'facts'],
      [truncated.metrics, 'metric series'],
      [truncated.metricPoints, 'metric points'],
    ]
      .filter(([count]) => count > 0)
      .map(([count, label]) => `${count} ${label}`)
      .join(', ');
    diagnostics.push({
      level: 'warn',
      code: 'parser_output_truncated',
      message: `Deterministic output omitted ${omitted} to stay within the observation contract`,
    });
  }

  return {
    summary: `${parts.join('; ')}.`,
    metrics: [...metrics.values()],
    facts: [...facts.entries()].map(([key, value]) => ({ key, value })),
    events,
    diagnostics,
  };
}

function collectValue(rawKey, value, at, facts, metrics, truncated, depth) {
  const key = normalizeKey(rawKey);
  if (!safeKey(key)) return;
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && depth < 2) {
    for (const [childKey, childValue] of Object.entries(value)) {
      collectValue(`${key}.${childKey}`, childValue, at, facts, metrics, truncated, depth + 1);
    }
    return;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    addMetric(metrics, key, labelFor(key), unitForKey(key), at, value, truncated);
    return;
  }
  if (typeof value === 'string') {
    const measurement = value.trim().match(MEASUREMENT_PATTERN);
    if (measurement) {
      const number = Number(measurement[1]);
      if (Number.isFinite(number)) {
        addMetric(metrics, key, labelFor(key), normalizeUnit(measurement[2]) ?? unitForKey(key), at, number, truncated);
        return;
      }
    }
    setFact(facts, key, value.slice(0, 2048), truncated);
    return;
  }
  if (value === null || typeof value === 'boolean') {
    setFact(facts, key, value, truncated);
  }
}

function setFact(facts, key, value, truncated) {
  facts.delete(key);
  facts.set(key, value);
  if (facts.size > ANALYSIS_LIMITS.maxFacts) {
    facts.delete(facts.keys().next().value);
    truncated.facts += 1;
  }
}

function addMetric(metrics, id, label, unit, at, value, truncated) {
  const existing = metrics.get(id) ?? { id, label, unit, points: [] };
  if (existing.unit === null && unit !== null) existing.unit = unit;
  existing.points.push({ at, value });
  if (existing.points.length > ANALYSIS_LIMITS.maxMetricPoints) {
    truncated.metricPoints += existing.points.length - ANALYSIS_LIMITS.maxMetricPoints;
    existing.points = existing.points.slice(-ANALYSIS_LIMITS.maxMetricPoints);
  }
  metrics.delete(id);
  metrics.set(id, existing);
  if (metrics.size > ANALYSIS_LIMITS.maxMetrics) {
    metrics.delete(metrics.keys().next().value);
    truncated.metrics += 1;
  }
}

function parseJsonObject(line) {
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function field(object, names) {
  if (!object) return undefined;
  for (const name of names) {
    if (Object.hasOwn(object, name)) return object[name];
  }
  return undefined;
}

function extractTimestamp(json, line, fallback) {
  const candidate = field(json, ['timestamp', 'time', 'ts', '@timestamp']) ?? line.match(TIMESTAMP_PATTERN)?.[0];
  return normalizeTimestamp(candidate) ?? normalizeTimestamp(fallback) ?? new Date().toISOString();
}

function normalizeTimestamp(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? null : parsed.toISOString();
}

function normalizeLevel(value) {
  const level = String(value).toLowerCase();
  if (level === 'warning') return 'warn';
  if (['trace', 'debug', 'info', 'warn', 'error', 'fatal'].includes(level)) return level;
  return 'info';
}

function parseToken(raw) {
  let token = raw;
  if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
    token = token.slice(1, -1);
  }
  if (/^(true|false)$/i.test(token)) return token.toLowerCase() === 'true';
  if (/^null$/i.test(token)) return null;
  const measurement = token.match(MEASUREMENT_PATTERN);
  if (measurement && !measurement[2]) return Number(measurement[1]);
  return token;
}

function normalizeKey(value) {
  return String(value)
    .trim()
    .replace(/[^A-Za-z0-9_.:-]+/g, '_')
    .replace(/^[_:.\-]+/, '')
    .slice(0, 128);
}

function safeKey(key) {
  if (!key || BLOCKED_KEYS.has(key.toLowerCase())) return false;
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(key);
}

function labelFor(key) {
  return key.replace(/[_.:-]+/g, ' ').replace(/\b\w/g, char => char.toUpperCase()).slice(0, 160);
}

function unitForKey(key) {
  const lower = key.toLowerCase();
  if (lower.endsWith('_ms') || lower.includes('latency_ms') || lower.includes('duration_ms')) return 'ms';
  if (lower.endsWith('_bytes') || lower.endsWith('.bytes')) return 'bytes';
  if (lower.endsWith('_pct') || lower.endsWith('_percent') || lower.endsWith('.percent')) return '%';
  if (lower.includes('status')) return null;
  return null;
}

function normalizeUnit(unit) {
  if (!unit) return null;
  const lower = unit.toLowerCase();
  if (lower === 'b') return 'bytes';
  return lower === 'µs' ? 'us' : lower.toUpperCase().endsWith('B') ? lower.toUpperCase() : lower;
}
