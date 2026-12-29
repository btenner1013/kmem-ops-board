import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { selectWeatherSnapshot, WEATHER_REPOSITORY_URL } from "../weather-snapshot.js";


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

test("verified repository heartbeat keeps the normal role and title when Pages is late", () => {
  const sameAtis={atisObservedZ:"2026-12-13T19:54:00Z"};
  const result=renderHost({...report(41),...sameAtis},{...report(10),...sameAtis},true);
  assert.equal(result.element.textContent,"HOST OK [PRIMARY]");
  assert.deepEqual(result.classes,["host-ok"]);
  assert.doesNotMatch(result.element.title,/Pages|delay/i);
  assert.doesNotMatch(indexHtml,/PAGES DELAYED|host-pages-delayed/);
});

test("a confirmed old main heartbeat retains the missing host warning", () => {
  assert.equal(renderHost(report(41),report(41),true).element.textContent,"HOST NO HEARTBEAT 41M");
  assert.equal(renderHost(report(41),report(11,"BACKUP"),true).element.textContent,"HOST OK [BACKUP]");
  assert.equal(renderHost(report(41),report(20),true).element.textContent,"HOST DELAYED 20M");
  assert.equal(renderHost(report(41),{...report(10),codeSyncStatus:"BLOCKED"},true).element.textContent,"HOST CODE SYNC BLOCKED");
  assert.equal(renderHost(report(10,"BACKUP"),report(10,"BACKUP"),true).element.textContent,"HOST OK [BACKUP]");
  assert.equal(renderHost(report(10),null,true).element.textContent,"HOST OK [PRIMARY]");
});

test("unknown or older main is not proof of a host outage", () => {
  assert.equal(renderHost(report(41),null,true).element.textContent,"HOST UNVERIFIED");
  assert.equal(renderHost(report(41),report(42),true).element.textContent,"HOST UNVERIFIED");
  assert.equal(renderHost(null,report(-1),true).element.textContent,"HOST UNVERIFIED");
  assert.equal(renderHost(null,report(10),true).element.textContent,"HOST OK [PRIMARY]");
  assert.equal(renderHost(null,report(10,"BACKUP"),true).element.textContent,"HOST OK [BACKUP]");
});

test("Dec 29 delayed delivery logs the independent timestamps and preserves genuine host warnings", async () => {
  const requests=[],logs=[];
  const old={activeRole:"PRIMARY",heartbeatUtc:"2026-12-29T15:16:13Z"};
  const latest={activeRole:"PRIMARY",heartbeatUtc:"2026-12-29T15:36:33Z"};
  let pages=old,main=old,now=Date.parse("2026-12-29T15:35:00Z");
  const node={classList:{add(){}},textContent:""};
  const page=vm.createContext({
    getBoardNowMs:()=>now, parseUpdatedZ:context.parseUpdatedZ, Date,
    console:{debug:(...args)=>logs.push(args)},
    window:{location:{hostname:"btenner1013.github.io", pathname:"/kmem-ops-board/"}},
    document:{getElementById:()=>node}, AbortController, setTimeout, clearTimeout,
    fetch:async url=>{
      requests.push(url);
      return {ok:true,json:async()=>url.startsWith("host_status.json")?pages:main};
    },
  });
  vm.runInContext(
    indexHtml.match(/^const PRODUCTION_RAW_HOST_STATUS_URL=.*$/m)[0]+
    sourceBetween("function isProductionBoard","function setAtisDisplay")+
    sourceBetween("function hostHeartbeatState","function updateSourceHealth")+
    sourceBetween("async function fetchBoardHeartbeat","const WEATHER_REFRESH_SECONDS")+
    "this.load=loadHostStatus;",
    page,
  );
  await page.load();
  assert.equal(node.textContent,"HOST DELAYED 19M");
  assert.equal(logs.length,0);
  assert.match(requests[1],/^https:\/\/raw\.githubusercontent\.com\/btenner1013\/kmem-ops-board\/main\/host_status\.json\?t=/);
  now=Date.parse("2026-12-29T15:37:05Z");
  main=latest;
  await page.load();
  assert.equal(node.textContent,"HOST OK [PRIMARY]");
  assert.equal(logs.length,1);
  assert.match(logs[0][0],/heartbeat ahead of Pages/);
  assert.deepEqual({...logs[0][1]},{pagesZ:old.heartbeatUtc,repositoryZ:latest.heartbeatUtc,role:"PRIMARY"});
  page.renderHostHealth(...page.window.kmemHostCheck);
  assert.equal(logs.length,1);
  pages=latest;
  await page.load();
  assert.equal(node.textContent,"HOST OK [PRIMARY]");
  assert.equal(requests.length,5);
  assert.equal(logs.length,1);
});

