import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeMetarReport, decodeTafReport, decodeWeatherToken, formatDecodedTafText } from '../aviation-weather-lookup-core.js';
const decode = (raw) => decodeTafReport(raw, { referenceTime: new Date('2026-11-18T09:00:00Z') });

// Keep explicit expectations separate from the decoder's symbol table.
const weatherExamples = [
  ['VCSH','🌧️','Showers in the vicinity'],['VCTS','🌩️','Thunderstorms in the vicinity'],
  ['VCTSRA','⛈️','Thunderstorms with rain in the vicinity'],['VCFG','🌫️','Fog in the vicinity'],
  ['VCBLSN','❄️','Blowing snow in the vicinity'],['VCBLDU','🏜️','Blowing dust in the vicinity'],
  ['VCBLSA','🏜️','Blowing sand in the vicinity'],['VCVA','🌋','Volcanic ash in the vicinity'],
  ['VCDS','🏜️','Duststorm in the vicinity'],['VCSS','🏜️','Sandstorm in the vicinity'],
  ['VCPO','🏜️','Dust or sand whirls in the vicinity'],['VCFC','🌪️','Funnel cloud in the vicinity'],
  ['RA','🌧️','Rain'],['-RA','🌧️','Light rain'],['+RA','🌧️','Heavy rain'],['DZ','💧','Drizzle'],
  ['SN','❄️','Snow'],['SG','❄️','Snow grains'],['IC','❄️','Ice crystals'],['GR','🧊','Hail'],
  ['GS','🧊','Small hail or snow pellets'],['PL','🧊','Ice pellets'],['PE','🧊','Ice pellets'],
  ['UP','❓','Unknown precipitation'],['BR','🌫️','Mist'],['FG','🌫️','Fog'],['FU','🌫️','Smoke'],
  ['VA','🌋','Volcanic ash'],['DU','🏜️','Widespread dust'],['SA','🏜️','Sand'],['HZ','🌫️','Haze'],
  ['PY','🌊','Spray'],['PO','🏜️','Dust or sand whirls'],['SQ','','Squalls'],['FC','🌪️','Funnel cloud'],
  ['+FC','🌪️','Tornado or waterspout'],['SS','🏜️','Sandstorm'],['DS','🏜️','Duststorm'],
  ['MIFG','🌫️','Shallow fog'],['PRFG','🌫️','Partial fog'],['BCFG','🌫️','Patches of fog'],
  ['BLSN','❄️','Blowing snow'],['BLDU','🏜️','Blowing dust'],['BLPY','🌊','Blowing spray'],
  ['DRSA','🏜️','Low drifting sand'],['DRSN','❄️','Low drifting snow'],['VIRGA','☁️','Virga'],
  ['TS','🌩️','Thunderstorm'],['-TS','🌩️','Thunderstorm (-TS)'],['TSRA','⛈️','Thunderstorm with rain'],
  ['-TSRA','⛈️','Thunderstorm with light rain'],['+TSRAGR','⛈️ 🧊','Thunderstorm with heavy rain and hail'],
  ['TSSN','🌩️ ❄️','Thunderstorm with snow'],['TSGR','🌩️ 🧊','Thunderstorm with hail'],
  ['-SHRA','🌧️','Light rain showers'],['-SHSN','❄️','Light snow showers'],['SHGS','🧊','Showers of small hail or snow pellets'],
  ['FZRA','🧊 🌧️','Freezing rain'],['FZDZ','🧊 💧','Freezing drizzle'],['FZFG','🧊 🌫️','Freezing fog'],
  ['-FZRAPL','🧊 🌧️','Light freezing rain and ice pellets'],['-FZRASN','🧊 🌧️ ❄️','Light freezing rain and snow'],
  ['-SHRASN','🌧️ ❄️','Light rain and snow showers'],['+SHSNRA','❄️ 🌧️','Heavy snow and rain showers'],
  ['RASN','🌧️ ❄️','Rain and snow'],['SNRA','❄️ 🌧️','Snow and rain'],['DZRA','💧 🌧️','Drizzle and rain'],
  ['-RAFG','🌧️ 🌫️','Light rain and fog'],['BRRA','🌫️ 🌧️','Mist and rain'],['DZBR','💧 🌫️','Drizzle and mist'],
];

