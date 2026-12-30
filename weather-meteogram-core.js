import {
  decodeTafReport,
  decodeWeatherToken,
  splitMetarSections,
  isValidIcao,
  normalizeIcao,
  resolveStationTimeZone,
} from "./aviation-weather-lookup-core.js";

export const METEOGRAM_DEFAULT_RANGE = "24";
export const METEOGRAM_ALLOWED_RANGES = Object.freeze(new Set([
  "1", "2", "3", "6", "12", "24", "48", "96",
  "today", "yesterday", "168", "336", "720", "date", "custom",
]));

const MPH_PER_KNOT = 1.150779448;
const HPA_PER_INHG = 33.8638866667;
const KNOTS_PER_METRE_PER_SECOND = 1.943844492;
const METRES_PER_STATUTE_MILE = 1609.344;
const MILLIMETRES_PER_INCH = 25.4;
const NWS_AMOUNT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_ROUTINE_PRECIP_INTERVAL_MS = 90 * 60 * 1000;
const METEOGRAM_MAX_FORECAST_HOURS = 36;
const METEOGRAM_MIN_SAMPLE_SPACING_MS = 30 * 60 * 1000;
const METEOGRAM_MAX_FORECAST_MS = METEOGRAM_MAX_FORECAST_HOURS * 60 * 60 * 1000;
const NWS_GRID_SOURCE = "NOAA/NWS forecast grid";
const GFS_PRESSURE_PRODUCT = "OPEN_METEO_GFS_MSLP";
const GFS_PRESSURE_SOURCE = "NOAA GFS / HRRR via Open-Meteo";
const GFS_PRESSURE_MODEL = "gfs_seamless";
const OPEN_METEO_GFS_HOST = "api.open-meteo.com";
const OPEN_METEO_GFS_PATH = "/v1/gfs";
const KMEM_FORECAST_POINT = Object.freeze({ latitude: 35.0424, longitude: -89.9767 });
const GFS_GRID_POINT_TOLERANCE_DEGREES = 0.25;
const PRESSURE_SAMPLE_INTERVAL_MS = 60 * 60 * 1000;
const MIN_PLAUSIBLE_MSLP_HPA = 800;
const MAX_PLAUSIBLE_MSLP_HPA = 1100;

function normalizedRaw(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function finiteJsonNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isoTimestamp(value) {
  if (typeof value !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value.trim())) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function isoDurationMilliseconds(value) {
  const match = String(value || "").trim().match(
    /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i,
  );
  if (!match || !match.slice(1).some((part) => part !== undefined)) return null;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => part === undefined ? 0 : Number(part));
  if (![days, hours, minutes, seconds].every((part) => Number.isFinite(part) && part >= 0)) return null;
  const milliseconds = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
  return Number.isFinite(milliseconds) && milliseconds > 0 ? milliseconds : null;
}

function parsedValidTime(value) {
  const parts = String(value || "").trim().split("/");
  if (parts.length !== 2) return null;
  const startZ = isoTimestamp(parts[0]);
  if (!startZ) return null;
  const startMs = Date.parse(startZ);
  const durationMs = isoDurationMilliseconds(parts[1]);
  let endMs = durationMs === null ? Date.parse(isoTimestamp(parts[1]) || "") : startMs + durationMs;
  if (!Number.isFinite(endMs) || endMs <= startMs) return null;
  return {
    validStartZ: startZ,
    validEndZ: new Date(endMs).toISOString(),
    startMs,
    endMs,
  };
}

function signedTemperature(token) {
  const value = String(token || "").toUpperCase();
  if (!/^M?\d{2}$/.test(value)) return null;
  const magnitude = Number(value.replace(/^M/, ""));
  return value.startsWith("M") ? -magnitude : magnitude;
}

function fractionValue(value) {
  const match = String(value || "").match(/^(\d+)\/(\d+)$/);
  if (!match || Number(match[2]) === 0) return null;
  return Number(match[1]) / Number(match[2]);
}

function parseVisibility(rawBody, windMatch) {
  const start = windMatch ? windMatch.index + windMatch[0].length : 0;
  const tail = rawBody.slice(start);
  if (/(?:^|\s)CAVOK(?=\s|$)/i.test(tail)) {
    return {
      valueSm: 10000 / METRES_PER_STATUTE_MILE,
      qualifier: "≥",
      display: "≥10 KM",
      cavok: true,
    };
  }
  let match = tail.match(/\bP(\d+(?:\.\d+)?)SM\b/i);
  if (match) return { valueSm: Number(match[1]), qualifier: ">", display: `>${match[1]} SM` };
  match = tail.match(/\bM(\d+\/\d+)SM\b/i);
  if (match) {
    const value = fractionValue(match[1]);
    return { valueSm: value, qualifier: "<", display: value === null ? "—" : `<${match[1]} SM` };
  }
  match = tail.match(/\b(\d+)\s+(\d+\/\d+)SM\b/i);
  if (match) {
    const fraction = fractionValue(match[2]);
    const value = fraction === null ? null : Number(match[1]) + fraction;
    return { valueSm: value, qualifier: "", display: value === null ? "—" : `${match[1]} ${match[2]} SM` };
  }
  match = tail.match(/\b(\d+\/\d+)SM\b/i);
  if (match) {
    const value = fractionValue(match[1]);
    return { valueSm: value, qualifier: "", display: value === null ? "—" : `${match[1]} SM` };
  }
  match = tail.match(/\b(\d+(?:\.\d+)?)SM\b/i);
  if (match) return { valueSm: Number(match[1]), qualifier: "", display: `${match[1]} SM` };

  // International reports commonly use four-digit prevailing visibility in metres.
  match = tail.match(/(?:^|\s)(\d{4})(?:NDV)?(?=\s|$)/);
  if (match) {
    const metres = match[1] === "0000" ? 50 : Number(match[1]);
    const valueSm = match[1] === "9999" ? 10000 / METRES_PER_STATUTE_MILE : metres / METRES_PER_STATUTE_MILE;
    return {
      valueSm,
      qualifier: match[1] === "9999" ? "≥" : match[1] === "0000" ? "<" : "",
      display: match[1] === "9999" ? "≥10 KM" : `${match[1] === "0000" ? "<" : ""}${metres} M`,
    };
  }
  return { valueSm: null, qualifier: "", display: "—", cavok: false };
}

function parseClouds(rawBody) {
  const layers = [];
  const pattern = /\b(FEW|SCT|BKN|OVC|VV)(\d{3}|\/\/\/)(CB|TCU)?(?=\s|$)/g;
  for (const match of rawBody.matchAll(pattern)) {
    const heightFt = match[2] === "///" ? null : Number(match[2]) * 100;
    layers.push({
      cover: match[1],
      heightFt,
      convective: match[3] || "",
      raw: match[0],
    });
  }
  const clearToken = rawBody.match(/\b(?:CLR|SKC|NSC|NCD)\b/)?.[0] || "";
  const clear = Boolean(clearToken);
  const cavok = /(?:^|\s)CAVOK(?=\s|$)/.test(rawBody);
  const ceilingCandidates = layers
    .filter((layer) => ["BKN", "OVC", "VV"].includes(layer.cover) && layer.heightFt !== null)
    .map((layer) => layer.heightFt);
  return {
    layers,
    clear,
    cavok,
    ceilingFt: ceilingCandidates.length ? Math.min(...ceilingCandidates) : null,
    display: layers.length ? layers.map((layer) => layer.raw).join(" · ") : clear ? clearToken : cavok ? "CAVOK" : "—",
  };
}

function parseWeatherCodes(rawBody) {
  // An ICAO identifier such as SARA can itself look like two phenomena.
  const body = rawBody.replace(/^(?:(?:METAR|SPECI)\s+)?(?:COR\s+)?[A-Z0-9]{4}\s+(?:COR\s+)?\d{6}Z\b/i, "").replace(/=$/, "");
  return body.split(/\s+/).map(decodeWeatherToken).filter(Boolean).map(({ code }) => code);
}

function weatherCategory(groups) {
  const descriptors = groups.map((group) => group.descriptor);
  const phenomena = groups.flatMap((group) => group.phenomena);
  const has = (...codes) => codes.some((code) => phenomena.includes(code));
  if (descriptors.includes("TS")) return "thunder";
  if (has("SQ", "FC")) return "significant";
  if (descriptors.includes("FZ") || has("PL", "PE", "IC", "GR", "GS")) return "ice";
  if (has("SN", "SG")) return "snow";
  if (descriptors.includes("SH")) return "showers";
  if (has("RA", "DZ")) return "rain";
  if (has("FG", "BR")) return "fog";
  if (has("HZ", "FU", "VA", "DU", "SA", "PY", "PO", "SS", "DS")) return "obscuration";
  return "other";
}

