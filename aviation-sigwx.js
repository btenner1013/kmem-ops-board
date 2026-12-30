// Lookup-only. Match evidence within one broadcast or one forecast period.
// Never merge two reports, renew their ages or consult a live weather source.
import { decodeConditionTokens, decodeTafReport, splitMetarSections } from "./aviation-weather-lookup-core.js";
import { sigPhrases } from "./aviation-sigwx-phrases.js";

export const SIG_FILTERS = Object.freeze({
  all: "All significant WX", mvfr: "MVFR", ifr: "IFR", lifr: "LIFR",
  storm: "Thunderstorms / lightning", vis: "Low visibility / fog / mist",
  wind: "High winds / gusts", shear: "Wind shear / microburst",
  winter: "Snow / ice / freezing precipitation", rain: "Heavy rain", rvr: "Reported RVR",
});

function visibility(tokens) {
  const values = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "CAVOK") values.push({ sm: 10000 / 1609.344, text: t });
    else if (/^\d{4}(NDV)?$/.test(t)) {
      const metres = Number(t.slice(0, 4));
      values.push({ sm: metres / 1609.344, text: metres ? metres + " m" : "<50 m" });
    } else {
      const m = /^([MP]?)(\d+)(?:\/(\d+))?SM$/.exec(t);
      if (!m || m[3] && !Number(m[3])) continue;
      const whole = m[3] && /^\d{1,2}$/.test(tokens[i-1]) ? tokens[i-1] : "";
      const value = Number(whole) + Number(m[2]) / Number(m[3] || 1);
      const delta = m[1] === "M" ? -1e-6 : m[1] === "P" ? 1e-6 : 0;
      values.push({ sm: Math.max(0, value + delta), text: (whole ? whole + " " : "") +
        t.replace(/^M/, "<").replace(/^P/, ">").replace("SM", " SM") });
    }
  }
  // An omitted element may inherit in TEMPO/BECMG. Explicitly unknown may not.
  if (values.length === 1) return values[0];
  return values.length || tokens.some(t => /^(?:\/{4}|\/\/SM)$/.test(t)) ? null : undefined;
}

function ceiling(tokens) {
  let low = Infinity, known = false, unknown = false;
  for (const t of tokens) {
    const layer = /^(BKN|OVC|VV)(\d{3}|\/\/\/)?(?:CB|TCU)?$/.exec(t);
    if (layer) {
      if (!layer[2] || layer[2] === "///") unknown = true;
      else low = Math.min(low, Number(layer[2]) * 100);
    } else if (/^(?:SKC|NSC|NCD|CLR|CAVOK|(?:FEW|SCT)\d{3}(?:CB|TCU)?)$/.test(t)) known = true;
    else if (/^(?:FEW|SCT)?\/{3,}/.test(t) && t.length >= 6) unknown = true;
  }
  if (low < 500) return low;
  if (unknown) return null;
  return known || Number.isFinite(low) ? low : undefined;
}

// Same cutoffs as the Board and Clock reportedFlightCategory. A single
// restrictive field can prove LIFR. Other categories require both fields.
function categoryReason(vis, cig) {
  const v = vis?.sm ?? Infinity, c = cig ?? Infinity;
  const category = v < 1 || c < 500 ? "LIFR" : !vis || cig == null ? null
    : v < 3 || c < 1000 ? "IFR" : v <= 5 || c <= 3000 ? "MVFR" : null;
  if (!category) return null;
  const evidence = [v <= 5 && vis.text, c <= 3000 && "CIG " + c.toLocaleString("en-US") + " ft"];
  return { key: category.toLowerCase(), label: category + " · " + evidence.filter(Boolean).join(" / ") };
}