for (const [code,icons,text] of weatherExamples) {
  test('WX lookup decodes '+code+' consistently in METAR, SPECI, TAF and copy text',()=>{
    const prefix = icons ? icons+' ' : '';
    for(const product of ['METAR','SPECI']){
      const raw=product+' KTCM 180900Z 17010KT 3SM '+code+'=';
      const decoded=decodeMetarReport(raw);
      assert.equal(decoded.raw,raw);
      assert.deepEqual(decoded.conditions.weatherCodes,[code]);
      assert.deepEqual(decoded.conditions.weather,[text]);
      assert.equal(decoded.lines.find(line=>line.label==='Present Weather').value,prefix+text);
      assert.deepEqual(decoded.undecoded,[]);
    }
    const raw='TAF KTCM 180900Z 1809/1912 17010KT 3SM '+code+'=';
    const taf=decode(raw);
    assert.equal(taf.raw,raw);
    assert.deepEqual(taf.blocks[0].conditions.weatherCodes,[code]);
    assert.equal(formatDecodedTafText(taf).split('\n').filter(line=>line.includes('Weather:')).join('\n'),prefix+'Weather: '+text);
    assert.deepEqual(taf.undecoded,[]);
  });
}

test('all two- and three-part rain, snow, hail and pellet combinations retain order and distinct icons',()=>{
  const marks={RA:'🌧️',SN:'❄️',PL:'🧊',GR:'🧊',GS:'🧊'};
  const codes=Object.keys(marks);
  for(const a of codes)for(const b of codes)for(const c of ['',...codes]){
    const parts=[a,b,c].filter(Boolean);
    if(new Set(parts).size!==parts.length)continue;
    for(const sign of ['','-','+'])for(const descriptor of ['','SH','TS']){
      const code=sign+descriptor+parts.join('');
      const group=decodeWeatherToken(code);
      assert.deepEqual(group.phenomena,parts,code);
      assert.equal(group.qualifier,sign);
      assert.equal(group.descriptor,descriptor);
      const storm=descriptor==='TS';
      const expected=storm?[parts.includes('RA')?'⛈️':'🌩️']:[];
      for(const part of parts)if(!storm||part!=='RA')expected.push(marks[part]);
      assert.deepEqual(group.icons,[...new Set(expected)],code);
    }
  }
});

test('KTCM BECMG keeps showers, icing aloft and later rain distinct',()=>{
  const raw='TAF AMD KTCM 222340Z 2223/2403 20008KT 9999 BKN025 OVC030 QNH3023INS TEMPO 2223/2303 BKN015 BECMG 2303/2304 12005KT 9999 OVC035 QNH3011INS BECMG 2313/2314 15006KT 9999 VCSH BKN025 OVC040 610359 QNH3004INS BECMG 2322/2323 17012G18KT 8000 -RA OVC020 620409 QNH2995INS TX07/2321Z TN01/2223Z';
  const taf=decodeTafReport(raw,{referenceTime:'2026-12-23T00:27:00Z'});
  assert.deepEqual(taf.blocks.map(b=>b.conditions.weatherCodes),[[],[],[],['VCSH'],['-RA']]);
  assert.deepEqual(taf.undecoded,[]);
  assert.equal(taf.raw,raw);
  const text=formatDecodedTafText(taf);
  assert.match(text,/🌧️ Weather: Showers in the vicinity[\s\S]*🧊 Icing: Light mixed, 3,500–12,500 ft AGL[\s\S]*🌧️ Weather: Light rain[\s\S]*🧊 Icing: Light rime in cloud, 4,000–13,000 ft AGL/);
});