export function meteogramWeatherPresentation(codes, clouds) {
  if (codes.length) {
    const groups = codes.map(decodeWeatherToken).filter(Boolean);
    // SQ uses the same vector wind mark as the lookup, with the code as its text fallback.
    const symbols = [...new Set(groups.flatMap(({ icons, phenomena }) => (
      phenomena.includes("SQ") ? [...icons, "SQ"] : icons
    )))];
    const label = groups.map(({ text }) => text.toUpperCase()).join(" · ");
    return { symbols, icon: symbols.join(" ") || "·", label: label || codes.join(" "), category: weatherCategory(groups) };
  }
  if (clouds.cavok) return { icon: "◒", label: "CAVOK" };
  if (clouds.clear) return { icon: "☀", label: "CLEAR" };
  if (clouds.layers.some((layer) => ["BKN", "OVC", "VV"].includes(layer.cover))) return { icon: "☁", label: "CLOUDY" };
  if (clouds.layers.length) return { icon: "◒", label: "PARTLY CLOUDY" };
  return { icon: "·", label: "NO WX CODE" };
}

function localPrecipitation(codes) {
  // A nearby shower or windblown snow does not establish falling precipitation at the field.
  const falling = codes.map(decodeWeatherToken)
    .filter((group) => group && group.qualifier !== "VC" && !["BL", "DR"].includes(group.descriptor))
    .flatMap((group) => group.phenomena);
  return {
    rain: falling.some((code) => ["RA", "DZ"].includes(code)),
    snow: falling.some((code) => ["SN", "SG", "PL", "PE", "GS"].includes(code)),
  };
}

function parsedDecodedWind(values) {
  const text = String(Array.isArray(values) ? values.at(-1) || "" : "");
  if (!text) return null;
  if (/^Calm$/i.test(text)) {
    return { windDirectionDeg: 0, windVariable: false, windSpeedKt: 0, windGustKt: null };
  }
  const match = text.match(/^(Variable|(\d+)° true) at (\d+(?:\.\d+)?) (kt|m\/s)(?:, gusting (\d+(?:\.\d+)?) \4)?$/i);
  if (!match) return null;
  const factor = match[4].toLowerCase() === "m/s" ? KNOTS_PER_METRE_PER_SECOND : 1;
  return {
    windDirectionDeg: match[2] ? Number(match[2]) : null,
    windVariable: /^Variable$/i.test(match[1]),
    windSpeedKt: Number(match[3]) * factor,
    windGustKt: match[5] ? Number(match[5]) * factor : null,
  };
}

function mixedFraction(value) {
  const text = String(value || "").trim();
  const mixed = text.match(/^(\d+)\s+(\d+)\/(\d+)$/);
  if (mixed && Number(mixed[3])) return Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]);
  const fraction = text.match(/^(\d+)\/(\d+)$/);
  if (fraction && Number(fraction[2])) return Number(fraction[1]) / Number(fraction[2]);
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

function parsedDecodedVisibility(values) {
  const text = String(Array.isArray(values) ? values.at(-1) || "" : "");
  if (!text) return null;
  if (/^10 km or greater/i.test(text)) {
    return {
      visibilitySm: 10000 / METRES_PER_STATUTE_MILE,
      visibilityQualifier: "≥",
      visibilityDisplay: "≥10 KM",
      cavok: /no significant weather or cloud/i.test(text),
    };
  }
  const metres = text.match(/^(Less than )?(\d+(?:\.\d+)?) metres$/i);
  if (metres) {
    return {
      visibilitySm: Number(metres[2]) / METRES_PER_STATUTE_MILE,
      visibilityQualifier: metres[1] ? "<" : "",
      visibilityDisplay: `${metres[1] ? "<" : ""}${metres[2]} M`,
      cavok: false,
    };
  }
  const statute = text.match(/^(Greater than |Less than )?(.+?) statute mile(?:s)?$/i);
  if (!statute) return null;
  const value = mixedFraction(statute[2]);
  if (value === null) return null;
  const qualifier = /^Greater/i.test(statute[1] || "") ? ">" : /^Less/i.test(statute[1] || "") ? "<" : "";
  return {
    visibilitySm: value,
    visibilityQualifier: qualifier,
    visibilityDisplay: `${qualifier}${statute[2]} SM`,
    cavok: false,
  };
}

function parsedDecodedClouds(values, cavok = false) {
  const source = Array.isArray(values) ? values : [];
  const clearEntry = source.find((value) => /^(?:Sky clear|Clear below|No significant cloud|No cloud detected)/i.test(value));
  const clear = Boolean(clearEntry);
  const clearDisplay = /^No significant cloud/i.test(clearEntry || "")
    ? "NSC"
    : /^No cloud detected/i.test(clearEntry || "")
      ? "NCD"
      : /^Sky clear/i.test(clearEntry || "")
        ? "SKC"
        : clear
          ? "CLR"
          : "";
  const coverMap = {
    Few: "FEW", Scattered: "SCT", Broken: "BKN", Overcast: "OVC", "Vertical visibility": "VV",
  };
  const layers = source.flatMap((value) => {
    const match = String(value).match(/^(Few|Scattered|Broken|Overcast|Vertical visibility) at (?:(\d+) ft|(unknown height))(?:; (cumulonimbus|towering cumulus))?$/i);
    if (!match) return [];
    const cover = coverMap[Object.keys(coverMap).find((key) => key.toLowerCase() === match[1].toLowerCase())];
    const heightFt = match[2] ? Number(match[2]) : null;
    const convective = match[4]?.toLowerCase() === "cumulonimbus" ? "CB" : match[4] ? "TCU" : "";
    return [{
      cover,
      heightFt,
      convective,
      raw: `${cover}${heightFt === null ? "///" : String(Math.round(heightFt / 100)).padStart(3, "0")}${convective}`,
    }];
  });
  const ceilingCandidates = layers
    .filter((layer) => ["BKN", "OVC", "VV"].includes(layer.cover) && layer.heightFt !== null)
    .map((layer) => layer.heightFt);
  return {
    layers,
    clear,
    cavok,
    ceilingFt: ceilingCandidates.length ? Math.min(...ceilingCandidates) : null,
    display: layers.length ? layers.map((layer) => layer.raw).join(" · ") : cavok ? "CAVOK" : clear ? clearDisplay : "—",
  };
}

function parsedDecodedPressure(values) {
  const entry = Array.isArray(values) ? values.at(-1) : null;
  const text = String(entry?.value || "");
  const inches = text.match(/(\d+(?:\.\d+)?) inHg/i);
  if (inches) {
    const pressureInHg = Number(inches[1]);
    return { pressureInHg, pressureHpa: pressureInHg * HPA_PER_INHG, pressureReference: "QNH" };
  }
  const hpa = text.match(/(\d+(?:\.\d+)?) hPa/i);
  if (!hpa) return null;
  const pressureHpa = Number(hpa[1]);
  return { pressureHpa, pressureInHg: pressureHpa / HPA_PER_INHG, pressureReference: "QNH" };
}

function forecastConditionPatch(conditions, { prevailing = false } = {}) {
  const source = conditions && typeof conditions === "object" ? conditions : {};
  const patch = {};
  const wind = parsedDecodedWind(source.winds);
  if (wind) Object.assign(patch, wind);
  const visibility = parsedDecodedVisibility(source.visibility);
  if (visibility) Object.assign(patch, visibility);
  if ((Array.isArray(source.sky) && source.sky.length) || visibility?.cavok) {
    patch.clouds = parsedDecodedClouds(source.sky, visibility?.cavok === true);
  }
  const hasNoSignificantWeather = (source.flags || []).some((flag) => /No significant weather/i.test(flag)) || visibility?.cavok;
  if (source.weatherCodes?.length || hasNoSignificantWeather || prevailing) {
    patch.weatherCodes = hasNoSignificantWeather ? [] : [...(source.weatherCodes || [])];
  }
  const pressure = parsedDecodedPressure(source.pressure);
  if (pressure) Object.assign(patch, pressure);
  return patch;
}

function blankForecastState() {
  return {
    temperatureC: null,
    dewPointC: null,
    windDirectionDeg: null,
    windVariable: false,
    windSpeedKt: null,
    windGustKt: null,
    pressureInHg: null,
    pressureHpa: null,
    pressureReference: null,
    visibilitySm: null,
    visibilityQualifier: "",
    visibilityDisplay: "—",
    clouds: { layers: [], clear: false, cavok: false, ceilingFt: null, display: "—" },
    weatherCodes: [],
  };
}

function applyForecastPatch(state, patch, { replace = false } = {}) {
  const next = replace ? blankForecastState() : { ...state };
  return Object.assign(next, patch);
}

function ceilToUtcHour(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  if (date.getUTCMinutes() || date.getUTCSeconds() || date.getUTCMilliseconds()) {
    date.setUTCHours(date.getUTCHours() + 1, 0, 0, 0);
  } else date.setUTCMinutes(0, 0, 0);
  return date;
}

function officialNwsUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" && url.hostname === "api.weather.gov" ? url.toString() : "";
  } catch (_error) {
    return "";
  }
}

function officialNwsGridIdentity(value) {
  const sourceUrl = officialNwsUrl(value);
  if (!sourceUrl) return null;
  const url = new URL(sourceUrl);
  const match = /^\/gridpoints\/([A-Z0-9]{3})\/(\d+),(\d+)$/.exec(url.pathname);
  if (!match || url.search || url.hash || url.username || url.password || url.port) return null;
  return {
    sourceUrl,
    id: match[1],
    x: Number(match[2]),
    y: Number(match[3]),
  };
}

