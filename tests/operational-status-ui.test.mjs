import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";


const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");


function sourceBetween(startMarker, endMarker) {
  const start = indexHtml.indexOf(startMarker);
  const end = indexHtml.indexOf(endMarker, start);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  assert.ok(end > start, `missing end marker: ${endMarker}`);
  return indexHtml.slice(start, end);
}


const context = vm.createContext({
  window: { innerWidth: 1920 },
  minutesSince: () => null,
  parseAtisTime: () => null,
  isBadText: (value, badWords) => {
    const text = String(value || "").toUpperCase();
    return !text.trim() || badWords.some(word => text.includes(word));
  },
});
vm.runInContext(
  `${sourceBetween("function feedClassForStatus", "function updateSourceHealth")}` +
    "globalThis.atisFeedState=atisFeedState;" +
    "globalThis.healthPart=healthPart;",
  context,
);

const ATIS_NOW_MS = Date.parse("2026-09-08T22:00:00Z");
const atisDisplayContext = vm.createContext({
  getBoardNowMs: () => ATIS_NOW_MS,
  parseUpdatedZ: (value) => {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
  },
  isBadText: (value, badWords) => {
    const text = String(value || "").toUpperCase();
    return !text.trim() || badWords.some((word) => text.includes(word));
  },
});
vm.runInContext(
  `${sourceBetween("function atisPhoneticForLetter", "function setClosedRunwayDisplay")}` +
    "globalThis.atisDisplayState=atisDisplayState;" +
    "globalThis.atisRunwayDisplayState=atisRunwayDisplayState;" +
    "globalThis.atisFlowDisplayState=atisFlowDisplayState;" +
    "globalThis.atisCatchupNeeded=atisCatchupNeeded;" +
    "globalThis.productionRawWeatherUrl=productionRawWeatherUrl;" +
    "globalThis.selectAtisCatchupSnapshot=selectAtisCatchupSnapshot;",
  atisDisplayContext,
);

const ATIS_DELIVERY_NOW_MS = Date.parse("2026-09-10T11:00:00Z");
const atisDeliveryContext = vm.createContext({
  getBoardNowMs: () => ATIS_DELIVERY_NOW_MS,
  parseUpdatedZ: (value) => {
    const normalized = String(value || "").replace(
      /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})Z$/,
      "$1T$2:00Z",
    );
    const date = new Date(normalized);
    return Number.isFinite(date.getTime()) ? date : null;
  },
  isBadText: (value, badWords) => {
    const text = String(value || "").toUpperCase();
    return !text.trim() || badWords.some((word) => text.includes(word));
  },
});
vm.runInContext(
  `${sourceBetween("function atisPhoneticForLetter", "function setClosedRunwayDisplay")}` +
    "globalThis.productionRawWeatherUrl=productionRawWeatherUrl;" +
    "globalThis.selectAtisCatchupSnapshot=selectAtisCatchupSnapshot;",
  atisDeliveryContext,
);

function retainedAtisFixture(ageMinutes, overrides = {}) {
  const observed = new Date(ATIS_NOW_MS - ageMinutes * 60_000);
  const hhmm = `${String(observed.getUTCHours()).padStart(2, "0")}${String(observed.getUTCMinutes()).padStart(2, "0")}`;
  return {
    atisText: `MEM ATIS INFO G ${hhmm}Z. 29004KT 10SM SCT065 38/18 A3004. ADVS YOU HAVE INFO G`,
    atisObservedZ: observed.toISOString(),
    atisReportIdentity: `G:${hhmm}Z`,
    atisAgeMinutes: ageMinutes,
    atisReportedLetter: "G",
    ...overrides,
  };
}

function atisDeliverySnapshot({
  letter,
  reportTime,
  observedZ,
  updatedZ,
  metar,
  arrRunways,
  depRunways,
  flow,
  overrides = {},
}) {
  return {
    metar,
    taf: "TAF KMEM 101120Z 1012/1118 20008KT P6SM FEW250",
    allFeedsUpdatedZ: updatedZ,
    atisText: `MEM ATIS INFO ${letter} ${reportTime}Z. 20008KT 10SM CLR 27/20 A3002. SIMUL VISUAL APCHS IN USE RY ${arrRunways.replaceAll(" / ", ", ")}. SIMUL DEPS IN USE RY ${depRunways.replaceAll(" / ", " ")}. ADVS YOU HAVE INFO ${letter}.`,
    atisObservedZ: observedZ,
    atisReportIdentity: `${letter}:${reportTime}Z`,
    atisReportedLetter: letter,
    atisLetter: letter,
    atisSourceIsCurrent: true,
    atisFetchStatus: "OK",
    arrRunways,
    depRunways,
    flow,
    ...overrides,
  };
}

const NOTAM_NOW_MS = Date.parse("2026-08-28T12:00:00Z");
const notamContext = vm.createContext({
  getBoardNowMs: () => NOTAM_NOW_MS,
});
vm.runInContext(
  sourceBetween("function parseUpdatedZ", "function isWeatherStale") + "\n" +
    sourceBetween("function notamFeedState", "function updateSourceHealth") + "\n" +
    sourceBetween("function parseCaoDate", "function normalizeNotamTimeText") + "\n" +
    "globalThis.notamFeedState=notamFeedState;" +
    "globalThis.setCaoStatusDisplay=setCaoStatusDisplay;",
  notamContext,
);