test('KMEM prevailing, TEMPO, PROB TEMPO, FM and BECMG keep independent groups and qualifiers',()=>{
  const raw='TAF KMEM 222338Z 2300/2406 16014G22KT P6SM VCSH BKN035 OVC050 TEMPO 2300/2301 6SM -SHRA BR PROB30 TEMPO 2301/2303 3SM +TSRAGR BR BKN010CB FM230500 16015KT P6SM VCTS -SHRA BR BECMG 2312/2313 NSW SKC RMK RA TS';
  const taf=decodeTafReport(raw,{referenceTime:'2026-12-23T00:27:00Z'});
  assert.deepEqual(taf.blocks.map(b=>[b.type,b.conditions.weatherCodes]),[
    ['INITIAL',['VCSH']],['TEMPORARY',['-SHRA','BR']],['PROB30 TEMPORARY',['+TSRAGR','BR']],
    ['FROM',['VCTS','-SHRA','BR']],['BECOMING',[]]
  ]);
  assert.deepEqual(taf.undecoded,['RMK RA TS']);
  assert.match(formatDecodedTafText(taf),/🌩️ Weather: Thunderstorms in the vicinity\n🌧️ Weather: Light rain showers\n🌫️ Weather: Mist/);
  assert.match(formatDecodedTafText(taf),/No significant weather/);
});

test('recent weather, trends, comments, and incomplete groups do not become present weather',()=>{
  const invalid=['VC','SH','FZ','BL','MIRA','-VCFG','VCVCSH','++TSRA','RAZZ','VCSHXX','RARA','+TSRAZZ','RAFGDZSN','CLOUD','620409'];
  const metar=decodeMetarReport('METAR KMEM 180900Z 18010KT 10SM vcsh '+invalid.join(' ')+' RERA BKN045 TEMPO TSRA RMK VIRGA SN');
  assert.deepEqual(metar.conditions.weatherCodes,['VCSH']);
  assert.equal(metar.lines.find(line=>line.label==='Recent Weather').value,'🌧️ Rain');
  assert.equal(metar.trendRaw,'TEMPO TSRA');
  assert.deepEqual(metar.undecoded,[...invalid,'SN']);
  assert.deepEqual(decode('TAF KTCM 180900Z 1809/1912 CAVOK 000000 6X0209 620400 51030').undecoded,['000000','6X0209','620400','51030']);
});

