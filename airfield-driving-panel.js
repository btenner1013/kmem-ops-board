import { AIRFIELD_DRIVING_LABELS } from './airfield-driving-core.js';

const publication = 'https://static.e-publishing.af.mil/production/1/af_a3/publication/dafi13-213/dafi13-213.pdf';
const rules = [
  {
    condition: 'Reduced visibility*',
    rvrThreshold: 1200,
    faaBenchmark: true,
    detail: 'Also when snow and ice are on paved surfaces',
    action: 'Limit speed to 10 mph. Defer trips when possible and restrict driving to mission-essential operations.',
    paragraph: '4.8.1.11',
    memo: true,
  },
  {
    condition: 'Visibility below 300 ft',
    rvrThreshold: 300,
    visibilityThreshold: 300,
    shortAction: 'No fueling or explosives-laden vehicles without host wing commander approval.',
    action: 'Suspend operations by fueling vehicles and vehicles carrying explosives unless the host wing commander approves.',
    paragraph: '4.15.3',
  },
  {
    condition: 'Visibility below 100 ft',
    rvrThreshold: 100,
    visibilityThreshold: 100,
    shortAction: 'No airfield vehicles except mission-essential emergency or alert vehicles.',
    action: 'Suspend airfield vehicle operations. Emergency or alert vehicles may move when needed for the mission.',
    paragraph: '4.15.4',
  },
  {
    condition: 'Visibility below 50 ft',
    rvrThreshold: 50,
    visibilityThreshold: 50,
    shortAction: 'Walking guide with a flashing or luminous wand for emergency movement of alert vehicles.',
    action: 'During emergency movement of alert vehicles, use a walking guide equipped with a flashing or luminescent wand.',
    paragraph: '4.15.5',
  },
  {
    condition: 'Below 2 SM visibility or below 800 ft ceiling',
    detail: 'No RVR substitute specified.',
    action: 'Stop and hold at instrument hold markings or signs.',
    paragraph: '4.15.6',
    tier: 'T-1',
  },
];

