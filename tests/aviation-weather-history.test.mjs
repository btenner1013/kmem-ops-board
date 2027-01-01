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
    assert.equal(new URL(url).hostname,url.includes("retrieve")?"mesonet.agron.iastate.edu":"iem.weather.im");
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
const api="https://iem.weather.im", cgi="https://mesonet.agron.iastate.edu";
const overview=api+"/api/1/nws/taf_overview.json";
test("TAF history goes directly to the moved overview and preserves both ends of the archive",async()=>{
  const old=entry("011120"), recent=entry("301120");
  const calls=[];
  const response=await lookup("TAF",async (url,opts)=>{
    calls.push([new URL(url),opts]);
    if(url.startsWith(overview+"?"))return Response.json({data:[old,recent]});
    if(url.startsWith(cgi+"/cgi-bin/afos/retrieve.py?"))
      return new Response(bulletin("011120").replace("3012/3118","0112/0218")+bulletin("301120"));
    throw Error("Unexpected request");
  });
  assert.deepEqual(response.reports.map(r=>r.timestamp),["2026-12-30T11:20:00.000Z","2026-12-01T11:20:00.000Z"]);
  assert.equal(calls.length,2);
  assert.deepEqual(Object.fromEntries(calls[0][0].searchParams),
    {station:"KMEM",sts:"2026-11-30T13:00:00Z",ets:"2026-12-30T13:01:00Z"});
  assert.ok(calls.every(([,opts])=>opts.redirect==="error"&&opts.credentials==="omit"));
});

test("canonical detail reads are pinned to the API for rolling, short and current TAFs",async()=>{
  for(const range of ["720","96","recent"])for(const prefix of ["",api,cgi]){
    const row=entry("301120"), calls=[];
    const response=await lookup("TAF",async (url,opts)=>{
      calls.push([url,opts.redirect,opts.credentials]);
      if(url.startsWith(overview+"?"))return Response.json({data:[{...row,text_href:prefix+row.text_href}]});
      if(url.includes("retrieve"))return new Response("",{status:503});
      return new Response(bulletin("301120"));
    },{range});
    assert.deepEqual(response.reports.map(r=>r.timestamp),["2026-12-30T11:20:00.000Z"]);
    assert.equal(calls.length,range==="720"?3:2);
    assert.deepEqual(calls.at(-1),[api+row.text_href,"error","omit"]);
  }
});

test("TAF lookups reject cross-origin, ambiguous and mismatched links before fetching",async()=>{
  const row=entry("301120"), path=row.text_href;
  const rejected=["https://iem.weather.im.evil.example"+path,"//iem.weather.im"+path,
    "http://iem.weather.im"+path,"https://user@iem.weather.im"+path,api+":444"+path,
    api+"/other/.."+path,api+path+"?x",path+"#",path+"%0a",path+"-CCA","/api/1/nwstext/../../other"];
  for(const range of ["720","96"])for(const text_href of rejected){
    const calls=[];
    const response=await lookup("TAF",async url=>{
      calls.push(url.split("?")[0]);
      if(url.startsWith(overview+"?"))return Response.json({data:[{...row,text_href}]});
      return new Response("",{status:503});
    },{range});
    assert.deepEqual(calls,range==="720"?[overview,cgi+"/cgi-bin/afos/retrieve.py"]:[overview]);
    assert.equal(response.reports.length,0);
    assert.ok(response.state==="error"||response.partialFailures>0);
  }
});

test("unexpected redirects and overlarge indexes stop without retries or fabricated history",async()=>{
  for(const range of ["720","24"])for(const problem of [
    Response.redirect("https://example.invalid/other",301),
    {ok:true,redirected:true},{ok:true,url:"https://example.invalid/other"},
    Response.json({data:Array(4001).fill(entry("301120"))}),
  ]){
    let calls=0;
    const response=await lookup("TAF",async()=>{calls++;return problem;},{range});
    assert.equal(calls,1);
    assert.equal(response.state,"error");
    assert.equal(response.reports.length,0);
  }
});

test("CGI Retry-After suppresses API detail fallback and short-range lookups for the full wait",async t=>{
  const start=Date.parse("2020-01-01T00:00:00Z");
  let elapsed=0,calls=0;
  t.mock.method(Date,"now",()=>start+elapsed);
  const fetchImpl=async url=>{
    calls++;
    return url.startsWith(overview+"?")?Response.json({data:[entry("301120")]}):
      new Response("",{status:503,headers:{"Retry-After":"180"}});
  };
  const response=await lookup("TAF",fetchImpl);
  assert.equal(calls,2);
  assert.match(response.detail,/rate limited/i);
  elapsed=179999;
  assert.equal((await lookup("TAF",fetchImpl,{range:"96"})).state,"error");
  assert.equal(calls,2);
  elapsed=180000;
  await lookup("TAF",async()=>{calls++;return Response.json({data:[]});},{range:"96"});
  assert.equal(calls,3);
});
test("failed or quota-limited history requests never become an empty forecast or cause more calls",async()=>{
  assert.equal((await lookup("METAR",async()=>new Response("Failed",{status:503}))).state,"error");
  let calls=0;
  const fail=async()=>{calls++;return new Response("slow down",{status:429,headers:{"Retry-After":"180"}});};
  assert.equal((await lookup("TAF",fail)).state,"error");
  assert.equal((await lookup("TAF",fail,{range:"24"})).state,"error");
  assert.equal((await lookup("METAR",fail)).state,"error");
  assert.equal(calls,1);
});