function strongWind(tokens, forecast) {
  const candidates = tokens.filter(t => /^(?!WS)\S+(?:KT|KMH|MPS)$/.test(t));
  if (candidates.length !== 1) return;
  const m = /^(\d{3}|VRB)\/?(\d{2,3})(?:G(\d{2,3}))?(KT|KMH|MPS)$/.exec(candidates[0]);
  if (!m || m[1] === "000" || Number(m[1]) > 360 || m[3] && Number(m[3]) <= Number(m[2])) return;
  const factor = m[4] === "MPS" ? 3600/1852 : m[4] === "KMH" ? 1000/1852 : 1;
  // Observed instrument highlights and Future WX headlines differ by design.
  const speed = Number(m[2]) * factor, gust = Number(m[3] || 0) * factor;
  if (speed >= (forecast ? 25 : 20)) return "High wind " + m[0];
  if (gust >= (forecast ? 20 : 25)) return "Gusts " + m[0];
}

function rvrReasons(tokens, raw) {
  if (/\bRVRNO\b/.test(raw)) return [];
  const ranges = new Map(), ambiguous = new Set();
  for (const t of tokens) {
    const m = /^R((?:0[1-9]|[12]\d|3[0-6])[LCR]?)\/([MP]?\d{4})(?:V([MP]?\d{4}))?(FT)?(?:\/?[UDN])?$/.exec(t);
    if (!m) continue;
    const [,rw,min,max,unit] = m;
    const value = min + (max ? "V" + max : "") + (unit || "M");
    if (max && Number(min.slice(-4)) > Number(max.slice(-4)) ||
        ranges.has(rw) && ranges.get(rw) !== value) ambiguous.add(rw);
    ranges.set(rw, value);
  }
  return [...ranges].filter(([rw]) => !ambiguous.has(rw))
    .map(([rw,value]) => ({key:"rvr", label:"RVR " + rw + " " + value}));
}