const explanations = {
  hold: 'Reported weather meets the instrument hold criterion in DAFI 13-213, paragraph 4.15.6.',
  verify: '',
  none: 'Based on reported visibility and ceiling. Local restrictions may still apply.',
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

function weatherMetric(label, metric, tone = 'neutral') {
  const row = element('div', 'driving-weather-metric');
  row.append(element('dt', '', label));
  const value = element('dd', '');
  const number = element('strong', 'driving-reading', metric?.display || 'Unavailable');
  number.dataset.tone = tone;
  value.append(number);
  if (metric) {
    const source = sourceNote(metric.source, metric.observedAt);
    if (metric.stale) source.append(document.createTextNode(' · '), element('span', 'driving-stale-label', 'STALE'));
    value.append(source);
  }
  row.append(value);
  return row;
}

function rvrReport(label, report, observation, values) {
  const row = element('div', 'driving-rvr-report');
  row.append(sourceNote(label, report?.observedAt ?? observation?.observedAt, 'driving-rvr-source'));
  if (values.length > 0) {
    const list = element('ul', 'driving-rvr-values');
    for (const value of values) {
      const reading = element('li', 'driving-reading', typeof value === 'string' ? value : value.text);
      reading.dataset.tone = typeof value === 'string' ? 'neutral' : value.tone;
      list.append(reading);
    }
    row.append(list);
  } else {
    const missing = observation?.status === 'fresh' ? 'No usable RVR reported' : observation?.status === 'stale' ? 'Stale report' : 'Current report unavailable';
    row.append(element('span', 'driving-rvr-empty', missing));
  }
  return row;
}

function referenceTable() {
  const table = element('table', 'driving-reference-table');
  table.append(element('caption', '', 'Airfield Driving Reference (IAW DAFI 13-213)'));
  const head = table.createTHead().insertRow();
  for (const title of ['Visibility / condition', 'RVR threshold', 'Required action']) {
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
    if (rule.visibilityThreshold) {
      row.dataset.visibilityThreshold = String(rule.visibilityThreshold);
      const flag = element('span', 'driving-rule-flag');
      flag.hidden = true;
      condition.append(flag);
    }
    if (rule.paragraph === '4.15.6') {
      row.dataset.instrumentHold = '';
      const flag = element('span', 'driving-rule-flag', 'IN EFFECT');
      flag.hidden = true;
      condition.append(flag);
    }
    const citation = element('div', 'driving-citation');
    const source = element('a', '', `¶ ${rule.paragraph}`);
    source.href = `${publication}#page=${rule.memo ? 11 : 58}`;
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
    source.setAttribute('aria-label', `DAFI 13-213 ${rule.memo ? 'guidance memorandum ' : ''}paragraph ${rule.paragraph} (opens PDF in new tab)`);
    citation.append(source);
    if (rule.tier) citation.append(element('span', 'driving-tier', rule.tier));
    action.append(citation);
    const rvr = element('td', 'driving-rvr-threshold', rule.rvrThreshold ? `<${rule.rvrThreshold.toLocaleString('en-US')} ft${rule.faaBenchmark ? '*' : ''}` : 'N/A');
    if (rule.faaBenchmark) {
      row.dataset.faaLowRvr = '';
      const faa = element('a', '', 'FAA AC 120-57C');
      faa.href = 'https://www.faa.gov/documentLibrary/media/Advisory_Circular/AC_120-57C.pdf#page=36';
      faa.target = '_blank';
      faa.rel = 'noopener noreferrer';
      citation.append(faa);
      const report = element('div', 'driving-rule-flag driving-faa-report');
      report.hidden = true;
      report.setAttribute('role', 'status');
      action.append(report);
    }
    row.append(condition, rvr, action);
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
  const triggeredActions = element('ul', 'driving-triggered-actions');
  triggeredActions.setAttribute('role', 'list');
  const rvrAdvisory = element('p', 'driving-rvr-advisory');
  triggeredActions.hidden = true;
  rvrAdvisory.hidden = true;
  advisory.append(headline, triggeredActions, rvrAdvisory, explanation);
  const metrics = element('dl', 'driving-weather-metrics');
  const rvr = element('section', 'driving-rvr');
  rvr.setAttribute('aria-label', 'Runway visual range (RVR)');
  const rvrReports = element('div', 'driving-rvr-reports');
  const rvrNote = element('p', 'driving-rvr-note', 'RVR is runway-specific and shown for reference.');
  rvr.append(element('h3', '', 'Runway visual range'), rvrReports, rvrNote);
  const note = element('p', 'driving-guide-note', 'Verify against current DAFI 13-213 and approved KMEM and unit procedures.');
  const thresholdNote = element('p', 'driving-guide-note', '* Below 1,200 ft RVR highlights Reduced Visibility using the FAA benchmark. Highlighting does not confirm local restrictions. Use RVR to apply driving restrictions only when designated by approved local procedures.');
  const table = referenceTable();
  const holdRow = table.querySelector('[data-instrument-hold]');
  container.replaceChildren(advisory, metrics, rvr, table, thresholdNote, note);
  const faaRow = table.querySelector('[data-faa-low-rvr]');
  return { advisory, headline, explanation, triggeredActions, rvrAdvisory, metrics, rvrReports, holdRow,
    visibilityRows: [...table.querySelectorAll('[data-visibility-threshold]')],
    holdFlag: holdRow.querySelector('.driving-rule-flag'), faaRow, lowRvr: faaRow.querySelector('.driving-faa-report') };
}

export function renderAirfieldDrivingPanel(container, summary) {
  let panel = panels.get(container);
  if (!panel) {
    panel = createPanel(container);
    panels.set(container, panel);
  }

  const state = Object.hasOwn(AIRFIELD_DRIVING_LABELS, summary?.status) ? summary.status : 'verify';
  const stale = Boolean(summary?.visibility?.stale || summary?.ceiling?.stale);
  const visibility = summary?.visibility;
  const ceiling = summary?.ceiling;
  const atTwo = visibility?.bound === 'exact' && visibility.value === 2;
  const atEightHundred = ceiling?.bound === 'exact' && ceiling.value === 800;
  const boundary = state !== 'hold' && (atTwo || atEightHundred);
  const low = summary?.lowRvr;
  const lowRvrOnly = state !== 'hold' && !boundary && Boolean(low);
  const displayState = boundary || lowRvrOnly ? 'visibility-advisory' : state;
  const boundaryLabel = atTwo && atEightHundred ? '2 SM / 800 FT'
    : atTwo ? '2 SM VISIBILITY' : '800 FT CEILING';
  const boundaryStale = (atTwo && visibility.stale) || (atEightHundred && ceiling.stale);
  const activeVisibility = new Set(summary?.visibilityRestrictions ?? []);
  const multiple = state === 'hold' && activeVisibility.size > 0;
  const label = multiple ? 'WEATHER RESTRICTIONS FLAGGED' : boundary ? `${boundaryLabel} ADVISORY${boundaryStale ? ' · STALE DATA' : ''}`
    : lowRvrOnly ? 'REDUCED VISIBILITY ADVISORY' : AIRFIELD_DRIVING_LABELS[state];
  const explanation = boundary ? 'Board advisory. DAFI Instrument Hold requires visibility below 2 SM or ceiling below 800 ft.'
    : lowRvrOnly ? 'Reported RVR is below the FAA benchmark. Local driving restrictions are not confirmed.'
    : multiple ? ''
    : state === 'hold' && summary?.currentInstrumentHold !== true
    ? 'Hold recommendation based on stale weather. Current conditions are not confirmed.'
    : stale && state === 'none' ? 'Weather report is stale. Not a current clearance.' : explanations[state];
  panel.advisory.dataset.freshness = stale ? 'stale' : 'current';
  panel.advisory.hidden = displayState === 'verify';
  const activeHold = state === 'hold';
  const staleHold = activeHold && summary?.currentInstrumentHold !== true;
  const flagText = staleHold ? 'IN EFFECT · STALE DATA' : 'IN EFFECT';
  panel.holdRow.classList.toggle('driving-rule-active', activeHold);
  panel.holdFlag.hidden = !activeHold;
  const staleSuffix = visibility?.stale ? ' · STALE DATA' : '';
  const activeText = rules.filter((rule) => activeVisibility.has(rule.visibilityThreshold))
    .sort((a, b) => a.visibilityThreshold - b.visibilityThreshold)
    .map((rule) => rule.shortAction + staleSuffix);
  if (multiple) activeText.push('Stop at instrument hold markings.'
    + (summary?.currentInstrumentHold === true ? '' : ' · STALE DATA'));
  panel.triggeredActions.hidden = activeText.length === 0;
  const key = activeText.join('\n');
  if (panel.triggeredActions.dataset.actions !== key) {
    panel.triggeredActions.replaceChildren(...activeText.map((action) => element('li', '', action)));
    panel.triggeredActions.dataset.actions = key;
  }
  for (const row of panel.visibilityRows) {
    const active = activeVisibility.has(Number(row.dataset.visibilityThreshold));
    row.classList.toggle('driving-rule-active', active);
    const flag = row.querySelector('.driving-rule-flag');
    flag.hidden = !active;
    if (active) flag.textContent = 'THRESHOLD MET' + staleSuffix;
  }
  const lowRvrLabel = low?.visualRange.includes('–') ? 'RVR advisory (reported range dipped below 1,200 ft)' : 'RVR advisory';
  const rvrText = low ? `${lowRvrLabel} · RWY ${low.runway}: ${low.visualRange} (${low.source}). Does not confirm local restrictions.` : '';
  panel.rvrAdvisory.hidden = !rvrText;
  if (panel.rvrAdvisory.textContent !== rvrText) panel.rvrAdvisory.textContent = rvrText;
  if (panel.holdFlag.textContent !== flagText) panel.holdFlag.textContent = flagText;
  panel.advisory.dataset.state = displayState;
  if (panel.headline.textContent !== label) panel.headline.textContent = label;
  if (panel.explanation.textContent !== explanation) panel.explanation.textContent = explanation;
  panel.explanation.hidden = !explanation;
  panel.metrics.replaceChildren(
    weatherMetric('Reported visibility', summary?.visibility, summary?.readingTones?.visibility),
    weatherMetric('Reported ceiling', summary?.ceiling, summary?.readingTones?.ceiling),
  );

  panel.faaRow.classList.toggle('driving-rule-active', Boolean(low));
  panel.lowRvr.hidden = !low;
  if (low) {
    const label = `REPORTED · RWY ${low.runway} · ${low.visualRange}`;
    if (panel.lowRvr.firstElementChild?.textContent !== label
      || panel.lowRvr.dataset.time !== low.observedAt || panel.lowRvr.dataset.source !== low.source) {
      panel.lowRvr.replaceChildren(element('strong', '', label), sourceNote(low.source, low.observedAt));
      panel.lowRvr.dataset.time = low.observedAt;
      panel.lowRvr.dataset.source = low.source;
    }
  }
  const atis = summary?.rvr?.atis;
  const metar = summary?.rvr?.metar;
  const formatRunway = (tones) => ({ runway, visualRange }) => ({
    text: `Runway ${runway}: ${visualRange}`, tone: tones?.[runway] ?? 'neutral',
  });
  panel.rvrReports.replaceChildren(
    rvrReport('ATIS', atis, summary?.observations?.atis, [...(atis?.spoken ?? []), ...(atis?.runways.map(formatRunway(summary?.readingTones?.rvr?.atis)) ?? [])]),
    rvrReport(metar?.source ?? summary?.observations?.metar?.source ?? 'METAR', metar, summary?.observations?.metar,
      metar?.runways.map(formatRunway(summary?.readingTones?.rvr?.metar)) ?? []),
  );
}
