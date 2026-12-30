// Archive matches describe this broadcast alone. They never latch an alert
// from another time or give retained ATIS new operational authority.
const TREND = /\b(?:TEMPO|BECMG|NOSIG|PROB(?:30|40)|(?:FM|TL|AT)\d{4,6}|TAF|FORECAST)\b/;
const OPERATIONS = /\b(?:NOTAMS?|NOTICE|ILS|APCHS?|APPROACH(?:ES)?|RUNWAYS?|RWYS?|RYS?|LANDING|DEPG|DEPARTING|ADVS|ADVISE|FREQUENCIES|SIMUL)\b/;
const NON_REPORT = /\b(?:NO|NOT|NEG(?:ATIVE)?|WITHOUT|NIL|CANCELLED|CANCELED|ENDED|CEASED|UNAVAILABLE|INOP|OTS|POSSIBLE|POTENTIAL|EXPECTED|EXPECT|FORECAST|CHANCE OF|WATCH FOR|FREE OF)\b/;
const WS = /\bWS\s+(?:ALL\s+RWYS?|RWY\s*(?:0?[1-9]|[12]\d|3[0-6])[LCR]?)\b/;

// Match the explicit advisory and alert grammar of readWindShearAtis in
// index.html. In KMEM broadcasts these can occur after the NOTAM section.
const WIND = /(?:WIND[- ]?SHEAR|LLWS|L\s*\/\s*L\s*WS|WSA|W\s*\/\s*S|WS)/;
const MICRO = /(?:MICRO[- ]?(?:BURSTS?|BRSTS?|BSTS?|B)|MBST|MBA|M\s*\/\s*B|MB)/;
const HAZARD = '(' + WIND.source + '|' + MICRO.source + ')';
const RUNWAY = /(?:(?:RWY|RUNWAY)\s+\d{1,2}[LCR]?\s*(?:ARR(?:IVAL)?|DEP(?:ARTURE)?)|\d{1,2}[LCR]?[AD])/;
const ADVISORY = new RegExp(/^(?:LOW[- ]LEVEL\s+)?/.source + HAZARD +
  "(?:" + /\s*(?:\/|&|\bAND\b)\s*/.source + HAZARD + ")?" +
  /\s+(?:ADVISOR(?:Y|IES)|ADVYS?|ADZYS?|ADVS?)(?:\s+(?:IS|ARE))?\s+(?:IN\s+)?(?:EFFECT|EFCT|EFF)\b/.source);
const ALERT = new RegExp("^(?:" + RUNWAY.source + ",?\\s+)?" + HAZARD + /\s+AL(?:E)?RTS?(?=\s*(?:,|\d|$))/.source);
const RIBBON = new RegExp("^" + RUNWAY.source + /,?\s+(WSA|MBA)\s+\d{1,2}\s*K(?:T|TS)?\s*(?:[+\-−]|(?:GAIN|LOSS)\b)/.source);

function advisories(text, add) {
  for (const part of text.split(/[.;!\n]/)) {
    const phrase = part.trim();
    const advisory = phrase.match(ADVISORY) || phrase.match(/^(WSA|MBA)(?:\s+(?:IS|ARE))?\s+IN\s+(?:EFFECT|EFCT|EFF)\b/);
    const match = advisory || phrase.match(ALERT) || phrase.match(RIBBON);
    if (!match || NON_REPORT.test(phrase.slice(match[0].length))) continue;
    for (const hazard of match.slice(1).filter(Boolean)) {
      add("shear", (MICRO.test(hazard) ? "Microburst" : "Wind shear") + (advisory ? " advisory" : " alert"));
    }
  }
}

// Normalize explicitly spoken values. Do not supply a missing sky or use a
// tower visibility as prevailing visibility.
function observationTokens(weather) {
  return weather
    .replace(/\b(?:TWR|TOWER)\s+VIS(?:IBILITY)?\s+(?:IS\s+)?(?:\d+\s+)?[MP]?\d+(?:\/\d+)?(?:\s*SM)?\b/g, " ")
    .replace(/\bWINDS?\s+(?:ARE\s+)?CALM\b/g, "00000KT")
    .replace(/\bWINDS?\s+(\d{3}|VRB|VARIABLE)\s+(?:AT\s+)?(\d{1,3})(?:\s*(?:KTS?|KNOTS?))?(?:\s*(?:GUSTING|GUSTS?|G)(?:\s+TO)?\s*(\d{1,3})(?:\s*(?:KTS?|KNOTS?))?)?\b/g,
      (_,dir,kt,g) => (dir === "VARIABLE" ? "VRB" : dir) + kt.padStart(2,"0") + (g ? "G"+g.padStart(2,"0") : "") + "KT")
    .replace(/\bVIS(?:IBILITY)?\s+(?:IS\s+)?((?:\d+\s+)?[MP]?\d{1,2}(?:\/\d+)?)(?:\s*(?:SM|(?:STATUTE\s+)?MILES?))?\b(?!\s*(?:KM|MET(?:ER|RE)S?)\b)/g, "$1SM")
    .replace(/\b(?:SKY CLEAR|CLEAR SKIES)\b/g, "SKC")
    .replace(/\b(FEW|SCATTERED|BROKEN|OVERCAST|VERTICAL VISIBILITY)\s+(?:AT\s+)?(\d{3,5})(?:\s*(?:FEET|FT))?\b/g,
      (all,layer,n) => Number(n)%100 ? all : ({FEW:"FEW",SCATTERED:"SCT",BROKEN:"BKN",OVERCAST:"OVC","VERTICAL VISIBILITY":"VV"})[layer]+(Number(n)/100).toString().padStart(3,"0"))
    .split(/\s+/).filter(Boolean);
}

