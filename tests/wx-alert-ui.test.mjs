import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const source = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function functionSource(name) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf('\nfunction ', start + 1);
  assert.ok(start >= 0 && end > start, `${name} exists`);
  return source.slice(start, end);
}
function makeElement() {
  return {
    className: '', innerHTML: '', textContent: '', title: '', children: [],
    append(child) { this.children.push(child); },
    classList: { add(...names) { this.owner.className += ` ${names.join(' ')}`; } },
  };
}
function setup() {
  const elements = Object.fromEntries(['wxTrendBox', 'tafTrendLabel', 'tafTrend'].map(id => [id, makeElement()]));
  for (const element of Object.values(elements)) element.classList.owner = element;
  const context = vm.createContext({
    document: { getElementById: id => elements[id], createElement: () => makeElement() },
    getBoardNowMs: () => Date.parse("2026-12-03T20:16:00Z"),
    observedWxSourceLabel: () => '',
  });
  vm.runInContext(['safeValue','observedWxSourceLabelFromText','compactWxAlertDisplay','decodeBoardWxAlertToken','plainBoardWxAlertText','wxAlertObservationIsCurrent','observedDrizzleMistLabel','formatWxAlertRow','boardWindIcon','boardWindDetailPattern','wxAlertTextHtml','wxAlertDisplayHtml','wxAlertSegmentHtml','forecastWxAlertWithinHorizon','fitBoardSingleLine','setTafTrend'].map(functionSource).join('\n'), context);
  return { elements, render: data => context.setTafTrend(data) };
}
const rain = { code: '-RA', displayText: '🌧️ -RA ATIS', sources: ['ATIS', 'METAR'], displayTone: 'blue', flash: false, pulse: false };
const forecast = { code: '-TSRA', displayText: '⛈️ -TSRA PSBL 04 DEC 00-04Z', sources: ['TAF'], tafWindow: '04 DEC 00-04Z', tafStartIso: '2026-12-04T00:00:00Z', tafEndIso: '2026-12-04T04:00:00Z', displayTone: 'yellow', flash: false, pulse: true };
const payload = (primary = rain, secondary = forecast) => ({ wxAlertVisible: true, wxPrimaryAlert: primary, wxSecondaryAlert: secondary, wxAlertTone: primary.displayTone, wxAlertFlash: primary.flash, wxAlertPulse: primary.pulse });

test('current and possible weather stay in one existing card, current first', () => {
  const { elements, render } = setup();
  render(payload());
  const trend = elements.tafTrend;
  assert.equal(elements.tafTrendLabel.textContent, 'WX ALERT');
  assert.ok(trend.innerHTML.indexOf('LT RAIN') >= 0 && trend.innerHTML.indexOf('LT RAIN') < trend.innerHTML.indexOf('PSBL TSTORMS + LT RAIN'));
  assert.match(trend.innerHTML, /04 DEC 00–04Z/);
  assert.match(trend.className, /wx-alert-pair/);
  assert.equal((source.match(/id="wxTrendBox"/g) || []).length, 1);
});

test('each segment retains its own tone and animation, never the container', () => {
  const { elements, render } = setup();
  render(payload({ ...rain, code: 'TSRA', displayText: '⛈️ TSRA OBS', displayTone: 'red', flash: true }));
  assert.match(elements.tafTrend.innerHTML, /class="wx-alert-segment alert-red alert-flash"/);
  assert.match(elements.tafTrend.innerHTML, /class="wx-alert-segment alert-yellow alert-pulse"/);
  assert.doesNotMatch(elements.tafTrend.className, /alert-red|alert-flash|alert-pulse/);
});

test('same hazard code is abbreviated once without losing possible timing', () => {
  const { elements, render } = setup();
  render(payload(rain, { ...forecast, code: '-RA', tafStartIso: '2026-12-03T23:00:00Z', displayText: '🌧️ -RA PSBL 04 DEC 00-04Z' }));
  assert.equal((elements.tafTrend.innerHTML.match(/LT RAIN/g) || []).length, 1);
  assert.match(elements.tafTrend.innerHTML, /PSBL 04 DEC 00-04Z/);
});

