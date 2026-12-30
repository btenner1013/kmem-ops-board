import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMeteogramModel, formatMeteogramTime, meteogramLookupRequest,
} from "../weather-meteogram-core.js";
import {
  buildMeteogramAccessibleTableMarkup, buildMeteogramSvgMarkup, meteogramDimensions,
  meteogramHistorySlice, meteogramSelectedRangeScales, meteogramSubtitleText,
} from "../weather-meteogram.js";
import {
  buildMeteogramPrintPlan, buildMeteogramPrintPagesMarkup, meteogramCalendarDayRange,
  meteogramPrintDefaultValues, paginateMeteogramPrintModel, resolveMeteogramPrintRange,
} from "../weather-meteogram-print.js";

const hour = 3600000;
const endMs = Date.parse("2027-01-02T00:00:00Z");
const startMs = endMs - 720 * hour;
const historyWindow = { startMs, endMs };
const options = { station: "KMEM", historyWindow, now: new Date(endMs) };
const settings = { timeMode: "Z" };
const iso = t => new Date(t).toISOString();
function observation(timestamp, station = "KMEM", wind = "23007KT") {
  const stamp = iso(timestamp).slice(8, 16).replace(/\D/g, "");
  return {
    station, timestamp: iso(timestamp), product: "METAR", source: "IEM fixture",
    raw: `METAR ${station} ${stamp}Z ${wind} 10SM BKN040 24/18 A2998`,
  };
}
const data = Array.from({ length: 720 }, (_, i) => observation(startMs + i * hour));

test("history lookup retains all date selectors while existing current ranges still resolve", () => {
  for (const range of ["1", "24", "96", "168", "336", "720", "today", "yesterday", "date", "custom"]) {
    assert.deepEqual(meteogramLookupRequest({ station: "ktcm", range }), { station: "KTCM", range, product: "METAR" });
  }
  assert.equal(meteogramLookupRequest({ station: "KMEM", range: "recent" }).range, "24");
});

test("the 30-day history is half-open, observed only, and never falls through to a live forecast", () => {
  const taf = {
    station: "KMEM", timestamp: "2027-01-01T23:30:00Z", product: "TAF",
    raw: "TAF KMEM 012330Z 0200/0306 32025G40KT 1SM TSRA OVC002CB",
    validTimeFrom: iso(endMs), validTimeTo: iso(endMs + 30 * hour),
  };
  const reports = [
    observation(startMs - 60000), observation(startMs), observation(endMs - 60000), observation(endMs),
    observation(startMs + hour, "KTCM"), { ...taf, product: "METAR" }, taf,
  ];
  const live = buildMeteogramModel([reports[2]], { now: options.now, tafReports: [taf] });
  assert.ok(live.forecasts.length > 0);
  const model = buildMeteogramModel(reports, {
    ...options, tafReports: [taf],
    supplementalForecast: { product: "NWS_GRID", quantitativePrecipitationIntervals: [{ validStartZ: iso(startMs) }] },
    pressureForecast: { product: "OPEN_METEO_GFS_MSLP", hourlyTimestamps: [endMs] },
  });
  assert.deepEqual(model.timeline.map(i => i.observedZ), [iso(startMs), iso(endMs - 60000)]);
  assert.ok(model.timeline.every(i => i.kind === "OBSERVED"));
  assert.deepEqual(model.forecasts, []);
  for (const field of ["taf", "dividerZ", "pressureForecast", "supplemental"]) assert.equal(model[field], null);
  assert.deepEqual(model.forecastPrecipitationIntervals, []);
  assert.doesNotMatch(meteogramSubtitleText(model), /CURRENT TAF|FORECAST/);
  assert.doesNotMatch(buildMeteogramSvgMarkup(model), /NOW \/ FORECAST|TSRA|32025G40KT/);
  for (const invalid of [{}, { startMs, endMs: startMs }, { startMs: startMs - 60000, endMs }]) {
    assert.equal(buildMeteogramModel(reports, { ...options, historyWindow: invalid, tafReports: [taf] }).timeline.length, 0);
  }
});

test("history retains distinct same-time raws, plots one corrected observation and preserves source", () => {
  const first = data[0];
  const corrected = { ...first, raw: first.raw.replace("METAR ", "METAR COR ") + " RMK AO2" };
  const speci = { ...first, raw: first.raw.replace("METAR", "SPECI").replace("10SM", "4SM"), product: "SPECI" };
  const duplicate = { ...corrected, raw: "  " + corrected.raw.replaceAll(" ", "  ") + "= " };
  for (const rows of [[first, corrected, duplicate, speci], [speci, first, corrected, duplicate]]) {
    const model = buildMeteogramModel(rows, options);
    assert.equal(model.observations.length, 1);
    assert.equal(model.observations[0].raw, corrected.raw);
    assert.equal(model.revisedBuckets, 1);
    assert.equal(model.observationReports.length, 3);
    const table = buildMeteogramAccessibleTableMarkup(model, settings);
    for (const item of [first, corrected, speci]) assert.ok(table.includes(item.raw));
    assert.match(table, /IEM fixture/);
  }
});