test('military TAF turbulence remains separate from weather and LLWS',()=>{
  const taf=decode('TAF KTCM 180900Z 1809/1912 18008KT P6SM SKC 520003 510104 WS020/18040KT TEMPO 1810/1812 530205 FM181300 00000KT SKC 500000');
  assert.ok(taf.blocks.every(b=>b.conditions.weatherCodes.length===0));
  assert.deepEqual(taf.blocks.map(b=>b.conditions.layers.map(l=>l.value)),[
    ['Occasional moderate in clear air, base below 100 ft AGL, 3,000 ft thick','Light, 1,000–5,000 ft AGL'],
    ['Frequent moderate in clear air, 2,000–7,000 ft AGL'],['None']
  ]);
  assert.equal(taf.blocks[0].conditions.windShear.length,1);
});
test('text keeps dated local and UTC periods, gusts and probabilistic changes', () => {
  const text = formatDecodedTafText(decode('TAF KMEM 180900Z 1809/1912 36012G22KT P6SM SKC TEMPO 1810/1812 2SM -TSRA BKN020CB PROB30 1812/1814 1SM SN OVC010 FM181500 18008KT P6SM SCT040 BECMG 1900/1902 VRB03KT'));
  assert.match(text, /Surface wind: from N \(360° true\) at 12 kt, gusting 22 kt/);
  assert.match(text, /Surface wind: from S \(180° true\) at 8 kt/);
  assert.match(text, /Surface wind: Variable at 3 kt/);
  assert.match(text, /Local time zone: America\/Chicago/);
  assert.match(text, /UTC: .*18 NOV/);
  assert.match(text, /Temporary \(TEMPO\)/);
  assert.match(text, /30% chance/);
  assert.match(text, /Becoming/);
  assert.match(text, /⛈️ Weather: Thunderstorm with light rain/);
  assert.match(text, /❄️ Weather: Snow/);
  assert.match(text, /☁️ Sky: Broken at 2000 ft; cumulonimbus/);
  assert.doesNotMatch(text, /☀|🌙/);
});
test('text preserves unknown tokens and calm, no invented weather', () => {
  const text = formatDecodedTafText(decode('TAF KMEM 180900Z 1809/1912 00000KT P6SM SKC WS020/18040KT WS015/37040KT'));
  assert.match(text, /Surface wind: Calm/);
  assert.match(text, /⚠️ Low-level wind shear: Wind from 180° true at 40 kt at 2,000 ft AGL/);
  assert.match(text, /Not decoded: WS015\/37040KT/);
  assert.doesNotMatch(text, /Weather:|from N/);
});
test('all three KMEM shear layers retain exact UTC windows and separate surface wind', () => {
  const raw = 'TAF KMEM 031741Z 0318/0424 15010KT P6SM FEW030 OVC070 FM032000 13010KT 6SM -SHRA FEW025 OVC040 PROB30 0321/0324 3SM TSRA BKN010 OVC015CB FM040200 14014G22KT 6SM -SHRA BKN012 OVC035 WS020/18040KT FM040400 17017G24KT 4SM -TSRA OVC010CB WS020/18050KT TEMPO 0406/0410 23020G28KT 2SM TSRA OVC007CB FM041000 20011KT P6SM -SHRA BKN007 WS020/22040KT FM041600 21011G18KT P6SM FEW010 BKN025 FM042100 21010KT P6SM BKN040';
  const forecast = decodeTafReport(raw, { referenceTime: '2026-12-03T18:20:00Z' });
  assert.deepEqual(forecast.blocks.filter(b => b.conditions.windShear.length).map(b => [
    b.startUtc, b.endUtc, b.conditions.winds[0], b.conditions.windShear[0],
  ]), [
    ['2026-12-04T02:00:00.000Z', '2026-12-04T04:00:00.000Z', '140° true at 14 kt, gusting 22 kt', 'Wind from 180° true at 40 kt at 2,000 ft AGL'],
    ['2026-12-04T04:00:00.000Z', '2026-12-04T10:00:00.000Z', '170° true at 17 kt, gusting 24 kt', 'Wind from 180° true at 50 kt at 2,000 ft AGL'],
    ['2026-12-04T10:00:00.000Z', '2026-12-04T16:00:00.000Z', '200° true at 11 kt', 'Wind from 220° true at 40 kt at 2,000 ft AGL'],
  ]);
  assert.deepEqual(forecast.blocks.find(b => b.type === 'TEMPORARY').conditions.windShear, []);
  assert.equal(forecast.lines.filter(l => l.label === 'Low-level wind shear').length, 3);
  const text = formatDecodedTafText(forecast);
  assert.equal((text.match(/⚠️ Low-level wind shear:/g) || []).length, 3);
  assert.doesNotMatch(text, /Not decoded:.*WS020|advisories in effect/i);
});
test('other heights, three-digit speeds and initial-block shear decode without touching METAR', () => {
  const forecast = decode('TAF KMEM 180900Z 1809/1912 00000KT P6SM SKC WS015/090105KT FM181200 18009KT P6SM SKC=');
  assert.deepEqual(forecast.blocks[0].conditions.windShear, ['Wind from 090° true at 105 kt at 1,500 ft AGL']);
  assert.deepEqual(forecast.blocks[1].conditions.windShear, []);
  const metar = decodeMetarReport('METAR KMEM 180900Z 18009KT 10SM CLR 10/03 A3001 WS020/18040KT');
  assert.equal(metar.conditions.windShear, undefined);
  assert.ok(metar.undecoded.includes('WS020/18040KT'));
});
test('malformed TAF remains visible rather than fabricated forecast', () => {
  assert.match(formatDecodedTafText(decode('unreadable')), /Not decoded: unreadable/);
  assert.equal(formatDecodedTafText(null), '');
});
test('eight bearings show wind-from direction without airflow arrows', () => {
  for (const [bearing, cardinal] of [[0,'N'],[45,'NE'],[90,'E'],[135,'SE'],[180,'S'],[225,'SW'],[270,'W'],[315,'NW']]) {
    const token = String(bearing).padStart(3,'0');
    const text = formatDecodedTafText(decode(`TAF KMEM 180900Z 1809/1912 ${token}05KT P6SM SKC`));
    assert.ok(text.includes(`from ${cardinal} (${bearing}° true)`));
    assert.doesNotMatch(text, /[↓↙←↖↑↗→↘]|wind arrows/i);
  }
});

