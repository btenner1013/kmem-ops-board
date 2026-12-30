// On-demand archive searches only. Never call a current forecast or a live ATIS
// endpoint to answer a historical query.
import {
  buildIemMetarUrl, filterAndSortReports, parseAtisHistoryPayload, parseIemMetarCsv,
  parseNwsTafProduct, resolveStationTimeZone,
} from "./aviation-weather-lookup-core.js";
import { meteogramCalendarDayRange, meteogramCustomRange } from "./weather-meteogram-print.js";

const HOUR = 3600000, DAY = 24 * HOUR;
const IEM = "https://mesonet.agron.iastate.edu";
const cache = new Map();
const cooldown = new Map();
const clock = ms => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);

export function calendarDate(ms, timeZone) {
  if (!timeZone || timeZone === "UTC") return isoDay(ms);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year:"numeric", month:"2-digit", day:"2-digit",
  }).formatToParts(ms);
  return ["year","month","day"].map(key => parts.find(p => p.type === key).value).join("-");
}

export function historyBounds(station, range, now, selection = {}) {
  const t = +now, floor = t - 30 * DAY;
  const timeZone = selection.timeMode === "Z" ? "UTC" : resolveStationTimeZone(station) || "UTC";
  const timeMode = timeZone === "UTC" ? "Z" : "LOCAL";
  const warnings = [];
  if (["168","336","720"].includes(range)) {
    return { startMs: t - Number(range)*HOUR, endMs: t + 1, timeZone, warnings };
  }
  const today = calendarDate(t, timeZone);
  let input;
  if (range === "custom") {
    const [startDate,startTime] = String(selection.start || "").split("T");
    const [endDate,endTime] = String(selection.end || "").split("T");
    input = meteogramCustomRange({ startDate, startTime, endDate, endTime, timeMode, timeZone });
  } else {
    const date = range === "today" ? today : range === "yesterday"
      ? isoDay(Date.parse(today+"T00:00Z") - DAY) : selection.date;
    input = meteogramCalendarDayRange({ date, timeMode, timeZone });
  }
  if (!input.ok) throw new RangeError(input.error);
  const start = Date.parse(input.startZ), end = Date.parse(input.endZ);
  if (start > t || end <= floor || (range === "custom" && (start < floor || end > t + 1))) {
    throw new RangeError("Choose times within the past 30 days, ending no later than now.");
  }
  if (start < floor) warnings.push("First day clipped to the rolling 30-day limit.");
  return { startMs: Math.max(floor,start), endMs: Math.min(t+1,end), timeZone,
    warnings: warnings.concat(input.warnings || []) };
}

// Small session cache. Failed, aborted and quota responses are never cached.
// Bound decoded memory independently of compression and the report count.
async function read(url, {fetchImpl, signal}) {
  const key = String(url), origin = new URL(key).origin;
  const saved = cache.get(key);
  if (signal?.aborted) throw new Error("Search cancelled.");
  if (saved?.until > Date.now() && saved.fetchImpl === fetchImpl) return saved.text;
  if (cooldown.get(origin) > Date.now()) throw new Error("Source rate limited. Try again later.");
  const response = await fetchImpl(key, { signal, cache:"no-store", redirect:"error" });
  const retry = response.headers?.get?.("retry-after");
  if (response.status === 429 || (!response.ok && retry)) {
    const until = retry && /^\d+$/.test(retry) ? Date.now()+Number(retry)*1000 : Date.parse(retry);
    cooldown.set(origin, Math.max(cooldown.get(origin)||0, Date.now()+60000, until || 0));
    throw new Error("Source rate limited. Try again later.");
  }
  if (!response.ok) throw new Error("Archive unavailable (HTTP " + response.status + ").");
  const text = response.text ? await response.text() : JSON.stringify(await response.json());
  if (text.length > 4000000 || !text.trim() || /^<(!doctype|html)/i.test(text.trim()))
    throw new Error("Unexpected archive response.");
  if (signal?.aborted) throw new Error("Search cancelled.");
  cache.delete(key);
  cache.set(key, {text, fetchImpl, until:Date.now()+90000});
  let size = 0;
  for (const k of [...cache.keys()].reverse()) {
    size += cache.get(k).text.length;
    if (size > 5000000) cache.delete(k);
  }
  while (cache.size > 32) cache.delete(cache.keys().next().value);
  return text;
}

