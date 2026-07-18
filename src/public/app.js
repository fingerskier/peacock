const COLORS = [
  '#64b5f6',
  '#66d48f',
  '#f5c35b',
  '#ff7770',
  '#c39af6',
  '#f38bbf',
  '#70d6ce',
];

let lastSequence = -1;
let lastSessionId = null;
let activeCharts = [];

export function shouldApplySnapshot(snapshot, previousSequence = -1, previousSessionId = null) {
  const valid = snapshot !== null
    && typeof snapshot === 'object'
    && snapshot.schemaVersion === 1
    && snapshot.kind === 'snapshot'
    && Number.isSafeInteger(snapshot.sequence)
    && snapshot.sequence >= 0;
  if (!valid) return false;
  if (
    previousSessionId
    && typeof snapshot.sessionId === 'string'
    && snapshot.sessionId !== previousSessionId
  ) {
    return true;
  }
  return snapshot.sequence > previousSequence;
}

export function displayValue(value) {
  if (typeof value === 'string') return value;
  if (value === null) return 'null';

  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '[unserializable value]';
    }
  }

  return String(value);
}

export function summaryText(summary) {
  if (summary && typeof summary === 'object' && typeof summary.text === 'string') {
    return summary.text;
  }
  return typeof summary === 'string' ? summary : '';
}

export function statusLabel(status) {
  if (status && typeof status === 'object' && typeof status.state === 'string') {
    return status.state;
  }
  return typeof status === 'string' ? status : '';
}