function intervalInsideGlobalValidity(interval, globalValidity) {
  return interval.startMs >= globalValidity.startMs && interval.endMs <= globalValidity.endMs;
}

function normalizedNwsStateIntervals(field, {
  expectedUnit,
  valueKey,
  nowMs,
  maximumEndMs,
  globalValidity,
  provenance,
}) {
  if (!field || field.uom !== expectedUnit || !Array.isArray(field.values)) return [];
  const intervals = [];
  for (const entry of field.values) {
    const interval = parsedValidTime(entry?.validTime);
    const value = finiteJsonNumber(entry?.value);
    if (!interval || !intervalInsideGlobalValidity(interval, globalValidity) || value === null) continue;
    if (interval.endMs <= nowMs || interval.startMs >= maximumEndMs) continue;
    const cappedEndMs = Math.min(interval.endMs, maximumEndMs);
    if (cappedEndMs <= Math.max(interval.startMs, nowMs)) continue;
    intervals.push({
      validStartZ: interval.validStartZ,
      validEndZ: new Date(cappedEndMs).toISOString(),
      [valueKey]: value,
      ...provenance,
    });
  }
  intervals.sort((left, right) => Date.parse(left.validStartZ) - Date.parse(right.validStartZ));
  for (let index = 1; index < intervals.length; index += 1) {
    if (Date.parse(intervals[index].validStartZ) < Date.parse(intervals[index - 1].validEndZ)) return [];
  }
  return intervals;
}

function normalizedNwsAmountIntervals(field, {
  nowMs,
  maximumEndMs,
  globalValidity,
  provenance,
}) {
  if (!field || field.uom !== "wmoUnit:mm" || !Array.isArray(field.values)) return [];
  const intervals = [];
  for (const entry of field.values) {
    const interval = parsedValidTime(entry?.validTime);
    if (!interval) return [];
    const amountMm = finiteJsonNumber(entry?.value);
    if (amountMm === null || amountMm < 0) continue;
    if (interval.endMs <= nowMs || interval.startMs >= maximumEndMs) continue;
    if (!intervalInsideGlobalValidity(interval, globalValidity)) continue;
    const start = new Date(interval.startMs);
    const isOfficialSixHourTotal = interval.endMs - interval.startMs === NWS_AMOUNT_INTERVAL_MS
      && start.getUTCMinutes() === 0
      && start.getUTCSeconds() === 0
      && start.getUTCMilliseconds() === 0
      && start.getUTCHours() % 6 === 0;
    if (!isOfficialSixHourTotal) continue;
    // An accumulation that has already begun is not a truthful remaining-forecast amount.
    // Amount intervals are never clipped or split because the source total belongs to the
    // complete valid period.
    if (interval.startMs < nowMs || interval.endMs > maximumEndMs) continue;
    intervals.push({
      validStartZ: interval.validStartZ,
      validEndZ: interval.validEndZ,
      amountMm,
      amountIn: amountMm / MILLIMETRES_PER_INCH,
      ...provenance,
    });
  }
  intervals.sort((left, right) => Date.parse(left.validStartZ) - Date.parse(right.validStartZ));
  for (let index = 1; index < intervals.length; index += 1) {
    if (Date.parse(intervals[index].validStartZ) < Date.parse(intervals[index - 1].validEndZ)) return [];
  }
  return intervals;
}

export function parseNwsGridForecast(input, {
  station: stationValue = "KMEM",
  now = new Date(),
} = {}) {
  const envelope = input && typeof input === "object" ? input : {};
  const payload = envelope.payload && typeof envelope.payload === "object" ? envelope.payload : envelope;
  const properties = payload?.properties;
  const station = normalizeIcao(stationValue);
  const nowDate = new Date(now);
  if (!isValidIcao(station) || !properties || !Number.isFinite(nowDate.getTime())) return null;

  const sourceIdentity = officialNwsGridIdentity(envelope.sourceUrl || payload.id || payload["@id"] || properties["@id"]);
  const sourceUrl = sourceIdentity?.sourceUrl || "";
  const pointUrl = officialNwsUrl(envelope.pointUrl);
  const stationUrl = officialNwsUrl(envelope.stationUrl);
  const updateZ = isoTimestamp(properties.updateTime);
  const globalValidity = parsedValidTime(properties.validTimes);
  const gridId = String(properties.gridId || "").trim().toUpperCase();
  const gridX = finiteNumber(properties.gridX);
  const gridY = finiteNumber(properties.gridY);
  if (
    !sourceUrl
    || !updateZ
    || !globalValidity
    || !gridId
    || gridX === null
    || gridY === null
    || sourceIdentity.id !== gridId
    || sourceIdentity.x !== gridX
    || sourceIdentity.y !== gridY
  ) return null;

  const latitude = finiteNumber(envelope.point?.latitude);
  const longitude = finiteNumber(envelope.point?.longitude);
  const fetchedZ = isoTimestamp(envelope.fetchedZ);
  const maximumEndMs = nowDate.getTime() + METEOGRAM_MAX_FORECAST_MS;
  const grid = {
    id: gridId,
    x: gridX,
    y: gridY,
    latitude,
    longitude,
  };
  const provenance = {
    product: "NWS_GRID",
    source: NWS_GRID_SOURCE,
    sourceUrl,
    updateZ,
    grid,
  };
  const options = {
    nowMs: nowDate.getTime(),
    maximumEndMs,
    globalValidity,
    provenance,
  };
  const temperatureIntervals = normalizedNwsStateIntervals(properties.temperature, {
    ...options,
    expectedUnit: "wmoUnit:degC",
    valueKey: "valueC",
  });
  const dewPointIntervals = normalizedNwsStateIntervals(properties.dewpoint, {
    ...options,
    expectedUnit: "wmoUnit:degC",
    valueKey: "valueC",
  });
  const quantitativePrecipitationIntervals = normalizedNwsAmountIntervals(
    properties.quantitativePrecipitation,
    options,
  );
  const snowfallAmountIntervals = normalizedNwsAmountIntervals(properties.snowfallAmount, options);
  return {
    product: "NWS_GRID",
    station,
    source: NWS_GRID_SOURCE,
    sourceUrl,
    pointUrl,
    stationUrl,
    fetchedZ,
    updateZ,
    validStartZ: globalValidity.validStartZ,
    validEndZ: globalValidity.validEndZ,
    grid,
    temperatureIntervals,
    dewPointIntervals,
    quantitativePrecipitationIntervals,
    snowfallAmountIntervals,
  };
}

function openMeteoGfsIdentity(value) {
  try {
    const url = new URL(String(value || ""));
    if (
      url.protocol !== "https:"
      || url.hostname !== OPEN_METEO_GFS_HOST
      || url.pathname !== OPEN_METEO_GFS_PATH
      || url.port
      || url.username
      || url.password
      || url.hash
    ) return null;
    const latitude = finiteNumber(url.searchParams.get("latitude"));
    const longitude = finiteNumber(url.searchParams.get("longitude"));
    const hourly = (url.searchParams.get("hourly") || "").split(",").map((item) => item.trim()).filter(Boolean);
    if (
      latitude === null
      || longitude === null
      || Math.abs(latitude - KMEM_FORECAST_POINT.latitude) > 0.0001
      || Math.abs(longitude - KMEM_FORECAST_POINT.longitude) > 0.0001
      || url.searchParams.get("models") !== GFS_PRESSURE_MODEL
      || url.searchParams.get("timezone") !== "UTC"
      || url.searchParams.get("forecast_hours") !== "48"
      || hourly.length !== 1
      || hourly[0] !== "pressure_msl"
    ) return null;
    return { sourceUrl: url.toString(), latitude, longitude };
  } catch (_error) {
    return null;
  }
}

function openMeteoUtcHour(value) {
  const text = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:00(?::00)?Z?$/.test(text)) return null;
  const timestamp = Date.parse(text.endsWith("Z") ? text : `${text}Z`);
  if (!Number.isFinite(timestamp)) return null;
  const date = new Date(timestamp);
  return date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0
    ? { timestamp, validZ: date.toISOString() }
    : null;
}