test('distinct intensity is not deduplicated', () => {
  const { elements, render } = setup();
  render(payload(rain, { ...forecast, code: '+RA', tafStartIso: '2026-12-03T23:00:00Z', displayText: '🌧️ +RA PSBL 04 DEC 00-04Z' }));
  assert.match(elements.tafTrend.innerHTML, /LT RAIN/);
  assert.match(elements.tafTrend.innerHTML, /PSBL HVY RAIN/);
});

test('METAR-only source stays METAR even with a retained stale ATIS', () => {
  const { elements, render } = setup();
  const observed = { ...rain, displayText: '🌧️ -RA METAR', sources: ['METAR'] };
  for (const secondary of [forecast, null]) {
    render({ ...payload(observed, secondary), atisText: 'MEM ATIS INFO A 1200Z. 5SM -RA', atisSourceIsCurrent: false, atisFetchStatus: 'STALE' });
    assert.match(elements.tafTrend.innerHTML, /LT RAIN/);
    assert.equal(elements.tafTrendLabel.children.at(-1).textContent,'METAR');
    assert.doesNotMatch(elements.tafTrend.innerHTML, /ATIS|NOW/);
  }
});

test('no current observation means forecast only, never fabricated NOW', () => {
  const { elements, render } = setup();
  render(payload(forecast, null));
  assert.match(elements.tafTrend.innerHTML, /PSBL TSTORMS \+ LT RAIN 04 DEC 00–04Z/);
  assert.doesNotMatch(elements.tafTrend.innerHTML, /OBS|ATIS|NOW|wx-alert-separator/);
  assert.doesNotMatch(elements.tafTrend.className, /wx-alert-pair/);
});

test('repeated updates remove obsolete forecast, color and paired layout', () => {
  const { elements, render } = setup();
  render(payload());
  render(payload(rain, null));
  assert.doesNotMatch(elements.tafTrend.innerHTML, /PSBL|alert-yellow|wx-alert-separator/);
  assert.doesNotMatch(elements.tafTrend.className, /wx-alert-pair/);
  render({ wxAlertVisible: false });
  assert.equal(elements.tafTrend.textContent, 'NONE');
  assert.match(elements.tafTrend.className, /alert-none/);
});

test('structured source text is escaped and tone classes are allowlisted', () => {
  const { elements, render } = setup();
  render(payload({ ...rain, code: 'invalid code', displayText: '<img src=x onerror=bad()> & OBS', displayTone: 'red" onclick="bad()' }, null));
  assert.doesNotMatch(elements.tafTrend.innerHTML, /<img|onclick=/);
  assert.match(elements.tafTrend.innerHTML, /&lt;img/);
  assert.match(elements.tafTrend.innerHTML, /alert-yellow/);
});

test('legacy unstructured payload keeps its existing fallback', () => {
  const { elements, render } = setup();
  render({ wxAlertVisible: true, wxAlertText: '-RA IN METAR', wxAlertTone: 'blue' });
  assert.match(elements.tafTrend.innerHTML, /🌧️<\/span> LT RAIN OBS/);
  assert.match(elements.tafTrend.className, /alert-blue/);
});

test('retained mist is spelled out without changing blue/no-animation styling', () => {
  const { elements, render } = setup();
  const mist = { code: 'BR', displayText: '🌫️ MIST ATIS', sources: ['ATIS'], displayTone: 'blue', flash: false, pulse: false };
  render(payload(mist, { ...mist, sources: ['TAF'], displayText: '🌫️ BR PSBL 12-13Z', tafWindow: '12-13Z', tafStartIso: '2026-12-03T22:00:00Z', tafEndIso: '2026-12-03T23:00:00Z' }));
  assert.match(elements.tafTrend.innerHTML, />☔️<\/span> MIST</);
  assert.doesNotMatch(elements.tafTrend.innerHTML, /\bBR\b|alert-flash|alert-pulse/);
  assert.equal((elements.tafTrend.innerHTML.match(/alert-blue/g) || []).length, 2);
  assert.match(elements.tafTrend.innerHTML, /PSBL 12-13Z/);
});

