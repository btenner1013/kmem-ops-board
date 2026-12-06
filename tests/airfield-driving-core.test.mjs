import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluateAirfieldDriving } from '../airfield-driving-core.js'

const now = Date.parse('2026-12-05T12:03:00Z')

function metar(body, type = 'METAR') {
  return {
    metar: `${type} KMEM 051154Z 00000KT ${body}`,
    metarObservedZ: '2026-12-05T11:54:00Z',
    metarFetchStatus: 'OK',
  }
}

function atis(body) {
  return {
    atisText: `MEM ATIS INFO N 1155Z. 00000KT ${body}. ADVS YOU HAVE INFO N.`,
    atisObservedZ: '2026-12-05T11:55:00Z',
    atisFetchStatus: 'OK',
    atisSourceIsCurrent: true,
    atisReportIdentity: 'N:1155Z',
  }
}

test('newer ATIS supersedes a more restrictive SPECI', () => {
  const result = evaluateAirfieldDriving({ ...metar('3SM OVC007 A3000', 'SPECI'), ...atis('VIS 2 SCT005 BKN009 OVC014') }, now)
  assert.equal(result.status, 'none')
  assert.equal(result.visibility.source, 'ATIS')
  assert.equal(result.ceiling.display, '900 FT')
  assert.equal(result.ceiling.source, 'ATIS')
})

test('newer SPECI can trigger a hold, and same-time reports use the more restrictive field', () => {
  const later = { ...metar('4SM OVC007 A3000', 'SPECI'), metar: 'SPECI KMEM 051156Z 00000KT 4SM OVC007 A3000', metarObservedZ: '2026-12-05T11:56:00Z' }
  const a = evaluateAirfieldDriving({ ...later, ...atis('5SM BKN010') }, now)
  assert.equal(a.status, 'hold')
  assert.equal(a.ceiling.source, 'SPECI')
  const t = { ...later, metar: later.metar.replace('1156Z', '1155Z'), metarObservedZ: '2026-12-05T11:55:00Z' }
  const b = evaluateAirfieldDriving({ ...t, ...atis('3SM BKN010') }, now)
  assert.equal(b.status, 'hold')
  assert.equal(b.visibility.source, 'ATIS')
  assert.equal(b.ceiling.source, 'SPECI')
})

test('holds for either definitively low field with the other field unresolved', () => {
  for (const wx of [metar('1 1/2SM VV///'), metar('OVC006'), metar('M2SM BKN008'), atis('VIS LESS THAN 2 STATUTE MILES')]) {
    assert.equal(evaluateAirfieldDriving(wx, now).status, 'hold')
  }
  assert.equal(evaluateAirfieldDriving({ ...metar('1/2SM OVC007'), ...atis('3SM BKN040'), atisReportIdentity: 'M:1155Z' }, now).status, 'hold')
})

test('uses strict threshold boundaries, accepts definite greater-than visibility, and reports known no ceiling', () => {
  const exact = evaluateAirfieldDriving(metar('2SM BKN008'), now)
  assert.equal(exact.label, 'NO WEATHER RESTRICTION FLAGGED')
  assert.equal(exact.visibility.display, '2 SM')
  assert.equal(exact.ceiling.display, '800 FT')
  const bounded = evaluateAirfieldDriving(metar('P2SM FEW003 SCT008'), now)
  assert.equal(bounded.status, 'none')
  assert.equal(bounded.visibility.display, '>2 SM')
  assert.equal(bounded.ceiling.bound, 'unlimited')
  assert.equal(bounded.ceiling.value, null)
})

test('verifies visibility that is unresolved, conflicting, malformed, or reported in other units', () => {
  for (const wx of [
    metar('P1SM OVC010'), metar('M3SM OVC010'), metar('1/0SM BKN012'), metar('BKN012'),
    atis('VIS 1 TO 3 SM BKN010'), atis('VIS 1,200 METERS BKN010'),
    atis('VISIBILITY VARIABLE BETWEEN 1 AND 2 SM BKN010'),
    metar('1SM 6SM OVC012'), atis('VISIBILITY UNKNOWN BKN012'),
  ]) assert.equal(evaluateAirfieldDriving(wx, now).label, '')
})

