import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const source=html.split('// Wind shear ATIS core (mirrored by the Airfield Operations Clock).')[1].split('// End wind shear ATIS core.')[0];
const {readWindShearAtis,advanceWindShear,presentWindShear}=vm.runInThisContext('(function(){'+source+';return {readWindShearAtis,advanceWindShear,presentWindShear};})()');
const hour=3600000, now=Date.parse('2026-11-29T22:17:00Z');
function sample({letter='C', stamp='2154', observation='2026-11-29T21:54:00Z', note='WIND SHEAR ADZYS IN EFCT.', status='OK', source=true, end=true}={}) {
  const atisText=`MEM ATIS INFO ${letter} ${stamp}Z. 29020G34KT 7SM -RA FEW017 OVC026. RWY 36C ALS OTS. ${note} RWY 27 CONDITION CODES 5 5 5. ${end?`ADVS YOU HAVE INFO ${letter}.`:''}`;
  return {atisText,atisObservedZ:observation,atisReportedLetter:letter,atisReportIdentity:`${letter}:${stamp}Z`,atisFetchStatus:status,atisSourceIsCurrent:source};
}
const active=readWindShearAtis(sample());
const newer=(extras={})=>sample({letter:'D',stamp:'2209',observation:'2026-11-29T22:09:00Z',...extras});
test('ATIS abbreviation and full words both trigger, independent of rain and gust',()=>{
  assert.deepEqual(presentWindShear(advanceWindShear(null,active,now),active,now),{letter:'C',stale:false,microburst:false,alertOnly:false});
  assert.equal(readWindShearAtis(sample({note:'LOW LEVEL WIND SHEAR ADVISORIES ARE IN EFFECT.'})).active,true);
});
test('wind, TAF groups, sensor outage, and explicit no do not trigger',()=>{
  for(const note of ['', 'WS020/28045KT.', 'LLWAS OTS.','NO WIND SHEAR ADVISORIES IN EFFECT.','NO MICROBURST ADVISORIES IN EFFECT.','MICROBURST INFORMATION NOT AVAILABLE.']) {
    const candidate=readWindShearAtis(sample({note}));assert.equal(candidate.active,false);assert.equal(presentWindShear(candidate,candidate,now),null);
  }
});
test('only a newer valid complete ATIS clears a previously reported advisory',()=>{
  const c=readWindShearAtis(newer({note:''}));
  const next=advanceWindShear(active,c,now);
  assert.equal(presentWindShear(next,c,now),null);
  assert.equal(advanceWindShear(next,active,now),next);
  const truncated=readWindShearAtis(newer({note:'',end:false}));
  assert.equal(truncated,null);
  assert.deepEqual(presentWindShear(advanceWindShear(active,truncated,now),truncated,now),{letter:'C',stale:true,microburst:false,alertOnly:false});
});
test('stale, unavailable, and out-of-order feeds never display as current or silently clear',()=>{
  const stale=readWindShearAtis(newer({note:'',status:'STALE',source:false}));
  for (const candidate of [stale,null,readWindShearAtis(newer({note:''}))]) {
    const at=now+hour;
    assert.deepEqual(presentWindShear(advanceWindShear(active,candidate,at),candidate,at),{letter:'C',stale:true,microburst:false,alertOnly:false});
  }
  assert.deepEqual(presentWindShear(active,active,now,true),{letter:'C',stale:true,microburst:false,alertOnly:false});
  assert.deepEqual(presentWindShear(active,active,now+hour),{letter:'C',stale:true,microburst:false,alertOnly:false});
});
test('reject inconsistent timestamp, ATIS identity, and future snapshots',()=>{
  assert.equal(readWindShearAtis(sample({observation:'2026-11-29T21:53:00Z'})),null);
  assert.equal(readWindShearAtis({...sample(),atisReportIdentity:'K:2154Z'}),null);
  assert.equal(readWindShearAtis({...sample(),atisText:sample().atisText.replace('MEM','BNA')}),null);
  assert.equal(advanceWindShear(null,active,active.ms-6*60000),null);
});

