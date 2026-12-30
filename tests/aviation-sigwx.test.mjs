import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {significantMatches as matches,SIG_FILTERS} from "../aviation-sigwx.js";
import {decodeTafReport,parseAtisHistoryPayload} from "../aviation-weather-lookup-core.js";

const station="KMEM",timestamp="2026-12-30T11:54:00Z";
const met=(body,product="METAR")=>({product,station,timestamp,raw:product+" KMEM 301154Z "+body});
const atis=body=>({product:"ATIS",station,timestamp,raw:"MEM ATIS INFO I 1154Z. "+body});
const taf=body=>({product:"TAF",station,timestamp,raw:"TAF AMD KMEM 301154Z 3012/3118 "+body});
const kinds=r=>Object.keys(SIG_FILTERS).filter(k=>k!=="all"&&matches(r,[k]).length);
const cat=r=>kinds(r).filter(k=>["mvfr","ifr","lifr"].includes(k));
const hit=(r,k)=>matches(r,[k]).length>0;

test("observed categories use the restrictive field and include exact breakpoints",()=>{
  for(const [vis,cig,expected] of [
    ["M1SM","BKN050","lifr"],["1SM","CLR","ifr"],["2 1/2SM","SCT040","ifr"],
    ["3SM","FEW025","mvfr"],["5SM","SKC","mvfr"],["P5SM","SCT250",null],
    ["10SM","VV004","lifr"],["10SM","BKN005","ifr"],["10SM","OVC009","ifr"],
    ["10SM","BKN010","mvfr"],["10SM","OVC030","mvfr"],["10SM","BKN031",null],
    ["10SM","FEW003 SCT004 BKN010 OVC020","mvfr"],["M1/4SM","VV///","lifr"],
    ["0800","NSC","lifr"],["4000","NCD","ifr"],["8000","SKC","mvfr"],
  ]) for(const r of [met(vis+" "+cig),atis(vis+" "+cig+" A3000.")])
    assert.deepEqual(cat(r),expected?[expected]:[],r.raw);
});

test("uncertain skies, conflicting fields and incomplete data never imply an unrestricted sky",()=>{
  for(const s of ["2SM VV///","2SM FEW010 BKN///","2SM","2SM 10SM CLR","BKN006","//// OVC011","NIL"])
    assert.deepEqual(cat(met(s)),[],s);
  assert.deepEqual(kinds(met("2SM VV///")),["vis"]);
  assert.deepEqual(kinds(met("VV002")),["lifr"]);
  assert.deepEqual(kinds(met("00000KT 10SM FEW030 SCT250")),[]);
  assert.deepEqual(kinds(met("CAVOK")),[]);
});

test("surface winds use observed and forecast thresholds and validated complete winds",()=>{
  for(const [wind,obs,fcst] of [["19019KT",false,false],["18020KT",true,false],["36025KT",true,true],
    ["17012G19KT",false,false],["18012G20KT",false,true],["VRB10G25KT",true,true],
    ["19011MPS",true,false],["19013MPS",true,true],["00000KT",false,false],["00030KT",false,false],
    ["49030KT",false,false],["17029G20KT",false,false],["25040KT 25011KT",false,false]]) {
    assert.equal(hit(met(wind+" 10SM CLR"),"wind"),obs,wind);
    assert.equal(hit(taf(wind+" P6SM SKC"),"wind"),fcst,wind);
  }
  assert.deepEqual(kinds(met("20010KT 10SM SQ CLR")),["wind"]);
  assert.deepEqual(kinds(taf("18010KT P6SM SCT250 WS020/27045KT")),["shear"]);
  assert.deepEqual(kinds(taf("18010KT P6SM SCT250 WS000/27045KT")),[]);
});

test("real mixed groups can match multiple filters without duplicate reasons or duplicate reports",()=>{
  const r=met("17012G31KT 1 1/2SM R36L/M1000VP6000FT +TSRASN BR BKN008CB RMK OCNL LTGICCG DSNT NE","SPECI");
  assert.deepEqual(kinds(r),["ifr","storm","vis","wind","winter","rain","rvr"]);
  assert.equal(matches(r,["storm","rain","winter"]).length,1);
  const why=matches(r)[0];
  assert.equal(why.label,"Observed");
  assert.equal(why.reasons.filter(s=>s.includes("+TSRASN")).length,1);
  assert.match(why.reasons.join(" "),/Distant lightning/i);
  assert.deepEqual(matches(r,["mvfr","shear"]),[]);
});

test("BR, fog variants, snow, ice and heavy rain keep actual intensity and vicinity",()=>{
  for(const token of ["FG","BR","MIFG","BCFG","PRFG","VCFG","FZFG"])assert(hit(met("10SM "+token+" CLR"),"vis"),token);
  for(const token of ["-SN","+SN","SG","BLSN","DRSN","IC","PL","PE","GS","GR","-FZRAPL","FZRA","FZDZ","FZFG","SHRASN"])
    assert(hit(met("10SM "+token+" BKN040"),"winter"),token);
  for(const token of ["TS","VCTS","VCTSRA","TSGR","-TSRA"])assert(hit(met("10SM "+token+" CLR"),"storm"),token);
  for(const token of ["+RA","+SHRA","+TSRA","+FZRA"])assert(hit(met("10SM "+token+" SCT050"),"rain"),token);
  for(const token of ["VCSH","-RA","RA","SHRA","RETSRA","RE+RA","NSW","UP","FU","HZ","SCT025CB"])
    assert.deepEqual(kinds(met("10SM "+token+" SKC")),[],token);
});

