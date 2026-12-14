export const WEATHER_REPOSITORY_URL = "https://raw.githubusercontent.com/btenner1013/kmem-ops-board/main/weather.json";

const FUTURE_TOLERANCE_MS = 2 * 60_000;
const OBSERVATION_FIELDS = ["wind", "tempDp", "altimeter", "visibility", "ceiling"];
const DECODED_NUMBERS = ["windSpeedKt", "windDirDeg", "windGustKt", "tempC", "dewpointC", "altimeterRaw", "visibilitySm", "ceilingFt"];
const DECODED_TEXT = ["windDisplay", "tempDpDisplay", "altimeter", "visibilityDisplay", "ceilingDisplay", "wxAlertText"];

function utcTime(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?Z$/.test(value)) return null;
  const iso = value.replace(" ", "T");
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 16) === iso.slice(0, 16) ? parsed : null;
}

function metarIdentity(data) {
  const raw = data.metar.trim().toUpperCase();
  if (raw === "METAR UNAVAILABLE" && !data.metarObservedZ && !/^(OK|WARN_SOURCE)$/.test(data.metarFetchStatus)) return [];
  const header = raw.match(/^(?:(METAR|SPECI)\s+)?(COR\s+)?KMEM\s+(COR\s+)?(\d{6})Z\s+(\S.*)$/s);
  const time = utcTime(data.metarObservedZ);
  if (!header || time === null) return null;
  const stamp = new Date(time).toISOString().slice(8, 16).replace(/[T:]/g, "");
  if (header[4] !== stamp || /^(?:(?:AUTO|COR)\s+)*(?:NIL|MISSING|UNAVAILABLE)\b/.test(header[5])) return null;
  const body = header[5].split(/\s+RMK\b/)[0];
  const correction = Boolean(header[2] || header[3]) || /(?:^|\s)COR(?:\s|$)/.test(body);
  return [time, Number(correction), Number(header[1] === "SPECI")];
}

function atisIdentity(data) {
  const raw = data.atisText.trim().toUpperCase();
  if ((!raw || raw === "D-ATIS UNAVAILABLE") && !data.atisObservedZ && data.atisSourceIsCurrent !== true && data.atisFetchStatus !== "OK") return [];
  const header = raw.match(/\bINFO(?:RMATION)?\s+([A-Z])\D{0,12}(\d{4})Z\b/);
  const time = utcTime(data.atisObservedZ);
  if (!header || time === null || !/\b(?:MEM|KMEM|MEMPHIS)\b/.test(raw.slice(0, header.index))) return null;
  const [, letter, hhmm] = header;
  const stamp = new Date(time).toISOString().slice(11, 16).replace(":", "");
  if (hhmm !== stamp || (data.atisReportIdentity && data.atisReportIdentity !== `${letter}:${hhmm}Z`)) return null;
  return [time, letter.charCodeAt(0)];
}

function readSnapshot(data, nowMs) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const generation = utcTime(data.allFeedsUpdatedZ || data.lastUpdatedZ);
  if (generation === null || generation > nowMs + FUTURE_TOLERANCE_MS) return null;
  if (!["metar", "taf", "atisText", "metarFetchStatus", "atisFetchStatus"].every(key => typeof data[key] === "string") ||
      !data.taf.trim() || !data.metarFetchStatus.trim() || !data.atisFetchStatus.trim() ||
      !Array.isArray(data.wxAlerts) || typeof data.wxAlertVisible !== "boolean" ||
      !DECODED_TEXT.every(key => typeof data[key] === "string") ||
      !DECODED_NUMBERS.every(key => data[key] === null || Number.isFinite(data[key]))) return null;

  const metar = metarIdentity(data);
  const atis = atisIdentity(data);
  if (!metar || !atis || metar[0] > generation + FUTURE_TOLERANCE_MS || atis[0] > generation + FUTURE_TOLERANCE_MS) return null;
  const sources = OBSERVATION_FIELDS.map(key => data.obsFieldSources?.[key]);
  if (sources.some(source => !["ATIS", "METAR", "NONE"].includes(source)) ||
      (sources.includes("ATIS") && !atis.length) || (sources.includes("METAR") && !metar.length)) return null;
  const observedSources = new Set(sources.filter(source => source !== "NONE"));
  const expectedSource = observedSources.size === 2 ? "MIXED" : [...observedSources][0] || "NONE";
  if (data.obsSource !== expectedSource) return null;

  const seconds = utcTime(data.workflowMetadata?.lastWorkflowTimestampZ);
  const sameMinute = seconds !== null && Math.floor(seconds / 60_000) === Math.floor(generation / 60_000);
  return { generation: sameMinute ? seconds : generation, metar, atis };
}

function compareMetar(candidate, current) {
  return (candidate[0] ?? 0) - (current[0] ?? 0) || candidate[1] - current[1] || candidate[2] - current[2] || 0;
}

function compareAtis(candidate, current) {
  const timeOrder = (candidate[0] ?? 0) - (current[0] ?? 0);
  if (timeOrder || !candidate.length || !current.length) return timeOrder;
  const letterAdvance = (candidate[1] - current[1] + 26) % 26;
  return letterAdvance <= 13 ? letterAdvance : letterAdvance - 26;
}

export function selectWeatherSnapshot(current, candidate, nowMs) {
  const next = readSnapshot(candidate, nowMs);
  if (!next) return current && readSnapshot(current, nowMs) ? current : null;
  const previous = readSnapshot(current, nowMs);
  if (!previous) return candidate;

  const metarOrder = compareMetar(next.metar, previous.metar);
  const atisOrder = compareAtis(next.atis, previous.atis);
  if (metarOrder < 0 || atisOrder < 0 || next.generation < previous.generation) return current;
  return next.generation > previous.generation || metarOrder > 0 || atisOrder > 0 ? candidate : current;
}