export function parseGfsPressureForecast(input, {
  station: stationValue = "KMEM",
  now = new Date(),
} = {}) {
  const envelope = input && typeof input === "object" ? input : {};
  const payload = envelope.payload && typeof envelope.payload === "object" ? envelope.payload : null;
  const station = normalizeIcao(stationValue);
  const nowDate = new Date(now);
  const identity = openMeteoGfsIdentity(envelope.sourceUrl);
  const fetchedZ = isoTimestamp(envelope.fetchedZ);
  const updateZ = envelope.updateZ === null || envelope.updateZ === undefined || envelope.updateZ === ""
    ? null
    : isoTimestamp(envelope.updateZ);
  const pointLatitude = finiteNumber(envelope.point?.latitude);
  const pointLongitude = finiteNumber(envelope.point?.longitude);
  const payloadLatitude = finiteNumber(payload?.latitude);
  const payloadLongitude = finiteNumber(payload?.longitude);
  if (
    station !== "KMEM"
    || envelope.product !== GFS_PRESSURE_PRODUCT
    || envelope.station !== "KMEM"
    || envelope.source !== GFS_PRESSURE_SOURCE
    || envelope.model !== GFS_PRESSURE_MODEL
    || !identity
    || !fetchedZ
    || (envelope.updateZ !== null && envelope.updateZ !== undefined && envelope.updateZ !== "" && !updateZ)
    || !Number.isFinite(nowDate.getTime())
    || pointLatitude === null
    || pointLongitude === null
    || Math.abs(pointLatitude - KMEM_FORECAST_POINT.latitude) > 0.0001
    || Math.abs(pointLongitude - KMEM_FORECAST_POINT.longitude) > 0.0001
    || payloadLatitude === null
    || payloadLongitude === null
    || Math.abs(payloadLatitude - KMEM_FORECAST_POINT.latitude) > GFS_GRID_POINT_TOLERANCE_DEGREES
    || Math.abs(payloadLongitude - KMEM_FORECAST_POINT.longitude) > GFS_GRID_POINT_TOLERANCE_DEGREES
    || payload?.utc_offset_seconds !== 0
    || !["UTC", "GMT"].includes(String(payload?.timezone || "").toUpperCase())
    || (payload?.timezone_abbreviation && !["UTC", "GMT"].includes(String(payload.timezone_abbreviation).toUpperCase()))
    || payload?.hourly_units?.time !== "iso8601"
    || payload?.hourly_units?.pressure_msl !== "hPa"
    || !Array.isArray(payload?.hourly?.time)
    || !Array.isArray(payload?.hourly?.pressure_msl)
    || payload.hourly.time.length === 0
    || payload.hourly.time.length !== payload.hourly.pressure_msl.length
  ) return null;

  const parsedTimes = payload.hourly.time.map(openMeteoUtcHour);
  if (parsedTimes.some((entry) => !entry)) return null;
  for (let index = 1; index < parsedTimes.length; index += 1) {
    if (parsedTimes[index].timestamp - parsedTimes[index - 1].timestamp !== PRESSURE_SAMPLE_INTERVAL_MS) return null;
  }
  if (payload.hourly.pressure_msl.some((value) => (
    value !== null
    && (finiteJsonNumber(value) === null || value < MIN_PLAUSIBLE_MSLP_HPA || value > MAX_PLAUSIBLE_MSLP_HPA)
  ))) return null;

  const nowMs = nowDate.getTime();
  const maximumEndMs = nowMs + METEOGRAM_MAX_FORECAST_MS;
  const eligible = parsedTimes.flatMap(({ timestamp, validZ }, index) => (
    timestamp >= nowMs && timestamp < maximumEndMs
      ? [{ timestamp, validZ, pressureHpa: finiteJsonNumber(payload.hourly.pressure_msl[index]) }]
      : []
  ));
  const firstValueIndex = eligible.findIndex((entry) => entry.pressureHpa !== null);
  const lastValueIndex = eligible.findLastIndex((entry) => entry.pressureHpa !== null);
  const retained = firstValueIndex < 0 ? [] : eligible.slice(firstValueIndex, lastValueIndex + 1);
  const hourlyTimestamps = [];
  const pressureSamples = [];
  for (const { timestamp, validZ, pressureHpa } of retained) {
    hourlyTimestamps.push(validZ);
    if (pressureHpa === null) continue;
    pressureSamples.push({
      validStartZ: validZ,
      validEndZ: new Date(Math.min(timestamp + PRESSURE_SAMPLE_INTERVAL_MS, maximumEndMs)).toISOString(),
      sampleSemantics: "INSTANTANEOUS",
      pressureHpa,
      pressureInHg: pressureHpa / HPA_PER_INHG,
      pressureReference: "MSLP",
      product: GFS_PRESSURE_PRODUCT,
      source: GFS_PRESSURE_SOURCE,
      sourceUrl: identity.sourceUrl,
      fetchedZ,
      updateZ,
      model: GFS_PRESSURE_MODEL,
    });
  }
  return {
    product: GFS_PRESSURE_PRODUCT,
    station,
    source: GFS_PRESSURE_SOURCE,
    sourceUrl: identity.sourceUrl,
    fetchedZ,
    updateZ,
    updateSemantics: updateZ ? "MODEL_RUN_TIME" : "NOT_EXPOSED_BY_SOURCE",
    fetchedSemantics: "HTTP_RETRIEVAL_TIME",
    model: GFS_PRESSURE_MODEL,
    pressureReference: "MSLP",
    point: { latitude: pointLatitude, longitude: pointLongitude },
    sourceGridPoint: { latitude: payloadLatitude, longitude: payloadLongitude },
    hourlyTimestamps,
    pressureSamples,
  };
}

function blankPrecipitationState() {
  return {
    rainObserved: false,
    snowObserved: false,
    rainForecast: false,
    snowForecast: false,
    conditionalRainForecast: false,
    conditionalSnowForecast: false,
    liquidEquivalentIn: null,
    liquidTrace: false,
    liquidInterval: null,
    precipitationNotAvailable: false,
    snowDepthIncreaseIn: null,
    snowDepthIncreaseInterval: null,
    snowDepthIn: null,
  };
}

function timeInside(value, start, end) {
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) && timestamp >= start.getTime() && timestamp < end.getTime();
}

function forecastBucketState(decoded, timestamp) {
  const instant = new Date(timestamp);
  const events = [];
  decoded.blocks.forEach((block, index) => {
    const start = new Date(block.startUtc);
    const end = new Date(block.endUtc);
    if (["INITIAL", "FROM"].includes(block.type) && Number.isFinite(start.getTime())) {
      events.push({ at: start, order: index, replace: true, patch: forecastConditionPatch(block.conditions, { prevailing: true }), sourceToken: block.sourceToken });
    } else if (block.type === "BECOMING" && Number.isFinite(end.getTime())) {
      events.push({ at: end, order: index, replace: false, patch: forecastConditionPatch(block.conditions), sourceToken: block.sourceToken });
    }
  });
  events.sort((left, right) => left.at - right.at || left.order - right.order);
  let state = blankForecastState();
  let sourceToken = "INITIAL";
  for (const event of events) {
    if (event.at > instant) break;
    state = applyForecastPatch(state, event.patch, { replace: event.replace });
    sourceToken = event.sourceToken;
  }
  return { state, sourceToken };
}

function conditionalForecasts(decoded, timestamp) {
  return decoded.blocks.flatMap((block) => {
    if (["INITIAL", "FROM", "BECOMING"].includes(block.type)) return [];
    const start = new Date(block.startUtc);
    const end = new Date(block.endUtc);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || !timeInside(timestamp, start, end)) return [];
    return [{
      type: block.type,
      sourceToken: block.sourceToken,
      conditions: forecastConditionPatch(block.conditions),
    }];
  });
}

function becomingForecasts(decoded, timestamp) {
  return decoded.blocks.flatMap((block) => {
    if (block.type !== "BECOMING") return [];
    const start = new Date(block.startUtc);
    const end = new Date(block.endUtc);
    return Number.isFinite(start.getTime()) && Number.isFinite(end.getTime()) && timeInside(timestamp, start, end)
      ? [{
        type: block.type,
        sourceToken: block.sourceToken,
        conditions: forecastConditionPatch(block.conditions),
      }]
      : [];
  });
}