import { renderResultCards } from '../aviation-weather-lookup.js';
const element = (tag) => ({
  tagName: tag, children: [], handlers: {}, attributes: {},
  append(...children) { this.children.push(...children); },
  appendChild(child) { this.children.push(child); },
  replaceChildren(...children) { this.children = children; },
  setAttribute(name, value) { this.attributes[name] = value; },
  getAttribute(name) { return this.attributes[name] ?? null; },
  addEventListener(name, fn) { this.handlers[name] = fn; },
  focus() { this.focused = true; }, select() { this.selected = true; },
  setSelectionRange(start, end) { this.selection = [start, end]; },
});

test('COPY TEXT preserves every displayed line and offers selectable fallback', async () => {
  const savedDoc = globalThis.document;
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const savedItem = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem');
  try {
    globalThis.document = { createElement: element };
    const container = element('div');
    renderResultCards(container, [{ product: 'TAF', station: 'KMEM', timestamp: '2026-11-18T09:00:00Z', raw: 'TAF KMEM 180900Z 1809/1912 18008KT P6SM SKC WS020/18040KT' }]);
    const flatten = (node) => [node, ...node.children.flatMap(flatten)];
    const nodes = flatten(container);
    const copy = nodes.find(n => n.textContent === 'COPY TEXT');
    const toggle = nodes.find(n => n.textContent === 'DECODE');
    const fallback = nodes.find(n => n.tagName === 'textarea');
    const status = nodes.find(n => n.attributes.role === 'status');
    assert.equal(nodes.some(n => n.className === 'aviation-lookup-message-text'), false);
    assert.equal(copy.hidden, true);
    await toggle.handlers.click();
    const shown = flatten(container).find(n => n.className === 'aviation-lookup-message-text').textContent;
    assert.match(shown, /Low-level wind shear: Wind from 180° true at 40 kt at 2,000 ft AGL/);
    assert.equal(copy.hidden, false);
    assert.match(shown, /Surface wind: from S \(180° true\) at 8 kt/);
    assert.doesNotMatch(shown, /[↓↙←↖↑↗→↘]|wind arrows/i);
    const expected = shown;
    assert.match(expected, /\n\nInitially\nLocal: .*\nUTC: .*\nSurface wind: from S/);
    let copied;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async text => { copied = text; } } } });
    await copy.handlers.click();
    assert.equal(copied, expected);
    assert.equal(fallback.hidden, true);
    assert.match(status.textContent, /Copied/);
    let formats;
    Object.defineProperty(globalThis, 'ClipboardItem', { configurable: true, value: class {
      constructor(data) { this.data = data; }
    } });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
      clipboard: { write: async ([item]) => { formats = item.data; } },
    } });
    await copy.handlers.click();
    assert.equal(await formats['text/plain'].text(), shown);
    const html = await formats['text/html'].text();
    assert.equal((html.match(/<p style="margin:0">/g) || []).length, shown.split('\n').length);
    assert.match(html, /<p style="margin:0">&nbsp;<\/p><p style="margin:0">Initially<\/p>/);
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async () => { throw new Error('Permission denied'); } } } });
    await copy.handlers.click();
    assert.equal(fallback.value, expected);
    assert.equal(fallback.hidden, false);
    assert.deepEqual(fallback.selection, [0, expected.length]);
    assert.equal(fallback.focused, true);
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    await copy.handlers.click();
    assert.equal(fallback.value, expected);
    await toggle.handlers.click();
    assert.equal(copy.hidden, true);
    assert.equal(fallback.hidden, true);
    assert.equal(status.textContent, "");
  } finally {
    globalThis.document = savedDoc;
    if (savedItem) Object.defineProperty(globalThis, 'ClipboardItem', savedItem);
    else delete globalThis.ClipboardItem;
    if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
    else delete globalThis.navigator;
  }
});