const AHAS_NOW_MS = Date.parse("2026-11-11T12:20:00Z");
const ahasContext = vm.createContext({
  getBoardNowMs: () => AHAS_NOW_MS,
  parseUpdatedZ: (value) => {
    const normalized = String(value || "").replace(" ", "T") + (
      String(value || "").includes("Z") ? "" : "Z"
    );
    const date = new Date(normalized);
    return Number.isFinite(date.getTime()) ? date : null;
  },
});
vm.runInContext(
  sourceBetween("function ahasFeedState", "function updateSourceHealth") + "\n" +
    "globalThis.ahasFeedState=ahasFeedState;",
  ahasContext,
);


function statusAt(age, overrides = {}) {
  return context.atisFeedState(
    {
      atisAgeMinutes: age,
      atisFetchStatus: "OK",
      atisReportedLetter: "A",
      ...overrides,
    },
    "MEM ATIS INFO A 1154Z. 09005KT 10SM SCT250 25/20 A3000.",
  );
}

function notamStatusAt(ageMinutes, overrides = {}) {
  const updated = Number.isFinite(ageMinutes)
    ? new Date(NOTAM_NOW_MS - ageMinutes * 60_000).toISOString()
    : "";
  return notamContext.notamFeedState(
    {
      milNotamUpdatedZ: updated,
      milNotamFetchStatus: "OK",
      milNotamRawStatus: "Success",
      ...overrides,
    },
    NOTAM_NOW_MS,
  );
}


test("ATIS footer status uses the existing 60- and 90-minute boundaries", () => {
  assert.deepEqual({ ...statusAt(59) }, { status: "OK", detail: "", age: 59 });
  assert.deepEqual({ ...statusAt(60) }, { status: "WARN", detail: "60M", age: 60 });
  assert.deepEqual({ ...statusAt(89) }, { status: "WARN", detail: "89M", age: 89 });
  assert.deepEqual({ ...statusAt(90) }, { status: "STALE", detail: "90M", age: 90 });
  assert.deepEqual({ ...statusAt(91) }, { status: "STALE", detail: "91M", age: 91 });
});


test("ATIS footer reports unavailable for missing timestamp or unusable report", () => {
  assert.deepEqual(
    { ...statusAt(null, { atisFetchStatus: "SOURCE_TIME_UNKNOWN" }) },
    { status: "UNAVAILABLE", detail: "", age: null },
  );
  assert.deepEqual(
    {
      ...context.atisFeedState(
        {
          atisAgeMinutes: null,
          atisFetchStatus: "FAILED_NO_LAST_GOOD",
          atisReportedLetter: "--",
        },
        "D-ATIS unavailable",
      ),
    },
    { status: "UNAVAILABLE", detail: "", age: null },
  );
});

test("ATIS footer stays yellow from warning through stale without losing status or age", () => {
  for (const [age, overrides, expectedStatus, expectedClass, expectedDetail] of [
    [59, {}, "OK", "feed-ok", ""],
    [60, {}, "WARN", "feed-warn", "60M"],
    [89, {}, "WARN", "feed-warn", "89M"],
    [90, {}, "STALE", "feed-warn", "90M"],
    [180, {}, "STALE", "feed-warn", "180M"],
    [1440, {}, "STALE", "feed-warn", "1440M"],
    [20, { atisFetchStatus: "STALE_SOURCE" }, "STALE", "feed-warn", "20M"],
    [null, { atisFetchStatus: "SOURCE_TIME_UNKNOWN" }, "UNAVAILABLE", "feed-warn", ""],
    [180, { atisFetchStatus: "FAILED_NO_LAST_GOOD" }, "UNAVAILABLE", "feed-warn", ""],
  ]) {
    const state = statusAt(age, overrides);
    assert.equal(state.status, expectedStatus);
    assert.equal(state.detail, expectedDetail);
    assert.equal(
      context.healthPart("ATIS", state.status, state.detail),
      `<span class="feed-token ${expectedClass}">ATIS ${expectedStatus}${expectedDetail ? ` ${expectedDetail}` : ""}</span>`,
    );
  }
});

test("the ATIS stale color exception preserves missing and error status distinctions", () => {
  const missing = context.atisFeedState({}, "");
  assert.equal(missing.status, "UNAVAILABLE");
  assert.equal(
    context.healthPart("ATIS", missing.status, missing.detail),
    '<span class="feed-token feed-warn">ATIS UNAVAILABLE</span>',
  );
  for (const status of ["BAD", "ERROR"]) {
    assert.equal(
      context.healthPart("ATIS", status, ""),
      `<span class="feed-token feed-bad">ATIS ${status}</span>`,
      "only age-related staleness receives the ATIS color exception",
    );
  }
});

test("other feed status colors remain unchanged including stale and error", () => {
  for (const name of ["METAR", "TAF", "AHAS", "NOTAMS"]) {
    for (const [status, cssClass] of [
      ["OK", "feed-ok"],
      ["WARN", "feed-warn"],
      ["STALE", "feed-stale"],
      ["UNAVAILABLE", "feed-warn"],
      ["BAD", "feed-bad"],
      ["ERROR", "feed-bad"],
    ]) {
      assert.equal(
        context.healthPart(name, status, "90M"),
        `<span class="feed-token ${cssClass}">${name} ${status} 90M</span>`,
      );
    }
  }
});

