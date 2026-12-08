import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const source=(start,end)=>html.slice(html.indexOf('function '+start),html.indexOf('function '+end,html.indexOf('function '+start)));
const now=Date.parse('2026-12-08T16:53:00Z');
const context=vm.createContext({isBadText:(value,badWords)=>!String(value).trim()||badWords.some(word=>String(value).toUpperCase().includes(word)),getBoardNow:()=>new Date(now),getBoardNowMs:()=>now,parseUpdatedZ:value=>Number.isFinite(Date.parse(value))?new Date(value):null});
vm.runInContext([
  source('atisPhoneticForLetter','setClosedRunwayDisplay'),
  source('resolveRunwayClosureSummary','formatAhasBwcDateTime'),
  source('notamNumberFromItem','notamItemHtml'),
].join('\n')+'\nglobalThis.summary=resolveRunwayClosureSummary;',context);
const notice=(text, fields={})=>({text,number:'12/116',effectiveStart:'202612081400',effectiveEnd:'202612082030',...fields});
const fixture=(overrides={})=>({
  atisText:'MEM ATIS INFO O 1554Z. SIMUL VISUAL APCHS IN USE RY 36L, 36C. ADVS YOU HAVE INFO O.',
  atisObservedZ:'2026-12-08T15:54:00Z',atisLetter:'O',atisReportedLetter:'O',atisFetchStatus:'OK',
  atisSourceIsCurrent:true,atisReportIdentity:'O:1554Z',atisAgeMinutes:59,
  atisReportedArrRunways:'36L / 36C',atisReportedDepRunways:'36L / 36C',closedRunways:'NONE',
  runwayClosureNotams:[notice('RWY 09/27 CLSD'),notice('RWY 18L/36R CLSD',{number:'12/107'})],...overrides,
});
const summary=(overrides)=>({...context.summary(fixture(overrides))});
test('ATIS silence falls back to both actual KMEM closure NOTAMs',()=>{
  assert.deepEqual(summary(),{closed:'18L/36R · 09/27',sourceLabel:'NOTAM',detail:'',disagreement:false});
});
test('fresh ATIS can put a reciprocal end in use without presenting an all-clear',()=>{
  assert.deepEqual(summary({atisReportedArrRunways:'36R'}),{
    closed:'09/27',sourceLabel:'NOTAM',detail:'18L/36R: ATIS IN USE · NOTAM CLSD',disagreement:true,
  });
  assert.equal(summary({atisReportedDepRunways:'27',atisReportedArrRunways:'36R'}).closed,'UNKNOWN');
});
test('a newer, unreadable or stale closure context cannot clear a NOTAM',()=>{
  assert.equal(summary({atisSourceIsCurrent:false,atisReportedDepRunways:'36R'}).closed,'18L/36R · 09/27');
  for(const effectiveStart of ['202612081600','']){
    const result=summary({atisReportedDepRunways:'09',runwayClosureNotams:[notice('RWY 09/27 CLSD',{effectiveStart})]});
    assert.equal(result.closed,'09/27');
    assert.equal(result.disagreement,false);
  }
});
test('explicit reopening is distinguished from a reopened crossing or aid',()=>{
  const result=summary({atisText:fixture().atisText+' RWY 27 REOPENED.'});
  assert.equal(result.closed,'18L/36R');
  assert.equal(result.disagreement,true);
  assert.equal(summary({atisText:fixture().atisText+' RWY 27 OPEN FOR CROSSING ONLY.'}).disagreement,false);
});
test('ATIS closure is retained and cannot be cleared by conflicting in-use fields',()=>{
  const result=summary({closedRunways:'36R',atisReportedDepRunways:'36R'});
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
  assert.equal(summary({runwayClosureNotams:null}).closed,'UNKNOWN');
});

test('heading source distinguishes ATIS-only, both, and no closure',()=>{
  const atis=summary({closedRunways:'36R',runwayClosureNotams:[]});
  assert.equal(atis.sourceLabel,'ATIS');
  assert.equal(atis.detail,'');
  assert.equal(summary({closedRunways:'36R',runwayClosureNotams:[],atisSourceIsCurrent:false}).detail,'ATIS NOT CURRENT');
  assert.equal(summary({runwayClosureNotams:[]}).sourceLabel,'');
});
