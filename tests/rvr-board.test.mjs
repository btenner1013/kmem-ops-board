import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const segment=(start,end)=>html.slice(html.indexOf(start),html.indexOf(end));
const code=segment('function readWindShearAtis','function advanceWindShear')+segment('function parseBoardRvr','let lastWindShearAtis');
const {parseBoardRvr,selectBoardRvr}=vm.runInThisContext('(function(){'+code+';return {parseBoardRvr,selectBoardRvr};})()');
const now=Date.parse('2026-12-05T12:03:00Z');
const present={metar:'METAR KMEM 051154Z 00000KT 1/8SM R36L/1200V1400FT FG VV001 A3008 RMK AO2',metarObservedZ:'2026-12-05T11:54:00Z',metarFetchStatus:'OK'};
test('decodes multiple runway designators, variability and bound values in feet',()=>{
 assert.deepEqual(parseBoardRvr('R36L/1200V1400FT R09/M0600VP3000FT R27/P6000FT/U RMK R18/0900FT'),
  [{runway:'36L',range:'1,200–1,400 FT'},{runway:'09',range:'<600–>3,000 FT'},{runway:'27',range:'>6,000 FT'}]);
 for(const raw of ['R36L/1400V1200FT','R00/1200FT','R37/1200FT','R36L/1200M','R36L/1200FTX','R36L/1200FT RVRNO','R36L/1200FT R36L/1400FT','RWY 36L RCR 12'])assert.deepEqual(parseBoardRvr(raw),[]);
});
test('requires current KMEM observations and exact valid report dates',()=>{
 assert.deepEqual(selectBoardRvr(present,now),[{runway:'36L',range:'1,200–1,400 FT',source:'METAR',time:Date.parse(present.metarObservedZ)}]);
 for(const opts of [{metarObservedZ:'2026-12-04T11:54:00Z'},{metarObservedZ:'2026-12-04T23:54:00Z'},{metarFetchStatus:'STALE'},{metar:present.metar.replace('KMEM','KBNA')},{metar:present.metar.replace('METAR','TAF')},{metar:present.metar.replace('R36L/1200V1400FT','')}])assert.deepEqual(selectBoardRvr({...present,...opts},now),[]);
 assert.deepEqual(selectBoardRvr(present,now,true),[]);
});
test('can use current explicit D-ATIS RVR but not stale or contradictory text',()=>{
 const atis={atisText:'MEM ATIS INFO N 1155Z. 00000KT 1/8SM R36R/0800FT FG VV001 A3008. ADVS YOU HAVE INFO N.',atisObservedZ:'2026-12-05T11:55Z',atisReportIdentity:'N:1155Z',atisFetchStatus:'OK',atisSourceIsCurrent:true};
 assert.equal(selectBoardRvr({...present,...atis},now)[0].range,'800 FT');
 assert.deepEqual(selectBoardRvr({...atis,atisReportIdentity:'M:1155Z'},now),[]);
 assert.deepEqual(selectBoardRvr({...atis,atisSourceIsCurrent:false},now),[]);
 assert.equal(selectBoardRvr({...present,...atis,atisText:atis.atisText.replace('R36R/0800FT','')},now)[0].source,'METAR');
});
test('RVR is beside the VIS header with inherited text size, no separate tile',()=>{
 assert.match(html,/class="visibility-detail-head"[\s\S]*?id="visibilityLabel"[\s\S]*?id="rvrHeader" class="detail-label" hidden/);
 assert.match(html,/#rvrHeader \.rvr-reading\{font:inherit/);
 assert.match(html,/@media\(prefers-reduced-motion:no-preference\)\{\s*#rvrHeader/);
 assert.doesNotMatch(html,/id="rvrTile"|id="weatherAdvisoryRow"/);
});