export function buildTafForecastBuckets(tafReport, {
  station: stationValue,
  now = new Date(),
  latestObservedZ = null,
  additionalTimestamps = [],
} = {}) {
  const station = normalizeIcao(stationValue || tafReport?.station);
  const nowDate = new Date(now);
  if (!isValidIcao(station) || !Number.isFinite(nowDate.getTime()) || !tafReport) return { buckets: [], taf: null };
  const decoded = decodeTafReport(tafReport, {
    station,
    timestamp: tafReport.timestamp || tafReport.issueTime || tafReport.issuanceTime,
    variant: tafReport.variant,
    referenceTime: nowDate,
  });
  const validStart = new Date(decoded.validity?.startUtc);
  const validEnd = new Date(decoded.validity?.endUtc);
  const issuance = new Date(decoded.issuanceUtc);
  if (![validStart, validEnd, issuance].every((date) => Number.isFinite(date.getTime())) || validEnd <= nowDate || issuance > nowDate) {
    return { buckets: [], taf: null };
  }
  const forecastStart = new Date(Math.max(nowDate.getTime(), validStart.getTime()));
  const naturalEnd = validEnd;
  const maximumEnd = new Date(nowDate.getTime() + METEOGRAM_MAX_FORECAST_HOURS * 60 * 60 * 1000);
  const forecastEnd = new Date(Math.min(naturalEnd.getTime(), maximumEnd.getTime()));
  if (forecastEnd <= forecastStart) return { buckets: [], taf: null };
  const tafMetadata = {
    issuanceZ: decoded.issuanceUtc,
    validityStartZ: decoded.validity.startUtc,
    validityEndZ: decoded.validity.endUtc,
    variant: decoded.variant,
    source: tafReport.source || "Current TAF",
    truncated: naturalEnd > forecastEnd,
    forecastEndZ: forecastEnd.toISOString(),
  };
  const noForecastToken = normalizedRaw(decoded.raw).match(/(?:^|\s)(CNL|NIL)(?=\s|$)/i)?.[1]?.toUpperCase();
  if (noForecastToken) {
    return {
      buckets: [],
      taf: {
        ...tafMetadata,
        warning: noForecastToken === "CNL"
          ? "Current TAF is cancelled; no forecast projection is shown."
          : "Current TAF reports NIL; no forecast projection is shown.",
      },
    };
  }
  const unsafeTimingTokens = [...new Set(decoded.undecoded.filter((token) => (
    /^(?:INTER|PROB30|PROB40|TEMPO|BECMG|FM\d{6}|\d{4}\/\d{4})$/i.test(String(token))
  )))];
  if (unsafeTimingTokens.length) {
    return {
      buckets: [],
      taf: {
        ...tafMetadata,
        warning: `Forecast omitted because timing group ${unsafeTimingTokens.join(" ")} is not safely decoded.`,
      },
    };
  }

  const timestamps = new Set();
  const exactBoundaries = new Set();
  const firstHour = ceilToUtcHour(forecastStart);
  for (let cursor = firstHour; cursor && cursor < forecastEnd; cursor = new Date(cursor.getTime() + 60 * 60 * 1000)) {
    if (cursor.getTime() - forecastStart.getTime() >= METEOGRAM_MIN_SAMPLE_SPACING_MS) {
      timestamps.add(cursor.toISOString());
    }
  }
  for (const block of decoded.blocks) {
    for (const boundary of [block.startUtc, block.type === "BECOMING" ? block.endUtc : null]) {
      const date = new Date(boundary);
      if (Number.isFinite(date.getTime()) && date >= forecastStart && date < forecastEnd) {
        exactBoundaries.add(date.toISOString());
        timestamps.add(date.toISOString());
      }
    }
  }
  for (const temperature of decoded.temperatures) {
    const date = new Date(temperature.timestampUtc);
    if (Number.isFinite(date.getTime()) && date >= forecastStart && date < forecastEnd) {
      exactBoundaries.add(date.toISOString());
      timestamps.add(date.toISOString());
    }
  }
  for (const timestamp of Array.isArray(additionalTimestamps) ? additionalTimestamps : []) {
    const date = new Date(timestamp);
    if (Number.isFinite(date.getTime()) && date >= forecastStart && date < forecastEnd) {
      timestamps.add(date.toISOString());
    }
  }
  const forecastStartIso = forecastStart.toISOString();
  const latestObservedTime = Date.parse(latestObservedZ);
  const recentObservation = Number.isFinite(latestObservedTime)
    && forecastStart.getTime() >= latestObservedTime
    && forecastStart.getTime() - latestObservedTime < METEOGRAM_MIN_SAMPLE_SPACING_MS;
  const activeOverlay = conditionalForecasts(decoded, forecastStart).length > 0
    || becomingForecasts(decoded, forecastStart).length > 0;
  const nextExactBoundary = [...exactBoundaries]
    .map((value) => Date.parse(value))
    .filter((value) => value > forecastStart.getTime())
    .sort((left, right) => left - right)[0];
  const nearExactBoundary = Number.isFinite(nextExactBoundary)
    && nextExactBoundary - forecastStart.getTime() < METEOGRAM_MIN_SAMPLE_SPACING_MS;
  if (
    exactBoundaries.has(forecastStartIso)
    || activeOverlay
    || (!recentObservation && !nearExactBoundary)
    || timestamps.size === 0
  ) {
    timestamps.add(forecastStartIso);
  }

  const buckets = [...timestamps].sort().map((validZ) => {
    const { state, sourceToken } = forecastBucketState(decoded, validZ);
    const temperatureExtrema = decoded.temperatures.filter((temperature) => temperature.timestampUtc === validZ);
    const exactTemperature = temperatureExtrema[0] || null;
    const conditional = conditionalForecasts(decoded, validZ);
    const becoming = becomingForecasts(decoded, validZ);
    const weatherCodes = [...state.weatherCodes];
    const falling = localPrecipitation(weatherCodes);
    const possible = localPrecipitation(conditional.flatMap((entry) => entry.conditions.weatherCodes || []));
    const precipitation = {
      ...blankPrecipitationState(),
      rainForecast: falling.rain,
      snowForecast: falling.snow,
      conditionalRainForecast: possible.rain,
      conditionalSnowForecast: possible.snow,
    };
    const value = {
      ...state,
      station,
      kind: "FORECAST",
      observedZ: validZ,
      validZ,
      reportType: "TAF",
      raw: decoded.raw,
      source: tafReport.source || "Current TAF",
      tafIssuanceZ: decoded.issuanceUtc,
      tafSourceToken: sourceToken,
      exactBoundary: exactBoundaries.has(validZ) || validZ === forecastStartIso,
      temperatureC: exactTemperature?.valueC ?? null,
      temperatureKind: exactTemperature?.type || "",
      temperatureExtrema,
      dewPointC: null,
      conditional,
      becoming,
      weatherCodes,
      precipitation,
      fieldProvenance: {
        temperature: exactTemperature ? {
          product: "TAF",
          source: tafReport.source || "Current TAF",
          sourceUrl: "",
          updateZ: decoded.issuanceUtc,
          validStartZ: validZ,
          validEndZ: validZ,
        } : null,
        dewPoint: null,
        pressure: state.pressureInHg === null ? null : {
          product: "TAF",
          source: tafReport.source || "Current TAF",
          sourceUrl: "",
          updateZ: decoded.issuanceUtc,
          fetchedZ: null,
          model: null,
          validStartZ: validZ,
          validEndZ: validZ,
          pressureReference: "QNH",
        },
      },
    };
    value.weather = meteogramWeatherPresentation(weatherCodes, value.clouds);
    return value;
  });

  return {
    buckets,
    taf: tafMetadata,
  };
}

function parsePrecipitation(raw, weatherCodes, observedZ) {
  const normalized = normalizedRaw(raw);
  const { rain: rainObserved, snow: snowObserved } = localPrecipitation(weatherCodes);
  const precipitationNotAvailable = /\bPNO\b/.test(normalized);
  const hourly = precipitationNotAvailable ? null : normalized.match(/\bP(\d{4})\b/);
  const liquidTrace = Boolean(hourly && hourly[1] === "0000");
  const liquidEquivalentIn = hourly && !liquidTrace ? Number(hourly[1]) / 100 : null;
  const rapidSnow = normalized.match(/\bSNINCR\s+(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)\b/);
  const snowDepth = normalized.match(/\b4\/(\d{3})\b/);
  const observedMs = Date.parse(observedZ);
  const snowDepthIncreaseIn = rapidSnow ? Number(rapidSnow[1]) : null;
  const snowDepthIncreaseInterval = snowDepthIncreaseIn === null || !Number.isFinite(observedMs)
    ? null
    : {
      validStartZ: new Date(observedMs - 60 * 60 * 1000).toISOString(),
      validEndZ: new Date(observedMs).toISOString(),
      sourceToken: rapidSnow[0],
      semantics: "PRECEDING_ONE_HOUR",
    };
  return {
    ...blankPrecipitationState(),
    rainObserved,
    snowObserved,
    liquidEquivalentIn,
    liquidTrace,
    precipitationNotAvailable,
    liquidInterval: hourly ? {
      validStartZ: null,
      validEndZ: observedZ,
      sourceToken: hourly[0],
      semantics: "SINCE_PREVIOUS_ROUTINE_METAR",
    } : null,
    snowDepthIncreaseIn,
    snowDepthIncreaseInterval,
    // 4/sss is depth on the ground, never an amount of new snowfall.  The
    // second SNINCR value is also depth and is retained only as such.
    snowDepthIn: snowDepth ? Number(snowDepth[1]) : rapidSnow ? Number(rapidSnow[2]) : null,
  };
}

function observationSignature(value) {
  return JSON.stringify([
    value.temperatureC, value.dewPointC, value.windDirectionDeg, value.windVariable,
    value.windSpeedKt, value.windGustKt, value.pressureInHg, value.visibilitySm,
    value.clouds.display, value.weatherCodes, value.precipitation,
  ]);
}

function completenessScore(value) {
  const scalar = [
    value.temperatureC, value.dewPointC, value.windSpeedKt, value.pressureInHg,
    value.visibilitySm,
  ].filter((item) => item !== null).length;
  return scalar
    + (value.windDirectionDeg !== null || value.windVariable ? 1 : 0)
    + (value.clouds.layers.length || value.clouds.clear ? 1 : 0)
    + (value.weatherCodes.length ? 1 : 0)
    + (value.precipitation.liquidEquivalentIn !== null || value.precipitation.liquidTrace ? 1 : 0)
    + (value.precipitation.snowDepthIncreaseIn !== null ? 1 : 0)
    + (value.precipitation.snowDepthIn !== null ? 0.25 : 0)
    + (value.reportType === "SPECI" ? 0.25 : 0);
}

function observationPreference(value) {
  return [
    /\bCOR\b/.test(value.raw) ? 2 : value.reportType === "SPECI" ? 1 : 0,
    value.completeness,
  ];
}