test('BR METAR and BR ATIS render equivalently while retaining source', () => {
  const { elements, render } = setup();
  for (const sourceName of ['METAR', 'ATIS']) {
    render(payload({ code: 'BR', displayText: `🌫️ BR ${sourceName}`, sources: [sourceName], displayTone: 'blue', flash: false, pulse: false }, null));
    assert.match(elements.tafTrend.innerHTML, />☔️<\/span> MIST</);
    assert.equal(elements.tafTrendLabel.children.at(-1).textContent,sourceName);
    assert.doesNotMatch(elements.tafTrend.innerHTML, /alert-flash|alert-pulse/);
  }
});


const fresh = { atisSourceIsCurrent: true, atisFetchStatus: 'OK', atisObservedZ: '2026-12-03T19:54:00Z',
  metarFetchStatus: 'OK', metarObservedZ: '2026-12-03T19:54:00Z' };

test('fresh ATIS, METAR and SPECI phenomena say NOW without moving the source badge', () => {
  for (const [sourceName, code, label, badge] of [['ATIS','-RA','LT RAIN','ATIS'],['METAR','FG','FOG','METAR'],['SPECI','-SN','LT SNOW','METAR']]) {
    const { elements, render } = setup();
    render({ ...payload({ ...rain, code, label, sources:[sourceName] }), ...fresh });
    assert.ok(!elements.tafTrend.innerHTML.includes(code+' NOW'));
    assert.ok(elements.tafTrend.innerHTML.includes(label+' NOW'));
    assert.equal(elements.tafTrendLabel.children.at(-1).textContent, badge);
    assert.match(elements.tafTrend.innerHTML,/PSBL TSTORMS \+ LT RAIN 04 DEC 00–04Z/);
    assert.equal(elements.tafTrend.innerHTML.match(/\bNOW\b/g).length,1);
  }
});

test('NOW never appears for nearby weather, forecasts, shear, stale, unknown or future observations', () => {
  for (const [alert, overrides] of [
    [{ ...rain,code:'VCSH',label:'SHOWERS VICINITY' },{}],
    [{ ...rain,code:'LLWS',label:'LOW LEVEL WIND SHEAR' },{}],
    [{ ...rain,code:'FG',sources:['ATIS','TAF'],tafWindow:'20-21Z' },{}],
    [rain,{atisSourceIsCurrent:false}],
    [rain,{atisFetchStatus:'USED_LAST_GOOD'}],
    [rain,{atisObservedZ:'2026-12-03T19:16:00Z'}],
    [rain,{atisObservedZ:'2026-12-03T20:22:00Z'}],
    [rain,{atisObservedZ:'2026-12-03T19:54:00'}],
    [{...rain,sources:['METAR']},{metarObservedZ:'2026-12-03T19:01:00Z'}],
    [{...rain,sources:['METAR']},{metarFetchStatus:'STALE'}],
    [forecast,{}],
  ]) {
    const { elements, render } = setup();
    render({ ...payload(alert,null), ...fresh, ...overrides });
    assert.doesNotMatch(elements.tafTrend.innerHTML,/\bNOW\b/);
  }
});

test('distant or expired forecast cannot leak through the legacy copy', () => {
  const { elements, render } = setup();
  const distant = {...forecast, code:'BR', displayText:'🌫️ BR PSBL 04 DEC 06–12Z',
    tafStartIso:'2026-12-04T06:00:00Z', tafEndIso:'2026-12-04T12:00:00Z'};
  render({...payload(distant,null), wxAlertText:distant.displayText});
  assert.equal(elements.tafTrend.textContent,'NONE');
  render({...payload({...forecast,tafEndIso:'2026-12-03T20:16:00Z'},null), wxAlertText:forecast.displayText});
  assert.equal(elements.tafTrend.textContent,'NONE');
  render({...payload(rain,distant), ...fresh});
  assert.match(elements.tafTrend.innerHTML,/LT RAIN NOW/);
  assert.doesNotMatch(elements.tafTrend.innerHTML,/PSBL/);
});

