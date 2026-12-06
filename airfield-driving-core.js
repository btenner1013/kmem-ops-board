const minutes = 60_000
const limits = { visibility: 2, ceiling: 800 }

export const AIRFIELD_DRIVING_LABELS = {
  hold: 'STOP AT INSTRUMENT HOLD MARKINGS',
  verify: '',
  none: 'NO WEATHER RESTRICTION FLAGGED',
}

const utcStamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z$/
const atisHeader = /^(?:K?MEM\s+)?(?:(?:ARR(?:IVAL)?|DEP(?:ARTURE)?)\s+)?(?:D-)?ATIS\s+INFO(?:RMATION)?\s+([A-Z])[\s.,:/-]+(\d{4})Z\b/i
const metarHeader = /^(?:(METAR|SPECI)\s+(?:COR\s+)?)?KMEM\s+(\d{6})Z\b/i
const atisSignoff = /\b(?:ADVS|ADVISE)(?:\s+(?:ON\s+)?INITIAL\s+CONTACT)?\s+(?:THAT\s+)?YOU\s+HAVE\s+INFO(?:RMATION)?\s+([A-Z])\b/gi
const reportEnd = /\b(?:RMK|REMARKS|NOTICE TO AIRMEN|NOTICE:\s*INFO FROM FAA SWIM|NOTAMS?|LOADING FREQUENCIES|FREQUENCIES|TEXT FOR ATIS|SEND KMEM|TEMPO|BECMG|PROB\d{2}|FM\d{4,6})\b|\b(?:ADVS|ADVISE)(?:\s+(?:ON\s+)?INITIAL\s+CONTACT)?\s+(?:THAT\s+)?YOU\s+HAVE\s+INFO/iu

const rvrGroup = /(?<![\w/])R(0[1-9]|[12]\d|3[0-6])([LCR]?)\/([MP]?)(\d{4})(?:V([MP]?)(\d{4}))?FT(?:\/[UDN])?(?![\w/])/gi
const spokenRvr = /\b(?:(?:RUNWAY|RWY)\s+\d{1,2}[LCR]?\s+(?:RVR|RUNWAY VISUAL RANGE)|(?:RVR|RUNWAY VISUAL RANGE)(?:\s+(?:RUNWAY|RWY)\s+\d{1,2}[LCR]?)?)\b[^.;\r\n]*/gi
const boundToken = String.raw`(?:[MP<>]|LESS\s+THAN|(?:GREATER|MORE)\s+THAN)`
const visibilityValue = String.raw`(?:(?:\d+\s+)?\d+\/\d+|\d+(?:\.\d+)?)`
const visibilityUnit = String.raw`(?:SM|(?:STATUTE\s+)?MILES?)`
const labelledVisibility = new RegExp(String.raw`\bVIS(?:IBILITY)?\s+(?:IS\s+)?(${boundToken})?\s*(${visibilityValue})(?:\s*(${visibilityUnit}))?(?![\w/]|\.\d)`, 'gi')
const labelledFeetVisibility = new RegExp(String.raw`\bVIS(?:IBILITY)?\s+(?:IS\s+)?(${boundToken})?\s*((?:\d{1,2}(?:,\d{3})+|\d{1,5}))\s*(?:FT|FEET)\b`, 'gi')
const codedVisibility = new RegExp(String.raw`(?<![\w./])([MP]?)\s*(${visibilityValue})\s*SM(?![\w/])`, 'gi')
const visibilityLocation = String.raw`(?:TWR|TOWER|(?:RUNWAY|RWY)(?:\s+\d{1,2}[LCR]?)?|(?:[A-Z-]+\s+)?SECTOR(?:\s+(?:N|S|E|W|NE|NW|SE|SW|NORTH|SOUTH|EAST|WEST))?)`
const locatedBefore = new RegExp(String.raw`\b${visibilityLocation}(?:\s+VIS(?:IBILITY)?(?:\s+IS)?)?[\s,:-]*$`, 'i')
const locatedAfter = new RegExp(String.raw`^\s*(?:(?:AT|FOR|ON|IN)\s+(?:THE\s+)?${visibilityLocation}|TO\s+THE\s+(?:NORTH|SOUTH|EAST|WEST)(?:EAST|WEST)?|(?:TWR|TOWER|SECTOR)\s+VIS(?:IBILITY)?)\b`, 'i')