function positiveParts(text) {
  return text.split(/[.;!,\n]|\bBUT\b/).map(part => {
    const i = part.search(NON_REPORT);
    if (i < 0) return part;
    // Both "no lightning" and "lightning not observed" are negatives.
    return part.slice(0,i).replace(/\b(?:LTG(?:IC|CC|CG|CA)*|TS|LIGHTNING|THUNDERSTORMS?|FOG|MIST|HEAVY RAIN|SNOW|ICE|WIND SHEAR|MICROBURSTS?)\s*(?:IS|ARE|WAS|WERE)?\s*$/, "");
  });
}

function weatherPhrases(parts, add, remarks = false) {
  let stormActive = false;
  for (const part of parts) {
    for (const match of part.matchAll(/\b(LTG(?:IC|CC|CG|CA)*|LIGHTNING|THUNDERSTORMS?|TS)\b(?!\s+(?:DETECTION|SYSTEM|SENSOR|PROTECTION|ARRESTER|EQUIPMENT|INFO(?:RMATION)?)\b)/g)) {
      if (!remarks && match[0] === "TS") continue; // Handled by decodeConditionTokens
      const context = part.slice(Math.max(0,match.index-12),match.index+match[0].length+12);
      const hazard = /^(?:LTG|LIGHTNING)/.test(match[0]) ? "lightning" : "thunderstorm";
      const location = /\b(?:DSNT|DISTANT)\b/.test(context) ? "Distant " : /\b(?:VC|VICINITY)\b/.test(context) ? "Vicinity " : "";
      add("storm",location ? location+hazard : hazard[0].toUpperCase()+hazard.slice(1));
    }
    // LTG DSNT may coexist with TSE15. Only a final B in a TS sequence
    // points to an ongoing thunderstorm, even when lightning continues.
    for (const [group] of part.matchAll(/\bTS(?:[BE](?:[0-2]\d)?[0-5]\d)+\b/g)) {
      stormActive = group.lastIndexOf("B") > group.lastIndexOf("E");
    }
    if (/\bFOG\b/.test(part) || remarks && /\bFG\b/.test(part)) add("vis","Fog");
    if (/\bMIST\b/.test(part) || remarks && /\bBR\b/.test(part)) add("vis","Mist");
    if (/\bHEAVY RAIN(?: SHOWERS?)?\b/.test(part)) add("rain","Heavy rain");
    if (/\bSNOW(?:FALL)?\b(?!\s+(?:REMOVAL|PLOW|EQUIPMENT|DEPTH|BANKS?|ON GROUND)\b)/.test(part)) add("winter","Snow");
    if (/\b(?:FREEZING (?:RAIN|DRIZZLE|PRECIPITATION)|ICE (?:PELLETS|CRYSTALS))\b/.test(part)) add("winter","Ice / freezing precipitation");
  }
  if (stormActive) add("storm","Thunderstorm");
}

export function sigPhrases(report) {
  const product = String(report?.product || "").toUpperCase();
  const reasons = [];
  const add = (key,label) => {
    if (!reasons.some(reason => reason.key === key && reason.label === label)) reasons.push({key,label});
  };
  const atis = product === "ATIS";
  if (!atis && product !== "METAR" && product !== "SPECI") return {tokens:[],reasons};
  const raw = String(report.raw || "").toUpperCase().replace(/[ \t]+/g, " ").replace(/=$/, "").trim();
  const body = (atis ? raw.replace(/^[\s\S]*?\b\d{4}Z\b\s*(?:SPECIAL|SPECI|COR)?\s*[.,:]?/, "") : raw)
    .split(TREND,1)[0];
  if (atis) advisories(body,add);
  const [observation, remarks = ""] = body.split(/\b(?:RMKS?|REMARKS?)\b/,2);
  if (positiveParts(body.split(/\b(?:NOTAMS?|NOTICE)\b/,1)[0]).some(part => WS.test(part))) add("shear","Runway wind shear");
  weatherPhrases(positiveParts(remarks.split(OPERATIONS,1)[0]),add,true);
  if (!atis) return {tokens:[],reasons};
  const weather = observation.split(OPERATIONS,1)[0]
    .split(/\b(?:A\d{4}|Q\d{4}|ALTIMETER|QNH|LLWS|WSA|WIND[- ]?SHEAR|MICRO[- ]?BURSTS?)\b/,1)[0];
  const parts = positiveParts(weather);
  weatherPhrases(parts,add);
  return {tokens:observationTokens(parts.join(" ")),reasons};
}