export function connectedStatusText(sequence = -1) {
  return Number.isSafeInteger(sequence) && sequence >= 0
    ? `Live · sequence ${sequence} · stream connected`
    : 'Connected · waiting for snapshots';
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function element(tagName, text, className) {
  const node = document.createElement(tagName);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function emptyState(container, message) {
  container.replaceChildren(element('p', message, 'empty'));
}

function sourceLabel(source) {
  if (typeof source === 'string') return source;
  if (!source || typeof source !== 'object') return '—';
  return displayValue(source.name ?? source.path ?? source.provider ?? source);
}

function timeLabel(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? displayValue(value) : date.toLocaleString();
}

function knownLevel(value) {
  const normalized = typeof value === 'string' ? value.toLowerCase() : 'info';
  if (normalized === 'warning') return 'warn';
  return ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].includes(normalized)
    ? normalized
    : 'info';
}

function levelBadge(value) {
  const level = knownLevel(value);
  return element('span', level, `level ${level}`);
}

function setConnection(message, state = '') {
  const statusText = document.getElementById('status-text');
  const statusDot = document.getElementById('status-dot');
  statusText.textContent = message;
  statusDot.className = `status-dot${state ? ` ${state}` : ''}`;
}

function renderMetadata(snapshot) {
  const container = document.getElementById('snapshot-meta');
  const values = [
    `sequence ${snapshot.sequence}`,
    statusLabel(snapshot.status) ? `status ${statusLabel(snapshot.status)}` : null,
    snapshot.source ? `source ${sourceLabel(snapshot.source)}` : null,
    snapshot.rotation?.lastProvider
      ? `provider ${displayValue(snapshot.rotation.lastProvider)}`
      : null,
    snapshot.rotation?.nextProvider
      ? `next ${displayValue(snapshot.rotation.nextProvider)}`
      : null,
    snapshot.generatedAt ? `generated ${timeLabel(snapshot.generatedAt)}` : null,
  ];

  container.replaceChildren(
    ...values.filter(Boolean).map((value) => element('span', value, 'meta-pill')),
  );
}

function renderSummary(summary) {
  const container = document.getElementById('summary');
  const text = summaryText(summary);
  if (!text) {
    emptyState(container, 'No summary in this snapshot.');
    return;
  }

  container.replaceChildren(element('p', text, 'summary'));
}

function destroyCharts() {
  for (const chart of activeCharts) {
    try {
      chart.destroy();
    } catch {
      // A failed chart should not prevent the deterministic tables rendering.
    }
  }
  activeCharts = [];
}

function metricTable(metric) {
  const wrapper = element('div', undefined, 'table-wrap');
  const table = document.createElement('table');
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  headRow.append(element('th', 'Time'), element('th', 'Value'));
  head.append(headRow);

  const body = document.createElement('tbody');
  for (const point of list(metric.points)) {
    const row = document.createElement('tr');
    const time = element('td', timeLabel(point?.at));
    const value = element('td', displayValue(point?.value), 'value');
    row.append(time, value);
    body.append(row);
  }

  table.append(head, body);
  wrapper.append(table);
  return wrapper;
}

function renderChart(metric, index, metricSection) {
  if (typeof globalThis.Chart !== 'function') {
    metricSection.append(element(
      'p',
      'Chart.js is unavailable; the metric table is shown below.',
      'chart-note',
    ));
    return;
  }

  const points = list(metric.points);
  const chartWrapper = element('div', undefined, 'chart-wrap');
  const canvas = document.createElement('canvas');
  chartWrapper.append(canvas);
  metricSection.append(chartWrapper);

  try {
    const color = COLORS[index % COLORS.length];
    const chart = new globalThis.Chart(canvas, {
      type: 'line',
      data: {
        labels: points.map((point, pointIndex) => point?.at ?? pointIndex + 1),
        datasets: [{
          label: displayValue(metric.label ?? metric.id ?? 'Metric'),
          data: points.map((point) => (
            Number.isFinite(point?.value) ? point.value : null
          )),
          borderColor: color,
          backgroundColor: `${color}22`,
          borderWidth: 2,
          fill: true,
          pointRadius: 2,
          tension: 0.25,
        }],
      },
      options: {
        animation: false,
        maintainAspectRatio: false,
        responsive: true,
        plugins: {
          legend: { labels: { color: '#e8f0f7' } },
        },
        scales: {
          x: {
            grid: { color: '#293d54' },
            ticks: { color: '#91a4b7', maxTicksLimit: 8 },
          },
          y: {
            grid: { color: '#293d54' },
            ticks: { color: '#91a4b7' },
          },
        },
      },
    });
    activeCharts.push(chart);
  } catch {
    chartWrapper.remove();
    metricSection.append(element(
      'p',
      'This metric could not be charted; the table remains available.',
      'chart-note',
    ));
  }
}

function renderMetrics(metrics) {
  const container = document.getElementById('metrics');
  destroyCharts();

  const values = list(metrics);
  if (values.length === 0) {
    emptyState(container, 'No metrics in this snapshot.');
    return;
  }

  const grid = element('div', undefined, 'metric-grid');
  values.forEach((metric, index) => {
    const section = element('section', undefined, 'metric');
    const heading = element('h3', displayValue(metric?.label ?? metric?.id ?? `Metric ${index + 1}`));
    if (metric?.unit) heading.append(element('small', ` (${displayValue(metric.unit)})`));
    section.append(heading);
    renderChart(metric ?? {}, index, section);
    section.append(metricTable(metric ?? {}));
    grid.append(section);
  });

  container.replaceChildren(grid);
}

function renderFacts(facts) {
  const container = document.getElementById('facts');
  const values = list(facts);
  if (values.length === 0) {
    emptyState(container, 'No tracked variables in this snapshot.');
    return;
  }

  const wrapper = element('div', undefined, 'table-wrap');
  const table = document.createElement('table');
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  headRow.append(
    element('th', 'Key'),
    element('th', 'Value'),
    element('th', 'Updated'),
    element('th', 'Source'),
  );
  head.append(headRow);

  const body = document.createElement('tbody');
  for (const fact of values) {
    const row = document.createElement('tr');
    row.append(
      element('td', displayValue(fact?.key ?? '—')),
      element('td', displayValue(fact?.value), 'value'),
      element('td', timeLabel(fact?.updatedAt)),
      element('td', sourceLabel(fact?.source)),
    );
    body.append(row);
  }

  table.append(head, body);
  wrapper.append(table);
  container.replaceChildren(wrapper);
}

function renderEvents(events) {
  const container = document.getElementById('events');
  const values = list(events);
  if (values.length === 0) {
    emptyState(container, 'No events in this snapshot.');
    return;
  }

  const wrapper = element('div', undefined, 'table-wrap');
  const table = document.createElement('table');
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  headRow.append(
    element('th', 'Time'),
    element('th', 'Level'),
    element('th', 'Message'),
    element('th', 'Source'),
  );
  head.append(headRow);

  const body = document.createElement('tbody');
  for (const event of values) {
    const row = document.createElement('tr');
    const levelCell = document.createElement('td');
    levelCell.append(levelBadge(event?.level));
    row.append(
      element('td', timeLabel(event?.at)),
      levelCell,
      element('td', displayValue(event?.message ?? '')),
      element('td', sourceLabel(event?.source)),
    );
    body.append(row);
  }

  table.append(head, body);
  wrapper.append(table);
  container.replaceChildren(wrapper);
}

function renderDiagnostics(diagnostics) {
  const container = document.getElementById('diagnostics');
  const values = list(diagnostics);
  if (values.length === 0) {
    emptyState(container, 'No diagnostics in this snapshot.');
    return;
  }

  const wrapper = element('div', undefined, 'table-wrap');
  const table = document.createElement('table');
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  headRow.append(
    element('th', 'Time'),
    element('th', 'Level'),
    element('th', 'Code'),
    element('th', 'Message'),
    element('th', 'Source'),
  );
  head.append(headRow);

  const body = document.createElement('tbody');
  for (const diagnostic of values) {
    const row = document.createElement('tr');
    const levelCell = document.createElement('td');
    levelCell.append(levelBadge(diagnostic?.level));
    row.append(
      element('td', timeLabel(diagnostic?.at)),
      levelCell,
      element('td', displayValue(diagnostic?.code ?? '—'), 'value'),
      element('td', displayValue(diagnostic?.message ?? '')),
      element('td', sourceLabel(diagnostic?.source)),
    );
    body.append(row);
  }

  table.append(head, body);
  wrapper.append(table);
  container.replaceChildren(wrapper);
}

export function renderSnapshot(snapshot) {
  if (!shouldApplySnapshot(snapshot, lastSequence, lastSessionId)) return false;
  lastSequence = snapshot.sequence;
  lastSessionId = typeof snapshot.sessionId === 'string' ? snapshot.sessionId : lastSessionId;

  renderMetadata(snapshot);
  renderSummary(snapshot.summary);
  renderMetrics(snapshot.metrics);
  renderFacts(snapshot.facts);
  renderEvents(snapshot.events);
  renderDiagnostics(snapshot.diagnostics);
  setConnection(
    `Live · sequence ${snapshot.sequence} · ${timeLabel(snapshot.generatedAt)}`,
    'connected',
  );
  return true;
}

function consumeSnapshotText(text) {
  try {
    renderSnapshot(JSON.parse(text));
  } catch {
    setConnection('Received an invalid snapshot; waiting for the next one.', 'disconnected');
  }
}

export async function boot() {
  fetch('/api/v1/snapshot', { cache: 'no-store' })
    .then((response) => {
      if (!response.ok) throw new Error(`Snapshot request failed: ${response.status}`);
      return response.json();
    })
    .then((snapshot) => {
      if (snapshot) renderSnapshot(snapshot);
    })
    .catch(() => {
      setConnection('Snapshot API unavailable; waiting for stream.', 'disconnected');
    });

  const events = new EventSource('/api/v1/events');
  events.onopen = () => {
    setConnection(connectedStatusText(lastSequence), 'connected');
  };
  events.onerror = () => {
    setConnection('Disconnected · browser will retry', 'disconnected');
  };
  events.addEventListener('snapshot', (event) => {
    consumeSnapshotText(event.data);
  });
}

if (typeof document !== 'undefined') {
  boot();
}