function weatherBody(report) {
  return report.split(reportEnd, 1)[0]
}

function parseTime(iso) {
  if (typeof iso !== 'string' || !utcStamp.test(iso)) return null
  const time = Date.parse(iso)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 16) === iso.slice(0, 16) ? time : null
}

function atisIdentityMatches(data, text, header, observedAt) {
  const letter = header[1].toUpperCase()
  const reportTime = header[2]
  const identity = String(data.atisReportIdentity ?? '').trim().toUpperCase()
  const reported = String(data.atisReportedLetter ?? '').trim().toUpperCase()
  const signoffs = [...text.matchAll(atisSignoff)]
  return reportTime === observedAt.slice(11, 16).replace(':', '')
    && (!identity || identity === `${letter}:${reportTime}Z`)
    && (!reported || reported === letter)
    && signoffs.every((match) => match[1].toUpperCase() === letter)
    && Boolean(identity || signoffs.length)
}

function currentReport(data, isAtis, now, unreachable) {
  const raw = isAtis ? data.atisText : data.metar
  const report = typeof raw === 'string' ? raw.trim() : ''
  const source = isAtis ? 'ATIS' : /^SPECI\s/i.test(report) ? 'SPECI' : 'METAR'
  const observedAt = isAtis ? data.atisObservedZ : data.metarObservedZ
  const fetchStatus = String((isAtis ? data.atisFetchStatus : data.metarFetchStatus) ?? '').trim().toUpperCase()
  const time = parseTime(observedAt)
  const response = { source, observedAt: time === null ? null : observedAt, status: 'unavailable', body: '' }
  if (!Number.isFinite(now) || !report || /^(?:METAR|SPECI|ATIS)?\s*(?:NIL|UNAVAILABLE)$/i.test(report)) return response
  if (!['OK', 'STALE', 'USED_LAST_GOOD'].includes(fetchStatus)) return response
  if (time === null || now < time - 5 * minutes) return { ...response, status: 'invalid' }
  const stale = unreachable || fetchStatus !== 'OK' || (isAtis && data.atisSourceIsCurrent !== true)
    || now - time >= (isAtis ? 60 : 75) * minutes

  const header = report.match(isAtis ? atisHeader : metarHeader)
  const matches = header && (isAtis ? atisIdentityMatches(data, report, header, observedAt)
    : header[2] === observedAt.slice(8, 10) + observedAt.slice(11, 16).replace(':', ''))
  const body = header ? weatherBody(report.slice(header[0].length)) : ''
  if (!matches || !body.trim() || /^\s*NIL\b/i.test(body)) return { ...response, status: 'invalid' }
  return { ...response, status: stale ? 'stale' : 'fresh', body }
}

function visibilityNumber(token) {
  const fraction = token.match(/^(?:(\d+)\s+)?(\d+)\/(\d+)$/)
  if (!fraction) return Number(token)
  const [, whole, top, bottom] = fraction
  return Number(bottom) > 0 ? Number(whole ?? 0) + Number(top) / Number(bottom) : NaN
}

function isLocatedVisibility(text, match) {
  return locatedBefore.test(text.slice(0, match.index)) || locatedAfter.test(text.slice(match.index + match[0].length))
}

