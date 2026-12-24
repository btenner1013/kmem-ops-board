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
  assert.equal(board.canShowVisibilityTrend(initial, received), true);
  for (const candidate of [null, { allFeedsUpdatedZ: "2026-12-24 18:24Z" }]) {
    const retained = selectWeatherSnapshot(initial, candidate, outage);
    assert.equal(retained, initial);
    assert.equal(board.visibilityForDisplay(retained, null).display, "10 SM");
    assert.equal(board.confirmedUnlimitedCeiling(retained, retained.metar), true);
    assert.equal(board.determineFlightCategoryFromData(retained, retained.metar), "VFR");
    assert.equal(board.canShowVisibilityTrend(retained, outage), false);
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