test('needs explicit current ceiling evidence and counts only BKN, OVC and vertical visibility', () => {
  for (const clouds of ['VV///', 'BKN/// SCT007', 'BKN05 FEW002', 'OVC010 VV///', '']) {
    assert.equal(evaluateAirfieldDriving(metar(`5SM ${clouds}`), now).status, 'verify')
  }
  const lowest = evaluateAirfieldDriving(metar('5SM FEW001 SCT003 BKN010CB OVC007 VV006'), now)
  assert.equal(lowest.ceiling.value, 600)
  assert.equal(lowest.status, 'hold')
  assert.equal(evaluateAirfieldDriving(atis('VIS 3, CEILING 700 FEET OVERCAST'), now).status, 'hold')
})

test('uses complementary fields without trusting merged board values', () => {
  const split = evaluateAirfieldDriving({ ...metar('5SM'), ...atis('BKN010') }, now)
  assert.equal(split.status, 'none')
  assert.equal(split.visibility.source, 'METAR')
  assert.equal(split.ceiling.source, 'ATIS')
  const mergedOnly = evaluateAirfieldDriving({ ...metar('5SM'), ceilingFt: 1500, visibilitySm: 9 }, now)
  assert.equal(mergedOnly.status, 'verify')
  const stale = evaluateAirfieldDriving({ ...metar('5SM OVC012'), ...atis('1/4SM BKN003'), atisFetchStatus: 'USED_LAST_GOOD' }, now)
  assert.equal(stale.status, 'none')
  assert.equal(stale.visibility.stale, false)
  assert.equal(stale.observations.atis.status, 'stale')
})

test('verifies distinctly when only reports are stale, unavailable, or mismatched', () => {
  const low = metar('1/4SM BKN002 R36L/0200FT')
  const goodAtis = atis('5SM OVC012')
  for (const wx of [
    { ...low, metarObservedZ: '2026-12-04T11:54:00Z' },
    { ...low, metarObservedZ: '2026-12-05T11:53:00Z' },
    { ...low, metar: low.metar.replace('KMEM', 'KBNA') },
    { ...low, metar: low.metar.replace('METAR', 'TAF') },
    { ...low, metarObservedZ: '2026-12-05T14:54:00Z' },
    { ...goodAtis, atisText: goodAtis.atisText.replace('YOU HAVE INFO N', 'YOU HAVE INFO M') },
    { ...goodAtis, atisReportedLetter: 'C' },
  ]) assert.equal(evaluateAirfieldDriving(wx, now).status, 'verify')
  const failed = evaluateAirfieldDriving(low, now, { unreachable: true })
  assert.equal(failed.status, 'hold')
  assert.equal(failed.ceiling.stale, true)
  assert.equal(failed.ceiling.display, '200 FT')
  assert.equal(failed.rvr.metar, null)
})

test('ignores tower visibility and conditions only mentioned in remarks or NOTAM text', () => {
  const wx = { ...metar('10SM BKN016 RMK VIS 1/4SM OVC004'), ...atis('TWR VIS 1/4SM. VIS 5 BKN021. NOTAMS 1/4SM VV002') }
  const summary = evaluateAirfieldDriving(wx, now)
  assert.equal(summary.status, 'none')
  assert.equal(summary.visibility.value, 5)
  assert.equal(summary.ceiling.value, 2100)
})

test('does not substitute runway or sector visibility for prevailing visibility', () => {
  for (const body of ['RWY 36L VIS 1SM BKN010', 'VIS 1SM AT RUNWAY 36R BKN010', 'NORTH SECTOR VIS 1/4SM BKN010', 'VIS RWY 36L 1/8SM BKN010']) {
    const summary = evaluateAirfieldDriving({ ...metar('5SM OVC012'), ...atis(body) }, now)
    assert.equal(summary.status, 'none', body)
    assert.equal(summary.visibility.value, 5, body)
    assert.equal(summary.observations.atis.visibility, null, body)
  }
})