function readVisibility(body, isAtis) {
  const text = body.toUpperCase()
  const prevailing = (pattern) => [...text.matchAll(pattern)].filter((match) => !isAtis || !isLocatedVisibility(text, match))
  const feet = isAtis ? prevailing(labelledFeetVisibility) : []
  const feetByIndex = new Set(feet.map((m) => m.index))
  const labelled = isAtis ? prevailing(labelledVisibility).filter((m) => !feetByIndex.has(m.index)) : []
  const matches = labelled.length ? labelled : prevailing(codedVisibility)
  const explicitUnknown = prevailing(/\bVISNO\b|\bVIS(?:IBILITY)?\s+(?:IS\s+)?(?:UNKNOWN|UNAVAILABLE|MISSING|NIL|\/+)/g).length > 0
  if (isAtis && /\bVIS(?:IBILITY)?\s+(?:IS\s+)?(?:VARIABLE|VARYING|BETWEEN)\b/.test(text)) return { metric: null, unresolved: true }
  const measurements = new Map()
  let unresolved = explicitUnknown
  for (const match of feet) {
    if (/^\s*(?:TO|VARIABLE|VARYING)\b/.test(text.slice(match.index + match[0].length))) {
      unresolved = true
      continue
    }
    const ft = Number(match[2].replace(/,/g, ''))
    const prefix = (match[1] ?? '').replace(/\s+/g, ' ')
    const bound = /^(?:M|<|LESS THAN)$/.test(prefix) ? 'less-than' : prefix ? 'more-than' : 'exact'
    const symbol = bound === 'less-than' ? '<' : bound === 'more-than' ? '>' : ''
    const value = ft / 5280
    measurements.set(`${bound}:${value}`, { value, bound, display: `${symbol}${ft.toLocaleString('en-US')} FT`, unit: 'FT' })
  }
  for (const match of matches) {
    const suffix = text.slice(match.index + match[0].length)
    const value = visibilityNumber(match[2])
    const badImplicitUnits = labelled.length && !match[3] && !/^(?:\d{1,2}\s+)?(?:\d{1,2}\/\d{1,2}|\d{1,2}(?:\.\d+)?)$/.test(match[2])
    if (!Number.isFinite(value) || badImplicitUnits || /^(?:,\d|\s*(?:FT|FEET|KILOMET(?:ER|RE)S?|MET(?:ER|RE)S?|KM|TO|VARIABLE|VARYING)\b)/.test(suffix)) {
      unresolved = true
      continue
    }
    const prefix = (match[1] ?? '').replace(/\s+/g, ' ')
    const bound = /^(?:M|<|LESS THAN)$/.test(prefix) ? 'less-than' : prefix ? 'more-than' : 'exact'
    const symbol = bound === 'less-than' ? '<' : bound === 'more-than' ? '>' : ''
    measurements.set(`${bound}:${value}`, { value, bound, display: `${symbol}${match[2].replace(/\s+/g, ' ')} SM`, unit: 'SM' })
  }
  if (measurements.size !== 1) return { metric: null, unresolved: unresolved || measurements.size > 1 }
  return { metric: measurements.values().next().value, unresolved }
}

function readCeiling(body, isAtis) {
  const text = body.toUpperCase()
  const levels = [...text.matchAll(/(?<![\w/])(BKN|OVC|VV)\s?(\d{3})(?:CB|TCU)?(?![\w/])/g)].map((match) => Number(match[2]) * 100)
  if (isAtis) {
    for (const match of text.matchAll(/\bCEILING\s+(?:IS\s+)?(\d{1,5})\s*(?:FT|FEET)\b/g)) levels.push(Number(match[1]))
  }
  const malformedLayer = /(?<![\w/])(?:BKN|OVC|VV)\s?(?!\d{3}(?:CB|TCU)?(?![\w/]))[\d/]+/.test(text)
  const unknown = malformedLayer || /\bCEIL(?:ING)?\s+(?:IS\s+)?(?:UNKNOWN|UNAVAILABLE|MISSING|NIL)\b|(?<![\w/])\/{6}(?=\s|[.;,=]|$)/.test(text)
  const noCeiling = /\b(?:SKC|CLR|NSC|NCD|(?:FEW|SCT)\s?\d{3}(?:CB|TCU)?)\b|\b(?:SKY CLEAR|CEILING (?:IS )?UNLIMITED|NO CEILING)\b/.test(text)
  if (levels.length) {
    const value = Math.min(...levels)
    return { metric: { value, bound: 'exact', display: `${value.toLocaleString('en-US')} FT`, unit: 'FT' }, unresolved: unknown }
  }
  if (!unknown && noCeiling) return { metric: { value: null, bound: 'unlimited', display: 'NO CEILING REPORTED', unit: 'FT' }, unresolved: false }
  return { metric: null, unresolved: unknown }
}

