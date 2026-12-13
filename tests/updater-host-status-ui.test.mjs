import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";


const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const fixedNow = Date.parse("2026-08-28T04:00:00Z");


function sourceBetween(startMarker, endMarker) {
  const start = indexHtml.indexOf(startMarker);
  const end = indexHtml.indexOf(endMarker, start);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  assert.ok(end > start, `missing end marker: ${endMarker}`);
  return indexHtml.slice(start, end);
}


const context = vm.createContext({
  getBoardNowMs: () => fixedNow,
  parseUpdatedZ: value => {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  },
});
vm.runInContext(
  sourceBetween("function hostHeartbeatState", "function updateSourceHealth") +
    "globalThis.hostHeartbeatState=hostHeartbeatState;" +
    "globalThis.renderHostHealth=renderHostHealth;",
  context,
);


function timestampMinutesAgo(minutes, extraSeconds = 0) {
  return new Date(fixedNow - minutes * 60000 - extraSeconds * 1000).toISOString();
}


function stateAt(minutes, overrides = {}, extraSeconds = 0) {
  return {
    ...context.hostHeartbeatState(
      {
        activeRole: "PRIMARY",
        heartbeatUtc: timestampMinutesAgo(minutes, extraSeconds),
        codeSyncStatus: "CURRENT",
        ...overrides,
      },
      fixedNow,
    ),
  };
}


function renderHost(data, ...sources) {
  const classes = [];
  const element = {
    className: "",
    textContent: "",
    title: "",
    classList: { add: value => classes.push(value) },
  };
  context.document = {
    getElementById: id => id === "hostHealth" ? element : null,
  };
  context.renderHostHealth(data, ...sources);
  return { element, classes };
}


test("host heartbeat uses exact 15- and 25-minute boundaries", () => {
  assert.equal(stateAt(0).status, "OK");
  assert.equal(stateAt(15).status, "OK");

  const delayed16 = stateAt(15, {}, 1);
  assert.equal(delayed16.status, "DELAYED");
  assert.equal(delayed16.detail, "16M");
  assert.equal(stateAt(25).status, "DELAYED");

  const missing26 = stateAt(25, {}, 1);
  assert.equal(missing26.status, "NO_HEARTBEAT");
  assert.equal(missing26.detail, "26M");
  assert.equal(stateAt(60).status, "NO_HEARTBEAT");
});


test("host heartbeat handles missing, malformed, and future timestamps safely", () => {
  for (const heartbeatUtc of [null, "", "not-a-time", "2026-08-28T04:01:00Z"]) {
    const state = {
      ...context.hostHeartbeatState({ activeRole: "PRIMARY", heartbeatUtc }, fixedNow),
    };
    assert.equal(state.status, "NO_HEARTBEAT");
    assert.equal(state.age, null);
  }
});


test("host heartbeat accepts only generic PRIMARY and BACKUP roles", () => {
  assert.equal(stateAt(5).role, "PRIMARY");
  assert.equal(stateAt(5, { activeRole: "BACKUP" }).role, "BACKUP");

  for (const activeRole of [null, "", "NONE", "DESKTOP-123", "PRIMARY-LAPTOP"]) {
    const state = stateAt(5, { activeRole });
    assert.equal(state.status, "NO_HEARTBEAT", String(activeRole));
    assert.equal(state.role, "NONE", String(activeRole));
    assert.equal(state.reason, "INVALID_ROLE", String(activeRole));
  }

  const rendered = renderHost({
    activeRole: "DESKTOP-123",
    heartbeatUtc: timestampMinutesAgo(5),
    codeSyncStatus: "CURRENT",
  });
  assert.equal(rendered.element.textContent, "HOST NO HEARTBEAT");
  assert.deepEqual(rendered.classes, ["host-no-heartbeat"]);
});


test("recent blocked code sync is distinct from feed and heartbeat age", () => {
  assert.equal(
    stateAt(5, { codeSyncStatus: "BLOCKED_DIRTY_WORKTREE" }).status,
    "CODE_SYNC_BLOCKED",
  );
  assert.equal(
    stateAt(26, { codeSyncStatus: "BLOCKED_DIRTY_WORKTREE" }).status,
    "NO_HEARTBEAT",
  );
});


test("host status fetch remains supplemental to weather and feed state", () => {
  assert.match(indexHtml, /id="hostHealth"/);
  assert.match(
    sourceBetween("async function refreshActiveData", "if(window.KmemClockSync)boardClock="),
    /Promise\.allSettled\(\[loadWeatherJson\(\),loadHostStatus\(\)\]\)/,
  );
  assert.doesNotMatch(
    sourceBetween("function updateSourceHealth", "function parseCaoDate"),
    /hostHeartbeat|host_status/i,
  );
  assert.match(indexHtml, /const WEATHER_REFRESH_SECONDS=300;/);
});