test('decoded TAF and METAR mark gusts, squalls and LLWS without changing raw or copy text', async () => {
  const savedDoc = globalThis.document;
  const savedIcon = Object.getOwnPropertyDescriptor(globalThis, 'boardWindIcon');
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const icon = '<svg class="board-wind-icon"></svg>';
  const timestamp = '2026-11-18T09:00:00Z';
  const taf = 'TAF KMEM 180900Z 1809/1912 18008G18KT P6SM SKC WS020/18040KT TEMPO 1810/1812 2SM -RASQ BKN020 PROB30 1812/1814 23020G28KT 1SM TSRA SQ OVC010 WS010/23030KT';
  const metar = 'METAR KMEM 180900Z 18009G21KT 8SM -RA SQ CLR 10/03 A3001';
  const markup = node => typeof node === 'string' ? node : node.innerHTML || node.textContent || node.children.map(markup).join('');
  const flatten = node => [node, ...node.children.filter(child => typeof child !== 'string').flatMap(flatten)];
  try {
    globalThis.document = { createElement: element };
    globalThis.boardWindIcon = () => icon;
    let copied;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
      clipboard: { writeText: async text => { copied = text; } },
    } });
    const container = element('div');
    renderResultCards(container, [
      { product: 'TAF', station: 'KMEM', timestamp, raw: taf },
      { product: 'METAR', station: 'KMEM', timestamp, raw: metar },
    ]);
    for (const toggle of flatten(container).filter(n => n.textContent === 'DECODE')) await toggle.handlers.click();
    const nodes = flatten(container);
    assert.deepEqual(nodes.filter(n => n.className === 'aviation-lookup-raw').map(n => n.textContent), [taf, metar]);
    const forecast = markup(nodes.find(n => n.className === 'aviation-lookup-message-text'));
    assert.equal(forecast.split(icon).length - 1, 6);
    assert.match(forecast, /Initially.*board-wind-icon.*gusting 18 kt.*board-wind-icon.*Low-level wind shear:/s);
    assert.match(forecast, /Temporary \(TEMPO\).*🌧️ Weather: Light rain .*board-wind-icon.*squalls/s);
    assert.match(forecast, /30% chance.*board-wind-icon.*gusting 28 kt.*board-wind-icon.*Low-level wind shear:.*⛈️ Weather: Thunderstorm with rain.*Weather: .*board-wind-icon.*Squalls/s);
    assert.doesNotMatch(forecast, /⚠️|💨|🌬/);
    const surface = nodes.find(n => n.tagName === 'dd' && markup(n).includes('gusting 21 kt'));
    const squalls = nodes.find(n => n.tagName === 'dd' && markup(n).includes('Squalls'));
    assert.ok(markup(surface).includes(`${icon} gusting 21 kt`));
    assert.ok(markup(squalls).includes(`${icon} Squalls`));
    await nodes.find(n => n.textContent === 'COPY TEXT').handlers.click();
    assert.equal(copied, formatDecodedTafText(decode(taf)));
  } finally {
    globalThis.document = savedDoc;
    if (savedIcon) Object.defineProperty(globalThis, 'boardWindIcon', savedIcon);
    else delete globalThis.boardWindIcon;
    if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
    else delete globalThis.navigator;
  }
});
