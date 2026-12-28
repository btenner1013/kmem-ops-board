import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const source=(start,end)=>html.slice(html.indexOf('function '+start),html.indexOf('function '+end,html.indexOf('function '+start)));
let now=Date.parse('2026-12-08T16:53:00Z');
const context=vm.createContext({isBadText:(value,badWords)=>!String(value).trim()||badWords.some(word=>String(value).toUpperCase().includes(word)),getBoardNow:()=>new Date(now),getBoardNowMs:()=>now,parseUpdatedZ:value=>Number.isFinite(Date.parse(value))?new Date(value):null});
vm.runInContext([
  source('atisPhoneticForLetter','setClosedRunwayDisplay'),
  source('resolveRunwayClosureSummary','formatAhasBwcDateTime'),
  source('notamAcquiredMs','selectNotamSnapshot'),
  source('notamNumberFromItem','notamItemHtml'),
].join('\n')+'\nglobalThis.summary=resolveRunwayClosureSummary;',context);
const notice=(text, fields={})=>({text,number:'12/116',effectiveStart:'202612081400',effectiveEnd:'202612082030',...fields});
const fixture=(overrides={})=>({
  atisText:'MEM ATIS INFO O 1554Z. SIMUL VISUAL APCHS IN USE RY 36L, 36C. ADVS YOU HAVE INFO O.',
  atisObservedZ:'2026-12-08T15:54:00Z',atisLetter:'O',atisReportedLetter:'O',atisFetchStatus:'OK',
  milNotamUpdatedZ:'2026-12-08T16:46:00Z',milNotamSource:'FAA_NMS_STAGING',milNotamFetchStatus:'OK',
  atisSourceIsCurrent:true,atisReportIdentity:'O:1554Z',atisAgeMinutes:59,
  atisReportedArrRunways:'36L / 36C',atisReportedDepRunways:'36L / 36C',closedRunways:'NONE',
  runwayClosureNotams:[notice('RWY 09/27 CLSD'),notice('RWY 18L/36R CLSD',{number:'12/107'})],...overrides,
});
function visibleSummary(data){
  const {blockedEnds,...display}=context.summary(data);
  const listed=(display.closed+" "+display.detail).match(/\d{2}[LCR]?\/\d{2}[LCR]?/g)||[];
  assert.deepEqual([...blockedEnds].sort(),listed.flatMap(pair=>pair.split('/')).sort());
  return display;
}
const summary=(overrides)=>visibleSummary(fixture(overrides));
test('ATIS silence falls back to both actual KMEM closure NOTAMs',()=>{
  assert.deepEqual(summary(),{closed:'18L/36R · 09/27',sourceLabel:'NOTAM',detail:'',disagreement:false});
});
test('multiple closure clauses block every named pair and ignore equipment references',()=>{
  const data=fixture({runwayClosureNotams:[notice('RY 18R CLSD. RWYS 9 27 CLOSED. RWY 18C ALS OTS.',
    {effectiveStart:'2612081400Z',effectiveEnd:'2612082030Z'})]});
  assert.deepEqual([...context.summary(data).blockedEnds].sort(),['09','18R','27','36L']);
});
test('arrival and departure assignments do not explicitly reopen any runway',()=>{
  assert.deepEqual(summary({atisReportedArrRunways:'36R',atisReportedDepRunways:'27'}),{
    closed:'18L/36R · 09/27',sourceLabel:'NOTAM',detail:'',disagreement:false,
  });
});
test('an explicit reopening applies only to that runway and keeps the NOTAM discrepancy visible',()=>{
  const result=summary({atisText:fixture().atisText+' RWY 27 REOPENED.'});
  assert.deepEqual(result,{closed:'18L/36R',sourceLabel:'ATIS + NOTAM',detail:'09/27: OPEN PER ATIS · NOTAM CLSD',disagreement:true});
  const both=summary({atisText:fixture().atisText+' RWYS 36R, 27 ARE NOW OPEN.'});
  assert.equal(both.closed,'OPEN');
  assert.equal(both.sourceLabel,'ATIS');
  assert.equal(both.disagreement,true);
});
test('a newer or time-unknown NOTAM and stale ATIS cannot be overridden',()=>{
  const atisText=fixture().atisText+' RWY 27 NOW OPEN.';
  assert.equal(summary({atisText,atisSourceIsCurrent:false}).closed,'18L/36R · 09/27');
  assert.equal(summary({atisText,milNotamFetchStatus:'FAILED'}).closed,'18L/36R · 09/27');
  assert.equal(summary({atisText,atisFetchStatus:'USED_LAST_GOOD'}).closed,'18L/36R · 09/27');
  for(const effectiveStart of ['202612081600','']){
    const result=summary({atisText,runwayClosureNotams:[notice('RWY 09/27 CLSD',{effectiveStart})]});
    assert.equal(result.closed,'09/27');
    assert.equal(result.disagreement,false);
  }
});
test('crossing, equipment and uncertain wording cannot override a closure',()=>{
  for(const sentence of ['RWY 27 OPEN FOR CROSSING ONLY.','RWY 27 PAPI NOW OPEN.','RWY 27 EXPECTED TO REOPEN.','RWY 27 NOT OPEN.']){
    assert.equal(summary({atisText:fixture().atisText+' '+sentence}).disagreement,false);
  }
});
test('ATIS closure is retained and cannot be cleared by conflicting in-use fields',()=>{
  const result=summary({closedRunways:'36R',atisText:fixture().atisText+' RWY 36R OPEN.'});
  assert.equal(result.closed,'18L/36R · 09/27');
  assert.equal(result.sourceLabel,'ATIS + NOTAM');
});
test('cancellations, expired and future closures do not count',()=>{
  const result=summary({runwayClosureNotams:[
    notice('RWY 09/27 CLSD'),notice('12/117 NOTAMC 12/116',{number:'12/117'}),
    notice('RWY 18L/36R CLSD',{number:'12/107',effectiveEnd:'202612081653'}),
    notice('RWY 18C/36C CLSD',{number:'12/118',effectiveStart:'202612081700'}),
  ]});
  assert.equal(result.closed,'NONE');
  assert.equal(summary({runwayClosureNotams:null}).closed,'NONE REPORTED');
});