function coverage(reports, range, product, earliest, notes) {
  const { startMs, endMs, timeZone } = range;
  const times = reports.map(r => Date.parse(r.timestamp)).sort((a,b)=>a-b);
  const gaps = [];
  const threshold = (product === "TAF" ? 8 : product === "ATIS" ? 1 : 2.5) * HOUR;
  const edges = [startMs,...times,endMs];
  for (let i=1;i<edges.length;i++) {
    if (edges[i]-edges[i-1] > threshold+1) gaps.push(clock(edges[i-1])+" – "+clock(edges[i]));
  }
  const first = earliest || (times.length ? new Date(times[0]).toISOString() : "");
  const detail = [
    first && (earliest ? "Archive from " : "First in range ") + clock(Date.parse(first)),
    times.length ? "Last " + clock(times.at(-1)) : "No coverage confirmed for these dates",
    gaps.length ? gaps.length + " report gaps over " + threshold/HOUR + "h" : "",
    ...range.warnings, ...notes,
  ].filter(Boolean).join(" · ");
  return { state:reports.length?"success":"unavailable", headline:reports.length?"":"HISTORY UNAVAILABLE",
    reports, detail, partialFailures:notes.length, coverage:{first, gaps, timeZone, startMs,endMs} };
}

function queryBounds(range) {
  // Provider endpoints have minute resolution. Filter the decoded timestamps
  // against the exact half-open user interval again after receipt.
  const format = ms => new Date(ms).toISOString().replace(".000Z","Z");
  return [format(Math.floor(range.startMs/60000)*60000),format(Math.ceil(range.endMs/60000)*60000)];
}

// IEM can archive an extra bulletin that its processed overview omits.
// The raw DDHHMMZ is sufficient only when exactly one UTC date fits.
function unindexedIssue(stamp, window) {
  const candidates=[];
  const dd=Number(stamp.slice(0,2)), hh=Number(stamp.slice(2,4)), mm=Number(stamp.slice(4,6));
  if(hh>23 || mm>59)return null;
  for(let day=Math.floor(window.startMs/DAY)*DAY;day<window.endMs;day+=DAY){
    const ms=day+hh*HOUR+mm*60000;
    if(new Date(day).getUTCDate()===dd && ms>=window.startMs && ms<window.endMs)
      candidates.push(new Date(ms).toISOString());
  }
  return candidates.length===1?candidates[0]:null;
}