function observation(report, isAtis) {
  const visibility = readVisibility(report.body, isAtis)
  const ceiling = readCeiling(report.body, isAtis)
  function metric(reading) {
    return reading.metric ? { ...reading.metric, source: report.source, observedAt: report.observedAt, stale: report.status === 'stale' } : null
  }
  return {
    source: report.source, status: report.status, observedAt: report.observedAt,
    visibility: metric(visibility), ceiling: metric(ceiling),
    unresolved: { visibility: visibility.unresolved, ceiling: ceiling.unresolved },
  }
}

function relation(metric, threshold) {
  if (metric.bound === 'unlimited') return 'normal'
  if (metric.bound === 'less-than') return metric.value <= threshold ? 'below' : 'unresolved'
  if (metric.bound === 'more-than') return metric.value >= threshold ? 'normal' : 'unresolved'
  return metric.value < threshold ? 'below' : 'normal'
}

function controllingMetric(observations, key) {
  const rank = { below: 0, unresolved: 1, normal: 2 }
  const boundRank = { 'less-than': 0, exact: 1, 'more-than': 2, unlimited: 3 }
  const candidates = observations.filter((r) => ['fresh', 'stale'].includes(r.status)
    && (r[key] || r.unresolved[key])).sort((a,b) => Date.parse(b.observedAt) - Date.parse(a.observedAt))
  // A retained report cannot mask a fresh field, including an explicitly unresolved one.
  const freshness = candidates.some((r) => r.status === 'fresh') ? 'fresh' : 'stale'
  const eligible = candidates.filter((r) => r.status === freshness)
  const newest = Date.parse(eligible[0]?.observedAt)
  // Resolve same-time reports conservatively.
  const selected = eligible.filter((r) => Date.parse(r.observedAt) === newest)
  const readings = selected.flatMap((reading) => reading[key] ? [reading[key]] : [])
  const states = readings.map((reading) => relation(reading, limits[key]))
  const summary = readings.sort((a, b) => rank[relation(a, limits[key])] - rank[relation(b, limits[key])]
    || (a.value ?? Infinity) - (b.value ?? Infinity) || boundRank[a.bound] - boundRank[b.bound]
    || b.observedAt.localeCompare(a.observedAt))[0] ?? null
  return {
    metric: summary,
    below: states.includes('below'),
    freshBelow: readings.some((r) => !r.stale && relation(r, limits[key]) === 'below'),
    unresolved: selected.some((r) => r.unresolved[key]),
    normal: states.includes('normal') && !states.includes('unresolved')
      && selected.every((reading) => !reading.unresolved[key])
      && observations.every((reading) => reading.status !== 'invalid'),
  }
}

function readAtisRvr(report) {
  if (report.status !== 'fresh' || /\bRVRNO\b/i.test(report.body)) return null
  const spoken = [...new Set(Array.from(report.body.matchAll(spokenRvr), (match) => match[0].replace(rvrGroup, '').trim()))]
  const runways = readRunwayRvrGroups(report.body)
  return spoken.length || runways.length ? { spoken, runways, observedAt: report.observedAt } : null
}

