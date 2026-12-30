import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {lookupAviationWeather,filterAndSortReports} from "../aviation-weather-lookup-core.js";
import {historyBounds} from "../aviation-weather-history.js";

const now=new Date("2026-12-30T13:00:00Z");
const lookup=(product,fetchImpl,opts={})=>lookupAviationWeather({station:"KMEM",range:"720",product,now,fetchImpl,...opts});
const csv="station,valid,metar\n"+
  "MEM,2026-11-30 12:59,KMEM 301259Z 07004KT 10SM CLR\n"+
  "MEM,2026-11-30 13:00,KMEM 301300Z 07004KT 10SM CLR\n"+
  "MEM,2026-11-30 13:00,KMEM  301300Z 07004KT 10SM CLR\n"+
  "MEM,2026-11-30 13:00,SPECI KMEM 301300Z 07007KT 10SM CLR\n"+
  "MEM,2026-11-30 13:00,METAR COR KMEM 301300Z 07008KT 10SM CLR\n"+
  "MEM,2026-12-30 13:00,KMEM 301300Z 07012KT 10SM SCT020\n"+
  "MEM,2026-12-30 13:01,KMEM 301301Z 07009KT 10SM CLR\n";

test("30 days includes the cutoff and now, with only normalized duplicates dropped",async()=>{
  let requests=0;
  const read=async url=>{
    requests++;
    const u=new URL(url);
    assert.equal(u.pathname,"/cgi-bin/request/asos.py");
    assert.deepEqual(u.searchParams.getAll("report_type"),["3","4"]);
    assert.equal(u.searchParams.get("sts"),"2026-11-30T13:00:00Z");
    return new Response(csv);
  };
  const result=await lookup("METAR",read);
  assert.equal(result.reports.length,4);
  assert.ok(result.reports.some(r=>r.product==="SPECI"));
  assert.ok(result.reports.some(r=>r.raw.includes("COR")));
  assert.equal(result.reports[0].timestamp,now.toISOString());
  assert.equal(result.coverage.gaps.length,1);
  assert.deepEqual((await lookup("METAR",read)).reports,result.reports);
  assert.equal(requests,1);
});

test("calendar days follow station-local DST, leap day and year rollover",()=>{
  for(const [date, hours] of [["2026-03-08",23],["2026-11-01",25],["2028-02-29",24],["2026-12-31",24]]){
    const ref=new Date(Date.parse(date)+3*86400000);
    const w=historyBounds("KMEM","date",ref,{date});
    assert.equal(w.endMs-w.startMs,hours*3600000);
    const utc=historyBounds("KMEM","date",ref,{date,timeMode:"Z"});
    assert.equal(utc.startMs,Date.parse(date));
    assert.equal(utc.endMs-utc.startMs,86400000);
  }
  const local=historyBounds("KTCM","yesterday",new Date("2027-01-01T07:00Z"));
  assert.equal(local.startMs,Date.parse("2026-12-30T08:00Z"));
  assert.equal(historyBounds("ZZZZ","today",now).startMs,Date.parse("2026-12-30T00:00Z"));
  const partial=historyBounds("KMEM","date",now,{date:"2026-11-30"});
  assert.equal(partial.startMs,+now-30*86400000);
  assert.ok(partial.warnings.length);
  for(const n of [7,14,30])assert.equal(historyBounds("KMEM",String(24*n),now).startMs,+now-n*86400000);
});

test("custom intervals reject invalid or out-of-window times without a request and include both DST folds",async()=>{
  const when=new Date("2026-11-03T00:00Z");
  const fold=historyBounds("KMEM","custom",when,{start:"2026-11-01T01:15",end:"2026-11-01T01:45"});
  assert.equal(fold.endMs-fold.startMs,90*60000);
  assert.equal(fold.warnings.length,2);
  assert.throws(()=>historyBounds("KMEM","custom",new Date("2026-03-09T00:00Z"),
    {start:"2026-03-08T02:30",end:"2026-03-08T03:30"}));
  let calls=0;
  for(const [start,end] of [["2026-10-10T00:00","2026-12-29T12:00"],["2026-12-30T01:00","2026-12-30T23:59"],
    ["2026-12-28T00:00","2026-12-27T23:59"],["",""]]){
    const result=await lookup("METAR",async()=>{calls++;},{range:"custom",selection:{start,end}});
    assert.equal(result.state,"invalid");
  }
  assert.equal(calls,0);
  const result=await lookup("METAR",async()=>new Response(csv),
    {range:"custom",selection:{start:"2026-11-30T13:00",end:"2026-12-30T13:00",timeMode:"Z"}});
  assert.equal(result.reports.length,3);
});