test('preserves fresh ATIS RVR text and current METAR runway groups as separate references', () => {
  const wx = {
    ...metar('5SM BKN018 R36L/M0300VP1600FT R09/0800FT RMK R18/0500FT', 'SPECI'),
    ...atis('5SM BKN015. Rwy 36L RVR 1,200 feet. r36c/0900ft'),
  }
  const summary = evaluateAirfieldDriving(wx, now)
  assert.equal(summary.status, 'none')
  assert.deepEqual(summary.rvr, {
    atis: { spoken: ['Rwy 36L RVR 1,200 feet'], observedAt: '2026-12-05T11:55:00Z', runways: [{ runway: '36C', visualRange: '900 FT' }] },
    metar: { source: 'SPECI', runways: [
      { runway: '36L', visualRange: '<300–>1,600 FT' }, { runway: '09', visualRange: '800 FT' },
    ], observedAt: '2026-12-05T11:54:00Z' },
  })
  assert.equal(evaluateAirfieldDriving(metar('5SM BKN018 R36L/0100FT R36L/0300FT'), now).rvr.metar, null)
  assert.equal(evaluateAirfieldDriving(metar('5SM BKN018 R36L/0100FT RVRNO'), now).rvr.metar, null)
  assert.equal(evaluateAirfieldDriving(atis('5SM BKN018 R36L/0100FT RVRNO'), now).rvr.atis, null)
  assert.equal(evaluateAirfieldDriving(atis('5SM BKN018 R36L/0100FT R36L/0300FT'), now).rvr.atis, null)
  assert.equal(evaluateAirfieldDriving(metar('R36L/0300FT'), now).status, 'verify')
})

test('uses the newest stale observation with its source and time; stale RVR stays hidden', () => {
  const wx = { ...metar('1/2SM OVC002 R36L/0300FT'), ...atis('4SM BKN007') }
  const result = evaluateAirfieldDriving(wx, now + 76 * 60_000)
  assert.equal(result.status, 'hold')
  assert.equal(result.visibility.source, 'ATIS')
  assert.equal(result.visibility.observedAt, '2026-12-05T11:55:00Z')
  assert.equal(result.visibility.stale, true)
  assert.equal(result.ceiling.display, '700 FT')
  assert.deepEqual(result.rvr, { atis: null, metar: null })
})

test('fills missing fields, but does not use older clear evidence for an explicitly unknown field', () => {
  const older = { ...metar('6SM BKN007'), metarFetchStatus: 'USED_LAST_GOOD' }
  const mixed = evaluateAirfieldDriving({ ...older, ...atis('4SM') }, now)
  assert.equal(mixed.status, 'hold')
  assert.equal(mixed.visibility.stale, false)
  assert.equal(mixed.ceiling.stale, true)
  const clear = evaluateAirfieldDriving({ ...older, ...atis('6SM BKN065') }, now)
  assert.equal(clear.status, 'none')
  assert.equal(clear.ceiling.stale, false)
  assert.equal(evaluateAirfieldDriving({ ...older, ...atis('6SM VV///') }, now).label, '')
  const staleClear = evaluateAirfieldDriving(metar('6SM BKN065'), now + 76 * 60_000)
  assert.equal(staleClear.status, 'none')
  assert.equal(staleClear.visibility.stale, true)
})

test('identifies whether a definitive threshold breach is fresh', () => {
  assert.equal(evaluateAirfieldDriving(metar('1SM BKN020'), now).currentInstrumentHold, true)
  assert.equal(evaluateAirfieldDriving(atis('7SM OVC007'), now).currentInstrumentHold, true)
  assert.equal(evaluateAirfieldDriving(metar('2SM BKN008'), now).currentInstrumentHold, false)
  assert.equal(evaluateAirfieldDriving(metar('7SM OVC007'), now + 76 * 60_000).currentInstrumentHold, false)
  assert.equal(evaluateAirfieldDriving(metar('7SM OVC015 R36L/0100FT'), now).currentInstrumentHold, false)
})