const snapshotNow = Date.parse("2026-12-13T20:35:00Z");
const pagesSnapshot = {
  allFeedsUpdatedZ: "2026-12-13 20:25Z",
  metar: "METAR KMEM 131954Z 09007KT 9SM R36L/1600V2200FT -RA BKN010 04/02 A2975",
  metarObservedZ: "2026-12-13T19:54:00Z",
  metarFetchStatus: "OK",
  taf: "TAF KMEM 131721Z 1318/1424 08007KT 6SM -SHRA BR OVC007",
  atisText: "MEM ATIS INFO Z 1954Z. 09007KT 9SM R36L/1000V1200FT.",
  atisObservedZ: "2026-12-13T19:54:00Z",
  atisReportIdentity: "Z:1954Z",
  atisSourceIsCurrent: true,
  atisFetchStatus: "OK",
  obsSource: "METAR",
  obsFieldSources: {wind:"METAR",tempDp:"METAR",altimeter:"METAR",visibility:"METAR",ceiling:"METAR"},
  windDisplay: "09007KT", windDirDeg: 90, windSpeedKt: 7, windGustKt: null,
  tempDpDisplay: "04/02", tempC: 4, dewpointC: 2,
  altimeter: "29.75", altimeterRaw: 29.75,
  visibilityDisplay: "9 SM", visibilitySm: 9,
  ceilingDisplay: "1000 FT", ceilingFt: 1000,
  wxAlerts: [{code:"-RA"}], wxAlertText: "-RA METAR", wxAlertVisible: true,
};
const repoSnapshot = {
  ...pagesSnapshot,
  allFeedsUpdatedZ: "2026-12-13 20:30Z",
  metar: "SPECI KMEM 132029Z 09007KT 3SM R36L/0800V1500FT BR BKN006 04/02 A2975",
  metarObservedZ: "2026-12-13T20:29:00Z",
  visibilityDisplay: "3 SM", visibilitySm: 3,
  ceilingDisplay: "600 FT", ceilingFt: 600,
  wxAlerts: [{code:"BR"}], wxAlertText:"BR METAR",
};

test("a newer complete repository snapshot wins even when Pages is only one cycle behind and ATIS is unchanged", () => {
  assert.equal(selectWeatherSnapshot(pagesSnapshot,repoSnapshot,snapshotNow),repoSnapshot);
  assert.equal(selectWeatherSnapshot(repoSnapshot,pagesSnapshot,snapshotNow),repoSnapshot);
  assert.equal(selectWeatherSnapshot(repoSnapshot,{...repoSnapshot},snapshotNow),repoSnapshot);
  assert.equal(selectWeatherSnapshot(null,repoSnapshot,snapshotNow),repoSnapshot);
});

test("METAR order uses full UTC time, COR, then SPECI and accepts a correction that omits RVR", () => {
  const atSameTime = {
    ...repoSnapshot,
    metar: repoSnapshot.metar.replace("SPECI","METAR"),
  };
  assert.equal(selectWeatherSnapshot(atSameTime,repoSnapshot,snapshotNow),repoSnapshot);
  const corrected = {
    ...atSameTime,
    metar: atSameTime.metar.replace("09007KT","COR 09007KT").replace("R36L/0800V1500FT ",""),
  };
  assert.equal(selectWeatherSnapshot(repoSnapshot,corrected,snapshotNow),corrected);
  const delayedOriginal = {...repoSnapshot,allFeedsUpdatedZ:"2026-12-13 20:34Z"};
  assert.equal(selectWeatherSnapshot(corrected,delayedOriginal,snapshotNow),corrected);
  const lateHourly = {...pagesSnapshot,allFeedsUpdatedZ:"2026-12-13 20:35Z"};
  assert.equal(selectWeatherSnapshot(corrected,lateHourly,snapshotNow),corrected);
});