test('heading source distinguishes ATIS-only, both, and no closure',()=>{
  const atis=summary({closedRunways:'36R',runwayClosureNotams:[]});
  assert.equal(atis.sourceLabel,'ATIS');
  assert.equal(atis.detail,'');
  assert.equal(summary({closedRunways:'36R',runwayClosureNotams:[],atisSourceIsCurrent:false}).detail,'ATIS NOT CURRENT');
  assert.equal(summary({runwayClosureNotams:[]}).sourceLabel,'');
});

test('a plain-language explicit ATIS closure needs no corroborating NOTAM',()=>{
  const r=summary({atisText:fixture().atisText+' RWY 36R IS NOW CLOSED.',runwayClosureNotams:[]});
  assert.equal(r.closed,'18L/36R');
  assert.equal(r.sourceLabel,'ATIS');
});

test('with a live older NOTAM, exact age keeps an ATIS reopening through 59:59 only',()=>{
  const save=now;
  try {
    const data={atisText:fixture().atisText+' RWY 27 REOPENED.'};
    for(const time of ['16:53:29','16:53:30','16:53:59']){
      now=Date.parse('2026-12-08T'+time+'Z');
      assert.equal(summary(data).detail,'09/27: OPEN PER ATIS · NOTAM CLSD',time);
    }
    now=Date.parse('2026-12-08T16:54:00Z');
    assert.equal(summary(data).closed,'18L/36R · 09/27');
  }finally { now=save; }
});

test('a fresh NOTAM list remains usable when ATIS ages past 60 minutes',()=>{
  const save=now;
  try {
    now=Date.parse('2026-12-08T16:54:00Z');
    assert.deepEqual(summary({runwayClosureNotams:[]}),{
      closed:'NONE',sourceLabel:'',detail:'',disagreement:false,
    });
    assert.equal(summary().closed,'18L/36R · 09/27');
    assert.equal(summary({atisText:'',atisReportedLetter:'',runwayClosureNotams:[]}).closed,'NONE');
  }finally {now=save;}
});

test('ATIS or retained reports without a verified NOTAM list do not show green NONE',()=>{
  for(const overrides of [
    {runwayClosureNotams:null},
    {milNotamFetchStatus:'FAILED',runwayClosureNotams:[]},
    {milNotamSource:'CACHE',runwayClosureNotams:[]},
    {milNotamUpdatedZ:'2026-12-08T15:00:00Z',runwayClosureNotams:[]},
  ])assert.equal(summary(overrides).closed,'NONE REPORTED');
  assert.equal(summary({milNotamFetchStatus:'FAILED',atisSourceIsCurrent:false}).closed,'18L/36R · 09/27');
});

test('a cold start without either source shows a dash, not an all-clear',()=>{
  assert.deepEqual(visibleSummary({}),{
    closed:'--',sourceLabel:'',detail:'NO USABLE ATIS OR NOTAM DATA',disagreement:false,
  });
});