function preferredObservation(first, second) {
  const firstPreference = observationPreference(first);
  const secondPreference = observationPreference(second);
  if (secondPreference[0] !== firstPreference[0]) {
    return secondPreference[0] > firstPreference[0] ? second : first;
  }
  return secondPreference[1] > firstPreference[1] ? second : first;
}

export function parseMeteogramObservation(report) {
  const station = normalizeIcao(report?.station);
  const observed = new Date(report?.timestamp);
  const raw = normalizedRaw(report?.raw);
  if (!isValidIcao(station) || !Number.isFinite(observed.getTime()) || !raw) return null;

  const metarParts = splitMetarSections(raw);
  const rawBody = metarParts.observationRaw;
  const windMatch = /\b(\d{3}|VRB)\/?(\d{2,3})(?:G(\d{2,3}))?(KT|MPS)\b/.exec(rawBody);
  const windFactor = windMatch?.[4] === "MPS" ? KNOTS_PER_METRE_PER_SECOND : 1;
  const temperatureMatch = /\b(M?\d{2}|\/\/)\/(M?\d{2}|\/\/)\b/.exec(rawBody);
  const altimeter = /\bA(\d{4})\b/.exec(rawBody);
  const qnh = /\bQ(\d{4})\b/.exec(rawBody);
  const clouds = parseClouds(rawBody);
  const weatherCodes = parseWeatherCodes(rawBody);
  const pressureInHg = altimeter
    ? Number(altimeter[1]) / 100
    : qnh ? Number(qnh[1]) / HPA_PER_INHG : null;
  const pressureHpa = qnh ? Number(qnh[1]) : pressureInHg === null ? null : pressureInHg * HPA_PER_INHG;
  const visibility = parseVisibility(rawBody, windMatch);
  const reportType = String(report?.product || (/^SPECI\b/i.test(raw) ? "SPECI" : "METAR")).toUpperCase() === "SPECI"
    ? "SPECI"
    : "METAR";

  const value = {
    station,
    observedZ: observed.toISOString(),
    trendRaw: metarParts.trendRaw,
    reportType,
    raw,
    source: String(report?.source || "METAR/SPECI source"),
    temperatureC: temperatureMatch ? signedTemperature(temperatureMatch[1]) : null,
    dewPointC: temperatureMatch ? signedTemperature(temperatureMatch[2]) : null,
    windDirectionDeg: windMatch && windMatch[1] !== "VRB" ? Number(windMatch[1]) : null,
    windVariable: Boolean(windMatch && windMatch[1] === "VRB"),
    windSpeedKt: windMatch ? Number(windMatch[2]) * windFactor : null,
    windGustKt: windMatch?.[3] ? Number(windMatch[3]) * windFactor : null,
    pressureInHg,
    pressureHpa,
    pressureReference: altimeter ? "ALTIMETER" : qnh ? "QNH" : null,
    visibilitySm: visibility.valueSm,
    visibilityQualifier: visibility.qualifier,
    visibilityDisplay: visibility.display,
    clouds,
    weatherCodes,
    precipitation: parsePrecipitation(`${rawBody} ${metarParts.remarksRaw ? `RMK ${metarParts.remarksRaw}` : ""}`, weatherCodes, observed.toISOString()),
    revised: false,
  };
  value.weather = meteogramWeatherPresentation(weatherCodes, clouds);
  value.signature = observationSignature(value);
  value.completeness = completenessScore(value);
  return value;
}

function withKnownObservedAccumulationIntervals(observations) {
  let previousRoutineZ = null;
  return observations.map((observation) => {
    let next = observation;
    if (observation.precipitation.liquidInterval) {
      const previousMs = Date.parse(previousRoutineZ);
      const observedMs = Date.parse(observation.observedZ);
      const elapsedMs = observedMs - previousMs;
      const validStartZ = Number.isFinite(previousMs)
        && Number.isFinite(observedMs)
        && elapsedMs > 0
        && elapsedMs <= MAX_ROUTINE_PRECIP_INTERVAL_MS
        ? previousRoutineZ
        : null;
      next = {
        ...observation,
        precipitation: {
          ...observation.precipitation,
          liquidInterval: {
            ...observation.precipitation.liquidInterval,
            validStartZ,
            semantics: validStartZ ? "SINCE_PREVIOUS_ROUTINE_METAR" : "START_UNAVAILABLE",
          },
        },
      };
    }
    if (observation.reportType === "METAR") previousRoutineZ = observation.observedZ;
    return next;
  });
}

function observedAmountInterval(observation, interval, amountIn, trace = false) {
  return {
    validStartZ: interval.validStartZ,
    validEndZ: interval.validEndZ,
    amountIn,
    trace,
    sourceToken: interval.sourceToken,
    semantics: interval.semantics,
    observationZ: observation.observedZ,
    reportType: observation.reportType,
    source: observation.source,
  };
}

function selectedObservedPrecipitationIntervals(observations) {
  const groups = new Map();
  const unresolved = [];
  for (const observation of observations) {
    const precipitation = observation.precipitation;
    const interval = precipitation.liquidInterval;
    if (!interval?.validEndZ) continue;
    if (precipitation.liquidEquivalentIn === null && !precipitation.liquidTrace) continue;
    const candidate = observedAmountInterval(
      observation,
      interval,
      precipitation.liquidEquivalentIn,
      precipitation.liquidTrace,
    );
    if (!interval.validStartZ) {
      unresolved.push(candidate);
      continue;
    }
    const values = groups.get(interval.validStartZ) || [];
    values.push(candidate);
    groups.set(interval.validStartZ, values);
  }
  const selected = [...groups.values()].flatMap((values) => {
    values.sort((left, right) => Date.parse(left.validEndZ) - Date.parse(right.validEndZ));
    const closingRoutine = values.filter((value) => value.reportType === "METAR").at(-1);
    return [closingRoutine || values.at(-1)];
  }).sort((left, right) => Date.parse(left.validStartZ) - Date.parse(right.validStartZ));
  // A malformed or ambiguous overlap is omitted instead of being presented as
  // an additional independent accumulation.
  const nonOverlapping = [];
  for (const value of selected) {
    if (!nonOverlapping.length || Date.parse(value.validStartZ) >= Date.parse(nonOverlapping.at(-1).validEndZ)) {
      nonOverlapping.push(value);
    }
  }
  return [...nonOverlapping, ...unresolved].sort((left, right) => (
    Date.parse(left.validStartZ || left.validEndZ) - Date.parse(right.validStartZ || right.validEndZ)
  ));
}

function selectedObservedSnowDepthIncreaseIntervals(observations) {
  const candidates = observations.flatMap((observation) => {
    const precipitation = observation.precipitation;
    return precipitation.snowDepthIncreaseInterval && precipitation.snowDepthIncreaseIn !== null
      ? [observedAmountInterval(observation, precipitation.snowDepthIncreaseInterval, precipitation.snowDepthIncreaseIn)]
      : [];
  }).sort((left, right) => Date.parse(left.validEndZ) - Date.parse(right.validEndZ));
  const selected = [];
  for (const candidate of candidates) {
    const previous = selected.at(-1);
    if (!previous || Date.parse(candidate.validStartZ) >= Date.parse(previous.validEndZ)) {
      selected.push(candidate);
    } else {
      selected[selected.length - 1] = candidate;
    }
  }
  return selected;
}

function intervalContaining(intervals, timestamp) {
  const value = Date.parse(timestamp);
  if (!Number.isFinite(value)) return null;
  return (intervals || []).find((interval) => (
    value >= Date.parse(interval.validStartZ) && value < Date.parse(interval.validEndZ)
  )) || null;
}

function supplementalFieldProvenance(interval) {
  if (!interval) return null;
  return {
    product: interval.product,
    source: interval.source,
    sourceUrl: interval.sourceUrl,
    updateZ: interval.updateZ,
    validStartZ: interval.validStartZ,
    validEndZ: interval.validEndZ,
    grid: interval.grid,
  };
}

function addStateIntervalSampleTimes(target, intervals, nowMs, maximumEndMs) {
  for (const interval of intervals || []) {
    const startMs = Date.parse(interval.validStartZ);
    const endMs = Math.min(Date.parse(interval.validEndZ), maximumEndMs);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= nowMs || startMs >= maximumEndMs) continue;
    const firstMs = Math.max(startMs, nowMs);
    if (firstMs < endMs) target.add(new Date(firstMs).toISOString());
    for (let cursor = ceilToUtcHour(new Date(firstMs)); cursor && cursor.getTime() < endMs; cursor = new Date(cursor.getTime() + 60 * 60 * 1000)) {
      target.add(cursor.toISOString());
    }
    // The end is an explicit validity boundary. Keeping a bucket there ensures
    // renderers encounter a null for this field instead of connecting the last
    // valid sample across a source gap.
    if (endMs >= nowMs && endMs <= maximumEndMs) target.add(new Date(endMs).toISOString());
  }
}