test("RVR is a validated observation, including bounds, metres and direction tendency",()=>{
  for(const group of ["R36L/3000FT","R09/P6000FT","R18R/M0600V1400FT/N","R27/0400U","R23/0900/D"])
    assert.deepEqual(kinds(met("10SM "+group+" CLR")),["rvr"],group);
  for(const bad of ["RVRNO","R00/3000FT","R37/4000FT","R27/4000V1000FT","R09/3000FT R09/1250FT",
    "R27/4500FT RMK RVRNO","RMK R09/3000FT","R09/SHORT","R27/1200XYZ"])
    assert(!hit(met("10SM CLR "+bad),"rvr"),bad);
  assert(!hit(taf("P6SM SKC R27/0500FT"),"rvr"));
  assert(!hit(atis("10SM SKC A3011. RVR EQUIPMENT OUT OF SERVICE."),"rvr"));
});

test("observations exclude forecasts, remarks unrelated to weather, old events and canceled advisories",()=>{
  for(const tail of ["TEMPO 1/2SM +TSRA BKN002","BECMG FM1220 07030KT 2SM SN",
    "RMK PK WND 18052/1130 TSNO LTGNO TSE23 WSHFT 22","RMK P0001 SNB03E18 TSE45",
    "RMK NO LTG. NO TS. NO MICROBURST ALERTS."])
    assert.deepEqual(kinds(met("00000KT 10SM CLR "+tail)),[],tail);
  assert.deepEqual(kinds(atis("00000KT 10SM CLR A3000. NO WIND SHEAR ADVISORIES IN EFFECT. RY 27 GS OTS.")),[]);
  assert.deepEqual(kinds(atis("00000KT 10SM CLR A3000. WIND SHEAR ADZYS IN EFCT.")),["shear"]);
  assert.deepEqual(kinds(atis("00000KT 10SM CLR A3000. 27A MBA 40K - 3MF.")),["shear"]);
  assert.deepEqual(kinds(met("10SM SKC RMK LTG DSNT W TSE22")),["storm"]);
});

test("forecast matches keep probability, exact period and year rollover, separate from observed WX",()=>{
  const r=Object.freeze({product:"TAF",station,timestamp:"2026-12-31T23:21:00Z",
    raw:"TAF COR KMEM 312321Z 0100/0206 05004KT P6SM FEW250 WS020/27040KT PROB30 TEMPO 0102/0105 2SM +TSRA BKN008CB FM010600 22012G20KT P6SM SKC RMK TS +SN"});
  const old=JSON.stringify(r), rows=matches(r);
  assert.deepEqual(rows.map(x=>x.label),["Forecast 010000Z–010600Z","Forecast PROB30 TEMPO 010200Z–010500Z","Forecast FM 010600Z–020600Z"]);
  assert.deepEqual(kinds(r),["ifr","storm","vis","wind","shear","rain"]);
  assert.equal(matches(r,["storm","rain"])[0].label,rows[1].label);
  assert.equal(JSON.stringify(r),old);
  const d=decodeTafReport(r);
  assert.equal(d.blocks[0].startUtc,"2027-01-01T00:00:00.000Z");
  assert(!Object.hasOwn(d.blocks[0],"tokens"));
  assert(d.blocks[1].conditions.weatherCodes.includes("+TSRA"));
});

test("partial TEMPO/PROB periods inherit only prevailing conditions, never another conditional group",()=>{
  const r=taf("01010KT P6SM SKC TEMPO 3012/3015 BKN008 PROB40 3015/3019 5SM BR FM302000 03010KT 10SM BKN040");
  assert.deepEqual(matches(r,["ifr"]).map(x=>x.label),["Forecast TEMPO 301200Z–301500Z"]);
  assert.deepEqual(matches(r,["mvfr"]).map(x=>x.label),["Forecast PROB40 301500Z–301900Z"]);
  assert.deepEqual(matches(taf("P6SM SKC TEMPO 3012/3014 2SM VV///"),["ifr"]),[]);
  assert.deepEqual(kinds(taf("P6SM SKC BECMG 3014/3016 BKN007 PROB30 3017/3019 4SM")),["ifr","vis"]);
  assert.deepEqual(kinds(taf("P6SM SKC TEMPO 3012/3015 NSW RMK +TSRA 1SM SN")),[]);
  assert.deepEqual(kinds(taf("CNL")),[]);
  assert.deepEqual(kinds(taf("NIL")),[]);
});

test("pinned 30-day KMEM seed preserves same-time variants, source data and verified match counts",()=>{
  const payload=JSON.parse(readFileSync(new URL("../_history/kmem-atis-20261230.json",import.meta.url),"utf8"));
  const parsed=parseAtisHistoryPayload({...payload,archiveStartedZ:"2026-11-30T13:54:00Z",schemaVersion:1},"KMEM");
  assert.equal(parsed.reports.length,1026);
  const before=JSON.stringify(parsed.reports);
  const totals=Object.fromEntries(Object.keys(SIG_FILTERS).map(k=>[k,parsed.reports.filter(r=>hit(r,k)).length]));
  assert.deepEqual(totals,{all:292,mvfr:154,ifr:68,lifr:22,storm:32,vis:85,wind:34,shear:40,winter:0,rain:15,rvr:27});
  assert.equal(JSON.stringify(parsed.reports),before);
});
