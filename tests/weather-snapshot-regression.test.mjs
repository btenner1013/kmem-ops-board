import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { selectWeatherSnapshot } from "../weather-snapshot.js";
import quebec from "./fixtures/weather-quebec-20261224.json" with { type: "json" };

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
function functionsBetween(start, end) {
  const from = html.indexOf(`function ${start}(`);
  const to = html.indexOf(`function ${end}(`, from);
  assert.ok(from >= 0 && to > from);
  return html.slice(from, to);
}
const board = vm.createContext({});
vm.runInContext(
  functionsBetween("parseVisibilitySM", "setCategoryDisplay") +
  functionsBetween("hasTrendReference","setObservationTrends") +
  functionsBetween("parseUpdatedZ", "isWeatherStale"),
  board,
);

function footer(data, time) {
  const el = { classList: { add() {} } };
  const context = vm.createContext({
    document: { getElementById: () => el }, window: { innerWidth: 1920 },
    getBoardNowMs: () => Date.parse(time), getBoardNow: () => new Date(time),
  });
  vm.runInContext(
    functionsBetween("elapsedMetarMinutes", "startBoardClock") +
    functionsBetween("parseAviationTime", "observationAgeSource") +
    functionsBetween("atisIdentityInReport", "atisDisplayState") +
    functionsBetween("parseUpdatedZ", "isWeatherStale") +
    functionsBetween("isBadText", "parseCaoDate"),
    context,
  );
  context.updateSourceHealth(data, data.allFeedsUpdatedZ);
  return el.innerHTML;
}

test("24 Dec Quebec ages METAR and ATIS independently of the original two-minute feed age", () => {
  const before = footer(quebec, "2026-12-24T16:56:00Z");
  assert.match(before, />METAR OK</);
  assert.match(before, />ATIS OK</);
  const later = footer(quebec, "2026-12-24T18:24:00Z");
  assert.match(later, />METAR STALE 90M</);
  assert.match(later, />ATIS STALE 90M</);
  assert.match(later, />TAF OK</);
  for (const [patch, label] of [
    [{ metarFetchStatus: "WARN_SOURCE" }, "METAR WARN 2M"],
    [{ metarFetchStatus: "STALE_LAST_GOOD" }, "METAR STALE 2M"],
    [{ metarFetchStatus: "FAILED_NO_LAST_GOOD" }, "METAR BAD"],
    [{ metarObservedZ: "invalid" }, "METAR WARN"],
    [{ metarObservedZ: "2026-12-24T17:00:00Z" }, "METAR WARN"],
  ]) {
    const result = footer({ ...quebec, ...patch }, "2026-12-24T16:56:00Z");
    assert.ok(result.includes(`>${label}<`), label);
  }
});

test("24 Dec Quebec keeps observed visibility and confirmed clear sky through a delivery outage", () => {
  const received = Date.parse("2026-12-24T16:56:00Z");
  const outage = Date.parse("2026-12-24T18:24:00Z");
  const initial = selectWeatherSnapshot(null, quebec, received);
  assert.equal(initial, quebec);
  assert.equal(board.hasTrendReference(initial), true);
  for (const candidate of [null, { allFeedsUpdatedZ: "2026-12-24 18:24Z" }]) {
    const retained = selectWeatherSnapshot(initial, candidate, outage);
    assert.equal(retained, initial);
    assert.equal(board.visibilityForDisplay(retained, null).display, "10 SM");
    assert.equal(board.confirmedUnlimitedCeiling(retained, retained.metar), true);
    assert.equal(board.determineFlightCategoryFromData(retained, retained.metar), "VFR");
    assert.equal(board.hasTrendReference(retained), true);
    assert.equal(selectWeatherSnapshot(null, candidate, outage), null);
  }
});

test("a missing observation cannot be inferred from forecast, remarks, or the UNL placeholder", () => {
  for (const patch of [
    { metar: "METAR KMEM 241654Z 28013G24KT 10SM 03/M08 A3009 RMK CLR",
      atisText: "MEM ATIS INFO Q 1654Z. 28013G24KT 10SM 03/M08 A3009" },
    { visibilitySm: null, visibilityDisplay: "--", atisVisibilitySm: null,
      obsFieldSources: { ...quebec.obsFieldSources, visibility: "NONE" } },
  ]) {
    const report = selectWeatherSnapshot(null, { ...quebec, ...patch }, Date.parse("2026-12-24T16:56:00Z"));
    assert.ok(report);
    assert.equal(board.determineFlightCategoryFromData(report, report.metar), "--");
  }
});