test("KMEM ATIS reports only actual archive coverage and all same-header changes",async()=>{
  const seed=JSON.parse(readFileSync(new URL("../_history/kmem-atis-20261230.json",import.meta.url)));
  const archive={...seed,schemaVersion:1,archiveStartedZ:"2026-08-01T00:00Z"};
  let calls=0;
  const read=async url=>{
    calls++;
    assert.equal(new URL(url).pathname,"/atis_history.json");
    return Response.json(archive);
  };
  const response=await lookup("ATIS",read);
  assert.equal(response.reports.length,1026);
  assert.equal(new Set(response.reports.map(r=>r.timestamp)).size,860);
  assert.equal(response.coverage.first,"2026-11-30T13:54:00.000Z");
  assert.equal(response.coverage.gaps.length,5);
  assert.ok(response.reports.every(r=>r.sources.length&&r.source.includes("KMEM")));
  assert.equal((await lookup("ATIS",read,{station:"KTCM"})).state,"unsupported");
  assert.equal(calls,1);
  const empty=await lookup("ATIS",async()=>Response.json({...archive,records:[]}));
  assert.equal(empty.state,"unavailable");
  assert.match(empty.detail,/coverage/i);
});

const entry=(stamp,suffix="")=>{
  const id="202612"+stamp+"-KMEG-FTUS44-TAFMEM"+suffix;
  return {station:"KMEM",product_id:id,utc_issued:"2026-12-"+stamp.slice(0,2)+"T"+stamp.slice(2,4)+":"+stamp.slice(4)+"Z",
    text_href:"/api/1/nwstext/"+id};
};
const bulletin=(stamp,variant="",suffix="")=>"\x01\nFTUS44 KMEG "+stamp+suffix+"\nTAFMEM\nTAF "+variant+
  "\nKMEM "+stamp+"Z 3012/3118 07004KT P6SM BKN250=\n\x03";
test("bulk IEM TAFs preserve original, amendment, correction, and independently dated extra raw issue",async()=>{
  const index=[entry("301120"),entry("301120","-AAA"),entry("301120","-CCA")];
  const payload=bulletin("301120")+bulletin("301120","AMD"," AAA")+bulletin("301120","COR"," CCA")+
    bulletin("300901","AMD"," AAA")+bulletin("301120");
  const calls=[];
  const res=await lookup("TAF",async url=>{
    calls.push(url);
    return url.includes("overview")?Response.json({data:index}):new Response(payload);
  });
  assert.equal(calls.length,2);
  assert.match(calls[1],/pil=TAFMEM/);
  assert.deepEqual(res.reports.map(r=>r.variant),["COR","AMD","","AMD"]);
  assert.equal(res.reports.at(-1).timestamp,"2026-12-30T09:01:00.000Z");
  assert.equal(filterAndSortReports(res.reports,720,now).length,4);
});

test("partial detail recovery is capped at twelve with three concurrent reads and no cross-origin redirects",async()=>{
  let calls=0,active=0,peak=0;
  const index=Array.from({length:34},(_,i)=>entry(String(301100+i)));
  index[0].text_href="https://example.invalid/wrong";
  const response=await lookup("TAF",async url=>{
    assert.equal(new URL(url).hostname,"mesonet.agron.iastate.edu");
    if(url.includes("overview"))return Response.json({data:index});
    if(url.includes("retrieve"))return new Response("",{status:503});
    calls++;active++;peak=Math.max(active,peak);
    await new Promise(resolve=>setTimeout(resolve,1));active--;
    return new Response(bulletin(url.match(/202612(\d{6})/)[1]));
  });
  assert.ok(calls<=12&&peak===3);
  assert.ok(response.reports.length>0&&response.partialFailures>0);
  assert.match(response.detail,/unavailable/);
});
test("failed or quota-limited history requests never become an empty forecast or cause more calls",async()=>{
  assert.equal((await lookup("METAR",async()=>new Response("Failed",{status:503}))).state,"error");
  let calls=0;
  const fail=async()=>{calls++;return new Response("slow down",{status:429,headers:{"Retry-After":"180"}});};
  assert.equal((await lookup("TAF",fail)).state,"error");
  assert.equal((await lookup("METAR",fail)).state,"error");
  assert.equal(calls,1);
});