function supplementalForecastTimestamps(supplemental, nowDate) {
  if (!supplemental) return [];
  const nowMs = nowDate.getTime();
  const maximumEndMs = nowMs + METEOGRAM_MAX_FORECAST_MS;
  const timestamps = new Set();
  addStateIntervalSampleTimes(timestamps, supplemental.temperatureIntervals, nowMs, maximumEndMs);
  addStateIntervalSampleTimes(timestamps, supplemental.dewPointIntervals, nowMs, maximumEndMs);
  for (const interval of [
    ...(supplemental.quantitativePrecipitationIntervals || []),
    ...(supplemental.snowfallAmountIntervals || []),
  ]) {
    const startMs = Date.parse(interval.validStartZ);
    const endMs = Date.parse(interval.validEndZ);
    if (Number.isFinite(startMs) && startMs >= nowMs && startMs <= maximumEndMs) {
      timestamps.add(new Date(startMs).toISOString());
    }
    if (Number.isFinite(endMs) && endMs >= nowMs && endMs <= maximumEndMs) {
      timestamps.add(new Date(endMs).toISOString());
    }
  }
  return [...timestamps].sort();
}

function blankSupplementalForecastBucket(station, validZ, supplemental) {
  const value = {
    ...blankForecastState(),
    station,
    kind: "FORECAST",
    observedZ: validZ,
    validZ,
    reportType: "NWS GRID",
    raw: "",
    source: supplemental.source,
    tafIssuanceZ: null,
    tafSourceToken: "",
    exactBoundary: false,
    temperatureKind: "",
    temperatureExtrema: [],
    conditional: [],
    becoming: [],
    precipitation: blankPrecipitationState(),
    fieldProvenance: { temperature: null, dewPoint: null, pressure: null },
    supplementalOnly: true,
  };
  value.weather = { icon: "·", label: "AVIATION WX UNAVAILABLE" };
  return value;
}

function mergeSupplementalForecastBuckets(tafBuckets, supplemental, station, nowDate, supplementalTimestamps) {
  if (!supplemental) return tafBuckets;
  const nowMs = nowDate.getTime();
  const maximumEndMs = nowMs + METEOGRAM_MAX_FORECAST_MS;
  const byTime = new Map((tafBuckets || []).map((bucket) => [bucket.validZ, bucket]));
  const times = new Set([...byTime.keys(), ...supplementalTimestamps]);
  return [...times]
    .map((validZ) => ({ validZ, timestamp: Date.parse(validZ) }))
    .filter((entry) => Number.isFinite(entry.timestamp) && entry.timestamp >= nowMs && entry.timestamp <= maximumEndMs)
    .sort((left, right) => left.timestamp - right.timestamp)
    .map(({ validZ }) => {
      const original = byTime.get(validZ);
      const bucket = original
        ? {
          ...original,
          precipitation: { ...original.precipitation },
          fieldProvenance: { ...(original.fieldProvenance || {}) },
        }
        : blankSupplementalForecastBucket(station, validZ, supplemental);
      const temperature = intervalContaining(supplemental.temperatureIntervals, validZ);
      const dewPoint = intervalContaining(supplemental.dewPointIntervals, validZ);
      bucket.supplementalValues = {
        temperature: temperature ? { valueC: temperature.valueC, ...supplementalFieldProvenance(temperature) } : null,
        dewPoint: dewPoint ? { valueC: dewPoint.valueC, ...supplementalFieldProvenance(dewPoint) } : null,
      };
      if (bucket.temperatureKind) {
        bucket.temperatureExtremaProvenance = bucket.fieldProvenance.temperature;
        // TAF TX/TN remains a separately rendered exact extrema annotation. It
        // is not an hourly forecast scalar and must not fill a missing NWS value.
        bucket.temperatureC = null;
        bucket.fieldProvenance.temperature = null;
      }
      if (temperature) {
        bucket.temperatureC = temperature.valueC;
        bucket.fieldProvenance.temperature = supplementalFieldProvenance(temperature);
      }
      if (bucket.dewPointC === null && dewPoint) {
        bucket.dewPointC = dewPoint.valueC;
        bucket.fieldProvenance.dewPoint = supplementalFieldProvenance(dewPoint);
      }
      bucket.supplementalBoundary = [
        ...(supplemental.quantitativePrecipitationIntervals || []),
        ...(supplemental.snowfallAmountIntervals || []),
      ].some((interval) => interval.validStartZ === validZ || interval.validEndZ === validZ);
      return bucket;
    });
}

function pressureSampleProvenance(sample) {
  if (!sample) return null;
  return {
    product: sample.product,
    source: sample.source,
    sourceUrl: sample.sourceUrl,
    fetchedZ: sample.fetchedZ,
    updateZ: sample.updateZ,
    model: sample.model,
    validStartZ: sample.validStartZ,
    validEndZ: sample.validEndZ,
    pressureReference: sample.pressureReference,
    sampleSemantics: sample.sampleSemantics,
  };
}

function blankPressureForecastBucket(station, validZ, pressureForecast) {
  const value = {
    ...blankForecastState(),
    station,
    kind: "FORECAST",
    observedZ: validZ,
    validZ,
    reportType: "GFS MSLP",
    raw: "",
    source: pressureForecast.source,
    tafIssuanceZ: null,
    tafSourceToken: "",
    exactBoundary: false,
    temperatureKind: "",
    temperatureExtrema: [],
    conditional: [],
    becoming: [],
    precipitation: blankPrecipitationState(),
    fieldProvenance: { temperature: null, dewPoint: null, pressure: null },
    supplementalOnly: false,
    pressureOnly: true,
  };
  value.weather = { icon: "·", label: "AVIATION WX UNAVAILABLE" };
  return value;
}

function mergePressureForecastBuckets(forecastBuckets, pressureForecast, station, nowDate) {
  if (!pressureForecast) return forecastBuckets;
  const nowMs = nowDate.getTime();
  const maximumEndMs = nowMs + METEOGRAM_MAX_FORECAST_MS;
  const byTime = new Map((forecastBuckets || []).map((bucket) => [bucket.validZ, bucket]));
  const samplesByTime = new Map((pressureForecast.pressureSamples || []).map((sample) => [sample.validStartZ, sample]));
  const pressureTimes = new Set(pressureForecast.hourlyTimestamps || []);
  const times = new Set([...byTime.keys(), ...pressureTimes]);
  return [...times]
    .map((validZ) => ({ validZ, timestamp: Date.parse(validZ) }))
    .filter((entry) => Number.isFinite(entry.timestamp) && entry.timestamp >= nowMs && entry.timestamp < maximumEndMs)
    .sort((left, right) => left.timestamp - right.timestamp)
    .map(({ validZ }) => {
      const original = byTime.get(validZ);
      const bucket = original
        ? {
          ...original,
          precipitation: { ...original.precipitation },
          fieldProvenance: { ...(original.fieldProvenance || {}) },
        }
        : blankPressureForecastBucket(station, validZ, pressureForecast);
      if (!("pressure" in bucket.fieldProvenance)) bucket.fieldProvenance.pressure = null;
      const sample = samplesByTime.get(validZ) || null;
      bucket.pressureForecastExpected = pressureTimes.has(validZ);
      bucket.pressureForecastValue = sample ? {
        pressureHpa: sample.pressureHpa,
        pressureInHg: sample.pressureInHg,
        pressureReference: sample.pressureReference,
        ...pressureSampleProvenance(sample),
      } : null;
      // An explicitly encoded TAF QNH remains authoritative for that aviation
      // forecast bucket. GFS MSLP fills only a genuinely missing pressure and
      // is never presented as an altimeter/QNH value.
      if (bucket.pressureInHg === null && sample) {
        bucket.pressureHpa = sample.pressureHpa;
        bucket.pressureInHg = sample.pressureInHg;
        bucket.pressureReference = "MSLP";
        bucket.fieldProvenance.pressure = pressureSampleProvenance(sample);
      }
      return bucket;
    });
}