test('an older fresh 1 SM METAR cannot be masked by a newer stale 10 SM ATIS', () => {
  const weather = {
    metar: 'METAR KMEM 061350Z 00000KT 1SM OVC010',
    metarObservedZ: '2026-12-06T13:50:00Z', metarFetchStatus: 'OK',
    atisText: 'MEM ATIS INFO J 1400Z. 00000KT 10SM OVC010. ADVS YOU HAVE INFO J.',
    atisObservedZ: '2026-12-06T14:00:00Z', atisFetchStatus: 'OK', atisSourceIsCurrent: true,
  }
  const result = evaluateAirfieldDriving(weather, Date.parse('2026-12-06T15:01:00Z'))
  assert.equal(result.observations.atis.status, 'stale')
  assert.equal(result.visibility.source, 'METAR')
  assert.equal(result.status, 'hold')
  assert.equal(result.currentInstrumentHold, true)
})

test('flags only provably below 1,200 ft current runway RVR, independently of driving restrictions', () => {
  for (const [group, flag] of [
    ['R36L/1100FT', true], ['R36L/1200FT', false], ['R36L/M1200FT', true],
    ['R36L/P1000FT', false], ['R36L/M1400FT', false], ['R36L/1000V2000FT', true],
    ['R36L/2000V1000FT', false], ['R36L/1000FT R36L/2000FT', false], ['RVRNO', false],
  ]) {
    const w = metar(`6SM OVC020 ${group}`);
    const r = evaluateAirfieldDriving(w, now);
    assert.equal(Boolean(r.lowRvr), flag, group);
    assert.equal(r.status, 'none', group);
    assert.equal(evaluateAirfieldDriving(w, now + 76 * 60_000).lowRvr, null, group);
  }
  const atisLow = evaluateAirfieldDriving(atis('6SM R36L/1000FT OVC020'), now).lowRvr;
  assert.equal(atisLow.source, 'ATIS');
  assert.equal(atisLow.runway, '36L');
})

test('colors selected weather readings independently and never gives stale values a green indication', () => {
  const r = evaluateAirfieldDriving(metar('2SM OVC015 R18L/0900FT R18R/1200FT R36L/P1000FT'), now)
  assert.deepEqual(r.readingTones, {
    visibility: 'triggered', ceiling: 'clear',
    rvr: { atis: {}, metar: { '18L': 'triggered', '18R': 'clear', '36L': 'neutral' } },
  })
  const s = evaluateAirfieldDriving(metar('7SM OVC008'), now + 76 * 60_000)
  assert.equal(s.readingTones.visibility, 'neutral')
  assert.equal(s.readingTones.ceiling, 'triggered')
  const missing = evaluateAirfieldDriving(metar('7SM VV///'), now)
  assert.equal(missing.readingTones.ceiling, 'neutral')
})

test('directly reported prevailing visibility triggers cumulative feet thresholds, not runway RVR', () => {
  for (const [ft, thresholds] of [
    [300, []], [250, [300]], [100, [300]], [75, [300, 100]],
    [50, [300, 100]], [40, [300, 100, 50]],
  ]) {
    const result = evaluateAirfieldDriving(atis(`VIS ${ft} FT BKN020`), now)
    assert.equal(result.visibility.display, `${ft} FT`)
    assert.equal(result.status, 'hold')
    assert.deepEqual(result.visibilityRestrictions, thresholds)
  }
  assert.deepEqual(evaluateAirfieldDriving(atis('VIS LESS THAN 300 FT BKN020'), now).visibilityRestrictions, [300])
  for (const code of ['M1/4SM', '1/16SM', '0SM']) {
    const result = evaluateAirfieldDriving(metar(`${code} BKN020 R36L/M0300FT`), now)
    assert.equal(result.status, 'hold')
    assert.deepEqual(result.visibilityRestrictions, [])
  }
  assert.deepEqual(evaluateAirfieldDriving(metar('7SM BKN020 R36L/M0300FT'), now).visibilityRestrictions, [])
  assert.deepEqual(evaluateAirfieldDriving(atis('RWY 36L VIS 40 FT BKN020'), now).visibilityRestrictions, [])
  assert.deepEqual(evaluateAirfieldDriving(atis('VIS 40 FT ON RUNWAY 36L BKN020'), now).visibilityRestrictions, [])
  assert.deepEqual(evaluateAirfieldDriving(atis('VIS 40 FT VIS 60 FT BKN020'), now).visibilityRestrictions, [])
})