test('an equal-time broadcast revision changes the advisory without resetting the age',()=>{
  const issued=(letter,minute,note)=>readWindShearAtis({...sample({letter,note}),allFeedsUpdatedZ:'2026-11-29 22:'+minute+'Z'});
  const initial=issued('G','00','');
  const added=issued('H','05','WIND SHEAR ADVISORIES IN EFFECT.');
  const corrected=issued('H','06','');
  assert.equal(advanceWindShear(initial,added,now),added);
  assert.equal(advanceWindShear(added,initial,now),added);
  assert.equal(advanceWindShear(added,corrected,now),corrected);
  assert.equal(advanceWindShear(corrected,added,now),corrected);
  for(const mins of [59,60,61,89,90,91]){
    const at=added.ms+mins*60000;
    assert.equal(presentWindShear(added,added,at).stale,mins>=60);
    assert.equal(advanceWindShear(added,corrected,at),mins<60?corrected:added);
  }
});

test('explicit microburst, including a joint advisory, takes priority over ordinary shear',()=>{
  for(const note of ['MICROBURST ADZYS IN EFCT.', 'LOW LEVEL MICROBURST ADVISORIES ARE IN EFFECT.', 'WIND SHEAR/MICROBURST ADVISORIES IN EFFECT.', 'WIND SHEAR ADZYS IN EFCT. MICROBURST ADZYS IN EFCT.']){
    const r=readWindShearAtis(sample({note}));
    assert.deepEqual(presentWindShear(advanceWindShear(null,r,now),r,now),{letter:'C',stale:false,microburst:true,alertOnly:false});
  }
  const micro=readWindShearAtis(sample({note:'MICROBURST ADVISORIES IN EFFECT.'}));
  const unverified=readWindShearAtis(newer({status:'STALE',source:false}));
  assert.deepEqual(presentWindShear(advanceWindShear(micro,unverified,now),unverified,now),{letter:'C',stale:true,microburst:true,alertOnly:false});
  const shear=readWindShearAtis(newer());
  assert.deepEqual(presentWindShear(advanceWindShear(micro,shear,now),shear,now),{letter:'D',stale:false,microburst:false,alertOnly:false});
  const clear=readWindShearAtis(newer({note:''}));
  assert.equal(presentWindShear(advanceWindShear(micro,clear,now),clear,now),null);
});

test('aliases match only explicit ATIS advisory or alert context',()=>{
  for(const note of ['WS ADVY IN EFCT.','LLWS ADVS IN EFFECT.','W/S ADZYS IN EFCT.','WSA IN EFCT.','MB ADVY IN EFF.','M/B ADVS IN EFFECT.','MICROBRST ADZYS IN EFCT.','MBA IN EFCT.','WS / MB ADVYS IN EFFECT.']) {
    const value=readWindShearAtis(sample({note}));
    assert.ok(value.active||value.microburst,note); assert.equal(value.alertOnly,false,note);
  }
  for (const [note,microburst] of [['RUNWAY 27 ARRIVAL, MICROBURST ALERT, 35 KT LOSS.',true], ['RWY 27 DEP WSA 25K+ 2MD.',false], ['27A MBA 40K - 3MF.',true], ['LLWS ALRT, 10 KT LOSS.',false]]) {
    const value=readWindShearAtis(sample({note}));
    assert.ok(value.alertOnly,note); assert.equal(value.microburst,microburst,note);
  }
  for (const note of ['WS020/28045KT.', 'WSA OTS.', 'MBA NOT AVAILABLE.', 'MB.', 'LLWAS OTS.', 'MICROBURST ALERT NOT AVAILABLE.', 'NO WS ADVY IN EFFECT.', 'NO MBA IN EFCT.', 'MICROBURST POSSIBLE LATER.', 'RWY 27 ARR MBA NOT AVAILABLE.']) {
    const value=readWindShearAtis(sample({note}));
    assert.equal(value.active,false,note);assert.equal(value.microburst,false,note);
  }
});

test('ICAO MBST means microburst only in explicit advisory or alert context',()=>{
  for(const note of ['MBST ADVISORIES IN EFFECT.','MBST ADZYS IN EFCT.','RWY 27 ARR MBST ALRT, 35 KT LOSS.']){
    const candidate=readWindShearAtis(sample({note}));
    assert.equal(candidate.microburst,true,note);
    assert.equal(candidate.alertOnly,note.includes('ALRT'),note);
    assert.equal(presentWindShear(advanceWindShear(null,candidate,now),candidate,now).stale,false);
  }
  for(const note of ['MBST.','NO MBST ADVY IN EFFECT.','MBST INFORMATION NOT AVAILABLE.','MBST ALRT NOT AVAILABLE.']){
    const candidate=readWindShearAtis(sample({note}));
    assert.equal(candidate.microburst,false,note);assert.equal(candidate.active,false,note);
  }
});