test('approved mist and fog emojis override retained feed icons without changing rain',()=>{
  const { elements, render } = setup();
  for(const [code, category, label, icon] of [
    ['BR','mist','MIST','☔️'], ['FG','fog','FOG','☁️'],
    ['BR/BCFG','mist','MIST / PATCHY FOG','☁️'], ['RA','rain','RAIN','🌧️']
  ]){
    const original=code==='RA'?'🌧️':'🌫️';
    render(payload({...rain,code,category,label,emoji:original,displayText:original+' '+code+' ATIS'},null));
    assert.ok(elements.tafTrend.innerHTML.includes('class="wx-alert-emoji">'+icon),code+': '+elements.tafTrend.innerHTML);
  }
  render(payload({...forecast,code:'FG',category:'fog',emoji:'🌫️',displayText:'🌫️ FG PSBL 04 DEC 00-04Z'},null));
  assert.match(elements.tafTrend.innerHTML,/☁️<\/span> PSBL FOG/);
});


test('squall and wind shear alerts use the board wind symbol without changing the smoke icon',()=>{
  const { elements, render }=setup();
  render(payload({...rain,code:'SQ',emoji:'💨'}, {...forecast,code:'LLWS',emoji:'💨'}));
  const html=elements.tafTrend.innerHTML;
  assert.equal((html.match(/class="board-wind-icon"/g)||[]).length,2);
  assert.match(html,/SQUALLS/);
  assert.match(html,/PSBL LWR LVL WINDSHEAR 04 DEC 00–04Z/);
  assert.doesNotMatch(html,/💨/);
  render(payload({...rain,code:'FU',emoji:'💨'},null));
  assert.match(elements.tafTrend.innerHTML,/💨<\/span> SMOKE/);
});

test('gust and shear wording use one wind symbol per alert, retaining the tone and window',()=>{
  const { elements, render }=setup();
  render(payload({...rain,code:'GUST',label:'GUSTY WINDS',emoji:'🌬️'},
    {...forecast,code:'WS',emoji:'💨',tafStartIso:'2026-12-03T23:00:00Z',tafWindow:'03 DEC 23-04Z'}));
  const html=elements.tafTrend.innerHTML;
  assert.equal((html.match(/class="board-wind-icon"/g)||[]).length,2);
  assert.match(html,/alert-blue.*GUSTY WINDS.*alert-yellow.*PSBL WINDSHEAR 03 DEC 23–04Z/s);
  assert.doesNotMatch(html,/💨|🌬/);
  const format=vm.runInNewContext(['boardWindIcon','boardWindDetailPattern','wxAlertTextHtml'].map(functionSource).join('\n')+'\nwxAlertTextHtml');
  for(const label of ['WIND GUSTS 28 KT','GUSTS 32 KT','PSBL GUSTY WINDS','HIGH WINDS','LLWS','LOW-LEVEL WIND SHEAR','WIND-SHEAR']){
    assert.match(format(label),/class="board-wind-icon"/,label);
  }
  assert.doesNotMatch(format('💨 SMOKE'),/board-wind-icon/);
  assert.match(format('⛈️ TSTORMS + WIND GUSTS'),/⛈️.*TSTORMS.*board-wind-icon.*WIND GUSTS/s);
  assert.match(format('🌧️ RAIN / LLWS'),/🌧️.*RAIN.*board-wind-icon.*LLWS/s);
  assert.doesNotMatch(format('🌧️ RAIN + MIST'),/board-wind-icon/);
});