async function tafHistory(args, window, notes) {
  const {station, signal} = args;
  const [sts,ets] = queryBounds(window);
  const index = new URL("/api/1/nws/taf_overview.json",IEM);
  index.search = new URLSearchParams({station,sts,ets});
  const data = JSON.parse(await read(index,args)).data;
  if (!Array.isArray(data) || data.length>4000) throw new Error("Unexpected TAF index.");
  const rows = data.filter(r=>r.station===station && Date.parse(r.utc_issued)>=window.startMs &&
    Date.parse(r.utc_issued)<window.endMs).sort((a,b)=>Date.parse(b.utc_issued)-Date.parse(a.utc_issued));
  const reports = [];
  const ids = new Map();
  for (const r of rows) {
    const id = String(r.product_id||"");
    const match = id.match(/^(\d{12})-([A-Z0-9]{4})-([A-Z0-9]{6})-(TAF[A-Z0-9]{3})(?:-([A-Z]{3}))?$/);
    if (!match) continue;
    const [,ymdhm,office,wmo,pil,suffix] = match;
    const key = [wmo,office,ymdhm.slice(-6),suffix||"",pil].join(" ");
    if (!ids.has(key)) ids.set(key,[]);
    ids.get(key).push(r);
  }
  // One bounded raw bulletin download per identified station product. Match
  // WMO identifiers to the index for exact months, corrections and AMDs.
  const products = new Set([...ids.keys()].map(k=>k.split(" ").at(-1)));
  const matched = new Set();
  for (const pil of [...products].slice(0,2)) {
    const url = new URL("/cgi-bin/afos/retrieve.py",IEM);
    url.search = new URLSearchParams({pil,sdate:sts,edate:ets,fmt:"text",order:"desc",limit:"1000"});
    try {
      const text = await read(url,args);
      for (const item of text.split("\x03").slice(0,1000)) {
        const header = item.match(/^([A-Z0-9]{6}) +([A-Z0-9]{4}) +(\d{6})(?: +([A-Z]{3}))? *\r*\n(TAF[A-Z0-9]{3})\b/m);
        if (!header) continue;
        const key = header.slice(1).map(x=>x||"").join(" ");
        const choices = ids.get(key);
        if (!choices?.length) {
          const rawStamp = item.match(new RegExp("\\b"+station+"\\s+(\\d{6})Z\\b"))?.[1];
          const issuanceTime = rawStamp===header[3] && unindexedIssue(rawStamp,window);
          if(issuanceTime){
            const extra = parseNwsTafProduct(item,{issuanceTime},station);
            if(extra)reports.push(extra);
          }
          continue;
        }
        const row = choices.find(r=>!matched.has(r.product_id)) || (choices.length===1?choices[0]:null);
        if (!row) continue;
        const report = parseNwsTafProduct(item,{...row,issuanceTime:row.utc_issued},station);
        if (report) {reports.push(report);matched.add(row.product_id);}
      }
    } catch (error) {
      if (signal?.aborted || cooldown.get(IEM)>Date.now()) {notes.push(error.message);break;}
    }
  }
  const missing = [...new Map(rows.filter(r=>!matched.has(r.product_id)).map(r=>[r.product_id||r.text_href,r])).values()];
  // Bound fallback work even on malformed or incomplete bulk responses.
  // A user can narrow the date window to inspect a particular missing day.
  let unresolved = missing.length;
  for(let i=0;i<Math.min(12,missing.length)&&!signal?.aborted&&!(cooldown.get(IEM)>Date.now());i+=3){
    await Promise.all(missing.slice(i,i+3).map(async r=>{
      try {
        const detail = new URL(r.text_href,IEM);
        if(detail.origin!==IEM || !/^\/api\/1\/nwstext\/[A-Z0-9_-]+$/i.test(detail.pathname))return;
        const report = parseNwsTafProduct(await read(detail,args),{...r,issuanceTime:r.utc_issued},station);
        if(report){reports.push(report);unresolved--;}
      } catch { /* Remaining omissions are reported below. */ }
    }));
  }
  if (unresolved) notes.push(unresolved+" TAF details unavailable. Narrow the dates to retry.");
  if (cooldown.get(IEM)>Date.now() && !notes.some(n=>n.includes("rate limited"))) notes.push("Source rate limited. Try again later.");
  return reports;
}

export async function lookupHistory(args, range) {
  const {station, product, baseUrl, now} = args;
  const window = historyBounds(station,range,now,args.selection);
  let reports = [], earliest = "";
  const notes = [];
  if (product==="ATIS") {
    if (station!=="KMEM") return {state:"unsupported",headline:"HISTORICAL ATIS UNAVAILABLE",
      detail:"No verified ATIS archive for this station.",reports:[]};
    const url = new URL("./atis_history.json",baseUrl);
    const archive = parseAtisHistoryPayload(JSON.parse(await read(url,args)),station);
    if (!archive.valid) throw new Error("KMEM archive unavailable.");
    reports = archive.reports;
    earliest = reports.map(r=>r.timestamp).filter(t=>Date.parse(t)<=+now && Date.parse(t)>=+now-30*DAY).sort()[0] || "";
  } else if(product==="METAR") {
    const url = new URL(buildIemMetarUrl(station,720,now));
    const [start,end] = queryBounds(window);
    url.searchParams.set("sts",start);
    url.searchParams.set("ets",end);
    const csv = await read(url,args);
    if(!/^station,valid,metar\b/im.test(csv))throw new Error("METAR archive unavailable.");
    reports = parseIemMetarCsv(csv,station);
  } else {
    reports = await tafHistory(args,window,notes);
  }
  const selected = filterAndSortReports(reports,720,now)
    .filter(r=>Date.parse(r.timestamp)>=window.startMs&&Date.parse(r.timestamp)<window.endMs);
  return coverage(selected,window,product,earliest,notes);
}
