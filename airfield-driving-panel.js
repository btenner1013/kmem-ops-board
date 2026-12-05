import { AIRFIELD_DRIVING_LABELS } from './airfield-driving-core.js';

const publication = 'https://static.e-publishing.af.mil/production/1/af_a3/publication/dafi13-213/dafi13-213.pdf';
const rules = [
  {
    condition: 'Reduced visibility',
    detail: 'Also when snow and ice are on paved surfaces',
    action: 'Limit speed to 10 mph. Defer trips when possible and restrict driving to mission-essential operations.',
    paragraph: '4.8.1.11',
    memo: true,
  },
  {
    condition: 'Visibility below 300 ft',
    action: 'Suspend operations by fueling vehicles and vehicles carrying explosives unless the host wing commander approves.',
    paragraph: '4.15.3',
  },
  {
    condition: 'Visibility below 100 ft',
    action: 'Suspend airfield vehicle operations. Emergency or alert vehicles may move when needed for the mission.',
    paragraph: '4.15.4',
  },
  {
    condition: 'Visibility below 50 ft',
    action: 'During emergency movement of alert vehicles, use a walking guide equipped with a flashing or luminescent wand.',
    paragraph: '4.15.5',
  },
  {
    condition: 'Moving aircraft at night',
    action: 'Turn off headlights aimed at the moving aircraft immediately and keep them off until it is out of range. Use parking lights or emergency flashers, then restore headlights before moving the vehicle.',
    paragraph: '4.15.1',
    memo: true,
  },
  {
    condition: 'Below 2 SM visibility or 800 ft ceiling',
    action: 'Stop and hold at instrument hold markings or signs.',
    paragraph: '4.15.6',
    tier: 'T-1',
  },
];

const explanations = {
  hold: 'Reported weather meets the instrument hold criterion in DAFI 13-213, paragraph 4.15.6.',
  verify: 'Confirm the current reported visibility and ceiling locally.',
  none: '',
};

const panels = new WeakMap();

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function observationTime(value) {
  const date = value ? new Date(value) : null;
  if (!date || !Number.isFinite(date.getTime())) return null;
  const timestamp = date.toISOString();
  const time = element('time', '', `${timestamp.slice(0, 10)} ${timestamp.slice(11, 16)}Z`);
  time.dateTime = timestamp;
  return time;
}

function sourceNote(label, time, className = 'driving-source-note') {
  const meta = element('span', className);
  meta.append(document.createTextNode(label || 'Observation'));
  const datetime = observationTime(time);
  if (datetime) meta.append(document.createTextNode(' · '), datetime);
  return meta;
}

function weatherMetric(label, metric) {
  const row = element('div', 'driving-weather-metric');
  row.append(element('dt', '', label));
  const value = element('dd', '');
  value.append(element('strong', '', metric?.display || 'Unavailable'));
  if (metric) value.append(sourceNote(metric.source, metric.observedAt));
  row.append(value);
  return row;
}

function rvrReport(label, report, observation, values) {
  const row = element('div', 'driving-rvr-report');
  row.append(sourceNote(label, report?.observedAt ?? observation?.observedAt, 'driving-rvr-source'));
  if (values.length > 0) {
    const list = element('ul', 'driving-rvr-values');
    for (const value of values) list.append(element('li', '', value));
    row.append(list);
  } else {
    const missing = observation?.status === 'fresh' ? 'No usable RVR reported' : observation?.status === 'stale' ? 'Stale report' : 'Current report unavailable';
    row.append(element('span', 'driving-rvr-empty', missing));
  }
  return row;
}

function referenceTable() {
  const table = element('table', 'driving-reference-table');
  table.append(element('caption', '', 'Airfield driving reference'));
  const head = table.createTHead().insertRow();
  for (const title of ['Condition', 'Required action']) {
    const header = element('th', '', title);
    header.scope = 'col';
    head.append(header);
  }

  const body = table.createTBody();
  for (const rule of rules) {
    const row = body.insertRow();
    const condition = element('th', '', rule.condition);
    condition.scope = 'row';
    if (rule.detail) condition.append(element('span', 'driving-condition-note', rule.detail));
    const action = element('td', '', rule.action);
    const citation = element('div', 'driving-citation');
    const source = element('a', '', `¶ ${rule.paragraph}`);
    source.href = `${publication}#page=${rule.memo ? 1 : 58}`;
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
    source.setAttribute('aria-label', `DAFI 13-213 ${rule.memo ? 'guidance memorandum ' : ''}paragraph ${rule.paragraph} (opens PDF in new tab)`);
    citation.append(source, element('span', 'driving-source-note', rule.memo ? '30 Sep 2026 memo' : 'Printed p. 26'));
    if (rule.tier) citation.append(element('span', 'driving-tier', rule.tier));
    action.append(citation);
    row.append(condition, action);
  }
  return table;
}

function createPanel(container) {
  container.classList.add('driving-panel-body');
  const advisory = element('div', 'driving-advisory');
  advisory.setAttribute('role', 'status');
  advisory.setAttribute('aria-atomic', 'true');
  const headline = element('p', 'driving-headline');
  const explanation = element('p', 'driving-explanation');
  advisory.append(element('p', 'driving-advisory-scope', 'Instrument hold check'), headline, explanation);
  const metrics = element('dl', 'driving-weather-metrics');
  const rvr = element('section', 'driving-rvr');
  rvr.setAttribute('aria-label', 'Runway visual range (RVR)');
  const rvrReports = element('div', 'driving-rvr-reports');
  const rvrNote = element('p', 'driving-rvr-note', 'RVR is runway-specific and shown for reference.');
  rvr.append(element('h3', '', 'Runway visual range'), rvrReports, rvrNote);
  const note = element('p', 'driving-guide-note', 'Quick-reference aid. Verify against current DAFI 13-213 and approved KMEM and unit procedures.');
  container.replaceChildren(advisory, metrics, rvr, referenceTable(), note);
  return { advisory, headline, explanation, metrics, rvrReports };
}

export function renderAirfieldDrivingPanel(container, summary) {
  let panel = panels.get(container);
  if (!panel) {
    panel = createPanel(container);
    panels.set(container, panel);
  }

  const state = Object.hasOwn(AIRFIELD_DRIVING_LABELS, summary?.status) ? summary.status : 'verify';
  const explanation = explanations[state];
  if (panel.advisory.dataset.state !== state) {
    panel.advisory.dataset.state = state;
    panel.headline.textContent = AIRFIELD_DRIVING_LABELS[state];
  }
  if (panel.explanation.textContent !== explanation) panel.explanation.textContent = explanation;
  panel.explanation.hidden = !explanation;
  panel.metrics.replaceChildren(
    weatherMetric('Reported visibility', summary?.visibility),
    weatherMetric('Reported ceiling', summary?.ceiling),
  );

  const atis = summary?.rvr?.atis;
  const metar = summary?.rvr?.metar;
  const formatRunway = ({ runway, visualRange }) => `Runway ${runway}: ${visualRange}`;
  panel.rvrReports.replaceChildren(
    rvrReport('ATIS', atis, summary?.observations?.atis, [...(atis?.spoken ?? []), ...(atis?.runways.map(formatRunway) ?? [])]),
    rvrReport(metar?.source ?? summary?.observations?.metar?.source ?? 'METAR', metar, summary?.observations?.metar,
      metar?.runways.map(formatRunway) ?? []),
  );
}
