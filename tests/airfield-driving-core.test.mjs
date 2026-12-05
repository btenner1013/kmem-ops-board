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

test('chooses prevailing visibility and lowest ceiling independently across ATIS and SPECI', () => {
  const summary = evaluateAirfieldDriving({ ...metar('3SM OVC007 A3000', 'SPECI'), ...atis('VIS 2 SCT005 BKN009 OVC014') }, now)
  assert.equal(summary.label, 'STOP AT INSTRUMENT HOLD MARKINGS')
  assert.equal(summary.visibility.value, 2)
  assert.equal(summary.visibility.source, 'ATIS')
  assert.equal(summary.ceiling.value, 700)
  assert.equal(summary.ceiling.source, 'SPECI')
  assert.deepEqual(summary.rvr, { atis: null, metar: null })
})

test('retains the most restrictive ceiling even when another fresh report is within 500 feet', () => {
  const summary = evaluateAirfieldDriving({ ...metar('4SM OVC007 A3000'), ...atis('5SM BKN010') }, now)
  assert.equal(summary.status, 'hold')
  assert.equal(summary.ceiling.display, '700 FT')
  assert.equal(summary.ceiling.source, 'METAR')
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
    atis('VIS 1 TO 3 SM BKN010'), atis('VIS 1,200 FEET BKN010'),
    atis('VISIBILITY VARIABLE BETWEEN 1 AND 2 SM BKN010'),
    metar('1SM 6SM OVC012'), atis('VISIBILITY UNKNOWN BKN012'),
  ]) assert.equal(evaluateAirfieldDriving(wx, now).label, 'VERIFY LOCALLY')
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

test('uses complementary fresh fields without using stale or merged board display observations', () => {
  const split = evaluateAirfieldDriving({ ...metar('5SM'), ...atis('BKN010') }, now)
  assert.equal(split.status, 'none')
  assert.equal(split.visibility.source, 'METAR')
  assert.equal(split.ceiling.source, 'ATIS')
  const mergedOnly = evaluateAirfieldDriving({ ...metar('5SM'), ceilingFt: 1500, visibilitySm: 9 }, now)
  assert.equal(mergedOnly.status, 'verify')
  const stale = evaluateAirfieldDriving({ ...metar('5SM OVC012'), ...atis('1/4SM BKN003'), atisFetchStatus: 'USED_LAST_GOOD' }, now)
  assert.equal(stale.status, 'none')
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
    { ...goodAtis, atisSourceIsCurrent: false },
    { ...goodAtis, atisReportedLetter: 'C' },
    { ...goodAtis, atisObservedZ: '2026-12-05T10:55:00Z' },
  ]) assert.equal(evaluateAirfieldDriving(wx, now).status, 'verify')
  const failed = evaluateAirfieldDriving(low, now, { unreachable: true })
  assert.equal(failed.status, 'verify')
  assert.equal(failed.ceiling, null)
  assert.equal(failed.rvr.metar, null)
})

test('ignores tower visibility and conditions only mentioned in remarks or NOTAM text', () => {
  const wx = { ...metar('10SM BKN016 RMK VIS 1/4SM OVC004'), ...atis('TWR VIS 1/4SM. VIS 5 BKN021. NOTAMS 1/4SM VV002') }
  const summary = evaluateAirfieldDriving(wx, now)
  assert.equal(summary.status, 'none')
  assert.equal(summary.visibility.value, 5)
  assert.equal(summary.ceiling.value, 1600)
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
