import test from "node:test";
import assert from "node:assert/strict";
import { sigPhrases } from "../aviation-sigwx-phrases.js";

const atis = text => sigPhrases({product:"ATIS",raw:"MEM ATIS INFO B 0254Z. "+text});
const remark = (text, product="METAR") => sigPhrases({product,
  raw:"KMEM 300254Z 18006KT 10SM SCT045 14/11 A2991 RMK AO2 "+text+"="});
const labels = row => row.reasons.map(r => r.label);

test("Special ATIS preserves mixed groups and full RVR, never subsequent notices or trend", () => {
  const groups = "15013G25KT 1 1/2SM R36L/2000VP6000FT +TSRA BR FEW008 BKN012CB";
  const result = sigPhrases({product:"ATIS",raw:"MEM ARR ATIS INFO X 1537Z SPECIAL. "+groups+
    " 09/08 A3011 RMK TWR VIS 3/4. ILS APCH RY 36L. NOTICE TO AIRMEN. RWY 27 GS OTS. R27/0800FT SN."});
  assert.deepEqual(result.tokens,(groups+" 09/08").split(" "));
  assert.deepEqual(result.reasons,[]);
  assert.deepEqual(atis("10SM SCT040 TEMPO 1/4SM FG VV001 RMK LTG DSNT").tokens,["10SM","SCT040"]);
});

test("Spoken ATIS weather, including fractional visibility and multiple layers", () => {
  const row=atis("WINDS VARIABLE AT 8 GUSTING TO 25 KNOTS, VISIBILITY 1 1/2 MILES. SCATTERED AT 400, BROKEN 900 FT. ALTIMETER 29.83.");
  assert.deepEqual(row.tokens,["VRB08G25KT","1","1/2SM","SCT004","BKN009"]);
  assert.deepEqual(atis("WIND CALM. TWR VIS 2SM. SKY CLEAR.").tokens,["00000KT","SKC"]);
  assert.deepEqual(atis("VIS M1/4. WIND 130 AT 4.").tokens,["M1/4SM","13004KT"]);
  assert.deepEqual(atis("NO WEATHER AVAILABLE. NOTAM RWY 27 GS OTS."),{tokens:[],reasons:[]});
});

test("Plain positive weather is separate from negation, equipment and conditional wording", () => {
  assert.deepEqual(labels(atis("HEAVY RAIN, MIST. FREEZING DRIZZLE. SNOW.")),["Heavy rain","Mist","Ice / freezing precipitation","Snow"]);
  for (const text of [
    "NO THUNDERSTORMS OR LIGHTNING.", "NEG FOG. NO SNOW.", "SNOW REMOVAL IN PROGRESS.",
    "NO HEAVY RAIN. THUNDERSTORMS NOT OBSERVED.", "LIGHTNING DETECTION SYSTEM OTS.",
    "NOTICE TO AIRMEN. LIGHTNING. SNOW. HEAVY RAIN.", "MICROBURST POSSIBLE LATER.",
  ]) assert.deepEqual(labels(atis(text)),[],text);
  assert.deepEqual(atis("NO TSRA OR FG. 10SM CLR.").tokens,["10SM","CLR"]);
});

test("Advise after a NOTAM is valid. Shear and microburst signals remain distinguishable", () => {
  assert.deepEqual(labels(atis("15013G21KT 8SM -RA BKN045 A3010. NOTICE TO AIRMEN. RY 36C ALS OTS. WIND SHEAR ADZYS IN EFCT.")),["Wind shear advisory"]);
  for (const phrase of ["WIND SHEAR/MICROBURST ADVISORIES IN EFFECT.", "WS / MB ADVYS IN EFFECT."]) {
    assert.deepEqual(labels(atis(phrase)),["Wind shear advisory","Microburst advisory"]);
  }
  for (const phrase of ["WSA IN EFCT.", "LLWS ADVS IN EFFECT.", "LOW LEVEL WIND SHEAR ADVISORIES ARE IN EFFECT."]) {
    assert.deepEqual(labels(atis(phrase)),["Wind shear advisory"]);
  }
  assert.deepEqual(labels(atis("RWY 27 DEP WSA 25K+ 2MD.")),["Wind shear alert"]);
  assert.deepEqual(labels(atis("27A MBA 40K - 3MF.")),["Microburst alert"]);
  assert.deepEqual(labels(atis("RUNWAY 27 ARRIVAL, MBST ALERT, 35 KT LOSS.")),["Microburst alert"]);
  assert.deepEqual(labels(atis("M/B ADVS IN EFFECT.")),["Microburst advisory"]);
});

test("No false shear from negations, equipment, TAF layer or cancelled statements", () => {
  for (const phrase of ["NO WIND SHEAR ADVISORIES IN EFFECT.", "LLWAS OTS.", "WS020/28045KT.",
      "NO MBA IN EFCT.", "MICROBURST ALERT NOT AVAILABLE.", "WSA OTS.", "MBA.",
      "MBST ADVISORIES IN EFFECT CANCELLED.", "NO MICROBURST ALERT, 35 KT LOSS."]) {
    assert.deepEqual(labels(atis(phrase)),[],phrase);
  }
});

test("Lightning remains qualified when storms end, including ATIS remarks", () => {
  assert.deepEqual(labels(remark("OCNL LTGICCCCG DSNT NE AND E TSE15")),["Distant lightning"]);
  assert.deepEqual(labels(remark("LTGCG VC NW","SPECI")),["Vicinity lightning"]);
  assert.deepEqual(labels(atis("10SM SCT050 A3002 RMK AO2 LTG DSNT NE AND E TSE15 P0004. ILS APCH.")),["Distant lightning"]);
  assert.deepEqual(labels(remark("TSB15E29B35")),["Thunderstorm"]);
  for (const text of ["TSE15","TSB11E14","TSB11 TSE15","NO LTG","LTG NOT OBSERVED","LTGNO","PK WND 19047/1201 WSHFT 41"]) {
    assert.deepEqual(labels(remark(text)),[],text);
  }
});

test("Runway wind shear reported versus forecast and negated", () => {
  const raw = "KMEM 300254Z 13009KT P6SM SKC ";
  for (const phrase of ["WS ALL RWY","WS RWY27","WS RWY 36L"]) {
    assert.deepEqual(labels(sigPhrases({product:"SPECI",raw:raw+phrase})),["Runway wind shear"]);
  }
  assert.deepEqual(labels(atis("10SM CLR WS ALL RWY.")),["Runway wind shear"]);
  assert.deepEqual(labels(atis("10SM CLR NO WS ALL RWY.")),[]);
  assert.deepEqual(labels(sigPhrases({product:"METAR",raw:raw+"BECMG WS ALL RWY"})),[]);
  assert.deepEqual(sigPhrases({product:"TAF",raw:raw+"WS ALL RWY RMK LTG DSNT"}),{tokens:[],reasons:[]});
});