function weatherReasons(conditions, tokens, forecast) {
  const reasons = [];
  const add = (key,label) => { if (label) reasons.push({key,label}); };
  add("wind",strongWind(tokens,forecast));
  if (forecast && conditions.windShear?.length) add("shear","LLWS " + tokens.find(t => /^WS\d{3}\//.test(t)));
  if (conditions.layers?.some(layer => layer.label === "Icing")) add("winter","Icing aloft");
  for (const group of conditions.weatherGroups) {
    const { code, descriptor, phenomena, qualifier } = group;
    const reason = group.text + " (" + code + ")";
    if (descriptor === "TS") add("storm",reason);
    if (phenomena.some(x=>x==="FG" || x==="BR")) add("vis",reason);
    if (descriptor === "FZ" || phenomena.some(x=>["SN","SG","IC","PL","PE","GS","GR"].includes(x))) add("winter",reason);
    if (qualifier === "+" && phenomena.includes("RA")) add("rain",reason);
    if (phenomena.includes("SQ")) add("wind",reason);
  }
  return reasons;
}

function classify(tokens, forecast = false) {
  const clean = tokens.map(t => t.toUpperCase().replace(/[.,;=]+$/, ""))
    .filter((t,i,all) => t && !/\s/.test(t) && !/^(?:NO|NOT|NEG|NEGATIVE|NIL|WITHOUT)$/.test(all[i-1]));
  const decoded = decodeConditionTokens(clean, {taf:forecast});
  const vis = visibility(clean);
  const reasons = weatherReasons(decoded,clean,forecast);
  if (vis?.sm <= 5) reasons.push({key:"vis",label:"VIS " + vis.text});
  return {vis, cig:ceiling(clean), reasons, tokens:clean};
}

function observed(report, raw) {
  const {tokens,reasons} = sigPhrases(report);
  const body = splitMetarSections(raw).observationRaw;
  const fields = report.product === "ATIS" ? tokens :
    body.replace(/^.*?\b\d{6}Z\b\s*/, "").split(/\s+/);
  const wx = classify(fields);
  const category = categoryReason(wx.vis,wx.cig);
  return [{label:"Observed", reasons:[category, ...wx.reasons, ...rvrReasons(wx.tokens,raw), ...reasons].filter(Boolean)}];
}

function stamp(ms) {
  const iso = new Date(ms).toISOString();
  return iso.slice(8,10) + iso.slice(11,13) + iso.slice(14,16) + "Z";
}

function forecast(report, raw) {
  if (/\b(?:CNL|NIL)\b/.test(raw.split(/\bRMK\b/)[0])) return [];
  const taf = decodeTafReport(report, {periodsOnly:true});
  if (!taf.validity) return [];
  const start = Date.parse(taf.validity.startUtc), end = Date.parse(taf.validity.endUtc);
  const periods = taf.blocks.map(block => ({
    ...block, start:Math.max(start,Date.parse(block.startUtc)), end:Math.min(end,Date.parse(block.endUtc)),
    wx:classify(block.tokens,true),
  })).filter(b => b.start < b.end);
  // Prevailing fields change at FM or the end of a BECMG transition.
  // Temporary and probability groups never update later prevailing weather.
  const base = periods.filter(b=>["INITIAL","FROM","BECOMING"].includes(b.type))
    .map(b => ({...b, effective:b.type==="BECOMING" ? b.end : b.start}))
    .sort((a,b)=>a.effective-b.effective);
  let prevailing = {};
  for (const b of base) {
    if (b.type !== "BECOMING") prevailing = {};
    prevailing = b.fields = {
      vis:b.wx.vis === undefined ? prevailing.vis : b.wx.vis,
      cig:b.wx.cig === undefined ? prevailing.cig : b.wx.cig,
    };
  }
  const rows = [];
  for (const b of periods) {
    const primary = b.type==="INITIAL" || b.type==="FROM";
    const edges = [...new Set([b.start,...base.map(v=>v.effective).filter(v=>v>b.start&&v<b.end),b.end])];
    for (let i=0;i<edges.length-1;i++) {
      const from=edges[i], to=edges[i+1];
      const parent=base.findLast(v=>v.effective<=from);
      if (primary && parent?.effective !== b.start) break;
      const {vis,cig,reasons} = b.wx;
      const category = vis === undefined && cig === undefined ? null : categoryReason(
        vis === undefined ? parent?.fields.vis : vis, cig === undefined ? parent?.fields.cig : cig);
      const kind = b.type==="INITIAL" ? "" : b.sourceToken.split(" ").filter(t=>!t.includes("/")).join(" ").replace(/^FM\d+$/,"FM");
      rows.push({label:["Forecast",kind,stamp(from)+"–"+stamp(to)].filter(Boolean).join(" "),
        reasons:[category,...reasons].filter(Boolean)});
    }
  }
  return rows;
}

const cache = new WeakMap();
export function significantMatches(report, selection = ["all"]) {
  if (!report?.raw || !selection.length) return [];
  if (!cache.has(report)) {
    const raw = report.raw.toUpperCase();
    const rows = report.product==="TAF" ? forecast(report,raw)
      : ["METAR","SPECI","ATIS"].includes(report.product) ? observed(report,raw) : [];
    cache.set(report,rows);
  }
  return cache.get(report).flatMap(row=>{
    const items = row.reasons.filter(r=>selection.includes("all") || selection.includes(r.key));
    const labels = new Set(items.map(r=>r.label));
    for (const label of labels) {
      // A compound group can explain several matches. Avoid repeating a
      // remark or a visibility already shown in the category evidence.
      if (label.startsWith("VIS ") && items.some(r=>/^(mvfr|ifr|lifr)$/.test(r.key) && r.label.includes("· " + label.slice(4)))) labels.delete(label);
      if (["Thunderstorm","Fog","Mist","Snow","Heavy rain"].includes(label) &&
          items.some(r=>r.label.startsWith(label + " ") && r.label.includes("("))) labels.delete(label);
    }
    return labels.size ? [{label:row.label, reasons:[...labels]}] : [];
  });
}