test("ATIS wrap and older reports cannot roll back weather, including after an outage", () => {
  const alpha = {
    ...repoSnapshot,
    atisReportIdentity: "A:1954Z",
    atisText: repoSnapshot.atisText.replace("INFO Z","INFO A"),
  };
  assert.equal(selectWeatherSnapshot(repoSnapshot,alpha,snapshotNow),alpha);
  const regressed = {...repoSnapshot,allFeedsUpdatedZ:"2026-12-13 20:35Z"};
  assert.equal(selectWeatherSnapshot(alpha,regressed,snapshotNow),alpha);
  const retained = {...alpha,allFeedsUpdatedZ:"2026-12-13 20:35Z",atisFetchStatus:"USED_LAST_GOOD",atisSourceIsCurrent:false};
  assert.equal(selectWeatherSnapshot(alpha,retained,snapshotNow),retained);
  assert.equal(selectWeatherSnapshot(null,retained,snapshotNow + 3600_000).atisObservedZ,alpha.atisObservedZ);
});

test("foreign, partial, future, and internally inconsistent snapshots lose to Pages", () => {
  for(const patch of [
    {allFeedsUpdatedZ:"2026-12-13 20:39Z"},
    {allFeedsUpdatedZ:"2026-02-31 20:30Z"},
    {metar:repoSnapshot.metar.replace("KMEM","KJFK")},
    {metarObservedZ:"2026-12-13T20:28:00Z"},
    {metar:"SPECI KMEM 132029Z NIL"},
    {atisReportIdentity:"C:1954Z"},
    {atisObservedZ:"2026-12-13T19:53:00Z"},
    {windSpeedKt:undefined},
    {obsFieldSources:{}},
    {wxAlerts:null},
  ]) assert.equal(selectWeatherSnapshot(pagesSnapshot,{...repoSnapshot,...patch},snapshotNow),pagesSnapshot);
  assert.equal(selectWeatherSnapshot(pagesSnapshot,{metar:repoSnapshot.metar},snapshotNow),pagesSnapshot);
});

function boardWeatherHarness(storage=new Map()){
  const applications=[];
  const weatherSignalUpdates=[];
  const serving={pages:pagesSnapshot,repository:repoSnapshot};
  const requests=[];
  const c=vm.createContext({
    AbortController,setTimeout,clearTimeout,Date,JSON,console:{warn(){},debug(){},error(){}},Event,
    window:{location:{hostname:"btenner1013.github.io",pathname:"/kmem-ops-board/"}},
    document:{dispatchEvent(){},getElementById:()=>({})},
    localStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)},
    weatherSnapshotModule:Promise.resolve({selectWeatherSnapshot,WEATHER_REPOSITORY_URL}),
    getBoardNowMs:()=>snapshotNow,
    fetch:async url=>{
      const delivery=url.startsWith("weather.json")?"pages":"repository";
      requests.push(delivery);
      return {ok:serving[delivery]!==null,status:503,json:async()=>serving[delivery]};
    },
    applyWeatherSnapshot(data,{delivery,notams}){
      applications.push({data,delivery});
      c.window.kmemWeatherData=data;
      c.window.kmemNotamData=notams;
      c.window.kmemWeatherDelivery=delivery;
      c.window.kmemWeatherFetchFailed=false;
    },
    updateStaleWarning(){},updateSourceHealth(){},
    updateWindShear(data){weatherSignalUpdates.push([data.metarObservedZ,c.window.kmemWeatherFetchFailed]);},
  });
  vm.runInContext(
    sourceBetween("function isProductionBoard","function setAtisDisplay")+
    sourceBetween("function notamNumberFromItem","function collectInactiveNotamTargets")+
    sourceBetween("async function fetchWeatherSnapshot","async function fetchBoardHeartbeat")+
    `let weatherFetchInFlight=false,weatherFetchResetsCountdown=false,fullRefreshPending=false,refreshRemaining=300;
    const WEATHER_REFRESH_SECONDS=300,WEATHER_FETCH_TIMEOUT_MS=100,REPOSITORY_WEATHER_FETCH_TIMEOUT_MS=100,WEATHER_SNAPSHOT_STORAGE_KEY="weather";
    this.refresh=loadWeatherJson;`,c,
  );
  return {c,storage,applications,weatherSignalUpdates,serving,requests};
}