test("long scroll slices preserve exact positions and zoom across month and year boundaries", () => {
  const model = buildMeteogramModel(data, options);
  for (const viewport of [390, 1440]) {
    for (const pixelsPerHour of [82, 656]) {
      const dimensions = meteogramDimensions(model.timeline, viewport, { pixelsPerHour });
      for (const left of [0, dimensions.width / 2, dimensions.width - viewport]) {
        const slice = meteogramHistorySlice(model, dimensions, left);
        assert.ok(slice.model.timeline.length < 64);
        const visible = model.timeline.filter((_, i) => dimensions.xPositions[i] >= left + dimensions.plotLeft && dimensions.xPositions[i] <= left + viewport);
        assert.ok(visible.every(item => slice.model.timeline.includes(item)));
        const graph = buildMeteogramSvgMarkup(slice.model, settings, {
          viewportWidth: viewport, pixelsPerHour, timeBounds: slice.timeBounds,
          scaleOverrides: meteogramSelectedRangeScales(model, settings),
        });
        for (const item of visible) assert.ok(graph.includes('data-time-z="' + item.observedZ + '"'));
      }
    }
  }
});

test("30 days print on bounded landscape pages with exact hour boundaries and explicit missing days", () => {
  const model = buildMeteogramModel(data.filter((_, i) => i < 48 || i >= 72), options);
  const range = resolveMeteogramPrintRange({ model, settings });
  assert.equal(range.durationHours, 720);
  const plan = buildMeteogramPrintPlan({ model, settings, range, rangeLabel: "Past 30 days" });
  assert.equal(plan.pages.length, 60);
  assert.deepEqual(plan.pages.flatMap(p => p.model.observations), model.observations);
  assert.equal(plan.pages[4].svg, "");
  assert.equal(plan.pages[5].svg, "");
  const markup = buildMeteogramPrintPagesMarkup(plan);
  assert.equal((markup.match(/NO DATA IN THIS INTERVAL/g) || []).length, 2);
  assert.match(markup, /OBSERVATIONS ONLY/);
  assert.doesNotMatch(markup, /FORECAST — SHADED|NOW \/ FORECAST/);
  assert.match(markup, /IEM fixture/);
  assert.match(buildMeteogramSvgMarkup({ ...model, timeline: [data[47], data[72]].map(r => model.timeline.find(o => o.observedZ === r.timestamp)) }), /data-history-gap=/);
  const dense = buildMeteogramModel(Array.from({ length: 1440 }, (_, i) => observation(startMs + i * hour / 2)), options);
  const pages = paginateMeteogramPrintModel(dense, range);
  assert.equal(pages.length, 120);
  assert.ok(pages.every(p => p.durationHours <= 12));
  const rolling = buildMeteogramModel([...data, observation(endMs)], {
    ...options, historyWindow: { startMs, endMs: endMs + 1 },
  });
  const loaded = resolveMeteogramPrintRange({ model: rolling, settings });
  assert.equal(loaded.durationHours, 720);
  assert.equal(rolling.endZ, iso(endMs));
  assert.equal(paginateMeteogramPrintModel(rolling, loaded).length, 60);
  assert.equal(loaded.includeEnd, true);
});

test("history print setup respects leap day, local midnight and the DST fold without changing timestamps", () => {
  for (const [date, duration] of [["2028-02-29", 24], ["2026-03-08", 23], ["2026-11-01", 25]]) {
    const timeZone = "America/Los_Angeles";
    const timeMode = "LOCAL";
    const range = meteogramCalendarDayRange({ date, timeZone, timeMode });
    const startMs = Date.parse(range.startZ), endMs = Date.parse(range.endZ);
    const reports = Array.from({ length: duration + 1 }, (_, i) => observation(startMs + i * hour, "KTCM"));
    const model = buildMeteogramModel(reports, { station: "KTCM", historyWindow: { startMs, endMs }, now: endMs });
    assert.equal(model.observations.length, duration);
    assert.equal(model.timeZone, timeZone);
    assert.equal(meteogramPrintDefaultValues({ model, settings: { timeMode } }).calendarDate, date);
    const selected = resolveMeteogramPrintRange({ choice: "calendar", model, settings: { timeMode }, values: { calendarDate: date } });
    assert.equal(selected.durationHours, duration);
    if (duration === 25) {
      const stamp = i => formatMeteogramTime(model.observations[i].observedZ, { station: "KTCM", mode: timeMode });
      assert.equal(stamp(1).time, stamp(2).time);
      assert.notEqual(stamp(1).zone, stamp(2).zone);
    }
  }
});