function readRunwayRvrGroups(body, { includeBounds = false } = {}) {
  const runways = new Map()
  const conflicting = new Set()
  const part = (bound, value) => `${bound === 'M' ? '<' : bound === 'P' ? '>' : ''}${Number(value).toLocaleString('en-US')}`
  for (const [, number, side, lowBound, low, highBound, high] of body.toUpperCase().matchAll(rvrGroup)) {
    const runway = number + side
    const range = `${part(lowBound, low)}${high === undefined ? '' : `–${part(highBound, high)}`} FT`
    if ((high !== undefined && Number(high) < Number(low)) || (runways.has(runway) && runways.get(runway).visualRange !== range)) {
      conflicting.add(runway)
    }
    runways.set(runway, { runway, visualRange: range, lowFt: Number(low), lowBound })
  }
  return [...runways.values()].filter((x) => !conflicting.has(x.runway))
    .map(({ runway, visualRange, lowFt, lowBound }) => includeBounds
      ? { runway, visualRange, lowFt, lowBound } : { runway, visualRange })
}

function currentRvrReadings(report) {
  return report.status !== 'fresh' || /\bRVRNO\b/i.test(report.body)
    ? [] : readRunwayRvrGroups(report.body, { includeBounds: true }).map((r) => ({
      ...r, source: report.source, observedAt: report.observedAt,
    }))
}

function rvrTone(r) {
  if (r.lowBound === 'M') return r.lowFt <= 1200 ? 'triggered' : 'neutral'
  if (!r.lowBound && r.lowFt < 1200) return 'triggered'
  return r.lowFt >= 1200 ? 'clear' : 'neutral'
}

function metricTone(result, key) {
  const metric = result.metric
  if (!metric) return 'neutral'
  if (result.below || (metric.bound === 'exact' && metric.value === limits[key])) return 'triggered'
  return result.normal && !metric.stale ? 'clear' : 'neutral'
}

export function evaluateAirfieldDriving(weather = {}, now, { unreachable = false } = {}) {
  const atis = currentReport(weather ?? {}, true, now, unreachable)
  const metar = currentReport(weather ?? {}, false, now, unreachable)
  const observations = { atis: observation(atis, true), metar: observation(metar, false) }
  const visibility = controllingMetric(Object.values(observations), 'visibility')
  const ceiling = controllingMetric(Object.values(observations), 'ceiling')
  const atisRvr = currentRvrReadings(atis)
  const metarRvr = currentRvrReadings(metar)
  const lowRvr = [...atisRvr, ...metarRvr].filter((reading) => rvrTone(reading) === 'triggered')
    .sort((a, b) => a.lowFt - b.lowFt || Date.parse(b.observedAt) - Date.parse(a.observedAt))[0] ?? null
  const tonesFor = (readings) => Object.fromEntries(readings.map((r) => [r.runway, rvrTone(r)]))
  const status = visibility.below || ceiling.below ? 'hold' : visibility.normal && ceiling.normal ? 'none' : 'verify'
  return {
    status, label: AIRFIELD_DRIVING_LABELS[status],
    visibilityRestrictions: visibility.metric?.unit !== 'FT' || visibility.unresolved ? []
      : [300, 100, 50].filter((feet) => relation(visibility.metric, feet / 5280) === 'below'),
    currentInstrumentHold: visibility.freshBelow || ceiling.freshBelow,
    visibility: visibility.metric, ceiling: ceiling.metric,
    lowRvr,
    readingTones: {
      visibility: metricTone(visibility, 'visibility'),
      ceiling: metricTone(ceiling, 'ceiling'),
      rvr: { atis: tonesFor(atisRvr), metar: tonesFor(metarRvr) },
    },
    observations, rvr: {
      atis: readAtisRvr(atis),
      metar: metarRvr.length ? {
        source: metar.source, observedAt: metar.observedAt,
        runways: metarRvr.map(({ runway, visualRange }) => ({ runway, visualRange })),
      } : null,
    },
  }
}