export function buildMeteogramModel(reports, {
  station: stationValue,
  tafReports = [],
  supplementalForecast = null,
  pressureForecast = null,
  now = new Date(),
  historyWindow = null,
} = {}) {
  const station = normalizeIcao(stationValue || reports?.[0]?.station);
  if (!isValidIcao(station)) return { station: "", observations: [], timeZone: null };

  const nowDate = new Date(now);
  const historical = historyWindow !== null;
  const start = historyWindow?.startMs;
  const end = historyWindow?.endMs;
  // A calendar selection is [start, end) in absolute time, even at DST
  // boundaries. Invalid selections may never fall back to today's forecast.
  if (historical && (!Number.isFinite(start) || !Number.isFinite(end) || end <= start
    || end - start > 30 * 86400000 + 1 || !Number.isFinite(nowDate.getTime()))) {
    return { station, observations: [], forecasts: [], timeline: [], timeZone: resolveStationTimeZone(station) };
  }
  const byTime = new Map();
  const exactReports = new Map();
  for (const report of Array.isArray(reports) ? reports : []) {
    if (historical) {
      const timestamp = Date.parse(report?.timestamp);
      if (!Number.isFinite(timestamp) || timestamp < start || timestamp >= end || timestamp > nowDate.getTime()) continue;
      if (report?.product && !/^(METAR|SPECI)$/i.test(report.product)) continue;
      const header = /^(?:(?:METAR|SPECI) )?(?:COR )?([A-Z]{4}) (?:COR )?\d{6}Z (?!NIL\b)/i.exec(normalizedRaw(report?.raw));
      if (header?.[1]?.toUpperCase() !== station) continue;
    }
    const parsed = parseMeteogramObservation(report);
    if (!parsed || parsed.station !== station) continue;
    if (historical) {
      const identity = parsed.observedZ + " " + parsed.raw.toUpperCase().replace(/=$/, "");
      if (exactReports.has(identity)) continue;
      exactReports.set(identity, parsed);
    }
    const existing = byTime.get(parsed.observedZ);
    if (!existing) {
      byTime.set(parsed.observedZ, parsed);
      continue;
    }
    if (!historical && existing.signature === parsed.signature) continue;
    const preferred = preferredObservation(existing, parsed);
    byTime.set(parsed.observedZ, { ...preferred, revised: true });
  }

  const observations = withKnownObservedAccumulationIntervals([...byTime.values()]
    .sort((a, b) => Date.parse(a.observedZ) - Date.parse(b.observedZ))
    .map((observation) => ({ ...observation, kind: "OBSERVED" })));
  if (historical) {
    // The chart needs one winner per instant. Preserve every distinct raw
    // report in the data table, including same-time corrections and SPECIs.
    const winners = new Map(observations.map(item => [item.observedZ, item]));
    const observationReports = [...exactReports.values()]
      .sort((a, b) => Date.parse(a.observedZ) - Date.parse(b.observedZ))
      .map(item => winners.get(item.observedZ).raw === item.raw ? winners.get(item.observedZ) : item);
    const historyInterval = (interval) => interval.validStartZ && Date.parse(interval.validStartZ) < start
      ? { ...interval, printRenderStartZ: new Date(start).toISOString(), printClipped: true }
      : interval;
    return {
      station,
      timeZone: resolveStationTimeZone(station),
      // The query's exclusive end may be now + 1 ms so an exact-now
      // observation survives. Stop the displayed span at now for printing.
      historyWindow: { startMs: start, endMs: end, displayEndMs: Math.min(end, nowDate.getTime()) },
      observationReports,
      observations,
      forecasts: [],
      timeline: observations,
      dividerZ: null,
      taf: null,
      supplemental: null,
      pressureForecast: null,
      observedPrecipitationIntervals: selectedObservedPrecipitationIntervals(observations).map(historyInterval),
      observedSnowDepthIncreaseIntervals: selectedObservedSnowDepthIncreaseIntervals(observations).map(historyInterval),
      forecastPrecipitationIntervals: [],
      forecastSnowfallIntervals: [],
      startZ: observations[0]?.observedZ || null,
      endZ: observations.at(-1)?.observedZ || null,
      observedSources: [...new Set(observationReports.map((item) => item.source).filter(Boolean))],
      revisedBuckets: observations.filter((item) => item.revised).length,
    };
  }
  const supplemental = supplementalForecast?.product === "NWS_GRID"
    ? supplementalForecast
    : parseNwsGridForecast(supplementalForecast, { station, now: nowDate });
  const supplementalTimestamps = Number.isFinite(nowDate.getTime())
    ? supplementalForecastTimestamps(supplemental, nowDate)
    : [];
  const parsedPressureForecast = pressureForecast?.product === GFS_PRESSURE_PRODUCT
    && Array.isArray(pressureForecast.pressureSamples)
    && Array.isArray(pressureForecast.hourlyTimestamps)
    ? pressureForecast
    : parseGfsPressureForecast(pressureForecast, { station, now: nowDate });
  const pressureTimestamps = parsedPressureForecast?.hourlyTimestamps || [];
  const tafResult = buildTafForecastBuckets(Array.isArray(tafReports) ? tafReports[0] : null, {
    station,
    now: nowDate,
    latestObservedZ: observations.at(-1)?.observedZ || null,
    additionalTimestamps: [...supplementalTimestamps, ...pressureTimestamps],
  });
  const supplementalForecasts = Number.isFinite(nowDate.getTime())
    ? mergeSupplementalForecastBuckets(tafResult.buckets, supplemental, station, nowDate, supplementalTimestamps)
    : tafResult.buckets;
  const forecasts = Number.isFinite(nowDate.getTime())
    ? mergePressureForecastBuckets(supplementalForecasts, parsedPressureForecast, station, nowDate)
    : supplementalForecasts;
  const observedPrecipitationIntervals = selectedObservedPrecipitationIntervals(observations);
  const observedSnowDepthIncreaseIntervals = selectedObservedSnowDepthIncreaseIntervals(observations);
  const forecastPrecipitationIntervals = supplemental?.quantitativePrecipitationIntervals || [];
  const forecastSnowfallIntervals = supplemental?.snowfallAmountIntervals || [];
  return {
    station,
    timeZone: resolveStationTimeZone(station),
    observations,
    forecasts,
    timeline: [...observations, ...forecasts],
    dividerZ: forecasts.length ? nowDate.toISOString() : null,
    taf: tafResult.taf,
    supplemental,
    pressureForecast: parsedPressureForecast,
    observedPrecipitationIntervals,
    observedSnowDepthIncreaseIntervals,
    forecastPrecipitationIntervals,
    forecastSnowfallIntervals,
    startZ: observations[0]?.observedZ || null,
    endZ: forecasts.at(-1)?.validZ || observations.at(-1)?.observedZ || null,
    observedSources: [...new Set(observations.map((observation) => observation.source).filter(Boolean))],
    revisedBuckets: observations.filter((observation) => observation.revised).length,
  };
}

export function meteogramLookupRequest({ station, range } = {}) {
  const normalizedRange = String(range || "") === "recent" ? METEOGRAM_DEFAULT_RANGE : String(range || "");
  return {
    station: normalizeIcao(station),
    product: "METAR",
    range: METEOGRAM_ALLOWED_RANGES.has(normalizedRange) ? normalizedRange : METEOGRAM_DEFAULT_RANGE,
  };
}

export function convertTemperature(valueC, unit = "F") {
  const value = finiteNumber(valueC);
  if (value === null) return null;
  return String(unit).toUpperCase() === "C" ? value : (value * 9 / 5) + 32;
}

export function convertWindSpeed(valueKt, unit = "KT") {
  const value = finiteNumber(valueKt);
  if (value === null) return null;
  return String(unit).toUpperCase() === "MPH" ? value * MPH_PER_KNOT : value;
}

// Long history and print views format the same station thousands of times.
// Keep only UTC and one station formatter. Zone transitions resolve per instant.
const timeFormatters = new Map();
export function formatMeteogramTime(value, { mode = "LOCAL", station = "KMEM" } = {}) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return { time: "—", date: "", zone: "" };
  const requestedMode = String(mode).toUpperCase() === "Z" ? "Z" : "LOCAL";
  if (timeFormatters.get(requestedMode)?.station !== station) {
    const zone = requestedMode === "Z" ? "UTC" : resolveStationTimeZone(station);
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone || "UTC",
      day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
      hourCycle: "h23", timeZoneName: "short",
    });
    timeFormatters.set(requestedMode, { station, formatter, zone });
  }
  const { formatter, zone: resolvedZone } = timeFormatters.get(requestedMode);
  const parts = Object.fromEntries(formatter.formatToParts(date)
    .filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return {
    time: `${parts.hour}:${parts.minute}`,
    date: `${parts.day} ${String(parts.month || "").toUpperCase()}`,
    zone: requestedMode === "Z" || !resolvedZone ? "Z" : String(parts.timeZoneName || "LOCAL").toUpperCase(),
  };
}

export function formatTemperature(valueC, unit = "F") {
  const value = convertTemperature(valueC, unit);
  return value === null ? "—" : `${Math.round(value)}°`;
}

export function formatWind(valueKt, unit = "KT") {
  const value = convertWindSpeed(valueKt, unit);
  return value === null ? "—" : String(Math.round(value));
}

// Keep canonical visibility in SM for plotting; only presentation is converted.
export function convertVisibility(valueSm, unit = "SM") {
  if (valueSm === null || valueSm === undefined || !Number.isFinite(Number(valueSm)) || Number(valueSm) < 0) return null;
  return Number(valueSm) * (String(unit).toUpperCase() === "M" ? METRES_PER_STATUTE_MILE : 1);
}

export function formatMeteogramVisibility(observation = {}, unit = "SM", { includeUnit = true } = {}) {
  const metric = String(unit).toUpperCase() === "M";
  const value = convertVisibility(observation.visibilitySm, metric ? "M" : "SM");
  if (value === null) return "—";
  const source = String(observation.visibilityDisplay || "");
  const qualifier = observation.visibilityQualifier || source.match(/^[<>≥≤]/)?.[0] || "";
  // Preserve exact reported fractions in SM rather than rounding 1/4 to 0.3.
  const sourceSm = source.match(/^[<>≥≤]?\s*(\d+(?:\.\d+)?(?:\s+\d+\/\d+)?|\d+\/\d+)\s*SM$/i);
  const number = !metric && sourceSm ? sourceSm[1]
    : new Intl.NumberFormat("en-US", { maximumFractionDigits: metric ? 0 : 2 }).format(value);
  return `${qualifier}${number}${includeUnit ? metric ? " m" : " SM" : ""}`;
}