test("stale ATIS letter, runways, flow, and their cues use yellow caution styles", () => {
  for (const [kind, cue] of [["letter", "status"], ["runway", "cue"], ["flow", "cue"]]) {
    assert.match(
      indexHtml,
      new RegExp(`\\.atis-${kind}-last-reported-stale \\.atis-${kind}-value,\\s*` +
        `\\.atis-${kind}-last-reported-stale \\.atis-${kind}-${cue}\\{color:var\\(--warning\\)\\}`),
      `${kind} stale value and cue must both be yellow`,
    );
  }
  assert.doesNotMatch(indexHtml, /\.atis-[^{]*\{[^}]*var\(--closed\)/);
  assert.match(indexHtml, /\.feed-warn\{color:var\(--warning\)\}/);
  assert.doesNotMatch(indexHtml, /\.feed-warn[^{}]*\{[^}]*animation:blink/);
});

test("ATIS freshness styling does not change red hazard or other source styles", () => {
  for (const selector of [
    "closed-active", "bwc-severe", "lightning-alert", "lightning-close",
    "rcr-poor", "alert-red", "wind-speed-critical-final", "wind-gust-critical-final",
    "feed-stale", "feed-bad", "mil-notam-cao-stale", "mil-notam-cao-bad",
  ]) {
    assert.match(
      indexHtml,
      new RegExp(`\\.${selector}\\{\\s*color:var\\(--closed\\)`),
      `${selector} must retain its existing red color`,
    );
  }
  assert.match(indexHtml, /\.feed-token\.feed-bad, \.feed-token\.feed-stale\{ animation:blink/);
});

test("NOTAM freshness uses exact 30- and 60-minute boundaries", () => {
  assert.deepEqual({ ...notamStatusAt(0) }, { status: "OK", detail: "", age: 0 });
  assert.deepEqual({ ...notamStatusAt(30) }, { status: "OK", detail: "", age: 30 });
  assert.deepEqual(
    { ...notamStatusAt(30 + 1 / 60) },
    { status: "WARN", detail: "31M", age: 31 },
  );
  assert.deepEqual({ ...notamStatusAt(60) }, { status: "WARN", detail: "60M", age: 60 });
  assert.deepEqual(
    { ...notamStatusAt(60 + 1 / 60) },
    { status: "STALE", detail: "61M", age: 61 },
  );
});

test("NOTAM fetch failures take precedence over cached success and timestamps", () => {
  for (const fetchStatus of ["SCRIPT_FAILED", "TIMEOUT", "ERROR", "NO_OUTPUT_JSON", "NO-OUTPUT", "NO OUTPUT"]) {
    const result = notamStatusAt(5, { milNotamFetchStatus: fetchStatus });
    assert.equal(result.status, "ERROR", fetchStatus);
    assert.equal(result.detail, fetchStatus);
  }

  const rawError = notamStatusAt(5, { milNotamRawStatus: "Source Error" });
  assert.equal(rawError.status, "ERROR");
  assert.equal(rawError.detail, "SOURCE ERROR");

  const rawNoOutput = notamStatusAt(5, { milNotamRawStatus: "NO_OUTPUT_JSON" });
  assert.equal(rawNoOutput.status, "ERROR");
  assert.equal(rawNoOutput.detail, "NO_OUTPUT_JSON");
});

test("NOTAM non-current and unprovable states are unavailable", () => {
  for (const fetchStatus of ["NO_DATA", "NO_CREDENTIALS", "NO_NMS_SCRIPT"]) {
    const result = notamStatusAt(5, { milNotamFetchStatus: fetchStatus });
    assert.equal(result.status, "UNAVAILABLE", fetchStatus);
    assert.equal(result.detail, fetchStatus);
  }

  assert.deepEqual(
    {
      ...notamContext.notamFeedState(
        { milNotamFetchStatus: "OK", milNotamRawStatus: "Success" },
        NOTAM_NOW_MS,
      ),
    },
    { status: "UNAVAILABLE", detail: "TIME UNKNOWN", age: null },
  );
  assert.equal(
    notamStatusAt(5, { milNotamRawStatus: "NO_PREVIOUS_DATA" }).status,
    "UNAVAILABLE",
  );
  assert.equal(
    notamStatusAt(5, { milNotamRawStatus: "UNKNOWN" }).status,
    "UNAVAILABLE",
  );
  assert.equal(
    notamContext.notamFeedState(
      {
        milNotamUpdatedZ: "not-a-time",
        milNotamFetchStatus: "OK",
        milNotamRawStatus: "Success",
      },
      NOTAM_NOW_MS,
    ).status,
    "UNAVAILABLE",
  );
  assert.deepEqual(
    {
      ...notamContext.notamFeedState(
        {
          milNotamUpdatedZ: new Date(NOTAM_NOW_MS + 1_000).toISOString(),
          milNotamFetchStatus: "OK",
          milNotamRawStatus: "Success",
        },
        NOTAM_NOW_MS,
      ),
    },
    { status: "UNAVAILABLE", detail: "FUTURE TIME", age: null },
  );
});

test("NOTAM CAO uses the shared state and distinct five-state classes", () => {
  function renderCao(ageMinutes, fetchStatus = "OK", rawStatus = "Success") {
    const added = [];
    const cao = {
      className: "",
      textContent: "",
      title: "",
      classList: { add: value => added.push(value) },
    };
    const updated = new Date(NOTAM_NOW_MS - ageMinutes * 60_000).toISOString();
    notamContext.setCaoStatusDisplay(cao, updated, fetchStatus, rawStatus);
    return { cao, added };
  }

  assert.deepEqual(renderCao(30).added, ["mil-notam-cao-ok"]);
  assert.deepEqual(renderCao(31).added, ["mil-notam-cao-warn"]);
  assert.deepEqual(renderCao(61).added, ["mil-notam-cao-stale"]);
  assert.deepEqual(renderCao(5, "TIMEOUT").added, ["mil-notam-cao-bad"]);

  const unavailable = renderCao(5, "NO_CREDENTIALS");
  assert.deepEqual(unavailable.added, ["mil-notam-cao-unavailable"]);
  assert.match(unavailable.cao.textContent, /^CAO \d{4}Z$/);
  assert.match(unavailable.cao.title, /NOTAM FEED UNAVAILABLE NO_CREDENTIALS/);
  assert.match(indexHtml, /\.mil-notam-cao-unavailable\{ color:#9fb0c0 !important;/);
});

test("NOTAM footer and CAO share one classifier without borrowing weather freshness", () => {
  const footerSource = sourceBetween("function updateSourceHealth", "function parseCaoDate");
  const caoSource = sourceBetween("function setCaoStatusDisplay", "function normalizeNotamTimeText");
  const displaySource = sourceBetween("function setMilNotamsDisplay", "function measureMilNotamScroll");

  assert.match(
    footerSource,
    /const notamFeed=notamFeedState\(data\);\s*addPart\("NOTAMS",notamFeed\.status,notamFeed\.detail\)/,
  );
  assert.match(caoSource, /const feed=notamFeedState\(\{/);
  assert.match(displaySource, /const updated=data\.milNotamUpdatedZ\|\|"--";/);
  assert.doesNotMatch(displaySource, /milNotamUpdatedZ\|\|data\.allFeedsUpdatedZ/);
  assert.match(
    displaySource,
    /filterInactiveNotamRecords\(data\.milNotams,inactiveNumbers\)/,
  );
  assert.match(
    displaySource,
    /filterInactiveNotamRecords\(data\.runwayClosureNotams,inactiveNumbers\)/,
  );
});

test("AHAS footer treats every fresh validated live route as healthy", () => {
  function state(overrides = {}) {
    return ahasContext.ahasFeedState({
      bwc: "LOW",
      bwcUpdatedZ: "2026-11-11 12:18:00.000",
      bwcFetchStatus: "PARSED_DIRECT_XML",
      bwcLiveValidated: true,
      lastKnownGoodUsed: { ahas: false },
      ...overrides,
    }, AHAS_NOW_MS);
  }

  assert.deepEqual({ ...state() }, { status: "OK", detail: "", age: 2 });
  assert.equal(state({
    bwcFetchStatus: "PARSED_PINNED_EXPIRED_TLS",
    bwcTransportSecurity: "TLS_PINNED_EXPIRED_LEAF",
  }).status, "OK");
  assert.equal(state({
    bwcFetchStatus: "PARSED_FUTURE_APPROVED_ROUTE",
  }).status, "OK");
  assert.equal(state({
    bwcLiveValidated: undefined,
    bwcFetchStatus: "PARSED_PINNED_EXPIRED_TLS",
  }).status, "OK", "legacy validated pinned payloads remain healthy");

  const footerSource = sourceBetween("function updateSourceHealth", "function parseCaoDate");
  assert.match(footerSource, /const ahasFeed=ahasFeedState\(data\);/);
  assert.match(footerSource, /addPart\("AHAS",ahasFeed\.status,ahasFeed\.detail\)/);
});

test("AHAS footer keeps cached, stale, malformed, and failed data non-green", () => {
  function state(overrides = {}) {
    return ahasContext.ahasFeedState({
      bwc: "LOW",
      bwcUpdatedZ: "2026-11-11 12:18:00.000",
      bwcFetchStatus: "PARSED_PINNED_EXPIRED_TLS",
      bwcLiveValidated: true,
      lastKnownGoodUsed: { ahas: false },
      ...overrides,
    }, AHAS_NOW_MS);
  }

  assert.equal(state({ bwcFetchStatus: "USED_LAST_GOOD" }).status, "WARN");
  assert.equal(state({ lastKnownGoodUsed: { ahas: true } }).status, "WARN");
  assert.equal(state({ bwcUpdatedZ: "2026-11-11 10:49:59.000" }).status, "STALE");
  assert.equal(state({ bwcFetchStatus: "RISK_ENDPOINT_FAILED" }).status, "PENDING");
  assert.equal(state({ bwc: "PENDING" }).status, "PENDING");
  assert.equal(state({ bwcUpdatedZ: "" }).status, "WARN");
  assert.equal(state({ bwcUpdatedZ: "2026-11-11 12:22:01.000" }).status, "WARN");
  assert.equal(state({ bwc: "GARBAGE" }).status, "WARN");
  assert.equal(state({ bwcFetchStatus: "NOT_STARTED" }).status, "WARN");
  assert.equal(state({ bwcFetchStatus: "INVALID_RISK_PAYLOAD" }).status, "WARN");
});

test("RWY CLSD heading does not render a source label", () => {
  assert.match(indexHtml, /<div class="ops-label">RWY CLSD<\/div>/);
  assert.doesNotMatch(indexHtml, /closedRwySource|runway-closure-source/);
});

test("closure fallback is neutral and never renders UNKNOWN or flashes", () => {
  assert.match(indexHtml, /\.closed-unconfirmed\{color:var\(--muted,#9aa7b5\)\}/);
  const renderer=sourceBetween("function setClosedRunwayDisplay", "function resolveRunwayClosureSummary");
  assert.match(renderer, /closed==="NONE"\?"closed-none"/);
  assert.match(renderer, /closed==="NONE REPORTED"\|\|closed==="--"\?"closed-unconfirmed":"closed-active"/);
  assert.doesNotMatch(renderer, /UNKNOWN/);
});

test("live BWC keeps source time visible and delegates age updates to the board clock", () => {
  const clockSource = sourceBetween("function updateClock(", "function fitClockPanels");
  const bwcSource = sourceBetween("function setBwcDisplay", "function setLightningDisplay");

  assert.match(clockSource, /window\.kmemUpdateBwcAge\?\.\(\)/);
  assert.match(bwcSource, /className="bwc-stamp-source"/);
  assert.match(indexHtml, /id="bwc"[^>]*>PENDING<\/div>\s*<div id="bwcAge" class="bwc-age bwc-stamp-pending" hidden><\/div>/);
  assert.match(bwcSource, /getElementById\("bwcAge"\)/);
  assert.doesNotMatch(bwcSource, /stamp\.append\(source,age\)/);
  assert.match(bwcSource, /stamp\.append\(source\)/);
  assert.match(bwcSource, /window\.kmemUpdateBwcAge\?\.\(true\)/);
  assert.doesNotMatch(indexHtml, /\.bwc-stamp\{ display:none !important; \}/);
  assert.match(indexHtml, /\.bwc-age\{display:block;[^}]*font-size:clamp\(/);
  assert.match(indexHtml, /\.bwc-age\{[^}]*white-space:normal;[^}]*overflow:visible;[^}]*overflow-wrap:anywhere/);
  assert.doesNotMatch(indexHtml, /\.bwc-age\{[^}]*white-space:nowrap;[^}]*overflow:hidden/);
  assert.match(indexHtml, /\.ops-box\.bwc-ops-box\{min-height:[^}]*!important/);
});

test("main board keeps a validated last-reported ATIS visible across warning and stale boundaries", () => {
  assert.deepEqual(
    { ...atisDisplayContext.atisDisplayState(retainedAtisFixture(59, {
      atisLetter: "G",
      atisSourceIsCurrent: true,
      atisFetchStatus: "OK",
    })) },
    { display: "GOLF", mode: "current", cue: "", ageLabel: "59 MIN OLD" },
  );

  const warned = atisDisplayContext.atisDisplayState(retainedAtisFixture(60, {
    atisLetter: "--",
    atisDisplay: "--",
    atisReportedPhonetic: "GOLF",
    atisSourceIsCurrent: false,
    atisFetchStatus: "WARN_SOURCE",
  }));
  assert.deepEqual(
    { ...warned },
    {
      display: "GOLF",
      mode: "last-reported",
      cue: "LAST REPORTED · NOT OPERATIONAL-CURRENT · 60 MIN OLD",
      ageLabel: "60 MIN OLD",
    },
  );

  const stale = atisDisplayContext.atisDisplayState(retainedAtisFixture(180, {
    atisLetter: "--",
    atisSourceIsCurrent: false,
    atisFetchStatus: "STALE_SOURCE",
  }));
  assert.deepEqual(
    { ...stale },
    {
      display: "GOLF",
      mode: "last-reported-stale",
      cue: "LAST REPORTED · NOT OPERATIONAL-CURRENT · STALE · 3H OLD",
      ageLabel: "3H OLD",
    },
  );
});

test("main board does not fabricate ATIS when no validated report is retained", () => {
  assert.deepEqual(
    { ...atisDisplayContext.atisDisplayState({
      atisLetter: "--",
      atisReportedLetter: "--",
      atisSourceIsCurrent: false,
      atisFetchStatus: "FAILED_NO_LAST_GOOD",
      atisAgeMinutes: null,
    }) },
    { display: "--", mode: "unavailable", cue: "", ageLabel: "AGE UNKNOWN" },
  );
  assert.match(indexHtml, /cue\.className="atis-letter-status"/);
  assert.match(indexHtml, /Operational ATIS fields remain suppressed/);
});

test("main board fails closed for inconsistent retained ATIS identity, timestamp, and current flags", () => {
  const unavailable = { display: "--", mode: "unavailable", cue: "", ageLabel: "AGE UNKNOWN" };
  for (const data of [
    retainedAtisFixture(20, { atisText: "D-ATIS unavailable", atisLetter: "G", atisSourceIsCurrent: true, atisFetchStatus: "OK" }),
    retainedAtisFixture(20, { atisObservedZ: "", atisLetter: "G", atisSourceIsCurrent: true, atisFetchStatus: "OK" }),
    retainedAtisFixture(20, { atisReportedLetter: "H", atisLetter: "H", atisSourceIsCurrent: true, atisFetchStatus: "OK" }),
    retainedAtisFixture(20, { atisLetter: "G", atisSourceIsCurrent: true, atisFetchStatus: "FAILED_NO_LAST_GOOD" }),
  ]) {
    assert.deepEqual({ ...atisDisplayContext.atisDisplayState(data) }, unavailable);
  }

  assert.equal(
    atisDisplayContext.atisDisplayState(retainedAtisFixture(180, {
      atisLetter: "G",
      atisSourceIsCurrent: true,
      atisFetchStatus: "OK",
    })).mode,
    "last-reported-stale",
    "an inconsistent current flag cannot bypass the 60-minute gate",
  );
  assert.match(indexHtml, /presentationSignature===signature\)return/);
  assert.match(indexHtml, /role="status" aria-live="polite" aria-atomic="true"/);
});

test("validated last-reported Lima keeps its runway evidence visible without promoting operational fields", () => {
  const lima = retainedAtisFixture(67, {
    atisText: "MEM ATIS INFO L 2053Z. 15010KT 10SM CLR 32/21 A3008. SIMUL VISUAL APCHS IN USE RY 18L, 18R. DEPG RWYS 18C. ADVS YOU HAVE INFO L",
    atisObservedZ: "2026-09-08T20:53:00Z",
    atisReportIdentity: "L:2053Z",
    atisReportedLetter: "L",
    atisLetter: "--",
    atisSourceIsCurrent: false,
    atisFetchStatus: "WARN_SOURCE",
    arrRunways: "--",
    depRunways: "--",
    atisReportedArrRunways: "18L / 18R",
    atisReportedDepRunways: "18C",
    atisReportedFlow: "SOUTH ↓",
  });

  assert.deepEqual(
    { ...atisDisplayContext.atisRunwayDisplayState(lima, "arrRunways", "atisReportedArrRunways") },
    {
      value: "18L / 18R",
      mode: "last-reported",
      cue: "LIMA · LAST RPTD · NOT CURRENT",
      atis: "LIMA",
    },
  );
  assert.deepEqual(
    { ...atisDisplayContext.atisRunwayDisplayState(lima, "depRunways", "atisReportedDepRunways") },
    {
      value: "18C",
      mode: "last-reported",
      cue: "LIMA · LAST RPTD · NOT CURRENT",
      atis: "LIMA",
    },
  );

  const updateSource = sourceBetween("function updateDetails", "function fitRawWeatherFontSize");
  assert.match(updateSource, /setAtisRunwayDisplay\("arrRwy",data,"arrRunways","atisReportedArrRunways","arrival"\)/);
  assert.match(updateSource, /setAtisRunwayDisplay\("depRwy",data,"depRunways","atisReportedDepRunways","departure"\)/);
  assert.match(updateSource, /setClosedRunwayDisplay\(data\)/);
  assert.match(updateSource, /setAtisFlowDisplay\(data\)/);
  assert.match(indexHtml, /\.atis-runway-display\{overflow:visible;text-overflow:clip;overflow-wrap:normal\}/);
  assert.match(indexHtml, /\.atis-runway-cue\{[^}]*white-space:normal;[^}]*text-wrap:balance/);
});

test("FLOW retains validated last-reported ATIS context without becoming operational-current", () => {
  const current = retainedAtisFixture(59, {
    atisLetter: "G",
    atisSourceIsCurrent: true,
    atisFetchStatus: "OK",
    flow: "NORTH ↑",
    atisReportedFlow: "SOUTH ↓",
  });
  assert.deepEqual(
    { ...atisDisplayContext.atisFlowDisplayState(current) },
    { value: "NORTH ↑", mode: "current", cue: "", atis: "GOLF" },
    "a current ATIS uses only the operational flow field",
  );

  const warned = retainedAtisFixture(67, {
    atisLetter: "--",
    atisSourceIsCurrent: false,
    atisFetchStatus: "WARN_SOURCE",
    flow: "--",
    atisReportedFlow: "SOUTH ↓",
  });
  assert.deepEqual(
    { ...atisDisplayContext.atisFlowDisplayState(warned) },
    {
      value: "SOUTH ↓",
      mode: "last-reported",
      cue: "GOLF · LAST RPTD · NOT CURRENT",
      atis: "GOLF",
    },
  );

  const stale = retainedAtisFixture(180, {
    atisLetter: "--",
    atisSourceIsCurrent: false,
    atisFetchStatus: "STALE_SOURCE",
    flow: "--",
    atisReportedFlow: "MIXED",
  });
  assert.deepEqual(
    { ...atisDisplayContext.atisFlowDisplayState(stale) },
    {
      value: "MIXED",
      mode: "last-reported-stale",
      cue: "GOLF · LAST RPTD · NOT CURRENT",
      atis: "GOLF",
    },
  );
});

test("FLOW fails closed when retained ATIS evidence or the reported flow is invalid", () => {
  const invalidFixtures = [
    retainedAtisFixture(67, { atisObservedZ: "", atisReportedFlow: "SOUTH ↓" }),
    retainedAtisFixture(67, { atisReportedLetter: "H", atisReportedFlow: "SOUTH ↓" }),
    retainedAtisFixture(67, { atisFetchStatus: "FAILED_NO_LAST_GOOD", atisReportedFlow: "SOUTH ↓" }),
    retainedAtisFixture(67, { atisFetchStatus: "SOURCE_TIME_UNKNOWN", atisReportedFlow: "SOUTH ↓" }),
    retainedAtisFixture(67, { atisReportedFlow: "--" }),
    retainedAtisFixture(67, { atisReportedFlow: "SOUTHBOUND" }),
    retainedAtisFixture(67, { atisReportedFlow: "SOUTH ↑" }),
  ];
  for (const fixture of invalidFixtures) {
    assert.deepEqual(
      { ...atisDisplayContext.atisFlowDisplayState(fixture) },
      { value: "--", mode: "unavailable", cue: "", atis: fixture.atisReportedFlow === "--" || /SOUTHBOUND|SOUTH ↑/.test(fixture.atisReportedFlow || "") ? "GOLF" : "--" },
    );
  }

  assert.match(indexHtml, /id="flow" class="ops-value atis-flow-display" role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(indexHtml, /\.atis-flow-cue\{[^}]*white-space:normal;[^}]*text-wrap:balance/);
  assert.match(indexHtml, /flow && !flow\.dataset\.presentationSignature && !flow\.querySelector\("\.flow-arrow"\)/);
});

test("current Mike wins runway display while stale or malformed retained evidence fails closed", () => {
  const mike = retainedAtisFixture(12, {
    atisText: "MEM ATIS INFO M 2148Z. 15010KT 10SM CLR 32/21 A3008. SIMUL VISUAL APCHS IN USE RY 18L, 18R. DEPG RWYS 18C. ADVS YOU HAVE INFO M",
    atisObservedZ: "2026-09-08T21:48:00Z",
    atisReportIdentity: "M:2148Z",
    atisReportedLetter: "M",
    atisLetter: "M",
    atisSourceIsCurrent: true,
    atisFetchStatus: "OK",
    arrRunways: "18L / 18R",
    depRunways: "18C",
    atisReportedArrRunways: "27",
    atisReportedDepRunways: "27",
  });
  assert.deepEqual(
    { ...atisDisplayContext.atisRunwayDisplayState(mike, "arrRunways", "atisReportedArrRunways") },
    { value: "18L / 18R", mode: "current", cue: "", atis: "MIKE" },
  );

  const stale = retainedAtisFixture(180, {
    atisLetter: "--",
    atisSourceIsCurrent: false,
    atisFetchStatus: "STALE_SOURCE",
    atisReportedArrRunways: "18L / 18R",
  });
  assert.equal(
    atisDisplayContext.atisRunwayDisplayState(stale, "arrRunways", "atisReportedArrRunways").mode,
    "last-reported-stale",
  );

  for (const invalid of [
    retainedAtisFixture(67, { atisObservedZ: "", atisReportedArrRunways: "18L / 18R" }),
    retainedAtisFixture(67, { atisReportedLetter: "H", atisReportedArrRunways: "18L / 18R" }),
    retainedAtisFixture(67, { atisFetchStatus: "FAILED_NO_LAST_GOOD", atisReportedArrRunways: "18L / 18R" }),
    retainedAtisFixture(67, { atisReportedArrRunways: "--" }),
    retainedAtisFixture(67, { atisReportedArrRunways: "RUNWAY EIGHTEEN LEFT" }),
  ]) {
    const state = atisDisplayContext.atisRunwayDisplayState(invalid, "arrRunways", "atisReportedArrRunways");
    assert.equal(state.value, "--");
    assert.equal(state.mode, "unavailable");
    assert.equal(state.cue, "");
  }
});

test("ATIS catch-up polling starts near the freshness boundary without changing the full-board cadence", () => {
  assert.equal(atisDisplayContext.atisCatchupNeeded(retainedAtisFixture(49, {
    atisLetter: "G",
    atisSourceIsCurrent: true,
    atisFetchStatus: "OK",
  })), false);
  assert.equal(atisDisplayContext.atisCatchupNeeded(retainedAtisFixture(50, {
    atisLetter: "G",
    atisSourceIsCurrent: true,
    atisFetchStatus: "OK",
  })), true);
  assert.equal(atisDisplayContext.atisCatchupNeeded(retainedAtisFixture(67, {
    atisLetter: "--",
    atisSourceIsCurrent: false,
    atisFetchStatus: "WARN_SOURCE",
  })), true);
  assert.match(indexHtml, /const WEATHER_REFRESH_SECONDS=300;/);
  assert.match(indexHtml, /const ATIS_CATCHUP_SECONDS=60;/);
  assert.match(indexHtml, /const WEATHER_FETCH_TIMEOUT_MS=15000;/);
  assert.match(indexHtml, /loadWeatherJson\(\{resetCountdown:false\}\)/);
  assert.match(indexHtml, /if\(resetCountdown\)refreshRemaining=WEATHER_REFRESH_SECONDS/);
  assert.match(indexHtml, /if\(refreshRemaining<=0&&!weatherFetchResetsCountdown\)fullRefreshPending=true/);
  assert.match(indexHtml, /if\(fullRefreshPending\)\{[\s\S]*queueMicrotask\(refreshActiveData\)/);
  assert.match(indexHtml, /setTimeout\(\(\)=>controller\.abort\(\),WEATHER_FETCH_TIMEOUT_MS\)/);
  assert.match(indexHtml, /cue\.setAttribute\("aria-hidden","true"\)/);
  assert.match(indexHtml, /const signature=\[state\.mode,state\.display,description\]\.join\("\|"\)/);
});

test("production ATIS delivery catch-up is limited to the deployed KMEM board", () => {
  assert.equal(
    atisDeliveryContext.productionRawWeatherUrl(
      { hostname: "btenner1013.github.io", pathname: "/kmem-ops-board/" },
      12345,
    ),
    "https://raw.githubusercontent.com/btenner1013/kmem-ops-board/main/weather.json?t=12345",
  );
  assert.equal(
    atisDeliveryContext.productionRawWeatherUrl(
      { hostname: "btenner1013.github.io", pathname: "/another-project/" },
      12345,
    ),
    "",
  );
  assert.equal(
    atisDeliveryContext.productionRawWeatherUrl(
      { hostname: "localhost", pathname: "/kmem-ops-board/" },
      12345,
    ),
    "",
  );
});

test("production replay selects the newer coherent Delta snapshot over delayed Pages Bravo", () => {
  const pagesBravo = atisDeliverySnapshot({
    letter: "B",
    reportTime: "0954",
    observedZ: "2026-09-10T09:54:00Z",
    updatedZ: "2026-09-10 10:45Z",
    metar: "PAGES BRAVO SNAPSHOT",
    arrRunways: "27",
    depRunways: "18R / 18C / 18L / 27",
    flow: "MIXED",
  });
  const rawDelta = atisDeliverySnapshot({
    letter: "D",
    reportTime: "1054",
    observedZ: "2026-09-10T10:54:00Z",
    updatedZ: "2026-09-10 10:55Z",
    metar: "RAW DELTA SNAPSHOT",
    arrRunways: "18L / 18R / 27",
    depRunways: "18R / 18C / 18L",
    flow: "MIXED",
  });

  const selected = atisDeliveryContext.selectAtisCatchupSnapshot(pagesBravo, rawDelta);
  assert.strictEqual(selected, rawDelta);
  assert.equal(selected.metar, "RAW DELTA SNAPSHOT");
  assert.equal(selected.arrRunways, "18L / 18R / 27");
  assert.equal(selected.depRunways, "18R / 18C / 18L");
  assert.equal(selected.flow, "MIXED");
});

test("ATIS delivery catch-up rejects duplicate, older, invalid, stale, and incoherent candidates", () => {
  const currentDelta = atisDeliverySnapshot({
    letter: "D",
    reportTime: "1054",
    observedZ: "2026-09-10T10:54:00Z",
    updatedZ: "2026-09-10 10:55Z",
    metar: "CURRENT DELTA",
    arrRunways: "18L / 18R / 27",
    depRunways: "18R / 18C / 18L",
    flow: "MIXED",
  });
  const common = {
    arrRunways: "18L / 18R / 27",
    depRunways: "18R / 18C / 18L",
    flow: "MIXED",
  };
  const candidates = [
    { ...currentDelta, metar: "DUPLICATE DELTA", allFeedsUpdatedZ: "2026-09-10 11:05Z" },
    atisDeliverySnapshot({
      ...common,
      letter: "C",
      reportTime: "1024",
      observedZ: "2026-09-10T10:24:00Z",
      updatedZ: "2026-09-10 11:05Z",
      metar: "OLDER CHARLIE",
    }),
    atisDeliverySnapshot({
      ...common,
      letter: "E",
      reportTime: "1104",
      observedZ: "2026-09-10T11:04:00Z",
      updatedZ: "2026-09-10 11:05Z",
      metar: "MISMATCHED ECHO",
      overrides: { atisReportIdentity: "F:1104Z" },
    }),
    atisDeliverySnapshot({
      ...common,
      letter: "E",
      reportTime: "1104",
      observedZ: "2026-09-10T11:04:00Z",
      updatedZ: "2026-09-10 11:05Z",
      metar: "NONCURRENT ECHO",
      overrides: { atisSourceIsCurrent: false },
    }),
    atisDeliverySnapshot({
      ...common,
      letter: "E",
      reportTime: "1104",
      observedZ: "2026-09-10T11:04:00Z",
      updatedZ: "2026-09-10 10:45Z",
      metar: "OLDER GENERATED SNAPSHOT",
    }),
    null,
  ];

  for (const candidate of candidates) {
    assert.strictEqual(
      atisDeliveryContext.selectAtisCatchupSnapshot(currentDelta, candidate),
      currentDelta,
    );
  }
});

test("raw-main ATIS catch-up is background-only, noncritical, and compares against latest displayed data", () => {
  const loaderSource = sourceBetween("async function loadRawAtisCatchup", "async function loadWeatherJson");
  const pageLoaderSource = sourceBetween("async function loadWeatherJson", "async function loadHostStatus");
  assert.match(loaderSource, /selectAtisCatchupSnapshot\(window\.kmemWeatherData\|\|\{\},candidate\)/);
  assert.match(loaderSource, /applyWeatherSnapshot\(candidate,\{resetCountdown:false,delivery:"repository"\}\)/);
  assert.match(loaderSource, /catch\(_error\)\{\s*return false;/);
  assert.doesNotMatch(loaderSource, /feedHealth|updateClockOffsetFromResponse|refreshRemaining\s*=/);
  assert.ok(
    pageLoaderSource.indexOf("applyWeatherSnapshot(data,{resetCountdown})") <
      pageLoaderSource.indexOf("queueMicrotask(loadRawAtisCatchup)"),
    "same-origin Pages snapshot must render before optional raw-main catch-up",
  );
  assert.match(indexHtml, /const RAW_ATIS_FETCH_TIMEOUT_MS=5000;/);
  assert.match(indexHtml, /let rawAtisFetchInFlight=false;/);
});