test("Board applies the complete winning snapshot once, and slower Pages cannot roll it back on reload or reconnect", async () => {
  const first=boardWeatherHarness();
  assert.equal(await first.c.refresh(),true);
  assert.deepEqual(first.requests,["pages","repository"]);
  assert.deepEqual(first.applications,[{data:repoSnapshot,delivery:"repository"}]);
  assert.equal(first.applications[0].data.visibilitySm,3);
  assert.equal(first.applications[0].data.wxAlertText,"BR METAR");
  await first.c.refresh({resetCountdown:false});
  assert.equal(first.applications.length,1);

  const reload=boardWeatherHarness(first.storage);
  reload.serving.repository=null;
  assert.equal(await reload.c.refresh(),true);
  assert.deepEqual(reload.applications,[{data:repoSnapshot,delivery:"repository"}]);
  reload.serving.pages=null;
  assert.equal(await reload.c.refresh({resetCountdown:false}),false);
  assert.equal(reload.c.window.kmemWeatherData.metarObservedZ,repoSnapshot.metarObservedZ);
  reload.serving.pages=pagesSnapshot;
  assert.equal(await reload.c.refresh({resetCountdown:false}),true);
  assert.equal(reload.applications.length,1);
  assert.deepEqual(reload.weatherSignalUpdates,[[repoSnapshot.metarObservedZ,true],[repoSnapshot.metarObservedZ,false]]);
  assert.match(indexHtml,/addEventListener\("online",\(\)=>\{ loadWeatherJson/);
  assert.match(indexHtml,/if\(event.persisted\)loadWeatherJson/);
});

test("Board can start with valid Pages and only applies a later valid whole snapshot", async () => {
  const h=boardWeatherHarness();
  h.serving.repository={metar:repoSnapshot.metar};
  assert.equal(await h.c.refresh(),true);
  assert.deepEqual(h.applications,[{data:pagesSnapshot,delivery:"pages"}]);
  h.serving.repository=repoSnapshot;
  assert.equal(await h.c.refresh({resetCountdown:false}),true);
  assert.deepEqual(h.applications.at(-1),{data:repoSnapshot,delivery:"repository"});
});

test("a later weather publish cannot remove a closure using an earlier or unconfirmed NOTAM acquisition",async()=>{
  const active={...pagesSnapshot,milNotamFetchStatus:"OK",milNotamRawStatus:"Success",milNotamSource:"FAA_NMS_STAGING",
    milNotamUpdatedZ:"2026-12-13 20:24:45Z",runwayClosureNotamCount:1,
    runwayClosureNotams:[{number:"12/335",text:"RWY 18R/36L CLSD",effectiveStart:"202612131400",effectiveEnd:"202612132130"}]};
  const clear={...active,...repoSnapshot,runwayClosureNotams:[],runwayClosureNotamCount:0,milNotamUpdatedZ:"2026-12-13 20:29:16Z"};
  for(const bad of [{milNotamUpdatedZ:"2026-12-13 20:14:03Z"},{milNotamUpdatedZ:"2026-12-13 21:35:00Z"},
    {milNotamFetchStatus:"FAILED"},{milNotamSource:"CACHE"},{milNotamRawStatus:"ERROR"},
    {runwayClosureNotamCount:1},{runwayClosureNotams:null},{runwayClosureNotams:[{}],runwayClosureNotamCount:1}]){
    const first=boardWeatherHarness();
    const later={...clear,...bad};
    Object.assign(first.serving,{pages:active,repository:later});
    assert.equal(await first.c.refresh(),true);
    assert.equal(first.c.window.kmemWeatherData,later);
    assert.equal(first.c.window.kmemNotamData,active);
    const reload=boardWeatherHarness(first.storage);
    Object.assign(reload.serving,{pages:later,repository:null});
    assert.equal(await reload.c.refresh(),true);
    assert.deepEqual(reload.c.window.kmemNotamData,active);
    assert.deepEqual(reload.c.window.kmemWeatherData,later);
    reload.serving.repository=clear;
    assert.equal(await reload.c.refresh(),true);
    assert.equal(reload.c.window.kmemNotamData,clear);
    assert.deepEqual(reload.c.window.kmemWeatherData,later);
    assert.deepEqual(JSON.parse(reload.storage.get("weather")).notams,clear);
  }
});