test('mixed legacy rows keep rain, wind words, and a single wind symbol',()=>{
  const { elements, render }=setup();
  for(const [input,expected] of [
    ['💨 RAIN / LLWS', /RAIN.*board-wind-icon.*WIND\s*SHEAR/is],
    ['🌧️ RAIN / 💨 LLWS', /🌧️.*RAIN.*board-wind-icon.*WIND\s*SHEAR/is],
    ['🌧️ RAIN AND LLWS', /🌧️.*RAIN AND.*board-wind-icon.*WIND\s*SHEAR/is],
    ['TSRA PLUS HIGH WINDS', /⛈️.*TSTORMS.*board-wind-icon.*HIGH WINDS/is],
    ['WX ALERT | 🌧️ LIGHT RAIN / 💨 GUSTY WINDS / 🌬️ HIGH WINDS', /🌧️.*RAIN.*board-wind-icon.*GUSTY WINDS.*HIGH WINDS/is],
    ['⚠️ LLWS', /^<svg .*board-wind-icon.*WIND\s*SHEAR/is],
  ]){
    render({wxAlertVisible:true,wxAlertText:input,wxAlertTone:'yellow',wxAlertPulse:true});
    assert.match(elements.tafTrend.innerHTML,expected,input);
    assert.equal((elements.tafTrend.innerHTML.match(/class="board-wind-icon"/g)||[]).length,1,input);
    assert.doesNotMatch(elements.tafTrend.innerHTML,/💨|🌬|⚠️/,input);
    assert.match(elements.tafTrend.className,/alert-yellow.*alert-pulse/);
  }
  render({wxAlertVisible:true,wxAlertText:'🌬️ SMOKE / 💨 HIGH WINDS',wxAlertTone:'red'});
  assert.match(elements.tafTrend.innerHTML,/🌬️<\/span> SMOKE.*board-wind-icon.*HIGH WINDS/s);
  render({wxAlertVisible:true,wxAlertText:'💨 MICROBURST ALERT',wxAlertTone:'red'});
  assert.doesNotMatch(elements.tafTrend.innerHTML,/board-wind-icon/);
});

test('mixed forecast shear and squalls preserve storm and rain icons with timing',()=>{
  const { elements, render }=setup();
  for(const [code,emoji,weather,wind] of [
    ['-TSRA/LLWS','⛈️','TSTORMS \\+ LT RAIN','LWR LVL WINDSHEAR'],
    ['-RA/SQ','🌧️','LT RAIN','SQUALLS'],
  ]){
    render(payload({...forecast,code,emoji},null));
    assert.match(elements.tafTrend.innerHTML,new RegExp(`alert-yellow alert-pulse.*${emoji}.*${weather}.*board-wind-icon.*${wind} 04 DEC 00–04Z`,'s'));
    assert.equal((elements.tafTrend.innerHTML.match(/class="board-wind-icon"/g)||[]).length,1);
  }
});

test('ATIS shear card retains advisory, stale and microburst distinctions',()=>{
  const box={dataset:{}};
  const source={classList:{toggle(){}}};
  const message={classList:source.classList,set textContent(s){this.innerHTML=s;},
    insertAdjacentHTML(pos,s){assert.equal(pos,'afterbegin');this.innerHTML=s+this.innerHTML;}};
  const elements={windShearBox:box,windShearSource:source,windShearMessage:message};
  const context={document:{getElementById:id=>elements[id]},window:{},getBoardNowMs:()=>0,
    readWindShearAtis:data=>data,advanceWindShear:(_,data)=>data,
    presentWindShear:state=>state,renderBoardRvr(){}};
  const update=vm.runInNewContext('let lastWindShearAtis=null,lastWindShearDisplay="";\n'+
    ['boardWindIcon','updateWindShear'].map(functionSource).join('\n')+'\nupdateWindShear',context);
  update({letter:'A'});
  assert.match(message.innerHTML,/board-wind-icon.*WIND SHEAR ADVISORIES IN EFFECT/s);
  assert.equal(box.dataset.windShearPulse,'true');
  update({letter:'A',stale:true,alertOnly:true});
  assert.match(message.innerHTML,/board-wind-icon.*LAST REPORTED: WIND SHEAR ALERT/s);
  assert.equal(box.dataset.windShearPulse,'false');
  update({letter:'B',microburst:true});
  assert.equal(message.innerHTML,'MICROBURST ADVISORIES IN EFFECT');
  update(null);
  assert.equal(box.hidden,true);
});