test("01 Jan Kilo keeps its 0854Z ceiling over the 0754Z METAR in either delivery order", () => {
  const now = Date.parse("2027-01-01T09:04:00Z");
  const kilo = {
    ...quebec, allFeedsUpdatedZ: "2027-01-01 08:55Z",
    metar: "METAR KMEM 010754Z 17004KT 10SM OVC045 08/M03 A3017",
    metarObservedZ: "2027-01-01T07:54:00Z", metarFetchStatus: "WARN_SOURCE", metarAgeMinutes: 62,
    atisText: "MEM ATIS INFO K 0854Z. 18004KT 10SM FEW050 BKN250 08/M02 A3016",
    atisObservedZ: "2027-01-01T08:54:00Z", atisReportIdentity: "K:0854Z", atisAgeMinutes: 1,
    atisLetter: "K", atisReportedLetter: "K", obsFieldSources: { ...quebec.obsFieldSources, ceiling: "ATIS" },
    metarCeilingFt: 4500, atisCeilingFt: 25000, ceilingFt: 25000, ceilingDisplay: "25000 FT",
    ceilingTrend: "↑", ceilingTrendText: "RISING", trendReferenceTimestampZ: "2027-01-01T06:05:49Z",
    windDisplay: "18004KT", windSpeedKt: 4, windGustKt: null, windDirDeg: 180,
    tempDpDisplay: "08/M02", tempC: 8, dewpointC: -2, altimeter: "30.16", altimeterRaw: 30.16,
    taf: "TAF KMEM 010852Z 0109/0212 17006KT P6SM OVC040",
  };
  const prior = {
    ...kilo, allFeedsUpdatedZ: "2027-01-01 08:45Z", atisObservedZ: kilo.metarObservedZ,
    atisText: "MEM ATIS INFO J 0754Z. 17004KT 10SM OVC045 08/M03 A3017", atisReportIdentity: "J:0754Z",
    atisLetter: "J", atisReportedLetter: "J", atisCeilingFt: 4500, ceilingFt: 4500, ceilingDisplay: "4500 FT",
  };
  for (const rows of [[prior, kilo], [kilo, prior]]) {
    const data = rows.reduce((current, row) => selectWeatherSnapshot(current, row, now), null);
    assert.equal(data, kilo);
    assert.equal(board.selectedCeilingFeet(data, board.parseCeilingFeet(data.metar)), 25000);
    assert.equal(board.determineFlightCategoryFromData(data, data.metar), "VFR");
    assert.match(footer(data, "2027-01-01T09:04:00Z"), />METAR WARN 70M</);
  }
  const caughtUp = { ...kilo, allFeedsUpdatedZ: "2027-01-01 09:05Z", metarObservedZ: kilo.atisObservedZ,
    metar: "METAR KMEM 010854Z 18004KT 10SM FEW050 BKN250 08/M02 A3016", metarCeilingFt: 25000,
    metarFetchStatus: "OK" };
  for (const [a, b] of [[kilo, caughtUp], [caughtUp, kilo]]) {
    assert.equal(selectWeatherSnapshot(a, b, Date.parse("2027-01-01T09:07:00Z")), caughtUp);
  }
});

test("Dec 26 Golf retains a confirmed SCT250 ceiling independently of feed age",()=>{
  const golf={...quebec,allFeedsUpdatedZ:"2026-12-26 08:52Z",
    metar:"METAR KMEM 260754Z 17007KT 10SM SCT250 03/M03 A3031 RMK AO2 SLP267 T00331033 $",
    atisText:"MEM ATIS INFO G 0754Z. 17007KT 10SM SCT250 03/M03 A3031",
    metarObservedZ:"2026-12-26T07:54:00Z",atisObservedZ:"2026-12-26T07:54:00Z",
    atisReportIdentity:"G:0754Z",atisReportedLetter:"G",atisAgeMinutes:59,metarAgeMinutes:59,
    metarFetchStatus:"WARN_SOURCE",atisCeilingFt:null,metarCeilingFt:null};
  for(const time of ["09:04","09:25"]){
    const data=selectWeatherSnapshot(null,golf,Date.parse("2026-12-26T"+time+":00Z"));
    assert.equal(data,golf);
    assert.equal(board.confirmedUnlimitedCeiling(data,data.metar),true);
    assert.equal(board.determineFlightCategoryFromData(data,data.metar),"VFR");
    assert.equal(board.visibilityForDisplay(data,null).display,"10 SM");
  }
  const selected={...golf,obsSource:"MIXED",obsFieldSources:{...golf.obsFieldSources,ceiling:"METAR"}};
  for(const sky of ["SCT250","FEW040","SKC","CLR","SCT025 FEW060","","VV///","FEW040 SKC///","BKN015","SCT250 OVC020"]){
    const raw=golf.metar.replace("SCT250",sky);
    assert.equal(board.confirmedUnlimitedCeiling({...selected,metar:raw},raw),
      ["SCT250","FEW040","SKC","CLR","SCT025 FEW060"].includes(sky),sky);
  }
});