test("desktop and Getac footer grids preserve intrinsic edge content", () => {
  assert.match(
    indexHtml,
    /<div class="footer-left"><span id="hostHealth"[^>]*>HOST CHECKING<\/span><span class="feed-sep">\|<\/span><span class="data-updated-compact">DATA UPDATED:/,
  );
  assert.match(
    indexHtml,
    /\.footer\{\s*display:grid;\s*grid-template-columns:max-content minmax\(0,1fr\) max-content;/,
  );
  assert.match(
    indexHtml,
    /body\.getac-preset \.footer\{[^}]*grid-template-columns:max-content minmax\(0,1fr\) max-content !important;/,
  );
});


const report=(minutes, activeRole="PRIMARY")=>({activeRole,heartbeatUtc:timestampMinutesAgo(minutes)});

test("identical ATIS is not required to diagnose a newer valid main heartbeat", () => {
  const sameAtis={atisObservedZ:"2026-12-13T19:54:00Z"};
  const result=renderHost({...report(41),...sameAtis},{...report(10),...sameAtis},true);
  assert.equal(result.element.textContent,"PAGES DELAYED 41M");
  assert.deepEqual(result.classes,["host-pages-delayed"]);
  assert.match(result.element.title,/Fresh GitHub main heartbeat/);
});

test("a confirmed old main heartbeat retains the missing host warning", () => {
  assert.equal(renderHost(report(41),report(41),true).element.textContent,"HOST NO HEARTBEAT 41M");
  assert.equal(renderHost(report(41),report(11,"BACKUP"),true).element.textContent,"PAGES DELAYED 41M");
  assert.equal(renderHost(report(10,"BACKUP"),report(10,"BACKUP"),true).element.textContent,"HOST OK [BACKUP]");
  assert.equal(renderHost(report(10),null,true).element.textContent,"HOST OK [PRIMARY]");
});

test("unknown or older main is not proof of a host outage", () => {
  assert.equal(renderHost(report(41),null,true).element.textContent,"HOST UNVERIFIED");
  assert.equal(renderHost(report(41),report(42),true).element.textContent,"HOST UNVERIFIED");
  assert.equal(renderHost(null,report(-1),true).element.textContent,"HOST UNVERIFIED");
  assert.equal(renderHost(null,report(10),true).element.textContent,"PAGES DELAYED");
});

test("public board verifies a stale Pages heartbeat, then clears the warning on recovery", async () => {
  const requests=[];
  let pages=report(41);
  const node={classList:{add(){}},textContent:""};
  const page=vm.createContext({
    getBoardNowMs:()=>fixedNow, parseUpdatedZ:context.parseUpdatedZ, Date,
    window:{location:{hostname:"btenner1013.github.io", pathname:"/kmem-ops-board/"}},
    document:{getElementById:()=>node}, AbortController, setTimeout, clearTimeout,
    fetch:async url=>{
      requests.push(url);
      return {ok:true,json:async()=>url.startsWith("host_status.json")?pages:report(10)};
    },
  });
  vm.runInContext(
    indexHtml.match(/^const PRODUCTION_RAW_HOST_STATUS_URL=.*$/m)[0]+
    sourceBetween("function productionRawWeatherUrl","function setAtisDisplay")+
    sourceBetween("function hostHeartbeatState","function updateSourceHealth")+
    sourceBetween("async function fetchBoardHeartbeat","const WEATHER_REFRESH_SECONDS")+
    "this.load=loadHostStatus;",
    page,
  );
  await page.load();
  assert.equal(node.textContent,"PAGES DELAYED 41M");
  assert.match(requests[1],/^https:\/\/raw\.githubusercontent\.com\/btenner1013\/kmem-ops-board\/main\/host_status\.json\?t=/);
  pages=report(5);
  await page.load();
  assert.equal(node.textContent,"HOST OK [PRIMARY]");
  assert.equal(requests.length,3);
});

const incidentNow=Date.parse("2026-12-13T20:36:00Z");
const publishedIncident={
  allFeedsUpdatedZ:"2026-12-13 19:55Z",
  metarObservedZ:"2026-12-13T19:35:00Z",
  metar:"SPECI KMEM 131935Z 06005KT 10SM -RA BKN014",
  taf:"TAF KMEM 131721Z 1318/1424 08007KT 6SM -SHRA BR OVC007",
  atisText:"MEM ATIS INFO E 1954Z.",
  atisObservedZ:"2026-12-13T19:54:00Z",
  atisSourceIsCurrent:true,
  milNotamUpdatedZ:"2026-12-13 19:55:53Z",
  milNotamFetchStatus:"OK",milNotamRawStatus:"Success",
  runwayClosureNotams:[],
};
const repoIncident={
  ...publishedIncident,
  allFeedsUpdatedZ:"2026-12-13 20:25Z",
  metarObservedZ:"2026-12-13T19:54:00Z",
  metar:"METAR KMEM 131954Z 09007KT 9SM -RA BKN010",
  milNotamUpdatedZ:"2026-12-13 20:26:16Z",
  runwayClosureNotams:[{number:"12/171",effectiveStart:"202612141400",effectiveEnd:"202612142030"}],
};
const parseSnapshotTime=value=>{
  const d=new Date(value);
  return Number.isNaN(d.getTime())?null:d;
};
const repositorySelection=sourceBetween("function weatherSnapshotTimeMs","function validatedAtisObservedMs")+
  sourceBetween("const PAGES_SNAPSHOT_DELAY_MS","function productionRawWeatherUrl");
function createRepositoryContext(){
  const c=vm.createContext({
    getBoardNowMs:()=>incidentNow, parseUpdatedZ:parseSnapshotTime,
    validatedAtisObservedMs:d=>{
      const timestamp=parseSnapshotTime(d?.atisObservedZ);
      return timestamp&&d.atisText?.includes(timestamp.toISOString().slice(11,16).replace(":","")+"Z")?timestamp.getTime():null;
    },
  });
  vm.runInContext(repositorySelection+"this.select=selectRepositoryWeatherSnapshot;this.delayed=pagesWeatherNeedsFallback;",c);
  return c;
}

test("a stale Pages snapshot yields to fresh METAR and NOTAMs with unchanged ATIS", ()=>{
  const c=createRepositoryContext();
  assert.equal(c.delayed(publishedIncident),true);
  assert.equal(c.delayed(repoIncident),false);
  assert.equal(c.select(publishedIncident,repoIncident),repoIncident);
  assert.equal(c.select({},repoIncident),repoIncident);
  assert.equal(c.select(repoIncident,publishedIncident),repoIncident);
});

test("fresh-looking but incomplete, invalid, future, or regressing snapshots never replace Pages",()=>{
  const c=createRepositoryContext();
  for (const patch of [
    {allFeedsUpdatedZ:"2026-12-13 20:19Z"},
    {allFeedsUpdatedZ:"2026-12-13 20:39Z"},
    {metar:"METAR KJFK 131954Z 09007KT 9SM -RA"},
    {metar:"METAR KMEM 131754Z 09007KT 9SM -RA",metarObservedZ:"2026-12-13T17:54:00Z"},
    {taf:"TAF KMEM 131600Z 1316/1418 08007KT 6SM -SHRA BR OVC007"},
    {taf:"TAF KMEM 131721Z 1318/1320 08007KT 6SM -SHRA BR OVC007"},
    {milNotamUpdatedZ:"2026-12-13 19:25:16Z"},
    {milNotamFetchStatus:"FAILED"}, {runwayClosureNotams:null},
    {atisText:"MEM ATIS INFO E 1954Z.",atisObservedZ:"2026-12-13T19:53:00Z"},
  ]) assert.equal(c.select(publishedIncident,{...repoIncident,...patch}),publishedIncident,JSON.stringify(patch));
});

test("board refresh picks the repository and will not flash older Pages on the next refresh",async ()=>{
  const c=createRepositoryContext();
  const applications=[];
  let servedPages=publishedIncident;
  Object.assign(c,{
    AbortController,setTimeout,clearTimeout,Date,
    window:{location:{hostname:"btenner1013.github.io",pathname:"/kmem-ops-board/"}},
    productionRawWeatherUrl:()=>"https://raw.githubusercontent.com/test/weather.json",
    fetch:async url=>({ok:true,json:async()=>url.startsWith("weather.json")?servedPages:repoIncident}),
    applyWeatherSnapshot(data,opts){applications.push([data,opts.delivery||"pages"]);c.window.kmemWeatherData=data;},
    queueMicrotask(fn){ c.pending=fn; },
    selectAtisCatchupSnapshot:d=>d,
  });
  vm.runInContext(
    sourceBetween("async function loadRawAtisCatchup","async function fetchBoardHeartbeat")+
    "let weatherFetchInFlight=false,weatherFetchResetsCountdown=false,rawAtisFetchInFlight=false,fullRefreshPending=false,refreshRemaining=300;const WEATHER_REFRESH_SECONDS=300,WEATHER_FETCH_TIMEOUT_MS=100,RAW_ATIS_FETCH_TIMEOUT_MS=100;this.refresh=loadWeatherJson;",c,
  );
  await c.refresh(); await c.pending();
  assert.deepEqual(applications.map(([d,source])=>[d.allFeedsUpdatedZ,source]),[["2026-12-13 19:55Z","pages"],["2026-12-13 20:25Z","repository"]]);
  await c.refresh(); await c.pending();
  assert.equal(applications.length,2);
  servedPages=repoIncident;
  await c.refresh(); await c.pending();
  assert.equal(applications.at(-1)[1],"pages");
});