test('compound and intense weather expands without changing Zulu time windows',()=>{
  const { elements, render }=setup();
  const cases=[['+TSRA','TSTORMS + HVY RAIN'],['RASN','RAIN + SNOW'],['FZFG','FREEZING FOG'],
    ['BCFG/BR','PATCHY FOG / MIST'],['LLWS','LWR LVL WINDSHEAR']];
  for(const [code,label] of cases){
    render(payload({...forecast,code,tafStartIso:'2026-12-03T23:00:00Z',tafWindow:"03 DEC 23Z-04 DEC 02Z"},null));
    assert.ok(elements.tafTrend.innerHTML.includes(label+" 03 DEC 23Z–04 DEC 02Z"),code);
  }
});

test('single-line fit keeps normal type, shrinks to fit, and makes exceptional overflow keyboard accessible',()=>{
  let active, size=18;
  const context=vm.createContext({
    getComputedStyle:()=>({fontSize:'18px'}),
    document:{createRange:()=>({selectNodeContents(el){active=el;},getBoundingClientRect:()=>({width:active.units*size})})},
  });
  vm.runInContext(functionSource('fitBoardSingleLine'),context);
  const target=(units,clientWidth)=>({
    units,clientWidth,attrs:new Map(),
    style:{removeProperty(){size=18;},setProperty(_key,v){size=parseFloat(v);}},
    toggleAttribute(k,v){if(v)this.attrs.set(k,'');else this.attrs.delete(k);},
    setAttribute(k,v){this.attrs.set(k,v);},removeAttribute(k){this.attrs.delete(k);},
  });
  let el=target(8,220);context.fitBoardSingleLine(el,10);assert.equal(size,18);
  el=target(18,220);context.fitBoardSingleLine(el,10);assert.ok(size>11&&size<13);assert.equal(el.attrs.size,0);
  el=target(30,220);context.fitBoardSingleLine(el,10);assert.equal(size,10);assert.equal(el.attrs.get('tabindex'),'0');
  el.clientWidth=560;context.fitBoardSingleLine(el,10);assert.equal(size,18);assert.equal(el.attrs.size,0);
});

test('1332Z drizzle and mist stay together without crossing sources or reading remarks', () => {
  const { elements, render } = setup();
  const atis = { code:'BR', sources:['ATIS','METAR'], displayText:'🌫️ BR ATIS', displayTone:'blue' };
  const ctx = { atisSourceIsCurrent:true, atisFetchStatus:'OK', atisObservedZ:'2026-12-03T20:06:00Z' };
  const data = { ...payload(atis, null), ...ctx };
  render({...data, atisText:'MEM ATIS INFO E 2006Z SPECIAL. 35007KT 2 1/2SM -DZ BR OVC005 07/07 A2967 RMK AO2.'});
  assert.match(elements.tafTrend.innerHTML, /LT DRIZZLE \+ MIST NOW/);
  assert.equal(elements.tafTrendLabel.children.at(-1).textContent,'ATIS');
  for(const atisText of ['MEM ATIS INFO E 2005Z. 35007KT -DZ BR OVC005',
    'MEM ATIS INFO E 2006Z. 35007KT BR OVC005 RMK -DZ']){
    render({...data, atisText, metar:'SPECI KMEM 032006Z 35007KT -DZ BR OVC005'});
    assert.doesNotMatch(elements.tafTrend.innerHTML,/DRIZZLE/);
  }
});
