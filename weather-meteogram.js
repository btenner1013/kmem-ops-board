import {
  buildMeteogramModel,
  convertTemperature,
  convertWindSpeed,
  formatMeteogramTime,
  formatTemperature,
  formatWind,
  formatMeteogramVisibility,
  meteogramWeatherPresentation,
} from "./weather-meteogram-core.js";
import { decodeWeatherToken } from "./aviation-weather-lookup-core.js";
import { meteogramSolarEvents, meteogramSolarPhase } from "./weather-meteogram-solar.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const METEOGRAM_ROWS = Object.freeze({
  time: { top: 0, bottom: 54 },
  weather: { top: 54, bottom: 122 },
  temperature: { top: 122, bottom: 170 },
  dewPoint: { top: 170, bottom: 218 },
  tempLine: { top: 218, bottom: 292 },
  dewLine: { top: 292, bottom: 366 },
  wind: { top: 366, bottom: 464 },
  windSpeed: { top: 464, bottom: 538 },
  pressure: { top: 538, bottom: 616 },
  clouds: { top: 616, bottom: 836 },
  visibility: { top: 836, bottom: 910 },
  precip: { top: 910, bottom: 954 },
  snow: { top: 954, bottom: 998 },
});

const MAX_CONNECTOR_GAP_MS = 2.5 * 60 * 60 * 1000;
const CLOUD_LABEL_MIN_GAP_PX = 15;
const CLOUD_VISUAL_HEIGHT_PX = Object.freeze({ FEW: 18, SCT: 24, BKN: 31, OVC: 31, VV: 38 });
const CLOUD_FORM_SCENE_WIDTH = 160;
const CLOUD_LABEL_TAG_MIN_WIDTH = 42;
const CLOUD_LABEL_TAG_MAX_WIDTH = 132;
const CLOUD_LABEL_TAG_GAP = 5;
const CLOUD_CELL_PADDING = 4;
const CLOUD_NARROW_CELL_PADDING = 1;
const CLOUD_DENSITY_FULL_WIDTH = 112;
const CLOUD_DENSITY_COMPACT_WIDTH = 68;
const DENSE_EVENT_CLUSTER_GAP_PX = 38;
const DENSE_EVENT_PAIR_GAP_PX = 22;
const TIME_LABEL_MINIMUM_DISTANCE_PX = 44;
const CLOUD_LABEL_LANE_STEP = 17;
const CLOUD_LABEL_COLLISION_GAP = 2;
const METEOGRAM_OVERVIEW_MAX_PIXELS_PER_HOUR = 160;
const METEOGRAM_ZOOM_MAX_PIXELS_PER_HOUR = 960;
const METEOGRAM_ZOOM_FACTORS = Object.freeze([1, 2, 4, 8]);
const WEATHER_OVERLAY_ZONE_TOP = METEOGRAM_ROWS.clouds.bottom - 26;
const WEATHER_OVERLAY_ZONE_BOTTOM = METEOGRAM_ROWS.clouds.bottom - 10;
const LIGHTNING_PATH_LEFT = -2;
const LIGHTNING_PATH_RIGHT = 7;
const LIGHTNING_PATH_HEIGHT = 13;
const LIGHTNING_LABEL_CLEARANCE = 3;
const CLOUD_LABEL_TAG_HALF_HEIGHT = 7;
export const METEOGRAM_DATA_AXIS_WIDTH = 58;
export const METEOGRAM_CLOUD_AXIS_WIDTH = METEOGRAM_DATA_AXIS_WIDTH;
const ROW_LABEL_TEXT_X = 45;
const ROW_LABEL_RIGHT_PADDING = 18;
const ROW_LABEL_MAX_WIDTH = 280;
const ROW_LABEL_MAX_VIEWPORT_RATIO = 0.52;
const COMPACT_ROW_LABEL_TEXT_X = 9;
const COMPACT_ROW_LABEL_RIGHT_PADDING = 7;
const COMPACT_ROW_LABEL_MIN_WIDTH = 112;
const COMPACT_ROW_LABEL_MAX_WIDTH = 132;
const COMPACT_ROW_LABEL_MAX_VIEWPORT_RATIO = 0.34;

function escapeMarkup(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

function fixed(value, digits = 1) {
  if (value === null || value === undefined || value === "") return "—";
  return Number.isFinite(Number(value)) ? Number(value).toFixed(digits) : "—";
}

function usableRange(values, { minimumSpan = 1, padding = 0.08 } = {}) {
  const valid = values
    .filter((value) => value !== null && value !== undefined && value !== "")
    .map(Number)
    .filter(Number.isFinite);
  if (!valid.length) return { minimum: 0, maximum: minimumSpan };
  let minimum = Math.min(...valid);
  let maximum = Math.max(...valid);
  if (maximum - minimum < minimumSpan) {
    const middle = (minimum + maximum) / 2;
    minimum = middle - minimumSpan / 2;
    maximum = middle + minimumSpan / 2;
  }
  const extra = (maximum - minimum) * padding;
  return { minimum: minimum - extra, maximum: maximum + extra };
}

function scaledY(value, range, top, bottom) {
  if (value === null || value === undefined || value === "") return null;
  if (!Number.isFinite(Number(value))) return null;
  const ratio = (Number(value) - range.minimum) / (range.maximum - range.minimum || 1);
  return bottom - clamp(ratio, 0, 1) * (bottom - top);
}

function timelineTime(value) {
  return value?.validZ || value?.observedZ || "";
}

function isForecast(value) {
  return value?.kind === "FORECAST";
}

function forecastBucketHasTaf(value) {
  return isForecast(value) && Boolean(value?.tafIssuanceZ);
}

function forecastBucketHasNws(value) {
  return isForecast(value) && Boolean(
    value?.supplementalOnly
    || value?.fieldProvenance?.temperature?.product === "NWS_GRID"
    || value?.fieldProvenance?.dewPoint?.product === "NWS_GRID"
    || value?.supplementalBoundary,
  );
}

function forecastBucketHasGfsPressure(value) {
  return isForecast(value)
    && value?.fieldProvenance?.pressure?.product === "OPEN_METEO_GFS_MSLP"
    && value?.pressureReference === "MSLP";
}

function forecastBucketUsesGfsPressure(value) {
  return forecastBucketHasGfsPressure(value);
}

function forecastBucketExpectsGfsPressure(value) {
  return isForecast(value) && Boolean(
    value?.pressureForecastExpected
    || forecastBucketHasGfsPressure(value),
  );
}

function forecastBucketSourceLabel(value) {
  const sources = [];
  const hasTaf = forecastBucketHasTaf(value);
  const hasNws = forecastBucketHasNws(value);
  if (hasTaf) sources.push("TAF");
  if (hasNws) sources.push(hasTaf ? "NWS" : "NWS GRID");
  if (forecastBucketUsesGfsPressure(value)) sources.push("NOAA MSLP");
  return sources.length ? sources.join(" / ") : "FORECAST";
}

function forecastBucketVisualSourceLabel(value) {
  const hasTaf = forecastBucketHasTaf(value);
  const hasNws = forecastBucketHasNws(value);
  if (hasTaf && hasNws) return "TAF/NWS";
  if (hasTaf) return "TAF";
  if (hasNws) return "NWS GRID";
  return forecastBucketUsesGfsPressure(value) ? "MSLP" : "FORECAST";
}

export function meteogramForecastSourceState(model = {}) {
  const forecasts = Array.isArray(model.forecasts) ? model.forecasts : [];
  const hasTaf = forecasts.some(forecastBucketHasTaf);
  const hasNws = forecasts.some(forecastBucketHasNws)
    || [model.forecastPrecipitationIntervals, model.forecastSnowfallIntervals]
      .some((values) => Array.isArray(values) && values.length > 0);
  const hasGfsPressure = forecasts.some(forecastBucketUsesGfsPressure);
  const labels = [];
  if (hasTaf) labels.push("TAF");
  if (hasNws) labels.push(hasTaf ? "NWS" : "NWS GRID");
  if (hasGfsPressure) labels.push("NOAA MSLP");
  return {
    hasTaf,
    hasNws,
    hasGfsPressure,
    label: labels.length ? labels.join(" / ") : "FORECAST",
  };
}

export function meteogramSubtitleText(model = {}) {
  if (model.historyWindow) return "OBSERVED WEATHER TIMELINE · METAR / SPECI";
  const forecastSources = meteogramForecastSourceState(model);
  const pressureSuffix = forecastSources.hasGfsPressure ? " + NOAA GFS / HRRR MSLP GUIDANCE" : "";
  if (Array.isArray(model.forecasts) && model.forecasts.length) {
    if (forecastSources.hasTaf && forecastSources.hasNws) {
      return `UNIFIED WEATHER TIMELINE · EXACT METAR / SPECI HISTORY + CURRENT TAF + NWS GRID SUPPLEMENT${pressureSuffix}`;
    }
    if (forecastSources.hasTaf) {
      return `UNIFIED WEATHER TIMELINE · EXACT METAR / SPECI HISTORY + CURRENT TAF${pressureSuffix}`;
    }
    if (forecastSources.hasNws) {
      return model.taf?.warning
        ? `UNIFIED WEATHER TIMELINE · EXACT METAR / SPECI HISTORY + NWS GRID SUPPLEMENT${pressureSuffix} · CURRENT TAF AVIATION FIELDS UNAVAILABLE OR NOT SAFELY PLOTTED`
        : `UNIFIED WEATHER TIMELINE · EXACT METAR / SPECI HISTORY + NWS GRID SUPPLEMENT${pressureSuffix} · CURRENT TAF UNAVAILABLE`;
    }
    if (forecastSources.hasGfsPressure) {
      return "UNIFIED WEATHER TIMELINE · EXACT METAR / SPECI HISTORY + NOAA GFS / HRRR MSLP GUIDANCE · CURRENT TAF / NWS AVIATION FORECAST FIELDS UNAVAILABLE";
    }
    return model.taf?.warning
      ? "UNIFIED OBSERVED WEATHER TIMELINE · METAR / SPECI · CURRENT TAF NOT SAFELY PLOTTED"
      : "UNIFIED OBSERVED WEATHER TIMELINE · METAR / SPECI · CURRENT TAF UNAVAILABLE";
  }
  return model.taf?.warning
    ? "UNIFIED OBSERVED WEATHER TIMELINE · METAR / SPECI · CURRENT TAF NOT SAFELY PLOTTED"
    : "UNIFIED OBSERVED WEATHER TIMELINE · METAR / SPECI · CURRENT TAF UNAVAILABLE";
}

function normalizedMeteogramSettings(settings = {}, model = {}) {
  const requestedTimeMode = String(settings.timeMode || "Z").toUpperCase() === "LOCAL" ? "LOCAL" : "Z";
  return {
    timeMode: requestedTimeMode === "LOCAL" && !model.timeZone ? "Z" : requestedTimeMode,
    temperatureUnit: String(settings.temperatureUnit || "C").toUpperCase() === "F" ? "F" : "C",
    windUnit: String(settings.windUnit || "KT").toUpperCase() === "MPH" ? "MPH" : "KT",
    visibilityUnit: String(settings.visibilityUnit || "SM").toUpperCase() === "M" ? "M" : "SM",
  };
}

function compactTimeText(time, mode) {
  const clock = String(time?.time || "—").replace(":", "");
  if (String(mode).toUpperCase() === "Z") return clock === "—" ? clock : `${clock.replace(/Z$/i, "")}Z`;
  return String(time?.time || "—");
}

function compactIntervalLabel(startZ, endZ, station = "KMEM") {
  const start = formatMeteogramTime(startZ, { mode: "Z", station });
  const end = formatMeteogramTime(endZ, { mode: "Z", station });
  const startText = compactTimeText(start, "Z");
  const endText = compactTimeText(end, "Z");
  return start.date && end.date && start.date !== end.date
    ? `${start.date} ${startText}–${end.date} ${endText}`
    : `${startText}–${endText}`;
}

export function meteogramWindArrowRotation(directionFromDeg) {
  const value = Number(directionFromDeg);
  if (!Number.isFinite(value)) return null;
  return ((value + 180) % 360 + 360) % 360;
}

function pathSegments(points, observations, maximumGapMs = MAX_CONNECTOR_GAP_MS, breakBetween = null) {
  const segments = [];
  let current = [];
  for (let index = 0; index < points.length; index += 1) {
    const point = points[index];
    const previousTime = index ? Date.parse(timelineTime(observations[index - 1])) : null;
    const currentTime = Date.parse(timelineTime(observations[index]));
    const kindChanged = index && isForecast(observations[index - 1]) !== isForecast(observations[index]);
    const gap = index && Number.isFinite(previousTime) && Number.isFinite(currentTime)
      ? currentTime - previousTime
      : 0;
    const semanticBreak = index && typeof breakBetween === "function"
      ? breakBetween(observations[index - 1], observations[index])
      : false;
    if (!point || kindChanged || gap > maximumGapMs || semanticBreak) {
      if (current.length) segments.push(current);
      current = point ? [point] : [];
      continue;
    }
    current.push(point);
  }
  if (current.length) segments.push(current);
  return segments;
}

function pathMarkup(points, className, observations, minimumPoints = 1, breakBetween = null) {
  return pathSegments(points, observations, MAX_CONNECTOR_GAP_MS, breakBetween)
    .filter((segment) => segment.length >= minimumPoints)
    .map((segment) => {
      const d = segment.map((point, index) => `${index ? "L" : "M"}${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(" ");
      return `<path class="${className}" d="${d}"/>`;
    })
    .join("");
}

function forecastSeamMarkup(points, observations, className) {
  const firstForecast = observations.findIndex(isForecast);
  if (firstForecast <= 0) return "";
  const observedPoint = points[firstForecast - 1];
  const forecastPoint = points[firstForecast];
  if (!observedPoint || !forecastPoint) return "";
  const gap = Date.parse(timelineTime(observations[firstForecast]))
    - Date.parse(timelineTime(observations[firstForecast - 1]));
  if (!Number.isFinite(gap) || gap < 0 || gap > MAX_CONNECTOR_GAP_MS) return "";
  return `<path class="${className} aviation-meteogram-line-forecast aviation-meteogram-line-seam" d="M${observedPoint.x.toFixed(1)} ${observedPoint.y.toFixed(1)} L${forecastPoint.x.toFixed(1)} ${forecastPoint.y.toFixed(1)}"/>`;
}

function trendSeriesMarkup(points, observations, className, { minimumPoints = 1 } = {}) {
  const observed = points.map((point, index) => isForecast(observations[index]) ? null : point);
  const forecast = points.map((point, index) => isForecast(observations[index]) ? point : null);
  return [
    pathMarkup(observed, className, observations, minimumPoints),
    forecastSeamMarkup(points, observations, className),
    pathMarkup(forecast, `${className} aviation-meteogram-line-forecast`, observations, minimumPoints),
  ].join("");
}

function spreadMarkup(tempPoints, dewPoints, observations) {
  const polygons = [];
  for (let index = 1; index < observations.length; index += 1) {
    const gap = Date.parse(timelineTime(observations[index])) - Date.parse(timelineTime(observations[index - 1]));
    const values = [tempPoints[index - 1], tempPoints[index], dewPoints[index], dewPoints[index - 1]];
    if (isForecast(observations[index]) || isForecast(observations[index - 1]) || gap > 2.5 * 60 * 60 * 1000 || values.some((point) => !point)) continue;
    polygons.push(`<polygon class="aviation-meteogram-temp-spread" points="${values.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" ")}"/>`);
  }
  return polygons.join("");
}

function fallbackRowLabelTextWidth(text, kind, compact) {
  const fontSize = kind === "title" ? compact ? 10 : 11 : compact ? 7.5 : 8.5;
  const letterSpacing = fontSize * (kind === "title" ? 0.025 : 0.045);
  const characters = Array.from(String(text || ""));
  return characters.length * fontSize * 0.59 + Math.max(0, characters.length - 1) * letterSpacing;
}

function wrapRowLabelText(text, maximumWidth, measureText, kind) {
  const normalized = String(text || "").trim().replace(/\s+/g, " ");
  if (!normalized || measureText(normalized, kind) <= maximumWidth) return normalized ? [normalized] : [];
  const words = normalized.split(" ");
  if (words.length > 1) {
    const balanced = [];
    for (let index = 1; index < words.length; index += 1) {
      const first = words.slice(0, index).join(" ");
      const second = words.slice(index).join(" ");
      const firstWidth = measureText(first, kind);
      const secondWidth = measureText(second, kind);
      if (firstWidth <= maximumWidth && secondWidth <= maximumWidth) {
        balanced.push({ lines: [first, second], widest: Math.max(firstWidth, secondWidth), difference: Math.abs(firstWidth - secondWidth) });
      }
    }
    balanced.sort((left, right) => left.widest - right.widest || left.difference - right.difference);
    if (balanced.length) return balanced[0].lines;
  }
  const lines = [];
  let line = "";
  for (const word of normalized.split(" ")) {
    const candidate = line ? `${line} ${word}` : word;
    if (!line || measureText(candidate, kind) <= maximumWidth) {
      line = candidate;
      continue;
    }
    lines.push(line);
    line = word;
  }
  if (line) lines.push(line);
  return lines;
}

export function meteogramRowLabelDescriptors(settings = {}, hasForecast = false, hasGfsPressure = false) {
  const rows = METEOGRAM_ROWS;
  const timeMode = String(settings.timeMode || "Z").toUpperCase() === "LOCAL" ? "LOCAL" : "Z";
  const temperatureUnit = String(settings.temperatureUnit || "C").toUpperCase() === "F" ? "F" : "C";
  const windUnit = String(settings.windUnit || "KT").toUpperCase() === "MPH" ? "MPH" : "KT";
  return [
    { key: "time", ...rows.time, icon: "◷", title: "TIME", unit: timeMode === "Z" ? "UTC / Z" : "STATION LOCAL" },
    { key: "weather", ...rows.weather, icon: "☁", title: "WEATHER", unit: hasForecast ? "OBS + FORECAST" : "OBSERVED CODE" },
    { key: "temperature", ...rows.temperature, icon: "T", title: "TEMPERATURE", unit: `°${temperatureUnit}` },
    { key: "dewPoint", ...rows.dewPoint, icon: "D", title: "DEW POINT", unit: `°${temperatureUnit}` },
    { key: "tempLine", ...rows.tempLine, icon: "↗", title: "TEMP LINE", unit: `SHARED °${temperatureUnit} SCALE` },
    { key: "dewLine", ...rows.dewLine, icon: "↗", title: "DEW POINT LINE", unit: `SHARED °${temperatureUnit} SCALE` },
    { key: "wind", ...rows.wind, icon: "↗", title: "WIND", unit: `DOWNWIND ARROW · ${windUnit}` },
    { key: "windSpeed", ...rows.windSpeed, icon: "≈", title: "WIND SPEED / GUST", unit: `SOLID SUSTAINED · GUST WHISKER · ${windUnit}` },
    { key: "pressure", ...rows.pressure, icon: "◌", title: "PRESSURE", unit: hasGfsPressure ? "OBS ALTIMETER · FCST MSLP · IN HG" : "ALTIMETER · IN HG" },
    { key: "clouds", ...rows.clouds, icon: "☁", title: "CLOUDS / CIG", unit: "FT AGL" },
    { key: "visibility", ...rows.visibility, icon: "◉", title: "VISIBILITY", unit: settings.visibilityUnit === "M" ? "METERS" : "STATUTE MILES" },
    { key: "precip", ...rows.precip, icon: "◒", title: "PRECIP (IN)", unit: "INTERVAL TOTAL" },
    { key: "snow", ...rows.snow, icon: "✣", title: "SNOW (IN)", unit: "FCST / OBS DEPTH Δ" },
  ];
}

export function meteogramRowLabelLayout(settings = {}, availableWidth = 1100, {
  hasForecast = false,
  hasGfsPressure = false,
  compact = Number(availableWidth) <= 768,
  measureText = null,
} = {}) {
  const safeAvailableWidth = Math.max(1, Number(availableWidth) || 1100);
  const textX = compact ? COMPACT_ROW_LABEL_TEXT_X : ROW_LABEL_TEXT_X;
  const rightPadding = compact ? COMPACT_ROW_LABEL_RIGHT_PADDING : ROW_LABEL_RIGHT_PADDING;
  const minimumWidth = compact ? COMPACT_ROW_LABEL_MIN_WIDTH : 154;
  const maximumWidth = compact
    ? Math.min(
      COMPACT_ROW_LABEL_MAX_WIDTH,
      Math.max(minimumWidth, Math.floor(safeAvailableWidth * COMPACT_ROW_LABEL_MAX_VIEWPORT_RATIO)),
    )
    : Math.min(
      ROW_LABEL_MAX_WIDTH,
      Math.max(minimumWidth, 168, Math.floor(safeAvailableWidth * ROW_LABEL_MAX_VIEWPORT_RATIO)),
    );
  const requestedMeasure = typeof measureText === "function"
    ? measureText
    : (text, kind) => fallbackRowLabelTextWidth(text, kind, compact);
  const measure = (text, kind) => {
    const measured = Number(requestedMeasure(text, kind));
    return Number.isFinite(measured) && measured >= 0
      ? measured
      : fallbackRowLabelTextWidth(text, kind, compact);
  };
  const descriptors = meteogramRowLabelDescriptors(settings, hasForecast, hasGfsPressure);
  const sizingTextCandidates = new Map();
  for (const timeMode of ["Z", "LOCAL"]) {
    for (const temperatureUnit of ["C", "F"]) {
      for (const windUnit of ["KT", "MPH"]) {
        for (const descriptor of meteogramRowLabelDescriptors({ timeMode, temperatureUnit, windUnit }, hasForecast, hasGfsPressure)) {
          sizingTextCandidates.set(`title:${descriptor.title}`, { text: descriptor.title, kind: "title" });
          sizingTextCandidates.set(`unit:${descriptor.unit}`, { text: descriptor.unit, kind: "unit" });
        }
      }
    }
  }
  const longestTextWidth = [...sizingTextCandidates.values()].reduce((maximum, candidate) => Math.max(
    maximum,
    measure(candidate.text, candidate.kind),
  ), 0);
  const preferredWidth = Math.ceil(textX + longestTextWidth + rightPadding);
  const width = clamp(preferredWidth, minimumWidth, maximumWidth);
  const maximumTextWidth = Math.max(1, width - textX - rightPadding);
  const rows = descriptors.map((descriptor) => ({
    ...descriptor,
    textX,
    showIcon: !compact,
    titleLines: wrapRowLabelText(descriptor.title, maximumTextWidth, measure, "title"),
    unitLines: wrapRowLabelText(descriptor.unit, maximumTextWidth, measure, "unit"),
  }));
  return {
    width,
    minimumWidth,
    preferredWidth,
    maximumWidth,
    maximumTextWidth,
    textX,
    rightPadding,
    compact,
    rows,
  };
}

function createMeteogramRowLabelMeasurer(doc) {
  if (!doc?.createElementNS) return { element: null, measureText: null };
  const element = doc.createElementNS(SVG_NS, "svg");
  element.setAttribute("class", "aviation-meteogram-svg aviation-meteogram-label-measurer");
  element.setAttribute("width", "1");
  element.setAttribute("height", "1");
  element.setAttribute("viewBox", "0 0 1 1");
  element.setAttribute("aria-hidden", "true");
  element.setAttribute("focusable", "false");
  const title = doc.createElementNS(SVG_NS, "text");
  const unit = doc.createElementNS(SVG_NS, "text");
  title.setAttribute("class", "aviation-meteogram-row-title");
  unit.setAttribute("class", "aviation-meteogram-row-unit");
  element.append(title, unit);
  const nodes = { title, unit };
  const measureText = (value, kind) => {
    const node = nodes[kind === "title" ? "title" : "unit"];
    node.textContent = String(value || "");
    const advanceWidth = Number(node.getComputedTextLength?.());
    let inkWidth = NaN;
    try {
      inkWidth = Number(node.getBBox?.().width);
    } catch {
      // Detached/initializing SVG implementations may not expose an ink box yet.
    }
    const widths = [advanceWidth, inkWidth].filter((width) => Number.isFinite(width) && width > 0);
    return widths.length ? Math.max(...widths) : NaN;
  };
  return { element, measureText };
}

function rowLabel({
  key,
  top,
  bottom,
  icon,
  title,
  unit,
  textX = ROW_LABEL_TEXT_X,
  showIcon = true,
  titleLines = [title],
  unitLines = [unit],
}) {
  const middle = (top + bottom) / 2;
  const wrapped = titleLines.length > 1 || unitLines.length > 1;
  const titleLineHeight = 12;
  const unitLineHeight = 10;
  const wrappedBlockTop = middle - (titleLines.length * titleLineHeight + 8 + unitLines.length * unitLineHeight) / 2;
  const titleY = wrapped ? wrappedBlockTop + 10 : middle - 6;
  const unitY = wrapped ? wrappedBlockTop + titleLines.length * titleLineHeight + 15 : middle + 13;
  const titleMarkup = titleLines.length <= 1
    ? escapeMarkup(titleLines[0] || title)
    : titleLines.map((line, index) => `<tspan x="${textX}" dy="${index ? titleLineHeight : 0}">${escapeMarkup(line)}</tspan>`).join("");
  const unitMarkup = unitLines.length <= 1
    ? escapeMarkup(unitLines[0] || unit)
    : unitLines.map((line, index) => `<tspan x="${textX}" dy="${index ? unitLineHeight : 0}">${escapeMarkup(line)}</tspan>`).join("");
  return `<g class="aviation-meteogram-row-label" data-row-key="${key}" data-row-top="${top}" data-row-bottom="${bottom}" data-row-wrapped="${wrapped}">
    ${showIcon ? `<text class="aviation-meteogram-row-icon" x="15" y="${(middle - 2).toFixed(1)}">${escapeMarkup(icon)}</text>` : ""}
    <text class="aviation-meteogram-row-title" x="${textX}" y="${titleY.toFixed(1)}" aria-label="${escapeMarkup(title)}" data-line-count="${titleLines.length}">${titleMarkup}</text>
    <text class="aviation-meteogram-row-unit" x="${textX}" y="${unitY.toFixed(1)}" aria-label="${escapeMarkup(unit)}" data-line-count="${unitLines.length}">${unitMarkup}</text>
  </g>`;
}

export function meteogramDimensions(timelineOrCount, viewportWidth, {
  extraTimes = [],
  labelWidth: requestedLabelWidth = null,
  pixelsPerHour: requestedPixelsPerHour = null,
} = {}) {
  const safeViewportWidth = Math.max(320, Number(viewportWidth) || 1100);
  const defaultLabelWidth = safeViewportWidth < 600 ? 132 : 154;
  const hasRequestedLabelWidth = requestedLabelWidth !== null
    && requestedLabelWidth !== undefined
    && Number.isFinite(Number(requestedLabelWidth));
  const labelWidth = hasRequestedLabelWidth
    ? clamp(Number(requestedLabelWidth), 96, ROW_LABEL_MAX_WIDTH)
    : defaultLabelWidth;
  const axisWidth = METEOGRAM_DATA_AXIS_WIDTH;
  const plotLeft = labelWidth + axisWidth;
  const timeline = Array.isArray(timelineOrCount) ? timelineOrCount : [];
  const observationCount = timeline.length || Math.max(0, Number(timelineOrCount) || 0);
  const parsedTimes = timeline.map((item) => Date.parse(timelineTime(item)));
  const validTimes = [
    ...parsedTimes.filter(Number.isFinite),
    ...(Array.isArray(extraTimes) ? extraTimes.map((value) => Date.parse(value)).filter(Number.isFinite) : []),
  ];
  const firstTime = validTimes.length ? Math.min(...validTimes) : 0;
  const lastTime = validTimes.length ? Math.max(...validTimes) : Math.max(0, observationCount - 1) * 60 * 60 * 1000;
  const spanHours = Math.max(0, (lastTime - firstTime) / (60 * 60 * 1000));
  const minimumPixelsPerHour = safeViewportWidth < 600 ? 82 : 76;
  const fillPixelsPerHour = spanHours > 0
    ? (safeViewportWidth - plotLeft - minimumPixelsPerHour) / spanHours
    : minimumPixelsPerHour;
  const hasRequestedPixelsPerHour = requestedPixelsPerHour !== null
    && requestedPixelsPerHour !== undefined
    && requestedPixelsPerHour !== ""
    && Number.isFinite(Number(requestedPixelsPerHour));
  const pixelsPerHour = hasRequestedPixelsPerHour
    ? clamp(Number(requestedPixelsPerHour), 40, METEOGRAM_ZOOM_MAX_PIXELS_PER_HOUR)
    : clamp(fillPixelsPerHour, minimumPixelsPerHour, METEOGRAM_OVERVIEW_MAX_PIXELS_PER_HOUR);
  const columnWidth = clamp(pixelsPerHour, minimumPixelsPerHour, 118);
  const timeScale = pixelsPerHour / (60 * 60 * 1000);
  const timelineWidth = spanHours * pixelsPerHour;
  const width = Math.max(safeViewportWidth, plotLeft + columnWidth + timelineWidth);
  const xForTime = (value) => {
    const timestamp = value instanceof Date ? value.getTime() : Date.parse(value);
    if (!Number.isFinite(timestamp)) return plotLeft + columnWidth / 2;
    return clamp(plotLeft + columnWidth / 2 + (timestamp - firstTime) * timeScale, plotLeft, width);
  };
  const xPositions = observationCount === 1 && !timeline.length
    ? [plotLeft + (width - plotLeft) / 2]
    : Array.from({ length: observationCount }, (_, index) => {
      if (!timeline.length) return plotLeft + columnWidth / 2 + index * columnWidth;
      const timestamp = parsedTimes[index];
      return Number.isFinite(timestamp)
        ? xForTime(new Date(timestamp))
        : plotLeft + columnWidth / 2 + index * columnWidth;
    });
  const cellBounds = xPositions.map((x, index) => ({
    left: index ? (xPositions[index - 1] + x) / 2 : plotLeft,
    right: index + 1 < xPositions.length ? (x + xPositions[index + 1]) / 2 : width,
  }));
  return {
    viewportWidth: safeViewportWidth,
    labelWidth,
    descriptionWidth: labelWidth,
    axisWidth,
    plotLeft,
    columnWidth,
    pixelsPerHour,
    firstTime,
    lastTime,
    xPositions,
    cellBounds,
    xForTime,
    width,
    height: METEOGRAM_ROWS.snow.bottom,
  };
}

export function meteogramMobileNavigationScrollLeft(action, {
  currentScrollLeft = 0,
  scrollWidth = 0,
  clientWidth = 0,
  plotLeft = 0,
  dividerX = null,
} = {}) {
  const current = Math.max(0, Number(currentScrollLeft) || 0);
  const viewport = Math.max(0, Number(clientWidth) || 0);
  const maximum = Math.max(0, (Number(scrollWidth) || 0) - viewport);
  const visibleTimelineWidth = Math.max(80, viewport - Math.max(0, Number(plotLeft) || 0));
  const normalizedAction = String(action || "").toLowerCase();
  if (normalizedAction === "earlier") return clamp(current - visibleTimelineWidth, 0, maximum);
  if (normalizedAction === "later") return clamp(current + visibleTimelineWidth, 0, maximum);
  if (normalizedAction === "now") {
    if (dividerX === null || dividerX === undefined || dividerX === "") return current;
    const target = Number(dividerX);
    if (!Number.isFinite(target)) return current;
    return clamp(target - Math.max(0, Number(plotLeft) || 0) - visibleTimelineWidth / 2, 0, maximum);
  }
  return clamp(current, 0, maximum);
}

export function meteogramMobileNavigationAnchor(model = {}) {
  const dividerTime = model?.dividerZ || model?.forecasts?.[0]?.validZ || "";
  if (Number.isFinite(Date.parse(dividerTime))) return { label: "NOW", time: dividerTime };
  const latestObservation = (Array.isArray(model?.observations) ? model.observations : [])
    .map(timelineTime)
    .filter((value) => Number.isFinite(Date.parse(value)))
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0] || null;
  return { label: "LATEST", time: latestObservation };
}

function rowLabelsMarkup(settings, hasForecast = false, labelLayout = null, hasGfsPressure = false) {
  const layout = labelLayout || meteogramRowLabelLayout(settings, 1100, { hasForecast, hasGfsPressure });
  return layout.rows.map(rowLabel).join("");
}

function cloudAltitudeAxisMarkup(cloudScale, labelWidth, { sticky = false, axisWidth = METEOGRAM_DATA_AXIS_WIDTH } = {}) {
  if (!cloudScale?.ticks?.length) return "";
  const boundary = labelWidth + axisWidth;
  const ticks = meteogramCloudTickLayout(cloudScale.ticks, cloudScale.maximumFt);
  return `<g class="aviation-meteogram-cloud-axis${sticky ? " aviation-meteogram-cloud-axis-sticky" : ""}" data-axis-start="${labelWidth}" data-axis-end="${boundary}" data-axis-maximum-ft="${cloudScale.maximumFt}">
    <rect x="${labelWidth}" y="${METEOGRAM_ROWS.clouds.top}" width="${axisWidth}" height="${METEOGRAM_ROWS.clouds.bottom - METEOGRAM_ROWS.clouds.top}"/>
    ${ticks.map(({ value, y, visible }) => visible ? `<g data-cloud-axis-ft="${value}" data-cloud-axis-y="${y.toFixed(1)}">
      <line x1="${boundary - 6}" y1="${y.toFixed(1)}" x2="${boundary}" y2="${y.toFixed(1)}"/>
      <text x="${labelWidth + 4}" y="${(y - 2).toFixed(1)}">${escapeMarkup(value.toLocaleString("en-US"))} FT</text>
    </g>` : "").join("")}
  </g>`;
}

export function buildMeteogramStickyLabelsMarkup(
  settings,
  dimensions,
  hasForecast = false,
  labelLayout = null,
  windSpeedGeometry = null,
  cloudScale = null,
  hasGfsPressure = false,
) {
  const stickyWidth = dimensions.plotLeft;
  const horizontalLines = Object.values(METEOGRAM_ROWS).map((row) => `<line class="aviation-meteogram-grid-line" x1="0" y1="${row.bottom}" x2="${stickyWidth}" y2="${row.bottom}"/>`).join("");
  const windAxisMarkup = windSpeedGeometry?.ticks?.length
    ? `<g class="aviation-meteogram-wind-axis-sticky" data-axis-start="${dimensions.labelWidth}" data-axis-end="${stickyWidth}">
      <rect x="${dimensions.labelWidth}" y="${METEOGRAM_ROWS.windSpeed.top}" width="${dimensions.axisWidth}" height="${METEOGRAM_ROWS.windSpeed.bottom - METEOGRAM_ROWS.windSpeed.top}"/>
      ${windSpeedGeometry.ticks.map((tick) => `<text x="${dimensions.labelWidth + 4}" y="${(tick.y - 2).toFixed(1)}">${escapeMarkup(tick.label)}</text>`).join("")}
    </g>`
    : "";
  return `<svg class="aviation-meteogram-sticky-labels" xmlns="${SVG_NS}" width="${stickyWidth}" height="${dimensions.height}" viewBox="0 0 ${stickyWidth} ${dimensions.height}" data-label-width="${dimensions.labelWidth}" data-axis-width="${dimensions.axisWidth}" data-plot-left="${stickyWidth}" aria-hidden="true">
    <rect class="aviation-meteogram-label-background" width="${dimensions.labelWidth}" height="${dimensions.height}"/>
    <rect class="aviation-meteogram-axis-gutter-background" x="${dimensions.labelWidth}" width="${dimensions.axisWidth}" height="${dimensions.height}"/>
    ${horizontalLines}
    <line class="aviation-meteogram-description-divider" x1="${dimensions.labelWidth}" y1="0" x2="${dimensions.labelWidth}" y2="${dimensions.height}"/>
    <line class="aviation-meteogram-label-divider" x1="${stickyWidth - 1}" y1="0" x2="${stickyWidth - 1}" y2="${dimensions.height}"/>
    ${rowLabelsMarkup(settings, hasForecast, labelLayout, hasGfsPressure)}
    ${windAxisMarkup}
    ${cloudAltitudeAxisMarkup(cloudScale, dimensions.labelWidth, { sticky: true, axisWidth: dimensions.axisWidth })}
  </svg>`;
}

function forecastOverlays(observation) {
  return [...(observation?.becoming || []), ...(observation?.conditional || [])];
}

function visualLabelPriority(observation) {
  if (forecastOverlays(observation).length) return 500 + (observation?.exactBoundary ? 40 : 0);
  if (observation?.temperatureKind) return 450 + (observation?.exactBoundary ? 40 : 0);
  if (observation?.exactBoundary) return 400;
  return isForecast(observation) ? 200 : 300;
}

function visualLabelWidth(observation, minimumWidth) {
  const windLabels = [];
  const visibilityLabels = [];
  const cloudLabels = [];
  const weatherLabels = [];
  for (const entry of forecastOverlays(observation)) {
    const value = entry.conditions || {};
    const type = visualConditionalTypeLabel(entry);
    if (value.windSpeedKt !== null && value.windSpeedKt !== undefined) {
      windLabels.push(`${type} ${windDirectionLabel(value)} 00${value.windGustKt === null || value.windGustKt === undefined ? "" : " G00"}`);
    }
    if (value.visibilitySm !== null && value.visibilitySm !== undefined) {
      const labels = [formatMeteogramVisibility(value, "M"), formatMeteogramVisibility(value, "SM")];
      visibilityLabels.push(`${type} ${labels.sort((a,b) => b.length - a.length)[0]}`);
    }
    if (value.clouds) cloudLabels.push(`${type} ${cloudColumnLabel({ clouds: value.clouds })} ${ceilingLabel(value.clouds)}`);
    if (value.weatherCodes?.length) weatherLabels.push(`${type} ${value.weatherCodes.join("/")}`);
  }
  const maximumCharacters = Math.max(0, ...[windLabels, visibilityLabels, cloudLabels, weatherLabels]
    .map((labels) => labels.join(" · ").length));
  return clamp(Math.max(minimumWidth, maximumCharacters * 5.2 + 12), minimumWidth, 220);
}

export function meteogramVisualLabelMask(timeline, xPositions, minimumDistance = 56) {
  const observations = Array.isArray(timeline) ? timeline : [];
  const positions = Array.isArray(xPositions) ? xPositions : [];
  const visible = observations.map(() => false);
  const candidates = observations.map((observation, index) => ({
    index,
    priority: visualLabelPriority(observation),
    x: Number(positions[index]),
    halfWidth: visualLabelWidth(observation, minimumDistance) / 2,
  })).filter((candidate) => Number.isFinite(candidate.x));
  candidates.sort((left, right) => right.priority - left.priority || right.index - left.index);
  const selected = [];
  for (const candidate of candidates) {
    if (selected.some((other) => Math.abs(other.x - candidate.x) < other.halfWidth + candidate.halfWidth)) continue;
    visible[candidate.index] = true;
    selected.push(candidate);
  }
  return visible;
}

function weatherLabelWidth(label, minimumDistance = 44) {
  return clamp(String(label || "").length * 5.2 + 12, minimumDistance, 112);
}

export function meteogramWeatherLabelMask(timeline, xPositions, minimumDistance = 44) {
  const observations = Array.isArray(timeline) ? timeline : [];
  const positions = Array.isArray(xPositions) ? xPositions : [];
  const visible = observations.map(() => false);
  const candidates = observations.map((observation, index) => {
    const scene = meteogramWeatherSceneDefinition(observation);
    const label = weatherColumnLabel(observation);
    const significantPriority = scene.thunder ? 4000
      : scene.freezing || scene.hail ? 3000
        : scene.codes.length ? 2000
          : 0;
    const width = weatherLabelWidth(label, minimumDistance);
    return {
      index,
      x: Number(positions[index]),
      halfWidth: width / 2,
      priority: significantPriority + visualLabelPriority(observation),
    };
  }).filter((candidate) => Number.isFinite(candidate.x));
  candidates.sort((left, right) => right.priority - left.priority || right.index - left.index);
  const selected = [];
  for (const candidate of candidates) {
    if (selected.some((other) => Math.abs(other.x - candidate.x) < other.halfWidth + candidate.halfWidth)) continue;
    visible[candidate.index] = true;
    selected.push(candidate);
  }
  return visible;
}

export function meteogramGustLabelMask(gustPoints, minimumDistance = 34) {
  const points = Array.isArray(gustPoints) ? gustPoints : [];
  const visible = points.map(() => false);
  const candidates = points
    .map((point, index) => ({ index, x: Number(point?.x) }))
    .filter((candidate) => Number.isFinite(candidate.x))
    .sort((left, right) => right.x - left.x || right.index - left.index);
  let nextVisibleX = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    if (nextVisibleX - candidate.x < minimumDistance) continue;
    visible[candidate.index] = true;
    nextVisibleX = candidate.x;
  }
  return visible;
}

function stickyTimeText(time, mode) {
  const clock = String(time?.time || "—").replace(":", "");
  return String(mode).toUpperCase() === "Z" ? `${clock}Z` : `${clock}L`;
}

export function buildMeteogramStickyTimeRulerMarkup(model = {}, settings = {}, dimensions = null) {
  const timeline = Array.isArray(model?.timeline) ? model.timeline : [];
  if (!dimensions || !timeline.length) return "";
  const normalizedSettings = normalizedMeteogramSettings(settings, model);
  const densityLayout = meteogramDensityLayout(timeline, dimensions.xPositions, dimensions.cellBounds);
  const labelMask = meteogramTimeLabelMask(timeline, dimensions.xPositions, densityLayout, model.historyWindow ? 70 : undefined);
  let previousDate = "";
  const ticks = timeline.map((observation, index) => {
    const time = formatMeteogramTime(timelineTime(observation), {
      mode: normalizedSettings.timeMode,
      station: model.station,
    });
    const dateChanged = labelMask[index] && (model.historyWindow || !previousDate || previousDate !== time.date);
    if (labelMask[index]) previousDate = time.date;
    const x = dimensions.xPositions[index];
    const cluster = densityLayout.clusterByIndex[index];
    return `<g class="aviation-meteogram-sticky-time-tick${dateChanged ? " aviation-meteogram-sticky-time-date-change" : ""}${cluster ? " aviation-meteogram-sticky-time-tick-dense" : ""}${labelMask[index] ? "" : " aviation-meteogram-label-suppressed"}" data-time-x="${x.toFixed(1)}" data-time-z="${escapeMarkup(timelineTime(observation))}" data-time-label-visible="${labelMask[index]}"${cluster ? ` data-dense-cluster-id="${cluster.id}"` : ""} transform="translate(${x.toFixed(1)} 0)">
      <title>${escapeMarkup(`${stickyTimeText(time, normalizedSettings.timeMode)} · exact ${String(observation?.reportType || "observation").toUpperCase()}`)}</title>
      <line x1="0" y1="0" x2="0" y2="54"/>
      ${labelMask[index] ? `<text x="0" y="21">${escapeMarkup(stickyTimeText(time, normalizedSettings.timeMode))}</text>
      <text class="aviation-meteogram-sticky-time-date" x="0" y="39">${escapeMarkup(dateChanged ? `${time.date} · ${time.zone}` : time.zone)}</text>` : ""}
    </g>`;
  }).join("");
  const clusterBands = densityLayout.clusters.map((cluster) => `<g class="aviation-meteogram-sticky-cluster-band" data-dense-cluster-id="${cluster.id}" data-cluster-start-z="${escapeMarkup(cluster.firstTimeZ)}" data-cluster-end-z="${escapeMarkup(cluster.lastTimeZ)}">
    <rect x="${cluster.left.toFixed(1)}" y="0" width="${Math.max(1, cluster.right - cluster.left).toFixed(1)}" height="54"/>
    <text x="${((cluster.left + cluster.right) / 2).toFixed(1)}" y="51">${escapeMarkup(`SPECI ×${cluster.speciCount}`)}</text>
  </g>`).join("");
  const dividerTime = model.dividerZ || model.forecasts?.[0]?.validZ;
  const dividerX = Number.isFinite(Date.parse(dividerTime)) ? dimensions.xForTime(dividerTime) : null;
  const now = dividerX === null ? "" : `<g class="aviation-meteogram-sticky-time-now" data-now-x="${dividerX.toFixed(1)}" transform="translate(${dividerX.toFixed(1)} 0)"><line x1="0" y1="0" x2="0" y2="54"/><text x="0" y="51">NOW</text></g>`;
  const solar = meteogramSolarEvents(new Date(dimensions.firstTime), new Date(dimensions.lastTime), { station: model.station })
    .map((event) => {
      const x = dimensions.xForTime(event.timestamp);
      return `<g class="aviation-meteogram-sticky-time-solar aviation-meteogram-sticky-time-solar-${event.type}" data-solar-x="${x.toFixed(1)}" transform="translate(${x.toFixed(1)} 0)"><title>${escapeMarkup(solarEventAccessibleLabel(event, model.station))}</title><path d="M-3 47H3M0 43V51"/></g>`;
    }).join("");
  const basis = normalizedSettings.timeMode === "Z" ? "UTC / Z" : "LOCAL";
  return `<div class="aviation-meteogram-sticky-time-frame" data-time-basis="${normalizedSettings.timeMode}" style="--meteogram-ruler-corner-width:${dimensions.plotLeft}px">
    <div class="aviation-meteogram-sticky-time-corner"><strong>TIME</strong><span>${basis}</span></div>
    <div class="aviation-meteogram-sticky-time-viewport">
      <div class="aviation-meteogram-sticky-time-track" style="width:${dimensions.width}px">
        <svg xmlns="${SVG_NS}" width="${dimensions.width}" height="54" viewBox="0 0 ${dimensions.width} 54" data-plot-left="${dimensions.plotLeft}" aria-hidden="true">
          <rect class="aviation-meteogram-sticky-time-background" width="${dimensions.width}" height="54"/>${clusterBands}${ticks}${historyGapLabels(model, dimensions, normalizedSettings)}${solar}${now}
        </svg>
      </div>
    </div>
  </div>`;
}

function weatherColumnLabel(observation) {
  const prevailing = observation.weatherCodes.join(" ");
  const overlays = forecastOverlays(observation);
  if (isForecast(observation) && overlays.length) {
    const conditionalLabels = overlays.flatMap((entry) => {
      const codes = entry.conditions?.weatherCodes || [];
      return codes.length ? [`${visualConditionalTypeLabel(entry)} ${codes.join("/")}`] : [];
    });
    if (conditionalLabels.length) return [prevailing, ...conditionalLabels].filter(Boolean).join(" · ");
  }
  if (prevailing) return prevailing;
  if (observation.clouds.cavok) return "CAVOK";
  if (observation.clouds.clear) return observation.clouds.display || "CLR";
  const covers = [...new Set(observation.clouds.layers.map((layer) => layer.cover))];
  return covers.length ? covers.join("/") : "NO WX";
}

function weatherColumnPresentation(observation) {
  const conditionalCodes = forecastOverlays(observation).flatMap((entry) => entry.conditions?.weatherCodes || []);
  const codes = [...(observation.weatherCodes || []), ...conditionalCodes];
  return codes.length ? meteogramWeatherPresentation(codes, observation.clouds) : observation.weather;
}

function weatherColumnDescription(observation) {
  const { groups } = meteogramWeatherSceneDefinition(observation);
  if (!groups.length) return `${weatherColumnLabel(observation)} · ${observation.weather?.label || "—"}`;
  return groups.map(({ conditional, provenance, codes, phenomena }) => (
    `${conditional ? provenance + " " : ""}${codes.join(" ")} · ${phenomena.map((entry) => entry.meaning).join(" · ")}`
  )).join(" | ");
}

function clearWeatherIconMarkup(observation, weatherCategory, station) {
  if (weatherCategory !== "clear" || !observation?.clouds?.clear) return "";
  const phase = meteogramSolarPhase(timelineTime(observation), { station });
  const sourceCode = String(observation?.clouds?.display || "CLR").toUpperCase();
  const skyMeaning = ["NSC", "NCD"].includes(sourceCode) ? `${sourceCode} / no significant cloud` : `${sourceCode} / clear sky`;
  if (!phase) return `<g class="aviation-meteogram-weather-icon aviation-meteogram-weather-clear" data-weather-category="clear" data-weather-symbol="neutral-clear" data-solar-phase="unknown" transform="translate(0 83)" role="img" aria-label="${escapeMarkup(skyMeaning)}; day/night unavailable"><title>${escapeMarkup(skyMeaning)}; day/night unavailable</title><circle cx="0" cy="0" r="8" fill="none" stroke="currentColor" stroke-width="1.5"/></g>`;
  const symbol = phase === "day" ? "sun" : "moon";
  const label = `${skyMeaning} during ${String(station || "").toUpperCase()} ${phase === "day" ? "daylight" : "nighttime"}`;
  const vector = phase === "day"
    ? `<circle class="aviation-meteogram-clear-sun-disc" cx="0" cy="0" r="6.5" aria-hidden="true"/>
       <path class="aviation-meteogram-clear-sun-rays" d="M0 -13V-10 M0 10V13 M-13 0H-10 M10 0H13 M-9.2 -9.2L-7.1 -7.1 M7.1 7.1L9.2 9.2 M9.2 -9.2L7.1 -7.1 M-7.1 7.1L-9.2 9.2" aria-hidden="true"/>`
    : `<path class="aviation-meteogram-clear-moon-crescent" d="M0 -11a11 11 0 1 0 11 11A8 8 0 0 1 0 -11Z" aria-hidden="true"/>`;
  return `<g class="aviation-meteogram-weather-icon aviation-meteogram-weather-clear aviation-meteogram-clear-icon aviation-meteogram-clear-icon-${phase}" data-weather-category="clear" data-weather-symbol="${symbol}" data-solar-phase="${phase}" transform="translate(0 83)" role="img" aria-label="${label}">
    <title>${label}</title>
    ${vector}
  </g>`;
}

function weatherIconMarkup(observation, presentation, weatherCategory, station, availableWidth) {
  const clearIcon = clearWeatherIconMarkup(observation, weatherCategory, station);
  if (clearIcon) return clearIcon;
  const attributes = `class="aviation-meteogram-weather-icon aviation-meteogram-weather-${weatherCategory}" data-weather-category="${weatherCategory}"`;
  if (!presentation.symbols?.length) return `<text ${attributes} x="0" y="88">${escapeMarkup(presentation.icon)}</text>`;
  const symbols = presentation.symbols;
  // Keep the row between the TAF source tag and the raw code, including in the printed SVG.
  const rows = symbols.length > 1 && availableWidth / symbols.length < 16 ? 2 : 1;
  const columns = Math.ceil(symbols.length / rows);
  const pitch = Math.min(availableWidth / columns, rows === 1 ? 28 : 17);
  const size = Math.floor(Math.min(pitch * 0.82, rows === 1 ? 23 : 13));
  return symbols.map((symbol, i) => {
    const row = Math.floor(i / columns);
    const count = Math.min(columns, symbols.length - row * columns);
    const x = (i % columns - (count - 1) / 2) * pitch;
    const y = rows === 1 ? 83 : 75 + row * 15;
    if (symbol === "SQ" && typeof globalThis.boardWindIcon === "function") {
      const wind = globalThis.boardWindIcon().replace("<svg ", `<svg width="${size}" height="${size}" style="width:${size}px;height:${size}px" `);
      return `<g ${attributes} transform="translate(${x - size / 2} ${y - size / 2})">${wind}</g>`;
    }
    return `<text ${attributes} x="${x}" y="${y + size * 0.32}" style="font-size:${size}px">${escapeMarkup(symbol)}</text>`;
  }).join("");
}

function solarEventAccessibleLabel(event, station) {
  const local = formatMeteogramTime(event.timestamp, { mode: "LOCAL", station });
  const zulu = formatMeteogramTime(event.timestamp, { mode: "Z", station });
  return `${event.type.toUpperCase()} · ${local.date} ${local.time} ${local.zone} · ${zulu.date} ${compactTimeText(zulu, "Z")}`;
}

export function meteogramWeatherVisualCategory(observation = {}, presentation = weatherColumnPresentation(observation)) {
  if (presentation?.category) return presentation.category;
  if (observation.clouds?.cavok || observation.clouds?.clear) return "clear";
  if (Array.isArray(observation.clouds?.layers) && observation.clouds.layers.length) return "cloud";
  return "other";
}

function cloudColumnLabel(observation) {
  if (observation.clouds.cavok) return "CAVOK";
  if (observation.clouds.clear) return observation.clouds.display || "CLR";
  const covers = observation.clouds.layers.map((layer) => layer.cover);
  return covers.length ? covers.join("/") : "—";
}

function conditionalTypeLabel(entry) {
  return String(entry?.type || "CONDITIONAL")
    .replace("PROB30 TEMPORARY", "P30/TEMPO")
    .replace("PROB40 TEMPORARY", "P40/TEMPO")
    .replace("TEMPORARY", "TEMPO")
    .replace("PROB30", "P30")
    .replace("PROB40", "P40")
    .replace("BECOMING", "BECMG");
}

function visualConditionalTypeLabel(entry) {
  return conditionalTypeLabel(entry)
    .replace("P30/TEMPO", "P30/T")
    .replace("P40/TEMPO", "P40/T")
    .replace("TEMPO", "TMP");
}

function windDirectionLabel(value) {
  if (Number(value?.windSpeedKt) === 0 && value?.windSpeedKt !== null && value?.windSpeedKt !== undefined) return "CALM";
  if (value?.windVariable) return "VRB";
  if (value?.windDirectionDeg === null || value?.windDirectionDeg === undefined) return "—";
  return `${String(value.windDirectionDeg).padStart(3, "0")}°`;
}

function ceilingLabel(clouds) {
  const value = clouds && typeof clouds === "object" ? clouds : {};
  if (value.ceilingFt !== null && value.ceilingFt !== undefined) return `${Math.round(value.ceilingFt / 100)}00 FT`;
  if ((value.layers || []).some((layer) => ["BKN", "OVC", "VV"].includes(layer.cover) && !cloudLayerHasReportedBase(layer))) return "CIG UNK";
  if (value.cavok) return "NO CIG <5K";
  if (value.clear || (value.layers || []).length) return "NO CIG";
  return "—";
}

function conditionalSummary(observation, settings) {
  return forecastOverlays(observation).map((entry) => {
    const value = entry.conditions || {};
    const parts = [];
    if (value.windSpeedKt !== null && value.windSpeedKt !== undefined) {
      parts.push(`wind ${windDirectionLabel(value)} ${formatWind(value.windSpeedKt, settings.windUnit)} ${settings.windUnit}${value.windGustKt === null || value.windGustKt === undefined ? "" : ` G${formatWind(value.windGustKt, settings.windUnit)}`}`);
    }
    if (value.visibilitySm !== null && value.visibilitySm !== undefined) parts.push(`visibility ${formatMeteogramVisibility(value, settings.visibilityUnit)}`);
    if (value.clouds) parts.push(`clouds ${value.clouds.display}; ceiling ${ceilingLabel(value.clouds)}`);
    if (value.weatherCodes?.length) parts.push(`weather ${value.weatherCodes.join(" ")}`);
    return `${conditionalTypeLabel(entry)}${parts.length ? `: ${parts.join(", ")}` : ""}`;
  }).join(" · ");
}

function finiteAmount(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function amountDisplay(value, { compact = false } = {}) {
  const amount = finiteAmount(value);
  if (amount === null) return "—";
  if (amount > 0 && Number(amount.toFixed(2)) === 0) return "<0.01";
  const text = amount.toFixed(2);
  return compact && amount > 0 && amount < 1 ? text.replace(/^0/, "") : text;
}

function normalizedInterval(interval) {
  const startZ = interval?.validStartZ || null;
  const endZ = interval?.validEndZ || null;
  const start = Date.parse(startZ);
  const end = Date.parse(endZ);
  return {
    ...interval,
    validStartZ: Number.isFinite(start) ? new Date(start).toISOString() : null,
    validEndZ: Number.isFinite(end) ? new Date(end).toISOString() : null,
    valid: Number.isFinite(start) && Number.isFinite(end) && end > start,
  };
}

function normalizedForecastIntervals(model, key) {
  const values = Array.isArray(model?.[key]) ? model[key] : [];
  return values.flatMap((entry) => {
    const interval = normalizedInterval(entry);
    const amountIn = finiteAmount(entry?.amountIn);
    return interval.valid && amountIn !== null ? [{
      ...interval,
      amountIn,
      kind: "FORECAST",
      source: entry?.source || model?.supplemental?.source || "NWS grid forecast",
      sourceUrl: entry?.sourceUrl || model?.supplemental?.sourceUrl || "",
    }] : [];
  });
}

function observedAmountIntervals(model, type) {
  const selectedKey = type === "PRECIP" ? "observedPrecipitationIntervals" : "observedSnowDepthIncreaseIntervals";
  if (Array.isArray(model?.[selectedKey])) {
    return model[selectedKey].flatMap((entry) => {
      const interval = normalizedInterval(entry);
      const trace = type === "PRECIP" && entry?.trace === true;
      const amountIn = finiteAmount(entry?.amountIn);
      if (!trace && amountIn === null) return [];
      return [{
        ...interval,
        amountIn,
        trace,
        kind: "OBSERVED",
        source: entry?.source || "METAR/SPECI",
        sourceToken: entry?.sourceToken || (type === "PRECIP" ? "Prrrr" : "SNINCR"),
        observationZ: entry?.observationZ || interval.validEndZ,
      }];
    });
  }
  return (model?.observations || []).flatMap((observation) => {
    const precip = observation?.precipitation || {};
    const intervalValue = type === "PRECIP" ? precip.liquidInterval : precip.snowDepthIncreaseInterval;
    const interval = normalizedInterval(intervalValue);
    const trace = type === "PRECIP" && precip.liquidTrace === true;
    const amountIn = finiteAmount(type === "PRECIP" ? precip.liquidEquivalentIn : precip.snowDepthIncreaseIn);
    if (!trace && amountIn === null) return [];
    return [{
      ...interval,
      validEndZ: interval.validEndZ || observation.observedZ,
      amountIn,
      trace,
      kind: "OBSERVED",
      source: observation.source || "METAR/SPECI",
      sourceToken: intervalValue?.sourceToken || (type === "PRECIP" ? "Prrrr" : "SNINCR"),
      station: observation.station,
    }];
  });
}

function exactObservedInterval(observation, type) {
  const precip = observation?.precipitation || {};
  const intervalValue = type === "PRECIP" ? precip.liquidInterval : precip.snowDepthIncreaseInterval;
  const interval = normalizedInterval(intervalValue);
  const trace = type === "PRECIP" && precip.liquidTrace === true;
  const amountIn = finiteAmount(type === "PRECIP" ? precip.liquidEquivalentIn : precip.snowDepthIncreaseIn);
  if (!trace && amountIn === null) return null;
  return {
    ...interval,
    validEndZ: interval.validEndZ || observation.observedZ,
    amountIn,
    trace,
    kind: "OBSERVED",
    source: observation.source || "METAR/SPECI",
    sourceToken: intervalValue?.sourceToken || (type === "PRECIP" ? "Prrrr" : "SNINCR"),
  };
}

function quantitativeIntervals(model, type) {
  const observed = observedAmountIntervals(model, type);
  const forecast = normalizedForecastIntervals(
    model,
    type === "PRECIP" ? "forecastPrecipitationIntervals" : "forecastSnowfallIntervals",
  );
  return [...observed, ...forecast].sort((left, right) => (
    Date.parse(left.validStartZ || left.validEndZ) - Date.parse(right.validStartZ || right.validEndZ)
  ));
}

function intervalExtraTimes(model) {
  return [
    ...quantitativeIntervals(model, "PRECIP"),
    ...quantitativeIntervals(model, "SNOW"),
  ].flatMap((interval) => [
    interval.printRenderStartZ || interval.validStartZ,
    interval.printRenderEndZ || interval.validEndZ,
  ]).filter(Boolean);
}

function intervalAccessibleValue(interval, station) {
  const amount = interval.trace ? "T" : `${amountDisplay(interval.amountIn)} IN`;
  const validity = interval.validStartZ && interval.validEndZ
    ? compactIntervalLabel(interval.validStartZ, interval.validEndZ, station)
    : interval.validEndZ
      ? `ENDING ${compactTimeText(formatMeteogramTime(interval.validEndZ, { mode: "Z", station }), "Z")} · START UNAVAILABLE`
      : "INTERVAL UNAVAILABLE";
  return `${amount} · ${validity}`;
}

function visibilityLabel(observation, settings = {}) {
  return formatMeteogramVisibility(observation, settings.visibilityUnit, { includeUnit: false });
}

function pressureReferenceKey(observation) {
  return String(
    observation?.pressureReference
    || observation?.fieldProvenance?.pressure?.pressureReference
    || "UNKNOWN",
  ).toUpperCase();
}

function pressureReferenceChanged(previous, current) {
  return pressureReferenceKey(previous) !== pressureReferenceKey(current);
}

function pressureReferenceLabel(observation) {
  const reference = String(observation?.pressureReference || "").toUpperCase();
  if (reference === "MSLP") return "NOAA GFS / HRRR MEAN SEA-LEVEL PRESSURE (MSLP) · NOT AN ALTIMETER SETTING";
  if (reference === "QNH") return "QNH";
  if (reference === "ALTIMETER" || !isForecast(observation)) return "METAR ALTIMETER SETTING";
  return "PRESSURE REFERENCE NOT IDENTIFIED";
}

function pressureAccessibleText(observation) {
  if (observation?.pressureInHg === null || observation?.pressureInHg === undefined) return "—";
  return `${fixed(observation.pressureInHg, 2)} inHg · ${pressureReferenceLabel(observation)}`;
}

function pressureProvenanceText(observation, station = "KMEM") {
  const provenance = observation?.fieldProvenance?.pressure;
  if (!provenance) return "";
  const parts = [
    `Pressure source ${provenance.source || "NOAA GFS / HRRR via Open-Meteo"}`,
    provenance.model ? `model ${provenance.model}` : "",
    provenance.validStartZ && provenance.validEndZ
      ? `valid ${compactIntervalLabel(provenance.validStartZ, provenance.validEndZ, station)}`
      : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

function columnTitle(observation, settings) {
  const time = formatMeteogramTime(timelineTime(observation), { mode: settings.timeMode, station: observation.station });
  const direction = windDirectionLabel(observation);
  const displayTime = settings.timeMode === "Z"
    ? `${time.date} ${compactTimeText(time, "Z")}`
    : `${time.date} ${time.time} ${time.zone}`;
  const base = [
    `${isForecast(observation) ? "FORECAST" : observation.reportType} ${displayTime}`,
    `Temperature ${formatTemperature(observation.temperatureC, settings.temperatureUnit)} / Dew point ${formatTemperature(observation.dewPointC, settings.temperatureUnit)}`,
    `Wind ${direction} ${formatWind(observation.windSpeedKt, settings.windUnit)} ${settings.windUnit} · Gust ${observation.windGustKt === null || observation.windGustKt === undefined ? "—" : `${formatWind(observation.windGustKt, settings.windUnit)} ${settings.windUnit}`}`,
    `Pressure ${pressureAccessibleText(observation)}`,
    `Visibility ${formatMeteogramVisibility(observation, settings.visibilityUnit)} (reported ${observation.visibilityDisplay || "—"})`,
    `Clouds ${observation.clouds.display}`,
    observation.weatherCodes.length ? `Weather ${observation.weatherCodes.join(" ")}` : "Weather code not reported",
  ];
  if (observation.trendRaw) base.push(`METAR TREND FORECAST (not observed): ${observation.trendRaw}`);
  if (isForecast(observation)) {
    const hasTaf = forecastBucketHasTaf(observation);
    const hasNws = forecastBucketHasNws(observation);
    base.push(`${forecastBucketSourceLabel(observation)} forecast`);
    if (hasTaf) base.push(`TAF group ${observation.tafSourceToken || "INITIAL"}`);
    if (hasTaf && observation.becoming?.length) base.push(`Transition ${observation.becoming.map((entry) => entry.sourceToken).join(", ")}`);
    if (hasTaf && forecastOverlays(observation).length) base.push(`Forecast overlays ${conditionalSummary(observation, settings)}`);
    if (observation.fieldProvenance?.temperature) base.push(`Temperature source ${observation.fieldProvenance.temperature.source}`);
    if (observation.fieldProvenance?.dewPoint) base.push(`Dew point source ${observation.fieldProvenance.dewPoint.source}`);
    if (observation.fieldProvenance?.pressure) base.push(pressureProvenanceText(observation, observation.station));
    if (
      forecastBucketExpectsGfsPressure(observation)
      && !observation.fieldProvenance?.pressure
      && (observation.pressureInHg === null || observation.pressureInHg === undefined)
    ) {
      base.push("NOAA model MSLP is missing at this exact valid time; no pressure was inferred");
    }
    if (!observation.fieldProvenance?.dewPoint) {
      base.push(hasNws
        ? "Dew point unavailable; NWS grid value is missing for this valid time"
        : hasTaf
          ? "Dew point unavailable; TAF does not provide hourly dew point"
          : "Dew point unavailable; no hourly dew-point source is represented in this forecast bucket");
    }
    if (hasTaf && observation.temperatureExtrema?.length) {
      base.push(`Separate TAF extrema ${observation.temperatureExtrema.map((extreme) => `${extreme.type} ${formatTemperature(extreme.valueC, settings.temperatureUnit)}`).join(", ")}`);
    }
  }
  base.push(`Source ${observation.source || (isForecast(observation) ? forecastBucketSourceLabel(observation) : "METAR/SPECI")}`);
  return base.join(" · ");
}

function windSpeedTooltipText(observation, settings) {
  const timestamp = new Date(timelineTime(observation));
  const months = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
  const formattedTime = formatMeteogramTime(timestamp, {
    mode: settings.timeMode,
    station: observation.station,
  });
  const localMonth = months.indexOf(String(formattedTime.date || "").split(" ")[1]);
  let displayYear = timestamp.getUTCFullYear();
  if (timestamp.getUTCMonth() === 11 && localMonth === 0) displayYear += 1;
  if (timestamp.getUTCMonth() === 0 && localMonth === 11) displayYear -= 1;
  const exactTime = Number.isFinite(timestamp.getTime())
    ? `${formattedTime.date} ${displayYear} · ${settings.timeMode === "Z" ? compactTimeText(formattedTime, "Z") : `${formattedTime.time} ${formattedTime.zone}`}`
    : "TIME UNAVAILABLE";
  const speedKt = validWindSpeedKt(observation.windSpeedKt);
  const gustKt = validWindSpeedKt(observation.windGustKt);
  const direction = speedKt === 0 ? "CALM" : windDirectionLabel(observation);
  const wind = speedKt === null ? "—" : `${direction} ${formatWind(speedKt, settings.windUnit)} ${settings.windUnit}`;
  const gust = gustKt === null ? "—" : `${formatWind(gustKt, settings.windUnit)} ${settings.windUnit}`;
  const source = isForecast(observation) ? "TAF" : observation.reportType || "METAR/SPECI";
  return `${exactTime}\nWIND: ${wind}\nGUST: ${gust}\nSOURCE: ${source}`;
}

function multilineAttribute(value) {
  return escapeMarkup(value).replace(/\n/g, "&#10;");
}

export function buildMeteogramAccessibleTableMarkup(model, settings = {}) {
  const timeline = model?.observationReports || (Array.isArray(model?.timeline) && model.timeline.length
    ? model.timeline
    : Array.isArray(model?.observations) ? model.observations : []);
  if (!timeline.length) return "";
  const normalizedSettings = normalizedMeteogramSettings(settings, model);
  const precipitationIntervals = quantitativeIntervals(model, "PRECIP");
  const snowfallIntervals = quantitativeIntervals(model, "SNOW");
  const rows = timeline.map((observation) => {
    const time = formatMeteogramTime(timelineTime(observation), {
      mode: normalizedSettings.timeMode,
      station: model.station,
    });
    const windSpeed = formatWind(observation.windSpeedKt, normalizedSettings.windUnit);
    const windDirection = observation.windSpeedKt === 0 ? "CALM" : windDirectionLabel(observation);
    const gustSpeed = observation.windGustKt === null || observation.windGustKt === undefined
      ? "—"
      : `${formatWind(observation.windGustKt, normalizedSettings.windUnit)} ${normalizedSettings.windUnit}`;
    const wind = `Direction ${windDirection} · Sustained ${windSpeed} ${normalizedSettings.windUnit} · Gust ${gustSpeed}`;
    const forecastHasTaf = forecastBucketHasTaf(observation);
    const forecastHasNws = forecastBucketHasNws(observation);
    const type = isForecast(observation)
      ? `${forecastBucketSourceLabel(observation)} forecast${forecastHasTaf ? ` · prevailing ${observation.tafSourceToken || "INITIAL"}` : ""}`
      : observation.reportType;
    const overlays = conditionalSummary(observation, normalizedSettings);
    const temperature = formatTemperature(observation.temperatureC, normalizedSettings.temperatureUnit);
    const extremaSemantics = (observation.temperatureExtrema || []).map((extreme) => (
      `${String(extreme.type || "").startsWith("Maximum") ? "TX" : "TN"} ${formatTemperature(extreme.valueC, normalizedSettings.temperatureUnit)} · ${extreme.type || "TAF temperature extreme"}`
    )).join("; ");
    const temperatureSemantics = extremaSemantics ? `${temperature} · Separate TAF extrema: ${extremaSemantics}` : temperature;
    const temperatureProvenance = observation.fieldProvenance?.temperature;
    const dewPointProvenance = observation.fieldProvenance?.dewPoint;
    const pressureProvenance = observation.fieldProvenance?.pressure;
    const observedPrecip = !isForecast(observation) ? exactObservedInterval(observation, "PRECIP") : null;
    const observedSnowIncrease = !isForecast(observation) ? exactObservedInterval(observation, "SNOW") : null;
    const provenance = [
      `Source ${observation.source || (isForecast(observation) ? forecastBucketSourceLabel(observation) : "METAR/SPECI")}`,
      temperatureProvenance ? `Temperature ${temperatureProvenance.product === "NWS_GRID" ? "NWS grid" : "TAF"}; valid ${compactIntervalLabel(temperatureProvenance.validStartZ, temperatureProvenance.validEndZ, model.station)}` : "",
      dewPointProvenance ? `Dew point NWS grid; valid ${compactIntervalLabel(dewPointProvenance.validStartZ, dewPointProvenance.validEndZ, model.station)}` : "",
      pressureProvenance ? pressureProvenanceText(observation, model.station) : "",
      isForecast(observation)
        && forecastBucketExpectsGfsPressure(observation)
        && !pressureProvenance
        && (observation.pressureInHg === null || observation.pressureInHg === undefined)
        ? "NOAA model MSLP is missing at this exact valid time; no pressure was inferred"
        : "",
      overlays ? `Non-prevailing/transition ${overlays}` : "",
      observation.trendRaw ? `METAR TREND FORECAST (not observed): ${observation.trendRaw}` : "",
      isForecast(observation) && forecastHasTaf ? "Aviation fields from current TAF" : "",
      isForecast(observation) && forecastHasNws ? "Supplemental fields identify NWS grid provenance" : "",
      isForecast(observation) && !forecastHasTaf && forecastHasNws ? "No current TAF aviation fields are represented in this bucket" : "",
      !isForecast(observation) ? "Exact retained observation" : "",
      model.historyWindow ? observation.raw : "",
    ].filter(Boolean).join(" · ");
    const displayedTime = normalizedSettings.timeMode === "Z"
      ? `${time.date} ${compactTimeText(time, "Z")}`
      : `${time.date} ${time.time} ${time.zone}`;
    return `<tr>
      <th scope="row">${escapeMarkup(displayedTime)}</th>
      <td>${escapeMarkup(type)}</td>
      <td>${escapeMarkup(weatherColumnDescription(observation))}</td>
      <td>${escapeMarkup(temperatureSemantics)}</td>
      <td>${escapeMarkup(formatTemperature(observation.dewPointC, normalizedSettings.temperatureUnit))}</td>
      <td>${escapeMarkup(wind)}</td>
      <td>${escapeMarkup(pressureAccessibleText(observation))}</td>
      <td>${escapeMarkup(`${observation.clouds?.display || "—"} · ${ceilingLabel(observation.clouds)} · ${cloudAccessibleText(observation.clouds)}`)}</td>
      <td>${escapeMarkup(formatMeteogramVisibility(observation, normalizedSettings.visibilityUnit))}</td>
      <td>${escapeMarkup(observedPrecip ? intervalAccessibleValue(observedPrecip, model.station) : "—")}</td>
      <td>${escapeMarkup(observedSnowIncrease ? `${intervalAccessibleValue(observedSnowIncrease, model.station)} · SNOW DEPTH INCREASE DURING PAST HOUR` : "—")}</td>
      <td>${escapeMarkup(finiteAmount(observation.precipitation?.snowDepthIn) === null ? "—" : `${amountDisplay(observation.precipitation.snowDepthIn)} IN DEPTH ON GROUND`)}</td>
      <td>${escapeMarkup(provenance)}</td>
    </tr>`;
  }).join("");
  const intervalRows = [
    ...precipitationIntervals.filter((interval) => interval.kind === "FORECAST").map((interval) => ({ ...interval, type: "PRECIP" })),
    ...snowfallIntervals.filter((interval) => interval.kind === "FORECAST").map((interval) => ({ ...interval, type: "SNOW" })),
  ].sort((left, right) => Date.parse(left.validStartZ) - Date.parse(right.validStartZ)).map((interval) => {
    const amount = `${amountDisplay(interval.amountIn)} IN`;
    const validity = compactIntervalLabel(interval.validStartZ, interval.validEndZ, model.station);
    const precipValue = interval.type === "PRECIP" ? amount : "—";
    const snowValue = interval.type === "SNOW" ? amount : "—";
    const meaning = interval.type === "PRECIP"
      ? "NWS GRID QPF · TOTAL LIQUID EQUIVALENT; NOT POP"
      : "NWS GRID FORECAST SNOWFALL AMOUNT";
    return `<tr class="aviation-meteogram-data-interval-row">
      <th scope="row">${escapeMarkup(validity)}</th><td>${escapeMarkup(`${interval.type} forecast interval`)}</td>
      <td>${escapeMarkup(meaning)}</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td>
      <td>${escapeMarkup(precipValue)}</td><td>${escapeMarkup(snowValue)}</td><td>—</td>
      <td>${escapeMarkup(`Source ${interval.source}; exact unsplit valid interval ${validity}`)}</td>
    </tr>`;
  }).join("");
  return `<table class="aviation-meteogram-data-table">
    <caption>${escapeMarkup(`${model.station} meteogram text data; ${normalizedSettings.timeMode === "Z" ? "UTC/Z" : "station local"} time, degrees ${normalizedSettings.temperatureUnit}, wind in ${normalizedSettings.windUnit}; visibility in ${normalizedSettings.visibilityUnit === "M" ? "meters" : "SM"}. Converted visibility rounded; reported limits retained`)}</caption>
    <thead><tr>
      <th scope="col">Time</th><th scope="col">Type</th><th scope="col">Weather</th>
      <th scope="col">Temperature °${normalizedSettings.temperatureUnit}</th><th scope="col">Dew point °${normalizedSettings.temperatureUnit}</th>
      <th scope="col">Wind ${normalizedSettings.windUnit}</th><th scope="col">Pressure</th>
      <th scope="col">Clouds / ceiling</th><th scope="col">Visibility ${normalizedSettings.visibilityUnit === "M" ? "meters" : "SM"}</th><th scope="col">PRECIP (IN)</th>
      <th scope="col" title="Forecast snowfall; observed SNINCR is one-hour snow-depth increase">SNOW (IN)</th><th scope="col">Snow depth (IN)</th><th scope="col">Source / valid-interval semantics</th>
    </tr></thead><tbody>${rows}${intervalRows}</tbody>
  </table>`;
}

export function meteogramTemperatureGeometry(model, settings = {}, dimensions = null, { range: requestedRange = null } = {}) {
  const timeline = Array.isArray(model?.timeline) && model.timeline.length
    ? model.timeline
    : Array.isArray(model?.observations) ? model.observations : [];
  const normalizedSettings = normalizedMeteogramSettings(settings, model);
  const chartDimensions = dimensions || meteogramDimensions(timeline, 1100, {
    extraTimes: intervalExtraTimes(model),
  });
  const values = timeline.flatMap((observation) => [
    convertTemperature(observation.temperatureC, normalizedSettings.temperatureUnit),
    convertTemperature(observation.dewPointC, normalizedSettings.temperatureUnit),
    ...(observation.temperatureExtrema || []).map((extreme) => (
      convertTemperature(extreme.valueC, normalizedSettings.temperatureUnit)
    )),
  ]).filter(Number.isFinite);
  const calculatedRange = usableRange(values, {
    minimumSpan: normalizedSettings.temperatureUnit === "F" ? 8 : 5,
    padding: 0.12,
  });
  const range = requestedRange
    && Number.isFinite(Number(requestedRange.minimum))
    && Number.isFinite(Number(requestedRange.maximum))
    && Number(requestedRange.maximum) > Number(requestedRange.minimum)
    ? { minimum: Number(requestedRange.minimum), maximum: Number(requestedRange.maximum) }
    : calculatedRange;
  const top = METEOGRAM_ROWS.tempLine.top + 11;
  const bottom = METEOGRAM_ROWS.dewLine.bottom - 11;
  const pointsFor = (field) => timeline.map((observation, index) => {
    const value = convertTemperature(observation[field], normalizedSettings.temperatureUnit);
    const y = scaledY(value, range, top, bottom);
    return y === null ? null : { x: chartDimensions.xPositions[index], y, value };
  });
  return {
    unit: normalizedSettings.temperatureUnit,
    range,
    top,
    bottom,
    temperaturePoints: pointsFor("temperatureC"),
    dewPointPoints: pointsFor("dewPointC"),
  };
}

function validWindSpeedKt(value) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
}

function niceWindStep(value) {
  const safeValue = Math.max(1, Number(value) || 1);
  const exponent = 10 ** Math.floor(Math.log10(safeValue));
  const fraction = safeValue / exponent;
  const niceFraction = fraction <= 1.5 ? 1 : fraction <= 3 ? 2 : fraction <= 7 ? 5 : 10;
  return niceFraction * exponent;
}

function windSpeedBucketIsPlottable(observation) {
  return !isForecast(observation) || forecastBucketHasTaf(observation);
}

export function meteogramWindSpeedGeometry(model, settings = {}, dimensions = null, { maximumKt: requestedMaximumKt = null } = {}) {
  const timeline = Array.isArray(model?.timeline) && model.timeline.length
    ? model.timeline
    : Array.isArray(model?.observations) ? model.observations : [];
  const normalizedSettings = normalizedMeteogramSettings(settings, model);
  const chartDimensions = dimensions || meteogramDimensions(timeline, 1100, {
    extraTimes: intervalExtraTimes(model),
  });
  const rawValuesKt = timeline.flatMap((observation) => {
    if (!windSpeedBucketIsPlottable(observation)) return [];
    return [validWindSpeedKt(observation.windSpeedKt), validWindSpeedKt(observation.windGustKt)]
      .filter((value) => value !== null);
  });
  const maximumValueKt = rawValuesKt.length ? Math.max(...rawValuesKt) : 0;
  const requiredUpperKt = Math.max(10, maximumValueKt * 1.12);
  const stepKt = niceWindStep(requiredUpperKt / 3);
  const calculatedMaximumKt = Math.max(10, Math.ceil(requiredUpperKt / stepKt) * stepKt);
  const maximumKt = Number.isFinite(Number(requestedMaximumKt)) && Number(requestedMaximumKt) >= calculatedMaximumKt
    ? Number(requestedMaximumKt)
    : calculatedMaximumKt;
  const range = { minimum: 0, maximum: maximumKt };
  const top = METEOGRAM_ROWS.windSpeed.top + 9;
  const bottom = METEOGRAM_ROWS.windSpeed.bottom - 8;
  const pointsFor = (field) => timeline.map((observation, index) => {
    if (!windSpeedBucketIsPlottable(observation)) return null;
    const valueKt = validWindSpeedKt(observation[field]);
    if (valueKt === null) return null;
    return {
      x: chartDimensions.xPositions[index],
      y: scaledY(valueKt, range, top, bottom),
      valueKt,
      value: convertWindSpeed(valueKt, normalizedSettings.windUnit),
    };
  });
  const displayMaximum = convertWindSpeed(maximumKt, normalizedSettings.windUnit);
  const displayStep = niceWindStep(displayMaximum / 3);
  const ticks = [];
  for (let displayValue = 0; displayValue <= displayMaximum + 1e-7; displayValue += displayStep) {
    const valueKt = normalizedSettings.windUnit === "MPH"
      ? displayValue / convertWindSpeed(1, "MPH")
      : displayValue;
    ticks.push({
      value: displayValue,
      valueKt,
      y: scaledY(valueKt, range, top, bottom),
      label: `${Math.round(displayValue)} ${normalizedSettings.windUnit}`,
    });
  }
  return {
    unit: normalizedSettings.windUnit,
    range,
    displayRange: { minimum: 0, maximum: displayMaximum },
    top,
    bottom,
    ticks,
    sustainedPoints: pointsFor("windSpeedKt"),
    gustPoints: pointsFor("windGustKt"),
  };
}

function cloudLayersForObservation(observation) {
  const prevailing = (observation?.clouds?.layers || []).map((layer) => ({
    ...layer,
    conditional: false,
    conditionalLabel: "",
    ceilingFt: observation?.clouds?.ceilingFt ?? null,
  }));
  const conditional = forecastOverlays(observation).flatMap((entry) => {
    const clouds = entry.conditions?.clouds;
    return (clouds?.layers || []).map((layer) => ({
      ...layer,
      conditional: true,
      conditionalLabel: visualConditionalTypeLabel(entry),
      ceilingFt: clouds?.ceilingFt ?? null,
    }));
  });
  return [...prevailing, ...conditional];
}

export function meteogramCloudScaleDefinition(timeline, { maximumFt: requestedMaximumFt = null } = {}) {
  const reportedHeights = timeline.flatMap(cloudLayersForObservation)
    .filter((layer) => layer.heightFt !== null && layer.heightFt !== undefined && layer.heightFt !== "")
    .map((layer) => Number(layer.heightFt))
    .filter((height) => Number.isFinite(height) && height >= 0);
  const highest = Math.max(10000, ...reportedHeights);
  const calculatedMaximumFt = Math.max(10000, Math.ceil(highest / 5000) * 5000);
  const maximumFt = Number.isFinite(Number(requestedMaximumFt)) && Number(requestedMaximumFt) >= calculatedMaximumFt
    ? Number(requestedMaximumFt)
    : calculatedMaximumFt;
  const ticks = [500, 1000, 2000, 3000, 5000, 10000];
  for (let value = 15000; value <= maximumFt; value += 5000) ticks.push(value);
  return { maximumFt, ticks: ticks.filter((value) => value <= maximumFt) };
}

function validScaleRange(value) {
  return value
    && Number.isFinite(Number(value.minimum))
    && Number.isFinite(Number(value.maximum))
    && Number(value.maximum) > Number(value.minimum)
    ? { minimum: Number(value.minimum), maximum: Number(value.maximum) }
    : null;
}

function pressureScaleMinimumSpan(timeline) {
  return (timeline || []).some(forecastBucketUsesGfsPressure) ? 0.30 : 0.08;
}

export function meteogramSelectedRangeScales(model = {}, settings = {}) {
  const timeline = Array.isArray(model?.timeline) && model.timeline.length
    ? model.timeline
    : Array.isArray(model?.observations) ? model.observations : [];
  const normalizedSettings = normalizedMeteogramSettings(settings, model);
  const pressureRange = usableRange(timeline.map((observation) => observation.pressureInHg), {
    minimumSpan: pressureScaleMinimumSpan(timeline),
    padding: 0.18,
  });
  const visibilityRange = usableRange(timeline.map((observation) => observation.visibilitySm), {
    minimumSpan: 3,
    padding: 0.05,
  });
  visibilityRange.minimum = Math.min(0, visibilityRange.minimum);
  const intervalMaximum = (type) => Math.max(
    0.01,
    ...quantitativeIntervals(model, type).map((interval) => finiteAmount(interval.amountIn) || 0),
  );
  return {
    temperatureRange: meteogramTemperatureGeometry(model, normalizedSettings).range,
    windMaximumKt: meteogramWindSpeedGeometry(model, normalizedSettings).range.maximum,
    cloudMaximumFt: meteogramCloudScaleDefinition(timeline).maximumFt,
    pressureRange,
    visibilityRange,
    precipMaximumIn: intervalMaximum("PRECIP"),
    snowMaximumIn: intervalMaximum("SNOW"),
  };
}

export function meteogramCloudBaseY(heightFt, maximumFt = 10000) {
  if (heightFt === null || heightFt === undefined || heightFt === "") return null;
  const height = Number(heightFt);
  const maximum = Math.max(1, Number(maximumFt) || 10000);
  if (!Number.isFinite(height) || height < 0) return null;
  const top = METEOGRAM_ROWS.clouds.top + 22;
  const bottom = METEOGRAM_ROWS.clouds.bottom - 25;
  return bottom - clamp(height / maximum, 0, 1) * (bottom - top);
}

export function meteogramCeilingProfileGeometry(timeline, xPositions, maximumFt = 10000) {
  const observations = Array.isArray(timeline) ? timeline : [];
  const positions = Array.isArray(xPositions) ? xPositions : [];
  const points = observations.map((observation, index) => {
    const ceilingFt = lowestReportedCeilingFt(observation);
    const x = Number(positions[index]);
    const y = ceilingFt === null ? null : meteogramCloudBaseY(ceilingFt, maximumFt);
    return Number.isFinite(x) && y !== null
      ? { index, x, y, ceilingFt, timeZ: timelineTime(observation), forecast: isForecast(observation) }
      : null;
  });
  const segments = [];
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const current = points[index];
    if (!previous || !current || previous.forecast !== current.forecast) continue;
    const elapsed = Date.parse(current.timeZ) - Date.parse(previous.timeZ);
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > MAX_CONNECTOR_GAP_MS) continue;
    segments.push({
      startIndex: previous.index,
      endIndex: current.index,
      startTimeZ: previous.timeZ,
      endTimeZ: current.timeZ,
      fromFt: previous.ceilingFt,
      toFt: current.ceilingFt,
      forecast: current.forecast,
      path: `M${previous.x.toFixed(1)} ${previous.y.toFixed(1)}H${current.x.toFixed(1)}V${current.y.toFixed(1)}`,
    });
  }
  return { points, segments };
}

export function meteogramCloudTickLayout(ticks, maximumFt = 10000, { minimumGapPx = 13 } = {}) {
  const gap = Math.max(10, Number(minimumGapPx) || 13);
  const selected = [];
  const values = Array.isArray(ticks) ? ticks : [];
  const priority = (value) => ({ 1000: 100, 3000: 90, 5000: 80, 10000: 70, 500: 60, 2000: 50 }[value] || 40 - Number(value) / 100000);
  const decisions = new Map();
  [...values].sort((left, right) => priority(right) - priority(left) || Number(left) - Number(right)).forEach((value) => {
    const y = meteogramCloudBaseY(value, maximumFt);
    const visible = y !== null && !selected.some((otherY) => Math.abs(otherY - y) < gap);
    if (visible) selected.push(y);
    decisions.set(value, { value, y, visible });
  });
  return values.map((value) => decisions.get(value));
}

function cloudLayerIsCeiling(layer) {
  const heightFt = layer?.heightFt;
  const ceilingFt = layer?.ceilingFt;
  return ["BKN", "OVC", "VV"].includes(String(layer?.cover || "").toUpperCase())
    && heightFt !== null && heightFt !== undefined && heightFt !== ""
    && ceilingFt !== null && ceilingFt !== undefined && ceilingFt !== ""
    && Number.isFinite(Number(heightFt))
    && Number(ceilingFt) === Number(heightFt);
}

function cloudLayerHasReportedBase(layer = {}) {
  return layer?.heightFt !== null
    && layer?.heightFt !== undefined
    && layer?.heightFt !== ""
    && Number.isFinite(Number(layer.heightFt));
}

function cloudLayerIsConvective(layer = {}) {
  return ["CB", "TCU"].includes(String(layer?.convective || "").toUpperCase());
}

function cloudLayerRawToken(layer = {}) {
  const hasReportedBase = cloudLayerHasReportedBase(layer);
  const heightFt = Number(layer?.heightFt);
  return layer?.raw || (hasReportedBase && Number.isFinite(heightFt)
    ? `${layer?.cover || "UNK"}${String(Math.round(heightFt / 100)).padStart(3, "0")}${layer?.convective || ""}`
    : `${layer?.cover || "UNK"}///${layer?.convective || ""}`);
}

function cloudLayerToken(layer = {}) {
  const raw = cloudLayerRawToken(layer);
  return `${layer?.conditionalLabel ? `${layer.conditionalLabel} ` : ""}${raw}`;
}

function cloudLayerTagWidth(layer = {}, token = cloudLayerToken(layer)) {
  return clamp(
    String(token || "").length * 6.2 + 14,
    CLOUD_LABEL_TAG_MIN_WIDTH,
    CLOUD_LABEL_TAG_MAX_WIDTH,
  );
}

export function meteogramCloudLayerPriority(layer = {}, index = 0) {
  const cover = String(layer?.cover || "").toUpperCase();
  const convective = String(layer?.convective || "").toUpperCase();
  const height = Number(layer?.heightFt);
  const altitudeTieBreak = Number.isFinite(height) ? Math.max(0, 100000 - height) / 100000 : 0;
  const ceilingCover = ["BKN", "OVC", "VV"].includes(cover);
  const priorityBand = cloudLayerIsCeiling(layer)
    ? 1000000 + (convective === "CB" ? 200 : convective === "TCU" ? 100 : 0)
    : ceilingCover && !cloudLayerHasReportedBase(layer)
      ? 900000 + (convective === "CB" ? 200 : convective === "TCU" ? 100 : 0)
      : convective === "CB"
        ? 800000
        : convective === "TCU"
          ? 760000
          : ceilingCover
            ? 600000
            : cover === "SCT"
              ? 400000
              : cover === "FEW"
                ? 200000
                : 100000;
  const prevailing = layer?.conditional ? 0 : 500;
  return priorityBand + prevailing + altitudeTieBreak - Number(index || 0) / 10000;
}

function cloudDensityMode(cellWidth, layerCount) {
  const width = Math.max(0, Number(cellWidth) || 0);
  if (width >= CLOUD_DENSITY_FULL_WIDTH) return "WIDE";
  if (width >= CLOUD_DENSITY_COMPACT_WIDTH || Number(layerCount) <= 1) return "COMPACT";
  return "DENSE";
}

function cloudCompactDisplayToken(layer, mode, safeWidth) {
  const full = cloudLayerToken(layer);
  const raw = cloudLayerRawToken(layer);
  if (!cloudLayerHasReportedBase(layer)) {
    if (mode === "WIDE" && cloudLayerTagWidth(layer, full) <= safeWidth) return full;
    const convective = String(layer?.convective || "").toUpperCase();
    if (convective) return `${convective}?`;
    if (["BKN", "OVC", "VV"].includes(String(layer?.cover || "").toUpperCase())) return "CIG?";
    return `${String(layer?.cover || "CLD").toUpperCase()}?`;
  }
  if (mode === "WIDE" && cloudLayerTagWidth(layer, full) <= safeWidth) return full;
  if (safeWidth >= 42) return raw;
  if (String(layer?.convective || "").toUpperCase()) return String(layer.convective).toUpperCase();
  if (cloudLayerIsCeiling(layer)) return String(layer?.cover || "CLD").toUpperCase();
  return String(layer?.cover || "CLD").toUpperCase();
}

function cloudLabelBoxesOverlap(left, right, gap = CLOUD_LABEL_COLLISION_GAP) {
  return !(left.right + gap <= right.left
    || right.right + gap <= left.left
    || left.bottom + gap <= right.top
    || right.bottom + gap <= left.top);
}

function normalizedCloudCollisionBoxes(boxes = []) {
  return (Array.isArray(boxes) ? boxes : []).filter((box) => (
    Number.isFinite(Number(box?.left))
    && Number.isFinite(Number(box?.right))
    && Number.isFinite(Number(box?.top))
    && Number.isFinite(Number(box?.bottom))
  )).map((box) => ({
    left: Number(box.left),
    right: Number(box.right),
    top: Number(box.top),
    bottom: Number(box.bottom),
  }));
}

function cloudCellPadding(cellWidth) {
  return Number(cellWidth) < 28 ? CLOUD_NARROW_CELL_PADDING : CLOUD_CELL_PADDING;
}

export function meteogramCloudLabelLayout(layers, maximumFt = 10000, {
  minimumGapPx = CLOUD_LABEL_MIN_GAP_PX,
  columnX = 0,
  plotLeft = -100000,
  plotRight = 100000,
  displayMode = "WIDE",
  displayTokens = [],
  reservedBoxes = [],
} = {}) {
  const values = Array.isArray(layers) ? layers : [];
  const layout = values.map(() => ({ visible: false, y: null, baseY: null, labelX: null, labelY: null, isCeiling: false, displayToken: "" }));
  const cellPadding = cloudCellPadding(Number(plotRight) - Number(plotLeft));
  const safeLeft = Number.isFinite(Number(plotLeft)) ? Number(plotLeft) + cellPadding : -100000;
  const safeRight = Number.isFinite(Number(plotRight)) ? Number(plotRight) - cellPadding : 100000;
  const safeWidth = Math.max(0, safeRight - safeLeft);
  const candidates = values.map((layer, index) => {
    const heightFt = Number(layer?.heightFt);
    const baseY = meteogramCloudBaseY(layer?.heightFt, maximumFt);
    if (!Number.isFinite(heightFt) || baseY === null) return null;
    const displayToken = String(displayTokens[index] || cloudCompactDisplayToken(layer, displayMode, safeWidth));
    const naturalTagWidth = cloudLayerTagWidth(layer, displayToken);
    return {
      index,
      layer,
      heightFt,
      baseY,
      isCeiling: cloudLayerIsCeiling(layer),
      conditional: Boolean(layer?.conditional),
      displayToken,
      naturalTagWidth,
      tagWidth: Math.min(naturalTagWidth, safeWidth),
      priority: meteogramCloudLayerPriority(layer, index),
    };
  }).filter((candidate) => candidate && candidate.tagWidth >= 18);
  const gap = Math.max(10, Number(minimumGapPx) || CLOUD_LABEL_MIN_GAP_PX);
  const minimumY = METEOGRAM_ROWS.clouds.top + CLOUD_LABEL_TAG_HALF_HEIGHT + 2;
  const maximumY = METEOGRAM_ROWS.clouds.bottom - 31;
  const occupied = normalizedCloudCollisionBoxes(reservedBoxes);
  const ordered = [...candidates].sort((left, right) => right.priority - left.priority || left.baseY - right.baseY || left.index - right.index);
  for (const candidate of ordered) {
    const halfWidth = candidate.tagWidth / 2;
    const centerX = clamp(Number(columnX), safeLeft + halfWidth, Math.max(safeLeft + halfWidth, safeRight - halfWidth));
    const horizontalStep = Math.max(candidate.tagWidth + CLOUD_LABEL_TAG_GAP, safeWidth * 0.28);
    const xCandidates = [...new Set([
      centerX,
      clamp(Number(columnX) - horizontalStep, safeLeft + halfWidth, Math.max(safeLeft + halfWidth, safeRight - halfWidth)),
      clamp(Number(columnX) + horizontalStep, safeLeft + halfWidth, Math.max(safeLeft + halfWidth, safeRight - halfWidth)),
      safeLeft + halfWidth,
      safeRight - halfWidth,
    ].map((value) => Number(value).toFixed(3)))].map(Number);
    const yOffsets = [0];
    for (let offset = CLOUD_LABEL_LANE_STEP; offset <= gap * 5; offset += CLOUD_LABEL_LANE_STEP) {
      yOffsets.push(-offset, offset);
    }
    const placements = [];
    for (const yOffset of yOffsets) {
      const labelY = clamp(candidate.baseY + yOffset, minimumY, maximumY);
      for (const labelX of xCandidates) {
        const box = {
          left: labelX - halfWidth,
          right: labelX + halfWidth,
          top: labelY - CLOUD_LABEL_TAG_HALF_HEIGHT,
          bottom: labelY + CLOUD_LABEL_TAG_HALF_HEIGHT,
        };
        if (occupied.some((other) => cloudLabelBoxesOverlap(box, other))) continue;
        placements.push({
          box,
          labelX,
          labelY,
          score: Math.abs(labelY - candidate.baseY) * 100 + Math.abs(labelX - Number(columnX)),
        });
      }
    }
    placements.sort((left, right) => left.score - right.score || left.labelY - right.labelY || left.labelX - right.labelX);
    const selected = placements[0];
    if (!selected) continue;
    occupied.push(selected.box);
    layout[candidate.index] = {
      visible: true,
      y: selected.labelY,
      baseY: candidate.baseY,
      labelX: selected.labelX,
      labelY: selected.labelY,
      tagWidth: candidate.tagWidth,
      naturalTagWidth: candidate.naturalTagWidth,
      displayToken: candidate.displayToken,
      lane: Math.round((selected.labelY - candidate.baseY) / CLOUD_LABEL_LANE_STEP),
      leaderTargetX: Number(columnX),
      leaderTargetY: candidate.baseY,
      stacked: Math.abs(selected.labelY - candidate.baseY) > 1,
      isCeiling: candidate.isCeiling,
    };
  }
  return layout;
}

function cloudUnknownLabelLayout(layers, {
  columnX = 0,
  plotLeft = -100000,
  plotRight = 100000,
  displayMode = "WIDE",
  existingLayout = [],
  reservedBoxes = [],
} = {}) {
  const values = Array.isArray(layers) ? layers : [];
  const layout = values.map(() => ({ visible: false, unknownBase: true, displayToken: "" }));
  const cellPadding = cloudCellPadding(Number(plotRight) - Number(plotLeft));
  const safeLeft = Number(plotLeft) + cellPadding;
  const safeRight = Number(plotRight) - cellPadding;
  const safeWidth = Math.max(0, safeRight - safeLeft);
  const occupied = [
    ...normalizedCloudCollisionBoxes(reservedBoxes),
    ...(Array.isArray(existingLayout) ? existingLayout : []).flatMap((label) => label?.visible ? [{
    left: label.labelX - label.tagWidth / 2,
    right: label.labelX + label.tagWidth / 2,
    top: label.labelY - CLOUD_LABEL_TAG_HALF_HEIGHT,
    bottom: label.labelY + CLOUD_LABEL_TAG_HALF_HEIGHT,
    }] : []),
  ];
  const candidates = values.map((layer, index) => {
    const displayToken = cloudCompactDisplayToken(layer, displayMode, safeWidth);
    const naturalTagWidth = cloudLayerTagWidth(layer, displayToken);
    return {
      layer,
      index,
      displayToken,
      naturalTagWidth,
      tagWidth: Math.min(naturalTagWidth, safeWidth),
      priority: meteogramCloudLayerPriority(layer, index),
      isCeiling: ["BKN", "OVC", "VV"].includes(String(layer?.cover || "").toUpperCase()),
    };
  }).filter((candidate) => candidate.tagWidth >= 18)
    .sort((left, right) => right.priority - left.priority || left.index - right.index);
  for (const candidate of candidates) {
    const halfWidth = candidate.tagWidth / 2;
    const centeredX = clamp(Number(columnX), safeLeft + halfWidth, Math.max(safeLeft + halfWidth, safeRight - halfWidth));
    const xCandidates = [...new Set([
      centeredX,
      safeLeft + halfWidth,
      safeRight - halfWidth,
    ].map((value) => Number(value).toFixed(3)))].map(Number);
    let selected = null;
    for (let y = METEOGRAM_ROWS.clouds.top + 12; y <= METEOGRAM_ROWS.clouds.bottom - 31 && !selected; y += CLOUD_LABEL_LANE_STEP) {
      for (const labelX of xCandidates) {
        const box = {
          left: labelX - halfWidth,
          right: labelX + halfWidth,
          top: y - CLOUD_LABEL_TAG_HALF_HEIGHT,
          bottom: y + CLOUD_LABEL_TAG_HALF_HEIGHT,
        };
        if (occupied.some((other) => cloudLabelBoxesOverlap(box, other))) continue;
        selected = { box, labelX, labelY: y };
        break;
      }
    }
    if (!selected) continue;
    occupied.push(selected.box);
    layout[candidate.index] = {
      visible: true,
      selected: true,
      unknownBase: true,
      baseY: null,
      labelX: selected.labelX,
      labelY: selected.labelY,
      tagWidth: candidate.tagWidth,
      naturalTagWidth: candidate.naturalTagWidth,
      displayToken: candidate.displayToken,
      isCeiling: candidate.isCeiling,
    };
  }
  return layout;
}

function cloudSummaryLayout(labelLayout, count, {
  columnX = 0,
  plotLeft = -100000,
  plotRight = 100000,
  reservedBoxes = [],
} = {}) {
  if (!(Number(count) > 0)) return null;
  const cellPadding = cloudCellPadding(Number(plotRight) - Number(plotLeft));
  const safeLeft = Number(plotLeft) + cellPadding;
  const safeRight = Number(plotRight) - cellPadding;
  const safeWidth = Math.max(0, safeRight - safeLeft);
  if (safeWidth < 18) return null;
  const text = safeWidth >= 68 ? `+${count} ${Number(count) === 1 ? "LAYER" : "LAYERS"}` : `+${count}`;
  const naturalWidth = Math.max(26, text.length * 6 + 12);
  const width = Math.min(naturalWidth, safeWidth);
  const centeredX = clamp(Number(columnX), safeLeft + width / 2, Math.max(safeLeft + width / 2, safeRight - width / 2));
  const xCandidates = [...new Set([
    centeredX,
    safeLeft + width / 2,
    safeRight - width / 2,
  ].map((value) => Number(value).toFixed(3)))].map(Number);
  const obstacles = [
    ...normalizedCloudCollisionBoxes(reservedBoxes),
    ...(Array.isArray(labelLayout) ? labelLayout : []).flatMap((label) => label?.visible ? [{
      left: label.labelX - label.tagWidth / 2,
      right: label.labelX + label.tagWidth / 2,
      top: label.labelY - CLOUD_LABEL_TAG_HALF_HEIGHT,
      bottom: label.labelY + CLOUD_LABEL_TAG_HALF_HEIGHT,
    }] : []),
  ];
  for (let y = METEOGRAM_ROWS.clouds.bottom - 43; y >= METEOGRAM_ROWS.clouds.top + 11; y -= CLOUD_LABEL_LANE_STEP) {
    for (const x of xCandidates) {
      const box = { left: x - width / 2, right: x + width / 2, top: y - 7, bottom: y + 7 };
      if (!obstacles.some((other) => cloudLabelBoxesOverlap(box, other))) return { text, x, y, width, box };
    }
  }
  return null;
}

export function meteogramCloudBucketLayout(layers, maximumFt = 10000, {
  columnX = 0,
  plotLeft = -100000,
  plotRight = 100000,
  additionalCollapsedCount = 0,
  reservedBoxes = [],
  indicatorLayerToken = "",
  densityMode = null,
} = {}) {
  const values = Array.isArray(layers) ? layers : [];
  const indexed = values.map((layer, index) => ({ layer, index }));
  const cellWidth = Math.max(0, Number(plotRight) - Number(plotLeft));
  const requestedMode = String(densityMode || "").toUpperCase();
  const mode = ["WIDE", "COMPACT", "DENSE"].includes(requestedMode)
    ? requestedMode
    : cloudDensityMode(cellWidth, indexed.length);
  const prioritized = [...indexed]
    .sort((left, right) => meteogramCloudLayerPriority(right.layer, right.index) - meteogramCloudLayerPriority(left.layer, left.index) || left.index - right.index);
  const denseCore = [];
  const addDenseCore = (candidate) => {
    if (candidate && !denseCore.some(({ index }) => index === candidate.index)) denseCore.push(candidate);
  };
  const knownCeiling = prioritized.find(({ layer }) => cloudLayerIsCeiling(layer));
  const unknownCeiling = prioritized.find(({ layer }) => (
    ["BKN", "OVC", "VV"].includes(String(layer?.cover || "").toUpperCase())
    && !cloudLayerHasReportedBase(layer)
  ));
  addDenseCore(knownCeiling || unknownCeiling);
  addDenseCore(prioritized.find(({ layer }) => (
    indicatorLayerToken && cloudLayerRawToken(layer) === indicatorLayerToken
  )));
  const denseConvective = prioritized.filter(({ layer }) => cloudLayerIsConvective(layer)).sort((left, right) => {
    const leftReported = cloudLayerHasReportedBase(left.layer);
    const rightReported = cloudLayerHasReportedBase(right.layer);
    if (leftReported !== rightReported) return leftReported ? -1 : 1;
    if (leftReported && Number(left.layer.heightFt) !== Number(right.layer.heightFt)) {
      return Number(left.layer.heightFt) - Number(right.layer.heightFt);
    }
    return meteogramCloudLayerPriority(right.layer, right.index) - meteogramCloudLayerPriority(left.layer, left.index);
  })[0];
  addDenseCore(denseConvective);
  if (!denseCore.length) addDenseCore(prioritized[0]);
  const denseCapacity = Math.min(cellWidth >= 20 ? 2 : 1, denseCore.length);
  const displayCandidates = mode === "WIDE" ? prioritized : denseCore;
  const capacity = mode === "WIDE" ? indexed.length : denseCapacity;
  const safeWidth = Math.max(0, cellWidth - cloudCellPadding(cellWidth) * 2);
  const extraCollapsed = Math.max(0, Math.floor(Number(additionalCollapsedCount) || 0));
  let accepted = null;
  for (let selectedCount = capacity; selectedCount >= 0; selectedCount -= 1) {
    const selected = displayCandidates.slice(0, selectedCount).sort((left, right) => left.index - right.index);
    const selectedKnown = selected.filter(({ layer }) => cloudLayerHasReportedBase(layer));
    const selectedUnknown = selected.filter(({ layer }) => !cloudLayerHasReportedBase(layer));
    const knownDisplayTokens = selectedKnown.map(({ layer }) => cloudCompactDisplayToken(layer, mode, safeWidth));
    const knownLayout = meteogramCloudLabelLayout(selectedKnown.map(({ layer }) => layer), maximumFt, {
      columnX,
      plotLeft,
      plotRight,
      displayMode: mode,
      displayTokens: knownDisplayTokens,
      reservedBoxes,
    });
    const unknownLayout = cloudUnknownLabelLayout(selectedUnknown.map(({ layer }) => layer), {
      columnX,
      plotLeft,
      plotRight,
      displayMode: mode,
      existingLayout: knownLayout,
      reservedBoxes,
    });
    const layerLayout = values.map(() => ({ visible: false, selected: false, displayToken: "" }));
    selectedKnown.forEach(({ index }, selectedIndex) => {
      layerLayout[index] = { ...knownLayout[selectedIndex], selected: true };
    });
    selectedUnknown.forEach(({ index }, selectedIndex) => {
      layerLayout[index] = { ...unknownLayout[selectedIndex], selected: true };
    });
    const visibleIndexes = layerLayout.flatMap((entry, index) => entry.visible ? [index] : []);
    const collapsedIndexes = indexed.flatMap(({ index }) => visibleIndexes.includes(index) ? [] : [index]);
    const totalCollapsedCount = collapsedIndexes.length + extraCollapsed;
    const summary = cloudSummaryLayout(layerLayout, totalCollapsedCount, {
      columnX,
      plotLeft,
      plotRight,
      reservedBoxes,
    });
    const allSelectedFit = knownLayout.every((entry) => entry.visible) && unknownLayout.every((entry) => entry.visible);
    if ((allSelectedFit && (totalCollapsedCount === 0 || summary)) || selectedCount === 0) {
      accepted = { layerLayout, visibleIndexes, collapsedIndexes, totalCollapsedCount, summary };
      break;
    }
  }
  const result = accepted || {
    layerLayout: values.map(() => ({ visible: false, selected: false, displayToken: "" })),
    visibleIndexes: [],
    collapsedIndexes: indexed.map(({ index }) => index),
    totalCollapsedCount: indexed.length + extraCollapsed,
    summary: null,
  };
  return {
    mode,
    cellWidth,
    layerLayout: result.layerLayout,
    visibleIndexes: result.visibleIndexes,
    collapsedIndexes: result.collapsedIndexes,
    collapsedCount: result.collapsedIndexes.length,
    totalCollapsedCount: result.totalCollapsedCount,
    summary: result.summary,
  };
}

export function meteogramCloudFormDefinition(layer = {}) {
  const cover = String(layer?.cover || "SCT").toUpperCase();
  const convective = String(layer?.convective || "").toUpperCase();
  const definitions = {
    FEW: {
      morphology: "sparse-isolated-puffs",
      silhouette: "isolated-clusters",
      coverage: 0.56,
      occupiedRatio: 0.23,
      gapCount: 1,
      continuousBase: false,
      nominalHeight: 18,
      paths: [
        "M-60 0C-60-4-57-7-52-7C-50-13-42-16-36-11C-31-11-28-7-28 0Z",
        "M31 0C31-4 34-7 39-7C42-13 50-15 56-10C61-10 64-6 64 0Z",
      ],
    },
    SCT: {
      morphology: "scattered-groups-with-openings",
      silhouette: "separated-cloud-groups",
      coverage: 0.82,
      occupiedRatio: 0.55,
      gapCount: 2,
      continuousBase: false,
      nominalHeight: 24,
      paths: [
        "M-76 0C-76-6-71-10-64-9C-60-17-49-20-42-12C-35-13-30-8-30 0Z",
        "M-20 0C-20-6-15-10-8-10C-4-19 9-22 17-13C24-14 29-8 29 0Z",
        "M43 0C43-5 47-9 53-9C57-16 67-18 73-11C78-11 81-7 81 0Z",
      ],
    },
    BKN: {
      morphology: "mostly-continuous-broken-deck",
      silhouette: "broad-broken-deck",
      coverage: 0.96,
      occupiedRatio: 0.91,
      gapCount: 1,
      continuousBase: false,
      nominalHeight: 31,
      paths: [
        "M-80 0V-7C-74-13-67-14-60-12C-55-23-41-27-31-18C-22-25-8-24-1-14C3-11 5-6 5 0Z",
        "M14 0V-8C19-15 27-17 35-14C42-25 57-28 67-18C76-19 82-12 82-5V0Z",
      ],
    },
    OVC: {
      morphology: "continuous-unbroken-deck",
      silhouette: "continuous-overcast-deck",
      coverage: 1,
      occupiedRatio: 1,
      gapCount: 0,
      continuousBase: true,
      nominalHeight: 31,
      paths: [
        "M-82 0V-8C-76-14-68-15-60-13C-53-22-40-24-30-16C-21-22-7-23 2-15C12-22 26-22 35-14C45-21 59-20 67-12C75-14 82-9 82-4V0Z",
      ],
    },
    VV: {
      morphology: "vertical-visibility-obscuration",
      silhouette: "obscuration-veil",
      coverage: 0.96,
      occupiedRatio: 1,
      gapCount: 0,
      continuousBase: false,
      nominalHeight: 38,
      paths: [],
    },
  };
  const definition = definitions[cover] || definitions.SCT;
  return { cover, convective, ...definition };
}

function cloudShapeMarkup(layer, width, baseY, idPrefix = "aviationMeteogram") {
  const definition = meteogramCloudFormDefinition(layer);
  const { cover, convective, morphology, silhouette, paths } = definition;
  const baseHeight = CLOUD_VISUAL_HEIGHT_PX[cover] || CLOUD_VISUAL_HEIGHT_PX.SCT;
  const scaleX = Math.max(8, Number(width) || 8) / CLOUD_FORM_SCENE_WIDTH;
  const symbolicHeight = convective === "CB" ? 80 : convective === "TCU" ? 58 : cover === "VV" ? 42 : baseHeight;
  const availableHeadroom = Math.max(1, Number(baseY) - METEOGRAM_ROWS.clouds.top - 2);
  const headroomScale = Math.min(1, availableHeadroom / symbolicHeight);
  const scaleY = (baseHeight / Math.max(1, definition.nominalHeight || baseHeight)) * headroomScale;
  const veil = cover === "VV"
    ? `<g class="aviation-meteogram-cloud-vv-obscuration" aria-hidden="true" transform="scale(${scaleX.toFixed(4)} ${scaleY.toFixed(4)})">
        <path class="aviation-meteogram-cloud-vv-veil-fill" vector-effect="non-scaling-stroke" style="fill:url(#${idPrefix}CloudVerticalFill)" d="M-82 4V-13C-62-22-43-14-24-19C-4-25 16-15 35-20C54-24 72-17 82-11V4Z"/>
        <g class="aviation-meteogram-cloud-vv-wisps">
          <path class="aviation-meteogram-cloud-vv-veil" vector-effect="non-scaling-stroke" d="M-60-34C-67-25-51-17-59-5M-26-40C-34-29-17-21-26-7M10-37C2-26 20-18 10-4M48-32C39-22 57-14 48-3"/>
          <path class="aviation-meteogram-cloud-vv-band" vector-effect="non-scaling-stroke" d="M-82-10C-56-2-35-17-10-8C13 0 38-16 82-7"/>
        </g>
      </g>`
    : "";
  const development = convective === "TCU"
    ? `<g class="aviation-meteogram-cloud-development aviation-meteogram-cloud-development-TCU" data-cloud-development="TCU" aria-hidden="true" transform="scale(${Math.max(.1, Math.min(.9, Number(width) / 112)).toFixed(3)} ${headroomScale.toFixed(4)})">
        <g transform="translate(-4.5 0)">
          <path class="aviation-meteogram-cloud-tower" vector-effect="non-scaling-stroke" style="fill:url(#${idPrefix}CloudFill)" d="M-22 0C-25-12-18-18-11-20C-17-30-10-38-2-37C-4-49 7-57 17-50C27-49 31-39 27-31C36-25 34-13 27-8L30 0Z"/>
        </g>
      </g>`
    : convective === "CB"
      ? `<g class="aviation-meteogram-cloud-development aviation-meteogram-cloud-development-CB" data-cloud-development="CB" aria-hidden="true" transform="scale(${Math.max(.1, Math.min(1, Number(width) / 108)).toFixed(3)} ${headroomScale.toFixed(4)})">
          <g transform="translate(-22.5 0)">
            <path class="aviation-meteogram-cloud-tower" vector-effect="non-scaling-stroke" style="fill:url(#${idPrefix}CloudFill)" d="M-25 0C-29-14-20-23-11-25C-18-36-9-46 2-45C0-59 13-70 26-62C37-60 42-48 36-39C46-30 42-16 33-10L37 0Z"/>
            <path class="aviation-meteogram-cloud-anvil" vector-effect="non-scaling-stroke" style="fill:url(#${idPrefix}CloudFill)" d="M-5-63C7-76 25-80 41-72C55-72 66-67 74-60C58-57 44-56 32-57C20-52 7-54-5-63Z"/>
          </g>
        </g>`
      : "";
  const fillId = cover === "VV" ? `${idPrefix}CloudVerticalFill` : `${idPrefix}CloudFill`;
  return `<g class="aviation-meteogram-cloud-form aviation-meteogram-cloud-form-${cover}${convective ? ` aviation-meteogram-cloud-form-${convective}` : ""}" data-cloud-form="${cover}" data-cloud-morphology="${morphology}" data-cloud-silhouette="${silhouette}" data-cloud-occupied-ratio="${definition.occupiedRatio}" data-cloud-gap-count="${definition.gapCount}" data-cloud-continuous-base="${definition.continuousBase}" data-cloud-body-count="${paths.length}" data-cloud-art-base-y="${baseY.toFixed(1)}" data-cloud-headroom-scale="${headroomScale.toFixed(4)}"${convective ? ` data-cloud-development="${convective}"` : ""} aria-hidden="true" transform="translate(0 ${baseY.toFixed(1)})">
    <g class="aviation-meteogram-cloud-coverage" transform="scale(${scaleX.toFixed(4)} ${scaleY.toFixed(4)})">
      ${paths.map((path) => `<path class="aviation-meteogram-cloud-body${cover === "VV" ? " aviation-meteogram-cloud-vv-body" : ""}" vector-effect="non-scaling-stroke" style="fill:url(#${fillId})" d="${path}"/>`).join("")}
    </g>${veil}${development}
  </g>`;
}

function weatherPhenomenonDefinition(code, { conditional = false, provenance = "PREVAILING" } = {}) {
  const value = String(code || "").toUpperCase();
  const { qualifier, descriptor, phenomena = [], text = value } = decodeWeatherToken(value) || {};
  const density = qualifier === "+" ? 3 : qualifier === "-" ? 1 : 2;
  const windDrivenSnow = ["BL", "DR"].includes(descriptor) && phenomena.includes("SN");
  return {
    code: value,
    meaning: text.toUpperCase(),
    conditional,
    provenance,
    density,
    vicinity: qualifier === "VC",
    showers: descriptor === "SH",
    thunder: descriptor === "TS",
    freezing: descriptor === "FZ",
    rain: phenomena.includes("RA"),
    drizzle: phenomena.includes("DZ"),
    snow: !windDrivenSnow && (phenomena.includes("SN") || phenomena.includes("SG")),
    windDrivenSnow,
    icePellets: phenomena.includes("PL") || phenomena.includes("PE"),
    hail: phenomena.includes("GR"),
    smallHail: phenomena.includes("GS"),
    fog: phenomena.includes("FG"),
    mist: phenomena.includes("BR"),
    haze: phenomena.includes("HZ"),
  };
}

export function meteogramWeatherSceneDefinition(observation = {}) {
  const normalizedCodes = (codes) => [...new Set((Array.isArray(codes) ? codes : [])
    .map((code) => String(code || "").toUpperCase())
    .filter(Boolean))];
  const groups = [];
  const prevailingCodes = normalizedCodes(observation.weatherCodes);
  if (prevailingCodes.length) {
    groups.push({
      provenance: "PREVAILING",
      conditional: false,
      codes: prevailingCodes,
      phenomena: prevailingCodes.map((code) => weatherPhenomenonDefinition(code)),
    });
  }
  for (const entry of forecastOverlays(observation)) {
    const codes = normalizedCodes(entry.conditions?.weatherCodes);
    if (!codes.length) continue;
    const provenance = conditionalTypeLabel(entry);
    groups.push({
      provenance,
      conditional: true,
      codes,
      phenomena: codes.map((code) => weatherPhenomenonDefinition(code, { conditional: true, provenance })),
    });
  }
  const phenomena = groups.flatMap((group) => group.phenomena);
  const codes = [...new Set(phenomena.map((phenomenon) => phenomenon.code))];
  const any = (property) => phenomena.some((phenomenon) => phenomenon[property]);
  return {
    groups,
    phenomena,
    codes,
    meanings: phenomena.map((phenomenon) => phenomenon.meaning),
    conditional: groups.some((group) => group.conditional),
    vicinity: any("vicinity"),
    showers: any("showers"),
    thunder: any("thunder"),
    freezing: any("freezing"),
    rain: any("rain"),
    drizzle: any("drizzle"),
    snow: any("snow"),
    icePellets: any("icePellets"),
    hail: any("hail"),
    smallHail: any("smallHail"),
    fog: any("fog"),
    mist: any("mist"),
    haze: any("haze"),
    density: Math.max(0, ...phenomena.map((phenomenon) => phenomenon.density)),
  };
}

export function meteogramLightningGeometry(observation = {}, maximumFt = 10000) {
  const pathHeight = LIGHTNING_PATH_HEIGHT;
  const genericStartY = METEOGRAM_ROWS.clouds.top + 72;
  const reportedLayers = cloudLayersForObservation(observation)
    .filter((layer) => cloudLayerHasReportedBase(layer))
    .map((layer) => ({ layer, heightFt: Number(layer.heightFt) }))
    .filter(({ heightFt }) => Number.isFinite(heightFt) && heightFt >= 0);
  const reportedConvectiveLayers = reportedLayers.filter(({ layer }) => cloudLayerIsConvective(layer));
  const applicableLayers = reportedConvectiveLayers.length ? reportedConvectiveLayers : reportedLayers;
  if (!applicableLayers.length) {
    return {
      anchor: "generic-atmosphere",
      anchorToken: null,
      baseFt: null,
      baseY: null,
      startY: genericStartY,
      tipY: genericStartY + pathHeight,
      pathHeight,
    };
  }
  const selected = [...applicableLayers].sort((left, right) => (
    left.heightFt - right.heightFt
    || meteogramCloudLayerPriority(right.layer) - meteogramCloudLayerPriority(left.layer)
  ))[0];
  const baseFt = selected.heightFt;
  const baseY = meteogramCloudBaseY(baseFt, maximumFt);
  return {
    anchor: reportedConvectiveLayers.length ? "reported-convective-base" : "reported-cloud-base",
    anchorToken: cloudLayerRawToken(selected.layer),
    placement: "emanates-from-base",
    baseFt,
    baseY,
    startY: baseY,
    tipY: baseY + pathHeight,
    pathHeight,
  };
}

function derivedCellBounds(xPositions, plotLeft = 0, plotRight = Number.POSITIVE_INFINITY) {
  const positions = Array.isArray(xPositions) ? xPositions.map(Number) : [];
  return positions.map((x, index) => ({
    left: index ? (positions[index - 1] + x) / 2 : Math.max(Number(plotLeft) || 0, x - Math.max(24, (positions[index + 1] - x) / 2 || 24)),
    right: index + 1 < positions.length
      ? (x + positions[index + 1]) / 2
      : Math.min(Number(plotRight) || Number.POSITIVE_INFINITY, x + Math.max(24, (x - positions[index - 1]) / 2 || 24)),
  }));
}

function lowestReportedCeilingFt(observation) {
  const value = observation?.clouds?.ceilingFt;
  return value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value))
    ? Number(value)
    : null;
}

export function meteogramDensityLayout(timeline, xPositions, cellBounds = null, {
  clusterGapPx = DENSE_EVENT_CLUSTER_GAP_PX,
  pairGapPx = DENSE_EVENT_PAIR_GAP_PX,
} = {}) {
  const observations = Array.isArray(timeline) ? timeline : [];
  const positions = Array.isArray(xPositions) ? xPositions.map(Number) : [];
  const bounds = Array.isArray(cellBounds) && cellBounds.length === observations.length
    ? cellBounds
    : derivedCellBounds(positions);
  const spacing = observations.map((_observation, index) => {
    const gaps = [];
    if (index > 0 && Number.isFinite(positions[index - 1])) gaps.push(positions[index] - positions[index - 1]);
    if (index + 1 < positions.length && Number.isFinite(positions[index + 1])) gaps.push(positions[index + 1] - positions[index]);
    return gaps.length ? Math.max(0, Math.min(...gaps.filter((gap) => gap >= 0))) : Number.POSITIVE_INFINITY;
  });
  const modes = observations.map((_observation, index) => {
    const cellWidth = Math.max(0, Number(bounds[index]?.right) - Number(bounds[index]?.left));
    return cloudDensityMode(cellWidth, cloudLayersForObservation(observations[index]).length);
  });
  const clusters = [];
  let runStart = null;
  const finishRun = (runEnd) => {
    if (runStart === null || runEnd < runStart) {
      runStart = null;
      return;
    }
    const indexes = Array.from({ length: runEnd - runStart + 1 }, (_value, offset) => runStart + offset);
    const speciCount = indexes.filter((index) => String(observations[index]?.reportType || "").toUpperCase() === "SPECI").length;
    const spanPx = positions[runEnd] - positions[runStart];
    const qualifies = (indexes.length >= 3 && speciCount >= 2)
      || (indexes.length === 2 && speciCount >= 1 && spanPx <= Number(pairGapPx));
    if (qualifies) {
      const ceilingCandidates = indexes
        .map((index) => ({ index, ceilingFt: lowestReportedCeilingFt(observations[index]) }))
        .filter(({ ceilingFt }) => ceilingFt !== null)
        .sort((left, right) => left.ceilingFt - right.ceilingFt || left.index - right.index);
      const convectiveCandidates = indexes.flatMap((index) => cloudLayersForObservation(observations[index])
        .filter((layer) => cloudLayerIsConvective(layer) && cloudLayerHasReportedBase(layer))
        .map((layer) => ({ index, heightFt: Number(layer.heightFt) })))
        .sort((left, right) => left.heightFt - right.heightFt || left.index - right.index);
      const thunderCandidates = indexes
        .filter((index) => meteogramWeatherSceneDefinition(observations[index]).thunder)
        .map((index) => ({ index, geometry: meteogramLightningGeometry(observations[index]) }))
        .sort((left, right) => {
          const leftBase = left.geometry.baseFt !== null && left.geometry.baseFt !== undefined && Number.isFinite(Number(left.geometry.baseFt))
            ? Number(left.geometry.baseFt)
            : Number.POSITIVE_INFINITY;
          const rightBase = right.geometry.baseFt !== null && right.geometry.baseFt !== undefined && Number.isFinite(Number(right.geometry.baseFt))
            ? Number(right.geometry.baseFt)
            : Number.POSITIVE_INFINITY;
          return leftBase - rightBase || left.index - right.index;
        });
      const representativeIndex = ceilingCandidates[0]?.index
        ?? convectiveCandidates[0]?.index
        ?? thunderCandidates[0]?.index
        ?? indexes[Math.floor(indexes.length / 2)];
      const cluster = {
        id: `dense-event-${clusters.length + 1}`,
        startIndex: runStart,
        endIndex: runEnd,
        indexes,
        reportCount: indexes.length,
        speciCount,
        firstTimeZ: timelineTime(observations[runStart]),
        lastTimeZ: timelineTime(observations[runEnd]),
        xStart: positions[runStart],
        xEnd: positions[runEnd],
        left: Number(bounds[runStart]?.left),
        right: Number(bounds[runEnd]?.right),
        spanPx,
        representativeIndex,
        thunderIndexes: thunderCandidates.map(({ index }) => index),
        thunderRepresentativeIndex: thunderCandidates[0]?.index ?? null,
      };
      clusters.push(cluster);
      indexes.forEach((index) => { modes[index] = "DENSE"; });
    }
    runStart = null;
  };
  for (let index = 1; index < observations.length; index += 1) {
    const previous = observations[index - 1];
    const current = observations[index];
    const gap = positions[index] - positions[index - 1];
    const speciEdge = [previous, current].some((observation) => String(observation?.reportType || "").toUpperCase() === "SPECI");
    const connected = !isForecast(previous) && !isForecast(current) && speciEdge
      && Number.isFinite(gap) && gap >= 0 && gap < Number(clusterGapPx);
    if (connected) {
      if (runStart === null) runStart = index - 1;
      continue;
    }
    finishRun(index - 1);
  }
  finishRun(observations.length - 1);
  const clusterByIndex = observations.map(() => null);
  clusters.forEach((cluster) => cluster.indexes.forEach((index) => { clusterByIndex[index] = cluster; }));
  return { modes, spacing, clusters, clusterByIndex };
}

function selectCollisionFreeLabels(candidates, count) {
  const visible = Array.from({ length: count }, () => false);
  const selected = [];
  for (const candidate of [...candidates].sort((left, right) => right.priority - left.priority || left.index - right.index)) {
    if (!Number.isFinite(candidate.x)) continue;
    if (selected.some((other) => Math.abs(other.x - candidate.x) < other.halfWidth + candidate.halfWidth)) continue;
    visible[candidate.index] = true;
    selected.push(candidate);
  }
  return visible;
}

export function meteogramTimeLabelMask(timeline, xPositions, densityLayout = null, minimumDistance = TIME_LABEL_MINIMUM_DISTANCE_PX) {
  const observations = Array.isArray(timeline) ? timeline : [];
  const positions = Array.isArray(xPositions) ? xPositions : [];
  const density = densityLayout || meteogramDensityLayout(observations, positions);
  const candidates = observations.flatMap((observation, index) => {
    const cluster = density.clusterByIndex[index];
    if (cluster && index !== cluster.startIndex && index !== cluster.endIndex) return [];
    const endpoint = index === 0 || index === observations.length - 1;
    const clusterEndpoint = cluster && (index === cluster.startIndex || index === cluster.endIndex);
    return [{
      index,
      x: Number(positions[index]),
      halfWidth: Math.max(18, Number(minimumDistance) / 2),
      priority: (clusterEndpoint ? 10000 : 0) + (endpoint ? 5000 : 0) + visualLabelPriority(observation),
    }];
  });
  return selectCollisionFreeLabels(candidates, observations.length);
}

export function meteogramSeriesLabelMask(timeline, xPositions, valueAccessor, {
  minimumDistance = 48,
  preferMinimum = false,
  densityLayout = null,
} = {}) {
  const observations = Array.isArray(timeline) ? timeline : [];
  const positions = Array.isArray(xPositions) ? xPositions : [];
  const density = densityLayout || meteogramDensityLayout(observations, positions);
  const values = observations.map((observation, index) => {
    const value = Number(valueAccessor?.(observation, index));
    return Number.isFinite(value) ? value : null;
  });
  const finiteValues = values.filter((value) => value !== null);
  const maximum = finiteValues.length ? Math.max(...finiteValues) : 0;
  const minimum = finiteValues.length ? Math.min(...finiteValues) : 0;
  const span = Math.max(1, maximum - minimum);
  const candidates = observations.flatMap((observation, index) => {
    const value = values[index];
    if (value === null) return [];
    const previous = values[index - 1];
    const next = values[index + 1];
    const localMinimum = preferMinimum && previous !== null && next !== null && value <= previous && value <= next;
    const localExtremum = previous !== null && next !== null && ((value <= previous && value <= next) || (value >= previous && value >= next));
    const change = Math.max(previous === null ? 0 : Math.abs(value - previous), next === null ? 0 : Math.abs(value - next));
    const cluster = density.clusterByIndex[index];
    const clusterEndpoint = cluster && (index === cluster.startIndex || index === cluster.endIndex);
    const endpoint = index === 0 || index === observations.length - 1;
    const minimumBias = preferMinimum ? (maximum - value) / span * 500 : 0;
    return [{
      index,
      x: Number(positions[index]),
      halfWidth: Math.max(16, Number(minimumDistance) / 2),
      priority: (localMinimum ? 5000 : 0) + (localExtremum ? 1700 : 0) + (clusterEndpoint ? 1300 : 0) + (endpoint ? 900 : 0) + minimumBias + change / span * 400 + visualLabelPriority(observation) / 100,
    }];
  });
  return selectCollisionFreeLabels(candidates, observations.length);
}

export function meteogramLightningLabelOffset(labelLayout = [], {
  columnX = 0,
  availableWidth = CLOUD_FORM_SCENE_WIDTH,
  lightningGeometry = null,
  horizontalShift = 0,
} = {}) {
  const geometry = lightningGeometry || meteogramLightningGeometry();
  const width = Math.max(20, Number(availableWidth) || CLOUD_FORM_SCENE_WIDTH);
  const shift = Number(horizontalShift) || 0;
  const minimumOffset = Math.ceil((-width / 2) - shift - LIGHTNING_PATH_LEFT + LIGHTNING_LABEL_CLEARANCE);
  const maximumOffset = Math.floor((width / 2) - shift - LIGHTNING_PATH_RIGHT - LIGHTNING_LABEL_CLEARANCE);
  if (minimumOffset > maximumOffset) return 0;

  const obstacles = (Array.isArray(labelLayout) ? labelLayout : []).flatMap((label) => {
    const labelX = Number(label?.labelX);
    const labelY = Number(label?.labelY);
    const tagWidth = Number(label?.tagWidth);
    if (!label?.visible || !Number.isFinite(labelX) || !Number.isFinite(labelY) || !Number.isFinite(tagWidth)) return [];
    const top = labelY - CLOUD_LABEL_TAG_HALF_HEIGHT;
    const bottom = labelY + CLOUD_LABEL_TAG_HALF_HEIGHT;
    if (bottom <= geometry.startY || top >= geometry.tipY) return [];
    return [{
      left: labelX - Number(columnX) - tagWidth / 2 - LIGHTNING_LABEL_CLEARANCE,
      right: labelX - Number(columnX) + tagWidth / 2 + LIGHTNING_LABEL_CLEARANCE,
      top,
      bottom,
    }];
  });
  if (!obstacles.length) return clamp(0, minimumOffset, maximumOffset);

  let bestOffset = clamp(0, minimumOffset, maximumOffset);
  let bestScore = Number.POSITIVE_INFINITY;
  for (let offset = minimumOffset; offset <= maximumOffset; offset += 1) {
    const left = shift + offset + LIGHTNING_PATH_LEFT;
    const right = shift + offset + LIGHTNING_PATH_RIGHT;
    const overlapArea = obstacles.reduce((total, obstacle) => {
      const overlapWidth = Math.max(0, Math.min(right, obstacle.right) - Math.max(left, obstacle.left));
      const overlapHeight = Math.max(0, Math.min(geometry.tipY, obstacle.bottom) - Math.max(geometry.startY, obstacle.top));
      return total + overlapWidth * overlapHeight;
    }, 0);
    const score = overlapArea * 1000 + Math.abs(offset);
    if (score < bestScore) {
      bestScore = score;
      bestOffset = offset;
    }
  }
  return bestOffset;
}

export function meteogramLightningLabelStartY(labelLayout = [], {
  columnX = 0,
  lightningGeometry = null,
  horizontalShift = 0,
  offsetX = 0,
} = {}) {
  const geometry = lightningGeometry || meteogramLightningGeometry();
  const pathHeight = Math.max(1, Number(geometry.tipY) - Number(geometry.startY) || LIGHTNING_PATH_HEIGHT);
  const minimumStartY = METEOGRAM_ROWS.clouds.top + 8;
  const maximumStartY = METEOGRAM_ROWS.clouds.bottom - 24 - pathHeight;
  const preferredStartY = clamp(Number(geometry.startY), minimumStartY, maximumStartY);
  const shift = Number(horizontalShift) || 0;
  const offset = Number(offsetX) || 0;
  const lightningLeft = shift + offset + LIGHTNING_PATH_LEFT;
  const lightningRight = shift + offset + LIGHTNING_PATH_RIGHT;
  const obstacles = (Array.isArray(labelLayout) ? labelLayout : []).flatMap((label) => {
    const labelX = Number(label?.labelX);
    const labelY = Number(label?.labelY);
    const tagWidth = Number(label?.tagWidth);
    if (!label?.visible || !Number.isFinite(labelX) || !Number.isFinite(labelY) || !Number.isFinite(tagWidth)) return [];
    const left = labelX - Number(columnX) - tagWidth / 2;
    const right = labelX - Number(columnX) + tagWidth / 2;
    if (right + LIGHTNING_LABEL_CLEARANCE <= lightningLeft || left - LIGHTNING_LABEL_CLEARANCE >= lightningRight) return [];
    return [{
      top: labelY - CLOUD_LABEL_TAG_HALF_HEIGHT - LIGHTNING_LABEL_CLEARANCE,
      bottom: labelY + CLOUD_LABEL_TAG_HALF_HEIGHT + LIGHTNING_LABEL_CLEARANCE,
    }];
  });
  if (!obstacles.length) return preferredStartY;

  const candidates = [preferredStartY, minimumStartY, maximumStartY];
  obstacles.forEach((obstacle) => {
    candidates.push(obstacle.bottom, obstacle.top - pathHeight);
  });
  const validCandidates = [...new Set(candidates
    .map((candidate) => clamp(candidate, minimumStartY, maximumStartY).toFixed(3)))]
    .map(Number)
    .filter((candidate) => obstacles.every((obstacle) => (
      candidate + pathHeight <= obstacle.top || candidate >= obstacle.bottom
    )));
  if (!validCandidates.length) return preferredStartY;

  const prefersBelowBase = geometry.baseY !== null
    && geometry.baseY !== undefined
    && Number.isFinite(Number(geometry.baseY));
  validCandidates.sort((left, right) => {
    const leftAbovePenalty = prefersBelowBase && left < preferredStartY ? 1 : 0;
    const rightAbovePenalty = prefersBelowBase && right < preferredStartY ? 1 : 0;
    return leftAbovePenalty - rightAbovePenalty
      || Math.abs(left - preferredStartY) - Math.abs(right - preferredStartY)
      || left - right;
  });
  return validCandidates[0];
}

export function meteogramLightningLabelPlacement(labelLayout = [], {
  columnX = 0,
  availableWidth = CLOUD_FORM_SCENE_WIDTH,
  lightningGeometry = null,
  horizontalShift = 0,
} = {}) {
  const source = lightningGeometry || meteogramLightningGeometry();
  const geometry = { ...source };
  const pathHeight = Math.max(1, Number(source.pathHeight) || LIGHTNING_PATH_HEIGHT);
  let offsetX = meteogramLightningLabelOffset(labelLayout, {
    columnX,
    availableWidth,
    lightningGeometry: geometry,
    horizontalShift,
  });
  const anchoredToReportedBase = source.baseY !== null
    && source.baseY !== undefined
    && Number.isFinite(Number(source.baseY));
  let startY = anchoredToReportedBase
    ? Number(source.baseY)
    : meteogramLightningLabelStartY(labelLayout, {
      columnX,
      lightningGeometry: geometry,
      horizontalShift,
      offsetX,
    });
  geometry.startY = startY;
  geometry.tipY = startY + pathHeight;

  // Re-center after a vertical move when the final tag geometry no longer blocks the bolt.
  offsetX = meteogramLightningLabelOffset(labelLayout, {
    columnX,
    availableWidth,
    lightningGeometry: geometry,
    horizontalShift,
  });
  startY = anchoredToReportedBase
    ? Number(source.baseY)
    : meteogramLightningLabelStartY(labelLayout, {
      columnX,
      lightningGeometry: geometry,
      horizontalShift,
      offsetX,
    });
  geometry.startY = startY;
  geometry.tipY = startY + pathHeight;
  geometry.pathHeight = pathHeight;
  geometry.offsetX = offsetX;
  if (anchoredToReportedBase) geometry.placement = "emanates-from-base";
  else if (startY > Number(source.startY) + 0.1) geometry.placement = "below-cloud-labels";
  else if (startY < Number(source.startY) - 0.1) geometry.placement = "above-cloud-labels";
  return geometry;
}

function atmosphericPhenomenonMarkup(phenomenon, width, {
  lightningGeometry = null,
  labelLayout = [],
  columnX = 0,
  renderThunder = true,
} = {}) {
  const safeWidth = Math.max(8, Number(width) || 8);
  const localized = phenomenon.showers || phenomenon.vicinity;
  const span = safeWidth * (localized ? 0.44 : 0.76);
  const shift = phenomenon.vicinity ? safeWidth * 0.22 : 0;
  const desiredCount = phenomenon.density === 3 ? 9 : phenomenon.density === 1 ? 3 : 6;
  const count = Math.min(desiredCount, Math.max(2, Math.floor(safeWidth / 7)));
  const positions = Array.from({ length: count }, (_, index) => (
    shift - span / 2 + (index + 1) * span / (count + 1)
  ));
  const liquidMarks = (type, enabled, xOffset = 0) => enabled
    ? `<g class="aviation-meteogram-atmosphere-precip aviation-meteogram-atmosphere-${type}" data-weather-${type}-density="${phenomenon.density}" aria-hidden="true">
        ${positions.map((x, index) => {
          const top = WEATHER_OVERLAY_ZONE_TOP + 1 + (index % 2) * 2;
          const length = type === "drizzle" ? 5 : 11;
          const startX = x + xOffset;
          return `<line x1="${startX.toFixed(1)}" y1="${top}" x2="${(startX - (type === "drizzle" ? 1 : 4)).toFixed(1)}" y2="${top + length}"/>`;
        }).join("")}
      </g>`
    : "";
  const rain = liquidMarks("rain", phenomenon.rain, phenomenon.drizzle ? -1.5 : 0);
  const drizzle = liquidMarks("drizzle", phenomenon.drizzle, phenomenon.rain ? 1.5 : 0);
  const snow = phenomenon.snow
    ? `<g class="aviation-meteogram-atmosphere-precip aviation-meteogram-atmosphere-snow" data-weather-snow-density="${phenomenon.density}" aria-hidden="true">
        ${positions.map((x, index) => `<path transform="translate(${x.toFixed(1)} ${WEATHER_OVERLAY_ZONE_TOP + 2 + (index % 3) * 6})" d="M-3 0H3M0-3V3M-2-2L2 2M2-2L-2 2"/>`).join("")}
      </g>`
    : "";
  const pelletCount = phenomenon.density === 3 ? 8 : phenomenon.density === 1 ? 3 : 5;
  const pelletMarks = (type, enabled, radius, xOffset = 0) => enabled
    ? `<g class="aviation-meteogram-atmosphere-pellets aviation-meteogram-atmosphere-${type}" aria-hidden="true">
        ${Array.from({ length: pelletCount }, (_, index) => {
          const x = shift - span / 2 + (index + 1) * span / (pelletCount + 1) + xOffset;
          return `<circle cx="${x.toFixed(1)}" cy="${WEATHER_OVERLAY_ZONE_TOP + 2 + (index % 2) * 9}" r="${radius}"/>`;
        }).join("")}
      </g>`
    : "";
  const pellets = [
    pelletMarks("ice-pellets", phenomenon.icePellets, 1.9, (phenomenon.hail || phenomenon.smallHail) ? -2 : 0),
    pelletMarks("hail", phenomenon.hail, 2.5, phenomenon.icePellets ? 0 : phenomenon.smallHail ? -1.5 : 0),
    pelletMarks("small-hail", phenomenon.smallHail, 1.6, (phenomenon.icePellets || phenomenon.hail) ? 2 : 0),
  ].join("");
  const obscuration = phenomenon.fog || phenomenon.mist || phenomenon.haze
    ? `<g class="aviation-meteogram-atmosphere-obscuration aviation-meteogram-atmosphere-${phenomenon.fog ? "fog" : phenomenon.mist ? "mist" : "haze"}" aria-hidden="true">
        <path d="M${(-safeWidth / 2).toFixed(1)} ${WEATHER_OVERLAY_ZONE_TOP + 2}Q${(-safeWidth / 4).toFixed(1)} ${WEATHER_OVERLAY_ZONE_TOP - 4} 0 ${WEATHER_OVERLAY_ZONE_TOP + 2}T${(safeWidth / 2).toFixed(1)} ${WEATHER_OVERLAY_ZONE_TOP + 2}"/>
        <path d="M${(-safeWidth / 2).toFixed(1)} ${WEATHER_OVERLAY_ZONE_BOTTOM - 1}Q${(-safeWidth / 4).toFixed(1)} ${WEATHER_OVERLAY_ZONE_BOTTOM - 7} 0 ${WEATHER_OVERLAY_ZONE_BOTTOM - 1}T${(safeWidth / 2).toFixed(1)} ${WEATHER_OVERLAY_ZONE_BOTTOM - 1}"/>
      </g>`
    : "";
  const ice = phenomenon.freezing
    ? `<g class="aviation-meteogram-atmosphere-freezing" aria-hidden="true"><path d="M${(shift - 16).toFixed(1)} ${WEATHER_OVERLAY_ZONE_BOTTOM - 3}l4-4 4 4-4 4Z M${(shift + 9).toFixed(1)} ${WEATHER_OVERLAY_ZONE_TOP + 3}l4-4 4 4-4 4Z"/></g>`
    : "";
  const lightning = phenomenon.thunder && renderThunder
    ? meteogramLightningLabelPlacement(labelLayout, {
      columnX,
      availableWidth: safeWidth,
      lightningGeometry: lightningGeometry || meteogramLightningGeometry(),
      horizontalShift: 0,
    })
    : (lightningGeometry || meteogramLightningGeometry());
  const lightningBaseAttributes = Number.isFinite(lightning.baseY)
    ? ` data-lightning-base-ft="${lightning.baseFt}" data-lightning-base-y="${lightning.baseY.toFixed(1)}"`
    : "";
  const lightningAnchorToken = lightning.anchorToken
    ? ` data-lightning-anchor-token="${escapeMarkup(lightning.anchorToken)}"`
    : "";
  const lightningOffsetX = Number.isFinite(Number(lightning.offsetX)) ? Number(lightning.offsetX) : 0;
  const lightningLeft = lightningOffsetX + LIGHTNING_PATH_LEFT;
  const lightningRight = lightningOffsetX + LIGHTNING_PATH_RIGHT;
  const thunder = phenomenon.thunder && renderThunder && safeWidth >= 15
    ? `<path class="aviation-meteogram-atmosphere-lightning" data-weather-lightning="reported-thunder" data-lightning-size="compact" data-lightning-anchor="${lightning.anchor}" data-lightning-placement="${lightning.placement || "generic-atmosphere"}" data-lightning-offset-x="${lightningOffsetX.toFixed(1)}" data-lightning-left="${lightningLeft.toFixed(1)}" data-lightning-right="${lightningRight.toFixed(1)}" data-lightning-start-y="${lightning.startY.toFixed(1)}" data-lightning-tip-y="${lightning.tipY.toFixed(1)}" data-lightning-path-height="${lightning.pathHeight || LIGHTNING_PATH_HEIGHT}"${lightningBaseAttributes}${lightningAnchorToken} aria-hidden="true" d="M${(lightningOffsetX + 2).toFixed(1)} ${lightning.startY.toFixed(1)}l-4 7h3l-2 6 8-9h-3l3-4Z"/>`
    : "";
  return `<g class="aviation-meteogram-atmosphere-phenomenon${phenomenon.vicinity ? " aviation-meteogram-atmosphere-vicinity" : ""}${phenomenon.showers ? " aviation-meteogram-atmosphere-showers" : ""}${phenomenon.conditional ? " aviation-meteogram-atmosphere-conditional" : ""}" data-weather-code="${escapeMarkup(phenomenon.code)}" data-weather-density="${phenomenon.density}" data-weather-provenance="${escapeMarkup(phenomenon.provenance)}" data-weather-zone-top="${WEATHER_OVERLAY_ZONE_TOP}" data-weather-zone-bottom="${WEATHER_OVERLAY_ZONE_BOTTOM}" aria-hidden="true">
    ${obscuration}${rain}${drizzle}${snow}${pellets}${ice}${thunder}
  </g>`;
}

function atmosphericWeatherMarkup(observation, width, cloudMaximumFt = 10000, {
  labelLayout = [],
  columnX = 0,
  densityMode = "WIDE",
  lightningGeometry: requestedLightningGeometry = null,
  renderThunder = true,
} = {}) {
  const scene = meteogramWeatherSceneDefinition(observation);
  if (!scene.codes.length) return "";
  const lightningGeometry = scene.thunder
    ? requestedLightningGeometry || meteogramLightningGeometry(observation, cloudMaximumFt)
    : null;
  const firstThunderIndex = scene.phenomena.findIndex((phenomenon) => phenomenon.thunder);
  const accessible = `${scene.groups.map((group) => `${group.provenance}: ${group.phenomena.map((phenomenon) => phenomenon.meaning).join(", ")}`).join("; ")} · qualitative weather illustration; no precipitation amount or producing cloud layer is inferred`;
  return `<g class="aviation-meteogram-atmosphere" data-weather-codes="${escapeMarkup(scene.codes.join(" "))}" data-weather-density="${scene.density}" data-cloud-density-mode="${densityMode}" role="img" aria-label="${escapeMarkup(accessible)}">
    <title>${escapeMarkup(accessible)}</title>${scene.phenomena.map((phenomenon, index) => atmosphericPhenomenonMarkup(phenomenon, width, { lightningGeometry, labelLayout, columnX, renderThunder: renderThunder && index === firstThunderIndex })).join("")}
  </g>`;
}

function skyStatusMarkup(observation, width) {
  const clouds = observation?.clouds || {};
  if (!clouds.clear && !clouds.cavok) return "";
  const rawCode = clouds.cavok ? "CAVOK" : String(clouds.display || "CLR").toUpperCase();
  const label = clouds.cavok
    ? "CAVOK reported; visibility and significant-weather criteria met, not a literal clear-sky report"
    : `${rawCode} reported; no cloud deck is inferred`;
  return `<g class="aviation-meteogram-sky-status aviation-meteogram-sky-status-${clouds.cavok ? "cavok" : "clear"}" data-sky-status="${escapeMarkup(rawCode)}" role="img" aria-label="${escapeMarkup(label)}">
    <title>${escapeMarkup(label)}</title>
  </g>`;
}

function cloudAccessibleText(clouds = {}) {
  const layerText = (clouds.layers || []).map((layer) => {
    const cover = { FEW: "FEW CLOUD", SCT: "SCATTERED CLOUD", BKN: "BROKEN CLOUD", OVC: "OVERCAST", VV: "VERTICAL VISIBILITY" }[layer.cover] || layer.cover || "CLOUD";
    const base = !cloudLayerHasReportedBase(layer)
      ? "BASE NOT REPORTED"
      : `${Number(layer.heightFt).toLocaleString("en-US")} FT AGL`;
    const development = layer.convective === "CB" ? " · CUMULONIMBUS REPORTED" : layer.convective === "TCU" ? " · TOWERING CUMULUS REPORTED" : "";
    return layer.cover === "VV"
      ? `VERTICAL VISIBILITY ${base} IN OBSCURATION`
      : `${cover} BASE ${base}${development} · CLOUD TOP NOT REPORTED`;
  });
  if (layerText.length) return layerText.join("; ");
  if (clouds.cavok) return "CAVOK REPORTED; NOT INTERPRETED AS LITERAL CLEAR SKY";
  if (clouds.clear) return `${clouds.display || "CLEAR"} REPORTED; NO CLOUD DECK INFERRED`;
  return "CLOUD INFORMATION UNAVAILABLE";
}

function visualCeilingLabel(clouds) {
  const value = clouds && typeof clouds === "object" ? clouds : {};
  if (value.ceilingFt !== null && value.ceilingFt !== undefined) {
    return `CIG ${Number(value.ceilingFt).toLocaleString("en-US")} FT`;
  }
  if ((value.layers || []).some((layer) => ["BKN", "OVC", "VV"].includes(layer.cover) && !cloudLayerHasReportedBase(layer))) return "CIG UNKNOWN";
  if (value.cavok) return "CAVOK · NO CIG <5K";
  const clearToken = String(value.display || "").toUpperCase();
  if (clearToken === "NSC") return "NSC · NO SIG CLOUD";
  if (clearToken === "NCD") return "NCD · NO CLOUD DETECTED";
  if (value.clear || (value.layers || []).length) return "NO CIG";
  return "—";
}

function compactCloudHeight(heightFt) {
  const height = Number(heightFt);
  if (!Number.isFinite(height)) return "?";
  if (height < 1000) return String(Math.round(height));
  const thousands = height / 1000;
  return `${Number.isInteger(thousands) ? thousands.toFixed(0) : thousands.toFixed(1)}K`;
}

function cloudCeilingDisplay(clouds, availableWidth, densityMode = "WIDE") {
  const full = visualCeilingLabel(clouds);
  const width = Math.max(0, Number(availableWidth) || 0);
  const dense = densityMode !== "WIDE";
  if (clouds?.ceilingFt !== null && clouds?.ceilingFt !== undefined && Number.isFinite(Number(clouds.ceilingFt))) {
    if (dense) return compactCloudHeight(clouds.ceilingFt);
    if (full.length * 6 + 8 <= width) return full;
    return compactCloudHeight(clouds.ceilingFt);
  }
  if (full.length * 6 + 8 <= width && !dense) return full;
  if (full === "CIG UNKNOWN") return dense || width < 42 ? "?" : "CIG ?";
  if (full.includes("NO CIG")) return width >= 40 ? "NO CIG" : "NONE";
  if (full.startsWith("CAVOK")) return width >= 48 ? "CAVOK" : "CVOK";
  if (full.startsWith("NSC")) return "NSC";
  if (full.startsWith("NCD")) return "NCD";
  return full;
}

function cloudLayerDetailLine(layer = {}) {
  const token = cloudLayerRawToken(layer);
  const hasReportedBase = cloudLayerHasReportedBase(layer);
  if (!hasReportedBase) return `${token} — BASE UNKNOWN`;
  const height = `${Number(layer.heightFt).toLocaleString("en-US")} FT`;
  if (String(layer.cover || "").toUpperCase() === "VV") {
    return `${token} — VERTICAL VISIBILITY ${height} IN OBSCURATION`;
  }
  const development = String(layer.convective || "").toUpperCase() === "CB"
    ? " · CB REPORTED"
    : String(layer.convective || "").toUpperCase() === "TCU"
      ? " · TCU REPORTED"
      : "";
  return `${token} — BASE ${height} AGL${development} · TOP NOT REPORTED`;
}

function cloudDetailConditionLines(label, conditions = {}, { alwaysShowCloud = false, visibilityUnit = "SM" } = {}) {
  const lines = [label];
  const clouds = conditions?.clouds;
  if (clouds) {
    const layers = Array.isArray(clouds.layers) ? clouds.layers : [];
    if (layers.length) lines.push(...layers.map(cloudLayerDetailLine));
    else lines.push(cloudAccessibleText(clouds));
    lines.push(`CEILING: ${visualCeilingLabel(clouds)}`);
  } else if (alwaysShowCloud) {
    lines.push("CLOUD INFORMATION UNAVAILABLE");
  }
  const codes = Array.isArray(conditions?.weatherCodes)
    ? conditions.weatherCodes.map((code) => String(code || "").toUpperCase()).filter(Boolean)
    : [];
  if (codes.length) lines.push(`WEATHER: ${codes.join(" ")}`);
  const visibility = conditions?.visibilitySm !== null && conditions?.visibilitySm !== undefined
    ? formatMeteogramVisibility(conditions, visibilityUnit) : "";
  if (visibility) lines.push(`VIS: ${visibility}`);
  return lines;
}

function cloudBucketDetailText(observation, settings, station) {
  const zuluTime = formatMeteogramTime(timelineTime(observation), { mode: "Z", station });
  const localTime = formatMeteogramTime(timelineTime(observation), { mode: "LOCAL", station });
  const displayedTime = localTime?.zone
    ? `${zuluTime.date} · ${compactTimeText(zuluTime, "Z")} / ${localTime.time} ${localTime.zone}`
    : `${zuluTime.date} · ${compactTimeText(zuluTime, "Z")}`;
  const overlays = forecastOverlays(observation);
  const prevailingLines = cloudDetailConditionLines("PREVAILING", observation, { alwaysShowCloud: true, visibilityUnit: settings.visibilityUnit });
  const overlayLines = overlays.flatMap((entry) => cloudDetailConditionLines(
    visualConditionalTypeLabel(entry),
    entry.conditions || {},
    { visibilityUnit: settings.visibilityUnit },
  ));
  const windKnown = observation?.windSpeedKt !== null && observation?.windSpeedKt !== undefined;
  const windLine = windKnown
    ? `WIND: ${windDirectionLabel(observation)} @ ${formatWind(observation.windSpeedKt, settings.windUnit)}${observation.windGustKt === null || observation.windGustKt === undefined ? "" : `G${formatWind(observation.windGustKt, settings.windUnit)}`} ${settings.windUnit}`
    : "";
  const liquidAmount = finiteAmount(observation?.precipitation?.liquidEquivalentIn);
  const precipitationLine = observation?.precipitation?.liquidTrace
    ? "PRECIP: TRACE"
    : liquidAmount !== null
      ? `PRECIP: ${amountDisplay(liquidAmount)} IN`
      : "";
  return [
    displayedTime,
    String(observation?.reportType || (isForecast(observation) ? "FORECAST" : "OBSERVED")).toUpperCase(),
    ...prevailingLines,
    windLine,
    precipitationLine,
    ...overlayLines,
  ].filter(Boolean).join("\n");
}

function cloudColumnLabelWidth(observation, minimumWidth) {
  const layers = cloudLayersForObservation(observation);
  const texts = [visualCeilingLabel(observation?.clouds)];
  const unknownTexts = [];
  for (const layer of layers) {
    const unknownBase = !cloudLayerHasReportedBase(layer);
    const raw = layer.raw || (unknownBase
      ? `${layer.cover || "UNK"}///`
      : `${layer.cover || "UNK"}${String(Math.round(Number(layer.heightFt) / 100)).padStart(3, "0")}${layer.convective || ""}`);
    const label = `${layer.conditionalLabel ? `${layer.conditionalLabel} ` : ""}${raw}`;
    texts.push(`${label}${unknownBase ? " BASE UNKNOWN" : ""}`);
    if (unknownBase) unknownTexts.push(label);
  }
  if (unknownTexts.length) texts.push(`${unknownTexts.join(" · ")} BASE UNKNOWN`);
  const maximumCharacters = Math.max(0, ...texts.map((text) => String(text || "").length));
  return clamp(Math.max(minimumWidth, maximumCharacters * 6.2 + 16), minimumWidth, 380);
}

function cloudColumnLabelPriority(observation) {
  const layers = cloudLayersForObservation(observation);
  if (layers.some(cloudLayerIsCeiling)) return 1000;
  if (layers.some((layer) => ["BKN", "OVC", "VV"].includes(layer.cover) && !cloudLayerHasReportedBase(layer))) return 950;
  const knownHeights = layers
    .filter((layer) => layer.heightFt !== null && layer.heightFt !== undefined && layer.heightFt !== "")
    .map((layer) => Number(layer.heightFt))
    .filter(Number.isFinite);
  if (knownHeights.length) return 700 - Math.min(...knownHeights) / 100000;
  return observation?.clouds?.cavok ? 400 : 300;
}

export function meteogramCloudColumnLabelMask(timeline, xPositions, minimumWidth = 56) {
  const observations = Array.isArray(timeline) ? timeline : [];
  const positions = Array.isArray(xPositions) ? xPositions : [];
  const visible = observations.map(() => false);
  const candidates = observations.map((observation, index) => ({
    index,
    priority: cloudColumnLabelPriority(observation),
    x: Number(positions[index]),
    halfWidth: cloudColumnLabelWidth(observation, minimumWidth) / 2,
  })).filter((candidate) => Number.isFinite(candidate.x));
  candidates.sort((left, right) => right.priority - left.priority || right.index - left.index);
  const selected = [];
  for (const candidate of candidates) {
    if (selected.some((other) => Math.abs(other.x - candidate.x) < other.halfWidth + candidate.halfWidth)) continue;
    visible[candidate.index] = true;
    selected.push(candidate);
  }
  return visible;
}

// Keep the same continuous time scale and native scrollbar for a month of
// data. Only materialize the surrounding SVG columns. One extra sample on
// each edge preserves connector breaks and the widths of irregular cells.
export function meteogramHistorySlice(model, dimensions, left) {
  if (!model.historyWindow || model.timeline.length <= 96) return null;
  const { xPositions, cellBounds, viewportWidth, plotLeft, firstTime, lastTime } = dimensions;
  const buffer = Math.max(viewportWidth, 600);
  const low = left + plotLeft - buffer, high = left + viewportWidth + buffer;
  let first = 0;
  while (first + 1 < xPositions.length && xPositions[first + 1] < low) first++;
  let last = first;
  while (last + 1 < xPositions.length && xPositions[last] < high) last++;
  const timeline = model.timeline.slice(first, last + 1);
  const within = (interval) => {
    const a = dimensions.xForTime(interval.validStartZ || interval.validEndZ);
    const b = dimensions.xForTime(interval.validEndZ);
    return a <= high && b >= low;
  };
  return {
    left,
    buffer,
    model: {
      ...model, timeline, observations: timeline,
      observedPrecipitationIntervals: model.observedPrecipitationIntervals.filter(within),
      observedSnowDepthIncreaseIntervals: model.observedSnowDepthIncreaseIntervals.filter(within),
    },
    dimensions: {
      ...dimensions, xPositions: xPositions.slice(first, last + 1),
      cellBounds: cellBounds.slice(first, last + 1),
    },
    timeBounds: { startZ: new Date(firstTime).toISOString(), endZ: new Date(lastTime).toISOString() },
  };
}

function historyGapLabels(model, dimensions, settings) {
  if (!model.historyWindow) return "";
  const points = model.timeline;
  const labels = [];
  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1].observedZ, end = points[i].observedZ;
    if (Date.parse(end) - Date.parse(start) <= MAX_CONNECTOR_GAP_MS) continue;
    const x = dimensions.xPositions[i - 1];
    const width = dimensions.xPositions[i] - x;
    const count = Math.max(1, Math.floor(width / 220));
    for (let j = 0; j < count; j++) {
      const fraction = (j + .5) / count;
      const time = formatMeteogramTime(Date.parse(start) + (Date.parse(end) - Date.parse(start)) * fraction,
        { mode: settings.timeMode, station: model.station });
      labels.push(`<g class="aviation-meteogram-time" data-history-gap="${escapeMarkup(start + "/" + end)}" transform="translate(${(x + width * fraction).toFixed(1)} 0)">
        <text x="0" y="22">GAP</text>
        <text class="aviation-meteogram-time-zone" x="0" y="39">${escapeMarkup(time.date + " " + time.zone)}</text>
      </g>`);
    }
  }
  return labels.join("");
}

export function buildMeteogramSvgMarkup(model, settings = {}, {
  viewportWidth = 1100,
  labelLayout: requestedLabelLayout = null,
  timeBounds = null,
  scaleOverrides = null,
  idPrefix: requestedIdPrefix = "aviationMeteogram",
  pixelsPerHour = null,
  printMode = false,
} = {}) {
  const timeline = Array.isArray(model?.timeline) && model.timeline.length
    ? model.timeline
    : Array.isArray(model?.observations) ? model.observations : [];
  const boundedTimes = [timeBounds?.startZ, timeBounds?.endZ].filter(Boolean);
  const intervalTimes = intervalExtraTimes(model);
  if (!timeline.length && !intervalTimes.length) return "";
  const normalizedSettings = normalizedMeteogramSettings(settings, model);
  const observedCount = timeline.findIndex(isForecast) < 0 ? timeline.length : timeline.findIndex(isForecast);
  const hasForecastIntervals = [model?.forecastPrecipitationIntervals, model?.forecastSnowfallIntervals]
    .some((values) => Array.isArray(values) && values.length > 0);
  const hasForecast = observedCount < timeline.length || hasForecastIntervals;
  const forecastSources = meteogramForecastSourceState(model);
  const labelLayout = requestedLabelLayout || meteogramRowLabelLayout(normalizedSettings, viewportWidth, {
    hasForecast,
    hasGfsPressure: forecastSources.hasGfsPressure,
    compact: Number(viewportWidth) <= 768,
  });
  const dimensions = meteogramDimensions(timeline, viewportWidth, {
    extraTimes: [...intervalTimes, ...boundedTimes],
    labelWidth: labelLayout.width,
    pixelsPerHour,
  });
  const { labelWidth, axisWidth, plotLeft, columnWidth, width, height, xPositions, cellBounds } = dimensions;
  const hasValidTimelineTime = timeline.some((observation) => Number.isFinite(Date.parse(timelineTime(observation))))
    || boundedTimes.some((value) => Number.isFinite(Date.parse(value)));
  const solarEvents = hasValidTimelineTime
    ? meteogramSolarEvents(new Date(dimensions.firstTime), new Date(dimensions.lastTime), { station: model.station })
    : [];
  const rows = METEOGRAM_ROWS;
  const xAt = (index) => xPositions[index];
  const cellWidthAt = (index) => Math.max(0, cellBounds[index].right - cellBounds[index].left);
  const densityLayout = meteogramDensityLayout(timeline, xPositions, cellBounds);
  const timeLabelMask = meteogramTimeLabelMask(timeline, xPositions, densityLayout, model.historyWindow ? 70 : undefined);
  const visualLabelMask = meteogramVisualLabelMask(timeline, xPositions);
  const weatherLabelMask = meteogramWeatherLabelMask(timeline, xPositions);
  const windLabelMask = meteogramSeriesLabelMask(timeline, xPositions, (observation) => (
    observation?.windGustKt ?? observation?.windSpeedKt
  ), { minimumDistance: 64, densityLayout });
  const pressureLabelMask = meteogramSeriesLabelMask(timeline, xPositions, (observation) => observation?.pressureInHg, {
    minimumDistance: 52,
    densityLayout,
  });
  const visibilityLabelMask = meteogramSeriesLabelMask(timeline, xPositions, (observation) => observation?.visibilitySm, {
    minimumDistance: 46,
    preferMinimum: true,
    densityLayout,
  });
  const dividerTime = model.dividerZ || timeline[observedCount]?.validZ;
  const dividerTimestamp = Date.parse(dividerTime);
  const dividerX = hasForecast
    ? dimensions.xForTime(dividerTime)
    : width;
  const showNowDivider = hasForecast && (
    !timeBounds
    || !Number.isFinite(dividerTimestamp)
    || (dividerTimestamp >= Date.parse(timeBounds.startZ) && dividerTimestamp < Date.parse(timeBounds.endZ))
  );
  const idPrefix = String(requestedIdPrefix || "aviationMeteogram").replace(/[^A-Za-z0-9_-]/g, "") || "aviationMeteogram";

  const temperatureGeometry = meteogramTemperatureGeometry(model, normalizedSettings, dimensions, {
    range: scaleOverrides?.temperatureRange,
  });
  const tempPoints = temperatureGeometry.temperaturePoints;
  const dewPoints = temperatureGeometry.dewPointPoints;
  const windSpeedGeometry = meteogramWindSpeedGeometry(model, normalizedSettings, dimensions, {
    maximumKt: scaleOverrides?.windMaximumKt,
  });
  const gustLabelMask = meteogramGustLabelMask(windSpeedGeometry.gustPoints);

  const pressureRange = validScaleRange(scaleOverrides?.pressureRange)
    || usableRange(timeline.map((observation) => observation.pressureInHg), {
      minimumSpan: pressureScaleMinimumSpan(timeline),
      padding: 0.18,
    });
  const pressurePoints = timeline.map((observation, index) => {
    const y = scaledY(observation.pressureInHg, pressureRange, rows.pressure.top + 34, rows.pressure.bottom - 12);
    return y === null ? null : { x: xAt(index), y };
  });

  const visibilityRange = validScaleRange(scaleOverrides?.visibilityRange)
    || usableRange(timeline.map((observation) => observation.visibilitySm), { minimumSpan: 3, padding: 0.05 });
  if (!validScaleRange(scaleOverrides?.visibilityRange)) visibilityRange.minimum = Math.min(0, visibilityRange.minimum);
  const visibilityPoints = timeline.map((observation, index) => {
    const y = scaledY(observation.visibilitySm, visibilityRange, rows.visibility.top + 35, rows.visibility.bottom - 11);
    return y === null ? null : { x: xAt(index), y };
  });

  const horizontalLines = Object.values(rows).map((row) => `<line class="aviation-meteogram-grid-line" x1="0" y1="${row.bottom}" x2="${width}" y2="${row.bottom}"/>`).join("");
  const denseClusterBandMarkup = densityLayout.clusters.map((cluster) => {
    const centerX = (cluster.left + cluster.right) / 2;
    return `<g class="aviation-meteogram-dense-cluster" data-dense-cluster-id="${cluster.id}" data-cluster-start-index="${cluster.startIndex}" data-cluster-end-index="${cluster.endIndex}" data-cluster-start-z="${escapeMarkup(cluster.firstTimeZ)}" data-cluster-end-z="${escapeMarkup(cluster.lastTimeZ)}" data-cluster-report-count="${cluster.reportCount}" data-cluster-speci-count="${cluster.speciCount}">
      <title>${escapeMarkup(`${cluster.firstTimeZ} through ${cluster.lastTimeZ} · ${cluster.reportCount} exact reports (${cluster.speciCount} SPECI) · display cluster only; observations remain separate`)}</title>
      <rect class="aviation-meteogram-dense-cluster-fill" x="${cluster.left.toFixed(1)}" y="0" width="${Math.max(1, cluster.right - cluster.left).toFixed(1)}" height="${height}"/>
      <line class="aviation-meteogram-dense-cluster-edge" x1="${cluster.left.toFixed(1)}" y1="0" x2="${cluster.left.toFixed(1)}" y2="${height}"/>
      <line class="aviation-meteogram-dense-cluster-edge" x1="${cluster.right.toFixed(1)}" y1="0" x2="${cluster.right.toFixed(1)}" y2="${height}"/>
      <text class="aviation-meteogram-dense-cluster-label" x="${centerX.toFixed(1)}" y="51">${escapeMarkup(`STORM / SPECI ×${cluster.speciCount}`)}</text>
    </g>`;
  }).join("");
  const boundaryXs = !timeline.length && boundedTimes.length
    ? boundedTimes.map((value) => dimensions.xForTime(value))
    : [];
  const verticalLines = timeline.map((_, index) => {
    const x = xAt(index);
    const cluster = densityLayout.clusterByIndex[index];
    return `<line class="aviation-meteogram-time-line${cluster ? " aviation-meteogram-time-line-dense" : ""}" data-time-tick-index="${index}" data-time-x="${x.toFixed(1)}" data-time-z="${escapeMarkup(timelineTime(timeline[index]))}"${cluster ? ` data-dense-cluster-id="${cluster.id}"` : ""} x1="${x.toFixed(1)}" y1="0" x2="${x.toFixed(1)}" y2="${cluster ? rows.time.bottom : height}"/>`;
  }).join("") + boundaryXs.map((x) => `<line class="aviation-meteogram-time-line aviation-meteogram-time-boundary" x1="${x.toFixed(1)}" y1="0" x2="${x.toFixed(1)}" y2="${height}"/>`).join("")
    + `<line class="aviation-meteogram-time-line" x1="${width.toFixed(1)}" y1="0" x2="${width.toFixed(1)}" y2="${height}"/>`;
  const solarLineMarkup = solarEvents.map((event) => {
    const x = dimensions.xForTime(event.timestamp);
    const title = solarEventAccessibleLabel(event, model.station);
    return `<g class="aviation-meteogram-solar-event aviation-meteogram-solar-event-${event.type}" data-solar-event="${event.type}" data-event-z="${event.timestamp}" data-event-local-date="${event.localDate}" data-event-x="${x.toFixed(1)}">
      <title>${escapeMarkup(title)}</title>
      <line class="aviation-meteogram-solar-line" x1="${x.toFixed(1)}" y1="18" x2="${x.toFixed(1)}" y2="${height}"/>
    </g>`;
  }).join("");
  const solarLabelMarkup = solarEvents.map((event) => {
    const x = dimensions.xForTime(event.timestamp);
    return `<g class="aviation-meteogram-solar-label aviation-meteogram-solar-label-${event.type}" data-solar-label="${event.type}" transform="translate(${x.toFixed(1)} 0)" aria-hidden="true">
      <rect x="-30" y="2" width="60" height="14" rx="3"/>
      <text x="0" y="12">${event.type.toUpperCase()}</text>
    </g>`;
  }).join("");

  let previousVisibleTime = null;
  const timeMarkup = timeline.map((observation, index) => {
    const time = formatMeteogramTime(timelineTime(observation), { mode: normalizedSettings.timeMode, station: model.station });
    const showDate = model.historyWindow || !previousVisibleTime || previousVisibleTime.date !== time.date;
    const atDivider = hasForecast && index === observedCount;
    const nearSolar = model.historyWindow && solarEvents.some(event => Math.abs(dimensions.xForTime(event.timestamp) - xAt(index)) < 56);
    if (timeLabelMask[index]) previousVisibleTime = time;
    const cluster = densityLayout.clusterByIndex[index];
    return `<g class="aviation-meteogram-time${isForecast(observation) ? " aviation-meteogram-time-forecast" : ""}${atDivider ? " aviation-meteogram-time-at-divider" : ""}${timeLabelMask[index] ? "" : " aviation-meteogram-label-suppressed"}" data-time-label-index="${index}" data-time-label-visible="${timeLabelMask[index]}" data-time-x="${xAt(index).toFixed(1)}" data-time-z="${escapeMarkup(timelineTime(observation))}"${cluster ? ` data-dense-cluster-id="${cluster.id}"` : ""} transform="translate(${xAt(index).toFixed(1)} 0)">
      <title>${escapeMarkup(`${compactTimeText(time, normalizedSettings.timeMode)} · exact ${String(observation?.reportType || "observation").toUpperCase()}`)}</title>
      ${timeLabelMask[index] ? `
      <text x="0" y="${atDivider || nearSolar ? 34 : 22}">${escapeMarkup(compactTimeText(time, normalizedSettings.timeMode))}</text>
      <text class="aviation-meteogram-time-zone" x="0" y="${atDivider || nearSolar ? 49 : 39}">${escapeMarkup(showDate ? `${time.date}${normalizedSettings.timeMode === "Z" ? " UTC" : ` ${time.zone}`}` : normalizedSettings.timeMode === "Z" ? "UTC" : time.zone)}</text>` : ""}
    </g>`;
  }).join("");
  const boundaryTimeMarkup = !timeline.length
    ? boundedTimes.map((value, index) => {
      const time = formatMeteogramTime(value, { mode: normalizedSettings.timeMode, station: model.station });
      const x = dimensions.xForTime(value);
      return `<g class="aviation-meteogram-time aviation-meteogram-time-boundary-label" transform="translate(${x.toFixed(1)} 0)">
        <text x="0" y="22">${escapeMarkup(compactTimeText(time, normalizedSettings.timeMode))}</text>
        <text class="aviation-meteogram-time-zone" x="0" y="39">${escapeMarkup(`${time.date}${normalizedSettings.timeMode === "Z" ? " UTC" : ` ${time.zone}`}${index ? " END" : " START"}`)}</text>
      </g>`;
    }).join("")
    : "";

  const weatherMarkup = timeline.map((observation, index) => {
    const bounds = cellBounds[index];
    const presentation = weatherColumnPresentation(observation);
    const weatherCategory = meteogramWeatherVisualCategory(observation, presentation);
    const cluster = densityLayout.clusterByIndex[index];
    const clusterSummaryIndex = cluster?.thunderRepresentativeIndex ?? cluster?.representativeIndex;
    const clusterSummary = Boolean(cluster && clusterSummaryIndex === index);
    const showWeather = cluster ? clusterSummary : weatherLabelMask[index];
    const displayX = clusterSummary ? (cluster.left + cluster.right) / 2 : xAt(index);
    const weatherLabel = clusterSummary && cluster.thunderIndexes.length
      ? `TS ×${cluster.thunderIndexes.length}`
      : weatherColumnLabel(observation);
    const weatherWidth = Math.max(12, Math.min(
      weatherLabelWidth(weatherLabel), (displayX - plotLeft) * 2, (width - displayX) * 2,
      clusterSummary ? cluster.right - cluster.left : Infinity,
    ) - 4);
    const labelFit = weatherLabel.length * 5.2 > weatherWidth ? ` textLength="${weatherWidth}" lengthAdjust="spacingAndGlyphs"` : "";
    const title = clusterSummary
      ? `${cluster.firstTimeZ} through ${cluster.lastTimeZ} · shared dense-cluster weather cue · ${columnTitle(observation, normalizedSettings)}`
      : columnTitle(observation, normalizedSettings);
    return `<g class="aviation-meteogram-observation${isForecast(observation) ? " aviation-meteogram-forecast-column" : ""}${clusterSummary ? " aviation-meteogram-weather-cluster-summary" : ""}${showWeather ? "" : " aviation-meteogram-label-suppressed"}" data-weather-label-visible="${showWeather}" data-weather-source-x="${xAt(index).toFixed(1)}" data-weather-display-x="${displayX.toFixed(1)}"${clusterSummary ? ` data-weather-cluster-summary="true" data-dense-cluster-id="${cluster.id}" data-weather-cluster-report-count="${cluster.reportCount}" data-weather-cluster-thunder-count="${cluster.thunderIndexes.length}"` : ""} transform="translate(${displayX.toFixed(1)} 0)">
    <title>${escapeMarkup(title)}</title>
    <rect class="aviation-meteogram-column-hover" x="${(bounds.left - displayX).toFixed(1)}" y="0" width="${cellWidthAt(index).toFixed(1)}" height="${height}"/>
    ${showWeather ? `${isForecast(observation) ? `<text class="aviation-meteogram-forecast-tag" x="0" y="65">${observation.becoming?.length ? "BECMG" : escapeMarkup(forecastBucketVisualSourceLabel(observation))}</text>` : ""}
    ${weatherIconMarkup(observation, presentation, weatherCategory, model.station, weatherWidth)}
    <text class="aviation-meteogram-weather-code" x="0" y="109"${labelFit}>${escapeMarkup(weatherLabel)}</text>` : ""}
  </g>`;
  }).join("");

  const temperatureValuesMarkup = timeline.map((observation, index) => visualLabelMask[index]
    ? `<text class="aviation-meteogram-temperature-value${isForecast(observation) ? " aviation-meteogram-value-forecast" : ""}" x="${xAt(index).toFixed(1)}" y="${rows.temperature.top + 29}">${escapeMarkup(formatTemperature(observation.temperatureC, normalizedSettings.temperatureUnit))}</text>`
    : "").join("");
  const dewPointValuesMarkup = timeline.map((observation, index) => visualLabelMask[index]
    ? `<text class="aviation-meteogram-dew-point-value${isForecast(observation) ? " aviation-meteogram-value-forecast" : ""}" x="${xAt(index).toFixed(1)}" y="${rows.dewPoint.top + 29}">${escapeMarkup(formatTemperature(observation.dewPointC, normalizedSettings.temperatureUnit))}</text>`
    : "").join("");

  const windMarkup = timeline.map((observation, index) => {
    const x = xAt(index);
    const direction = windDirectionLabel(observation);
    const rotation = meteogramWindArrowRotation(observation.windDirectionDeg);
    const speed = formatWind(observation.windSpeedKt, normalizedSettings.windUnit);
    const gust = observation.windGustKt === null || observation.windGustKt === undefined
      ? ""
      : `G${formatWind(observation.windGustKt, normalizedSettings.windUnit)}`;
    const calm = Number(observation.windSpeedKt) === 0
      && observation.windSpeedKt !== null && observation.windSpeedKt !== undefined;
    const directional = observation.windDirectionDeg !== null
      && observation.windDirectionDeg !== undefined
      && !observation.windVariable
      && Number(observation.windSpeedKt) > 0;
    const conditionalWindEntries = forecastOverlays(observation).filter(entry => entry.conditions?.windSpeedKt != null);
    const conditionalWindLines = conditionalWindEntries.flatMap((entry) => {
      const value = entry.conditions || {};
      if (value.windSpeedKt === null || value.windSpeedKt === undefined) return [];
      return [`${visualConditionalTypeLabel(entry)} ${windDirectionLabel(value)} ${formatWind(value.windSpeedKt, normalizedSettings.windUnit)} ${normalizedSettings.windUnit}${value.windGustKt === null || value.windGustKt === undefined ? "" : ` G${formatWind(value.windGustKt, normalizedSettings.windUnit)}`}`];
    });
    const conditionalWind = conditionalWindLines.join(" · ");
    const oneConditional = conditionalWindEntries.length === 1 ? conditionalWindEntries[0] : null;
    const conditionalHeading = oneConditional ? `${visualConditionalTypeLabel(oneConditional)} ${windDirectionLabel(oneConditional.conditions)}` : "";
    const conditionalSpeed = oneConditional ? `${formatWind(oneConditional.conditions.windSpeedKt, normalizedSettings.windUnit)}${oneConditional.conditions.windGustKt == null ? "" : ` G${formatWind(oneConditional.conditions.windGustKt, normalizedSettings.windUnit)}`} ${normalizedSettings.windUnit}` : "";
    const groupMiddle = Math.ceil(conditionalWindLines.length / 2);
    const groupedWindLines = [conditionalWindLines.slice(0, groupMiddle).join(" · "), conditionalWindLines.slice(groupMiddle).join(" · ")].filter(Boolean);
    const conditionalTextWidth = Math.max(16, Math.min(x - cellBounds[index].left, cellBounds[index].right - x) * 2 - 8);
    const conditionalWindMarkup = oneConditional
      ? `<text class="aviation-meteogram-conditional-value" data-wind-qualifier="heading" x="0" y="${rows.wind.bottom - 18}">${escapeMarkup(conditionalHeading)}</text><text class="aviation-meteogram-conditional-value" data-wind-qualifier="speed" x="0" y="${rows.wind.bottom - 6}">${escapeMarkup(conditionalSpeed)}</text>`
      : groupedWindLines.map((line, lineIndex) => `<text class="aviation-meteogram-conditional-value" data-wind-qualifier="group" x="0" y="${rows.wind.bottom - 18 + lineIndex * 12}"${line.length * 4.8 > conditionalTextWidth ? ` textLength="${conditionalTextWidth.toFixed(1)}" lengthAdjust="spacingAndGlyphs"` : ""}>${escapeMarkup(line)}</text>`).join("");
    const firstLine = calm ? "CALM" : direction;
    const speedLine = calm ? "" : `${speed} ${normalizedSettings.windUnit}`;
    const showLabel = windLabelMask[index];
    return `<g class="aviation-meteogram-wind-block${isForecast(observation) ? " aviation-meteogram-wind-forecast" : ""}${showLabel ? "" : " aviation-meteogram-label-suppressed"}" data-wind-label-visible="${showLabel}" aria-label="${escapeMarkup(conditionalWind ? `Conditional wind: ${conditionalWind}` : "Prevailing wind")}" transform="translate(${x.toFixed(1)} 0)">
      ${directional ? `<g class="aviation-meteogram-wind-arrow${showLabel ? "" : " aviation-meteogram-wind-arrow-exact-compact"}" data-wind-arrow-index="${index}" data-wind-arrow-x="${x.toFixed(1)}" aria-hidden="true" transform="translate(${showLabel ? -25 : 0} ${rows.wind.top + 25}) rotate(${rotation})${showLabel ? "" : " scale(.58)"}"><path d="M0 8V-8M0-8L-4-3M0-8L4-3"/></g>` : ""}
      ${showLabel ? `
      <text class="aviation-meteogram-wind-heading" x="${directional ? 7 : 0}" y="${rows.wind.top + 29}">${escapeMarkup(firstLine)}</text>
      ${speedLine ? `<text class="aviation-meteogram-wind-speed" x="0" y="${rows.wind.top + 51}">${escapeMarkup(speedLine)}</text>` : ""}
      ${gust ? `<text class="aviation-meteogram-wind-gust" x="0" y="${rows.wind.top + 69}">${escapeMarkup(gust)}</text>` : ""}
      ${conditionalWindMarkup}` : ""}
    </g>`;
  }).join("");

  const windSpeedTickMarkup = windSpeedGeometry.ticks.map((tick) => `<g class="aviation-meteogram-wind-speed-tick" data-speed-kt="${tick.valueKt}" data-speed-display="${tick.value}">
    <line x1="${plotLeft}" y1="${tick.y.toFixed(1)}" x2="${width}" y2="${tick.y.toFixed(1)}"/>
    <text x="${labelWidth + 4}" y="${(tick.y - 2).toFixed(1)}">${escapeMarkup(tick.label)}</text>
  </g>`).join("");
  const windSpeedMarkersMarkup = timeline.map((observation, index) => {
    const sustained = windSpeedGeometry.sustainedPoints[index];
    const gust = windSpeedGeometry.gustPoints[index];
    if (!sustained && !gust) return "";
    const bounds = cellBounds[index];
    const tooltip = windSpeedTooltipText(observation, normalizedSettings);
    const gustLabel = gust ? `G${formatWind(gust.valueKt, normalizedSettings.windUnit)}` : "";
    const gustLabelY = gust
      ? gust.y - 13 >= rows.windSpeed.top ? gust.y - 5 : gust.y + 11
      : null;
    const forecastClass = isForecast(observation) ? " aviation-meteogram-wind-speed-sample-forecast" : " aviation-meteogram-wind-speed-sample-observed";
    return `<g class="aviation-meteogram-wind-speed-sample${forecastClass}" data-wind-speed-sample="${index}" data-tooltip-x="${xAt(index).toFixed(1)}" data-wind-tooltip="${multilineAttribute(tooltip)}"${printMode ? "" : ` tabindex="0" role="img" aria-label="${escapeMarkup(tooltip.replace(/\n/g, " · "))}" aria-describedby="${idPrefix}WindTooltip"`} transform="translate(${xAt(index).toFixed(1)} 0)">
      <title>${escapeMarkup(tooltip)}</title>
      <rect class="aviation-meteogram-wind-speed-hit" x="${(bounds.left - xAt(index)).toFixed(1)}" y="${rows.windSpeed.top}" width="${cellWidthAt(index).toFixed(1)}" height="${rows.windSpeed.bottom - rows.windSpeed.top}"/>
      ${gust && sustained ? `<line class="aviation-meteogram-wind-gust-whisker" data-sustained-kt="${sustained.valueKt}" data-gust-kt="${gust.valueKt}" x1="0" y1="${sustained.y.toFixed(1)}" x2="0" y2="${gust.y.toFixed(1)}"/>` : ""}
      ${sustained ? `<circle class="aviation-meteogram-wind-sustained-marker" data-speed-kt="${sustained.valueKt}" cx="0" cy="${sustained.y.toFixed(1)}" r="${isForecast(observation) ? "2.1" : "2.7"}"/>` : ""}
      ${gust ? `<line class="aviation-meteogram-wind-gust-marker aviation-meteogram-wind-gust-cap" data-gust-kt="${gust.valueKt}" x1="-4.5" y1="${gust.y.toFixed(1)}" x2="4.5" y2="${gust.y.toFixed(1)}"/>` : ""}
      ${gust && gustLabelMask[index] ? `<text class="aviation-meteogram-wind-gust-label" data-gust-label-kt="${gust.valueKt}" x="0" y="${gustLabelY.toFixed(1)}">${escapeMarkup(gustLabel)}</text>` : ""}
    </g>`;
  }).join("");
  const windSpeedSeriesMarkup = `<g class="aviation-meteogram-wind-speed-series" data-domain-min-kt="${windSpeedGeometry.range.minimum}" data-domain-max-kt="${windSpeedGeometry.range.maximum}" data-display-unit="${windSpeedGeometry.unit}" aria-label="Sustained wind solid line with reported gust caps and sustained-to-gust whiskers where sustained wind is available; adjacent gusts use a dashed connection on one zero-based ${windSpeedGeometry.unit} speed scale">
    ${windSpeedTickMarkup}
    ${trendSeriesMarkup(windSpeedGeometry.sustainedPoints, timeline, "aviation-meteogram-wind-sustained-line")}
    ${trendSeriesMarkup(windSpeedGeometry.gustPoints, timeline, "aviation-meteogram-wind-gust-line", { minimumPoints: 2 })}
    ${windSpeedMarkersMarkup}
  </g>`;

  const firstGfsPressureIndex = timeline.findIndex((observation, index) => (
    forecastBucketHasGfsPressure(observation) && pressureLabelMask[index]
  ));
  const pressureValuesMarkup = timeline.map((observation, index) => {
    if (!pressureLabelMask[index]) return "";
    const referenceTag = index === firstGfsPressureIndex
      ? `<text class="aviation-meteogram-pressure-reference" x="${xAt(index).toFixed(1)}" y="${rows.pressure.top + 12}">FCST MSLP</text>`
      : "";
    const valueY = firstGfsPressureIndex >= 0 ? rows.pressure.top + 27 : rows.pressure.top + 23;
    return `${referenceTag}<text class="aviation-meteogram-pressure-value${isForecast(observation) ? " aviation-meteogram-value-forecast" : ""}" x="${xAt(index).toFixed(1)}" y="${valueY}">${escapeMarkup(observation.pressureInHg === null ? "—" : fixed(observation.pressureInHg, 2))}</text>`;
  }).join("");

  const cloudScale = meteogramCloudScaleDefinition(timeline, {
    maximumFt: scaleOverrides?.cloudMaximumFt,
  });
  const ceilingProfile = meteogramCeilingProfileGeometry(timeline, xPositions, cloudScale.maximumFt);
  const ceilingLabelMask = meteogramSeriesLabelMask(timeline, xPositions, (observation) => observation?.clouds?.ceilingFt, {
    minimumDistance: 40,
    preferMinimum: true,
    densityLayout,
  });
  const ceilingProfileMarkup = `<g class="aviation-meteogram-ceiling-profile" aria-label="Discrete exact ceiling profile; breaks mean no reported ceiling">
    ${ceilingProfile.segments.map((segment) => `<path class="aviation-meteogram-ceiling-profile-line${segment.forecast ? " aviation-meteogram-ceiling-profile-line-forecast" : ""}" data-ceiling-profile-start-index="${segment.startIndex}" data-ceiling-profile-end-index="${segment.endIndex}" data-ceiling-profile-start-z="${escapeMarkup(segment.startTimeZ)}" data-ceiling-profile-end-z="${escapeMarkup(segment.endTimeZ)}" data-ceiling-profile-from-ft="${segment.fromFt}" data-ceiling-profile-to-ft="${segment.toFt}" d="${segment.path}"/>`).join("")}
    ${ceilingProfile.points.map((point, index) => point
      ? `<circle class="aviation-meteogram-ceiling-profile-point${point.forecast ? " aviation-meteogram-ceiling-profile-point-forecast" : ""}" data-ceiling-profile-index="${point.index}" data-ceiling-profile-x="${point.x.toFixed(1)}" data-ceiling-profile-y="${point.y.toFixed(1)}" data-ceiling-profile-ft="${point.ceilingFt}" data-ceiling-profile-time-z="${escapeMarkup(point.timeZ)}" cx="${point.x.toFixed(1)}" cy="${point.y.toFixed(1)}" r="2.8"><title>${escapeMarkup(`${point.timeZ} · ceiling ${point.ceilingFt.toLocaleString("en-US")} FT AGL`)}</title></circle>`
      : `<g class="aviation-meteogram-ceiling-profile-break" data-ceiling-profile-index="${index}" data-ceiling-profile-time-z="${escapeMarkup(timelineTime(timeline[index]))}" data-ceiling-state="NO_CIG"/>`).join("")}
  </g>`;
  const cloudAxisBoundary = plotLeft;
  const cloudTickLayout = meteogramCloudTickLayout(cloudScale.ticks, cloudScale.maximumFt);
  const cloudTickGridMarkup = cloudTickLayout.map(({ value: tick, y }) => `<g class="aviation-meteogram-cloud-altitude-tick" data-cloud-grid-ft="${tick}">
    <line x1="${cloudAxisBoundary}" y1="${y.toFixed(1)}" x2="${width}" y2="${y.toFixed(1)}"/>
  </g>`).join("");
  const cloudTextPositions = timeline.map((_, index) => {
    const cellLeft = Math.max(cloudAxisBoundary, cellBounds[index].left);
    const cellRight = Math.min(width, cellBounds[index].right);
    const padding = cloudCellPadding(cellRight - cellLeft);
    return clamp(xAt(index), cellLeft + padding, cellRight - padding);
  });
  const cloudArtworkMarkup = [];
  const cloudTextMarkup = [];
  const cloudDetailMarkup = [];
  const cloudBucketClipMarkup = [];
  const clusterThunderCueBoxes = new Map();
  const denseClusterThunderMarkup = densityLayout.clusters.map((cluster) => {
    const timelineIndex = cluster.thunderRepresentativeIndex;
    if (timelineIndex === null || timelineIndex === undefined) return "";
    const observation = timeline[timelineIndex];
    const geometry = meteogramLightningGeometry(observation, cloudScale.maximumFt);
    const x = xAt(timelineIndex);
    const cueText = cloudLayersForObservation(observation).some((layer) => cloudLayerIsConvective(layer)) ? "TS / CB" : "TS";
    const cueWidth = cueText === "TS / CB" ? 48 : 28;
    const cueX = clamp((cluster.left + cluster.right) / 2, cluster.left + cueWidth / 2 + 2, cluster.right - cueWidth / 2 - 2);
    const cueY = rows.clouds.top + 13;
    clusterThunderCueBoxes.set(cluster.id, {
      left: cueX - cueWidth / 2,
      right: cueX + cueWidth / 2,
      top: cueY - 7,
      bottom: cueY + 7,
    });
    const baseAttributes = geometry.baseY !== null && geometry.baseY !== undefined && Number.isFinite(Number(geometry.baseY))
      ? ` data-lightning-base-ft="${geometry.baseFt}" data-lightning-base-y="${geometry.baseY.toFixed(1)}"`
      : "";
    const anchorToken = geometry.anchorToken ? ` data-lightning-anchor-token="${escapeMarkup(geometry.anchorToken)}"` : "";
    return `<g class="aviation-meteogram-dense-cluster-thunder" data-dense-cluster-id="${cluster.id}" data-thunder-source-index="${timelineIndex}" data-thunder-source-z="${escapeMarkup(timelineTime(observation))}" data-thunder-observation-count="${cluster.thunderIndexes.length}">
      <title>${escapeMarkup(`${timelineTime(observation)} · ${cueText} · cluster summary anchored to the lowest applicable reported cloud base`)}</title>
      <rect x="${(cueX - cueWidth / 2).toFixed(1)}" y="${(cueY - 7).toFixed(1)}" width="${cueWidth}" height="14" rx="3"/>
      <text x="${cueX.toFixed(1)}" y="${cueY.toFixed(1)}" dominant-baseline="middle">${escapeMarkup(cueText)}</text>
      <path class="aviation-meteogram-atmosphere-lightning aviation-meteogram-atmosphere-lightning-cluster" data-weather-lightning="cluster-reported-thunder" data-lightning-size="compact" data-lightning-anchor="${geometry.anchor}" data-lightning-placement="${geometry.placement || "generic-atmosphere"}" data-lightning-offset-x="0.0" data-lightning-left="-2.0" data-lightning-right="7.0" data-lightning-start-y="${geometry.startY.toFixed(1)}" data-lightning-tip-y="${geometry.tipY.toFixed(1)}" data-lightning-path-height="${geometry.pathHeight || LIGHTNING_PATH_HEIGHT}"${baseAttributes}${anchorToken} aria-hidden="true" d="M${(x + 2).toFixed(1)} ${geometry.startY.toFixed(1)}l-4 7h3l-2 6 8-9h-3l3-4Z"/>
    </g>`;
  }).join("");
  timeline.forEach((observation, index) => {
    const x = xAt(index);
    const bucketTimeZ = timelineTime(observation);
    const cluster = densityLayout.clusterByIndex[index];
    const clusterRepresentative = Boolean(cluster && cluster.representativeIndex === index);
    const renderBucketSummary = !cluster || clusterRepresentative;
    const ceilingText = visualCeilingLabel(observation.clouds);
    const layers = cloudLayersForObservation(observation);
    const sourceCellLeft = Math.max(cloudAxisBoundary, cellBounds[index].left);
    const sourceCellRight = Math.min(width, cellBounds[index].right);
    const labelCellLeft = clusterRepresentative ? Math.max(cloudAxisBoundary, cluster.left) : sourceCellLeft;
    const labelCellRight = clusterRepresentative ? Math.min(width, cluster.right) : sourceCellRight;
    const cellWidth = Math.max(0, labelCellRight - labelCellLeft);
    const cellPadding = cloudCellPadding(cellWidth);
    const textX = clamp(x, labelCellLeft + cellPadding, labelCellRight - cellPadding);
    const nominalWidth = Math.min(columnWidth, clusterRepresentative ? cellWidth : cellWidthAt(index)) * 0.88;
    const leftArtworkRoom = Math.max(0, (x - cloudAxisBoundary) * 2);
    const rightArtworkRoom = Math.max(0, (width - x) * 2);
    const bucketArtworkRoom = Math.max(0, Math.min((x - labelCellLeft) * 2, (labelCellRight - x) * 2));
    const availableWidth = Math.max(0, Math.min(nominalWidth, leftArtworkRoom, rightArtworkRoom, bucketArtworkRoom));
    const artX = x;
    const densityMode = densityLayout.modes[index] || cloudDensityMode(cellWidth, layers.length);
    const safeCellWidth = Math.max(0, cellWidth - cellPadding * 2);
    const ceilingDisplay = cloudCeilingDisplay(observation.clouds, safeCellWidth, densityMode);
    const ceilingNaturalWidth = Math.max(28, ceilingDisplay.length * 6 + 10);
    const ceilingWidth = Math.min(safeCellWidth, ceilingNaturalWidth);
    const ceilingX = clamp(textX, labelCellLeft + cellPadding + ceilingWidth / 2, Math.max(labelCellLeft + cellPadding + ceilingWidth / 2, labelCellRight - cellPadding - ceilingWidth / 2));
    const ceilingTextLength = ceilingNaturalWidth > ceilingWidth ? Math.max(10, ceilingWidth - (ceilingWidth < 24 ? 4 : 7)) : null;
    const exactCeilingFt = observation.clouds?.ceilingFt;
    const exactCeilingY = exactCeilingFt !== null && exactCeilingFt !== undefined && Number.isFinite(Number(exactCeilingFt))
      ? meteogramCloudBaseY(exactCeilingFt, cloudScale.maximumFt)
      : null;
    const showCeilingLabel = !cluster || ceilingLabelMask[index];
    const ceilingMode = !showCeilingLabel
      ? exactCeilingY !== null ? "PROFILE" : "OMITTED"
      : ceilingWidth >= 18
      ? densityMode === "WIDE" ? "TAG" : "VALUE"
      : exactCeilingY !== null
        ? "PIN"
        : ceilingText === "CIG UNKNOWN"
          ? "UNKNOWN_PIN"
          : "OMITTED";
    const ceilingValueY = ceilingMode === "VALUE" ? rows.clouds.bottom - 4 : rows.clouds.bottom - 9;
    const ceilingSummaryMarkup = ceilingMode === "TAG"
      ? `<rect x="${(ceilingX - ceilingWidth / 2).toFixed(1)}" y="${rows.clouds.bottom - 22}" width="${ceilingWidth.toFixed(1)}" height="16" rx="2"/>
        <text class="aviation-meteogram-ceiling-value" x="${ceilingX.toFixed(1)}" y="${ceilingValueY}"${ceilingTextLength ? ` textLength="${ceilingTextLength.toFixed(1)}" lengthAdjust="spacingAndGlyphs"` : ""}>${escapeMarkup(ceilingDisplay)}</text>`
      : ceilingMode === "VALUE"
        ? `<text class="aviation-meteogram-ceiling-value aviation-meteogram-ceiling-value-compact" x="${ceilingX.toFixed(1)}" y="${ceilingValueY}"${ceilingTextLength ? ` textLength="${ceilingTextLength.toFixed(1)}" lengthAdjust="spacingAndGlyphs"` : ""}>${escapeMarkup(ceilingDisplay)}</text>`
        : ceilingMode === "PIN"
          ? `<rect class="aviation-meteogram-ceiling-pin" data-ceiling-pin-y="${exactCeilingY.toFixed(1)}" x="${(textX - 2.5).toFixed(1)}" y="${(exactCeilingY - 2.5).toFixed(1)}" width="5" height="5" transform="rotate(45 ${textX.toFixed(1)} ${exactCeilingY.toFixed(1)})"/>`
          : ceilingMode === "UNKNOWN_PIN"
            ? `<text class="aviation-meteogram-ceiling-unknown-pin" x="${textX.toFixed(1)}" y="${rows.clouds.bottom - 9}">?</text>`
            : "";
    const ceilingCollision = ceilingMode === "TAG"
      ? { visible: true, labelX: ceilingX, labelY: rows.clouds.bottom - 14, tagWidth: ceilingWidth }
      : ceilingMode === "VALUE"
        ? { visible: true, labelX: ceilingX, labelY: ceilingValueY - 4, tagWidth: ceilingWidth }
        : ceilingMode === "PIN"
          ? { visible: true, labelX: textX, labelY: exactCeilingY, tagWidth: 5 }
          : null;
    const weatherScene = meteogramWeatherSceneDefinition(observation);
    const baseLightningGeometry = !cluster && weatherScene.thunder && availableWidth >= 15
      ? meteogramLightningGeometry(observation, cloudScale.maximumFt)
      : null;
    const initialLightningGeometry = baseLightningGeometry
      ? meteogramLightningLabelPlacement(ceilingCollision ? [ceilingCollision] : [], {
        columnX: artX,
        availableWidth,
        lightningGeometry: baseLightningGeometry,
        horizontalShift: 0,
      })
      : null;
    const lightningReservedBoxes = initialLightningGeometry ? [{
      left: artX + initialLightningGeometry.offsetX + LIGHTNING_PATH_LEFT - LIGHTNING_LABEL_CLEARANCE,
      right: artX + initialLightningGeometry.offsetX + LIGHTNING_PATH_RIGHT + LIGHTNING_LABEL_CLEARANCE,
      top: initialLightningGeometry.startY - LIGHTNING_LABEL_CLEARANCE,
      bottom: initialLightningGeometry.tipY + LIGHTNING_LABEL_CLEARANCE,
    }] : [];
    const clusterCueBox = cluster ? clusterThunderCueBoxes.get(cluster.id) : null;
    const bucketLayout = renderBucketSummary
      ? meteogramCloudBucketLayout(layers, cloudScale.maximumFt, {
        columnX: artX,
        plotLeft: labelCellLeft,
        plotRight: labelCellRight,
        reservedBoxes: [...lightningReservedBoxes, ...(clusterCueBox ? [clusterCueBox] : [])],
        indicatorLayerToken: initialLightningGeometry?.anchorToken || "",
        densityMode,
      })
      : {
        mode: "DENSE",
        layerLayout: layers.map(() => ({ visible: false, selected: false, displayToken: "" })),
        visibleIndexes: [],
        collapsedIndexes: layers.map((_layer, layerIndex) => layerIndex),
        collapsedCount: layers.length,
        totalCollapsedCount: layers.length,
        summary: null,
      };
    const labelLayout = bucketLayout.layerLayout;
    const totalCollapsed = bucketLayout.totalCollapsedCount;
    const summary = bucketLayout.summary;
    const collisionLayout = [
      ...labelLayout,
      ...(summary ? [{ visible: true, labelX: summary.x, labelY: summary.y, tagWidth: summary.width }] : []),
      ...(ceilingCollision ? [ceilingCollision] : []),
    ];
    const artLayers = [];
    const textLayers = [];
    layers.forEach((layer, layerIndex) => {
      const label = labelLayout[layerIndex];
      const raw = cloudLayerRawToken(layer);
      const labelVisible = Boolean(label?.visible);
      if (!cloudLayerHasReportedBase(layer)) {
        if (!labelVisible) return;
        const labelX = Number(label.labelX);
        const labelY = Number(label.labelY);
        const tagWidth = Number(label.tagWidth) || cloudLayerTagWidth(layer, label.displayToken);
        const isCeiling = Boolean(label.isCeiling);
        const compressedTextLength = Number(label.naturalTagWidth) > tagWidth ? Math.max(10, tagWidth - (tagWidth < 24 ? 4 : 8)) : null;
        const accessibleLayer = `${layer.conditionalLabel ? `${layer.conditionalLabel} · ` : ""}${raw} · BASE UNKNOWN${isCeiling ? " · CEILING BASE UNKNOWN" : ""}`;
        textLayers.push(`<g class="aviation-meteogram-cloud-layer aviation-meteogram-cloud-layer-${String(layer.cover || "UNK").toUpperCase()} aviation-meteogram-cloud-layer-unknown${isCeiling ? " aviation-meteogram-cloud-layer-ceiling" : ""}${layer.conditional ? " aviation-meteogram-cloud-layer-conditional" : ""}" data-cloud-token="${escapeMarkup(raw)}" data-cloud-base="UNKNOWN" data-cloud-label-visible="true" role="img" aria-label="${escapeMarkup(accessibleLayer)}">
          <title>${escapeMarkup(accessibleLayer)}</title>
          <rect class="aviation-meteogram-cloud-layer-label-tag aviation-meteogram-cloud-layer-label-tag-unknown${isCeiling ? " aviation-meteogram-cloud-layer-label-tag-ceiling" : ""}" x="${(labelX - tagWidth / 2).toFixed(1)}" y="${(labelY - 7).toFixed(1)}" width="${tagWidth.toFixed(1)}" height="14" rx="2"/>
          <text class="aviation-meteogram-cloud-layer-label aviation-meteogram-cloud-layer-label-unknown${isCeiling ? " aviation-meteogram-cloud-layer-label-ceiling" : ""}" data-cloud-label="${escapeMarkup(raw)}" data-cloud-base="UNKNOWN" x="${labelX.toFixed(1)}" y="${labelY.toFixed(1)}"${compressedTextLength ? ` textLength="${compressedTextLength.toFixed(1)}" lengthAdjust="spacingAndGlyphs"` : ""} dominant-baseline="middle">${escapeMarkup(label.displayToken || raw)}</text>
        </g>`);
        return;
      }
      const baseY = meteogramCloudBaseY(layer.heightFt, cloudScale.maximumFt);
      const visibleToken = label?.displayToken || cloudLayerToken(layer);
      const isCeiling = cloudLayerIsCeiling(layer);
      const className = `aviation-meteogram-cloud-layer aviation-meteogram-cloud-layer-${String(layer.cover || "UNK").toUpperCase()}${isCeiling ? " aviation-meteogram-cloud-layer-ceiling" : ""}${layer.conditional ? " aviation-meteogram-cloud-layer-conditional" : ""}`;
      const form = meteogramCloudFormDefinition(layer);
      const coverageWidth = form.coverage;
      const artWidth = availableWidth * coverageWidth * (layer.conditional ? 0.9 : 1);
      const accessibleLayer = `${layer.conditionalLabel ? `${layer.conditionalLabel} · ` : ""}${raw} · ${cloudAccessibleText({ layers: [layer] })}${isCeiling ? " · CEILING" : ""}`;
      if (labelVisible && artWidth >= 8) {
        artLayers.push(`<g class="${className}" data-cloud-token="${escapeMarkup(raw)}" data-base-ft="${Number(layer.heightFt)}" data-base-y="${baseY.toFixed(1)}" role="img" aria-label="${escapeMarkup(accessibleLayer)}">
          <title>${escapeMarkup(accessibleLayer)}</title>
          ${cloudShapeMarkup(layer, artWidth, baseY, idPrefix)}
        </g>`);
      }
      const markerHalfWidth = labelVisible
        ? Math.max(7, Math.min(13, availableWidth * 0.16))
        : Math.max(3, Math.min(6, availableWidth * 0.1));
      const markerX1 = Math.max(sourceCellLeft + 1, Math.min(x, artX - markerHalfWidth));
      const markerX2 = Math.min(sourceCellRight - 1, Math.max(x, artX + markerHalfWidth));
      const labelX = Number(label?.labelX);
      const labelY = Number(label?.labelY ?? baseY);
      const tagWidth = Number(label?.tagWidth) || cloudLayerTagWidth(layer);
      const labelEdgeX = labelX < artX ? labelX + tagWidth / 2 : labelX - tagWidth / 2;
      const compressedTextLength = Number(label?.naturalTagWidth) > tagWidth ? Math.max(10, tagWidth - (tagWidth < 24 ? 4 : 8)) : null;
      const leaderMarkup = labelVisible && (Math.abs(labelX - artX) > 2 || Math.abs(labelY - baseY) > 1)
        ? `<line class="aviation-meteogram-cloud-label-leader" data-leader-target-x="${artX.toFixed(1)}" data-leader-target-y="${baseY.toFixed(1)}" x1="${artX.toFixed(1)}" y1="${baseY.toFixed(1)}" x2="${labelEdgeX.toFixed(1)}" y2="${labelY.toFixed(1)}"/>`
        : "";
      const labelMarkup = labelVisible
        ? `${leaderMarkup}<rect class="aviation-meteogram-cloud-layer-label-tag${isCeiling ? " aviation-meteogram-cloud-layer-label-tag-ceiling" : ""}" x="${(labelX - tagWidth / 2).toFixed(1)}" y="${(labelY - 7).toFixed(1)}" width="${tagWidth.toFixed(1)}" height="14" rx="2"/>
          <text class="aviation-meteogram-cloud-layer-label${isCeiling ? " aviation-meteogram-cloud-layer-label-ceiling" : ""}" data-cloud-label="${escapeMarkup(raw)}" data-label-anchor-y="${labelY.toFixed(1)}" data-cloud-callout-lane="${label.lane}" x="${labelX.toFixed(1)}" y="${labelY.toFixed(1)}"${compressedTextLength ? ` textLength="${compressedTextLength.toFixed(1)}" lengthAdjust="spacingAndGlyphs"` : ""} dominant-baseline="middle">${escapeMarkup(visibleToken)}</text>`
        : "";
      textLayers.push(`<g class="${className} aviation-meteogram-cloud-anchor${labelVisible ? "" : " aviation-meteogram-cloud-anchor-collapsed"}" data-cloud-token="${escapeMarkup(raw)}" data-base-ft="${Number(layer.heightFt)}" data-base-y="${baseY.toFixed(1)}" data-cloud-label-visible="${labelVisible}">
        <line class="aviation-meteogram-cloud-base-line" data-cloud-base-marker="${escapeMarkup(raw)}" data-marker-y="${baseY.toFixed(1)}" x1="${markerX1.toFixed(1)}" y1="${baseY.toFixed(1)}" x2="${markerX2.toFixed(1)}" y2="${baseY.toFixed(1)}"/>
        ${labelMarkup}
      </g>`);
    });
    const summaryTextLength = summary && Math.max(26, summary.text.length * 6 + 12) > summary.width
      ? Math.max(10, summary.width - (summary.width < 24 ? 4 : 8))
      : null;
    const summaryMarkup = summary
      ? `<g class="aviation-meteogram-cloud-layer-summary" data-cloud-summary="${escapeMarkup(summary.text)}" data-cloud-collapsed-count="${totalCollapsed}">
          <rect x="${(summary.x - summary.width / 2).toFixed(1)}" y="${(summary.y - 7).toFixed(1)}" width="${summary.width.toFixed(1)}" height="14" rx="2"/>
          <text x="${summary.x.toFixed(1)}" y="${summary.y.toFixed(1)}"${summaryTextLength ? ` textLength="${summaryTextLength.toFixed(1)}" lengthAdjust="spacingAndGlyphs"` : ""} dominant-baseline="middle">${escapeMarkup(summary.text)}</text>
        </g>`
      : "";
    const cloudDetail = cloudBucketDetailText(observation, normalizedSettings, model.station);
    const clipId = `${idPrefix}CloudBucket${index}Clip`;
    cloudBucketClipMarkup.push(`<clipPath id="${clipId}"><rect x="${labelCellLeft.toFixed(1)}" y="${rows.clouds.top}" width="${cellWidth.toFixed(1)}" height="${rows.clouds.bottom - rows.clouds.top}"/></clipPath>`);
    const forecastClass = isForecast(observation) ? " aviation-meteogram-cloud-forecast" : "";
    const clusterAttributes = cluster
      ? ` data-dense-cluster-id="${cluster.id}" data-cluster-representative="${clusterRepresentative}"`
      : "";
    const atmosphereMarkup = renderBucketSummary
      ? atmosphericWeatherMarkup(observation, availableWidth, cloudScale.maximumFt, {
        labelLayout: collisionLayout,
        columnX: artX,
        densityMode: bucketLayout.mode,
        lightningGeometry: initialLightningGeometry,
        renderThunder: !cluster,
      })
      : "";
    cloudArtworkMarkup.push(`<g class="aviation-meteogram-cloud-bucket-art" data-cloud-bucket-index="${index}" data-cloud-time-z="${escapeMarkup(bucketTimeZ)}" data-cloud-density-mode="${bucketLayout.mode}" data-cloud-cell-left="${labelCellLeft.toFixed(1)}" data-cloud-cell-right="${labelCellRight.toFixed(1)}" data-cloud-source-cell-left="${sourceCellLeft.toFixed(1)}" data-cloud-source-cell-right="${sourceCellRight.toFixed(1)}" data-cloud-cell-width="${cellWidth.toFixed(1)}" data-cloud-art-available-width="${availableWidth.toFixed(1)}" data-cloud-art-layer-count="${artLayers.length}"${clusterAttributes} clip-path="url(#${clipId})"><g class="aviation-meteogram-cloud aviation-meteogram-cloud-artwork${forecastClass}" data-cloud-time-x="${x.toFixed(1)}" data-cloud-art-x="${artX.toFixed(1)}" data-cloud-art-offset-x="${(artX - x).toFixed(1)}" transform="translate(${artX.toFixed(1)} 0)">${renderBucketSummary ? skyStatusMarkup(observation, availableWidth) : ""}${artLayers.join("")}${atmosphereMarkup}</g></g>`);
    cloudTextMarkup.push(`<g class="aviation-meteogram-cloud aviation-meteogram-cloud-text${forecastClass}" data-cloud-bucket-index="${index}" data-cloud-time-z="${escapeMarkup(bucketTimeZ)}" data-cloud-time-x="${x.toFixed(1)}" data-cloud-text-x="${textX.toFixed(1)}" data-cloud-density-mode="${bucketLayout.mode}" data-cloud-cell-left="${labelCellLeft.toFixed(1)}" data-cloud-cell-right="${labelCellRight.toFixed(1)}" data-cloud-source-cell-left="${sourceCellLeft.toFixed(1)}" data-cloud-source-cell-right="${sourceCellRight.toFixed(1)}" data-cloud-visible-layer-count="${bucketLayout.visibleIndexes.length}" data-cloud-collapsed-count="${totalCollapsed}"${clusterAttributes} clip-path="url(#${clipId})">
      ${textLayers.join("")}${summaryMarkup}
      <g class="aviation-meteogram-ceiling-summary aviation-meteogram-ceiling-summary-${ceilingMode.toLowerCase()}" data-ceiling-mode="${ceilingMode}" data-ceiling-label="${escapeMarkup(ceilingText)}"${observation.clouds?.ceilingFt !== null && observation.clouds?.ceilingFt !== undefined ? ` data-ceiling-ft="${Number(observation.clouds.ceilingFt)}"` : ""}>
        ${ceilingSummaryMarkup}
      </g>
    </g>`);
    cloudDetailMarkup.push(`<g class="aviation-meteogram-cloud-detail-sample" data-cloud-detail-sample="${index}" data-cloud-time-z="${escapeMarkup(bucketTimeZ)}" data-cloud-density-mode="${bucketLayout.mode}" data-cloud-collapsed-count="${totalCollapsed}" data-tooltip-x="${x.toFixed(1)}" data-cloud-detail="${multilineAttribute(cloudDetail)}"${clusterAttributes}${printMode ? "" : ` tabindex="0" role="img" aria-label="${escapeMarkup(cloudDetail.replace(/\n/g, " · "))}" aria-describedby="${idPrefix}CloudTooltip"`}>
      <title>${escapeMarkup(cloudDetail)}</title>
      <rect class="aviation-meteogram-cloud-detail-hit" x="${sourceCellLeft.toFixed(1)}" y="${rows.clouds.top}" width="${Math.max(0, sourceCellRight - sourceCellLeft).toFixed(1)}" height="${rows.clouds.bottom - rows.clouds.top}"/>
    </g>`);
  });

  const visibilityValuesMarkup = timeline.map((observation, index) => {
    const conditionalVisibility = forecastOverlays(observation).flatMap((entry) => {
      const value = entry.conditions || {};
      return value.visibilitySm === null || value.visibilitySm === undefined
        ? []
        : [`${visualConditionalTypeLabel(entry)} ${formatMeteogramVisibility(value, normalizedSettings.visibilityUnit)}`];
    }).join(" · ");
    return `<g class="aviation-meteogram-visibility${isForecast(observation) ? " aviation-meteogram-value-forecast" : ""}${visibilityLabelMask[index] ? "" : " aviation-meteogram-label-suppressed"}" data-visibility-label-visible="${visibilityLabelMask[index]}">
      ${visibilityLabelMask[index] ? `
      <text class="aviation-meteogram-visibility-value" x="${xAt(index).toFixed(1)}" y="${rows.visibility.top + 24}">${escapeMarkup(visibilityLabel(observation, normalizedSettings))}</text>
      ${conditionalVisibility ? `<text class="aviation-meteogram-conditional-value" x="${xAt(index).toFixed(1)}" y="${rows.visibility.top + 46}">${escapeMarkup(conditionalVisibility)}</text>` : ""}` : ""}
    </g>`;
  }).join("");

  const precipitationIntervals = quantitativeIntervals(model, "PRECIP");
  const snowfallIntervals = quantitativeIntervals(model, "SNOW");
  const intervalBarsMarkup = (intervals, row, type) => {
    const requestedMaximum = type === "PRECIP"
      ? Number(scaleOverrides?.precipMaximumIn)
      : Number(scaleOverrides?.snowMaximumIn);
    const calculatedMaximum = Math.max(0.01, ...intervals.map((interval) => interval.amountIn || 0));
    const maximum = Number.isFinite(requestedMaximum) && requestedMaximum >= calculatedMaximum
      ? requestedMaximum
      : calculatedMaximum;
    const maximumBarHeight = Math.max(4, row.bottom - row.top - 30);
    const geometries = intervals.map((interval, index) => {
      const renderStartZ = interval.printRenderStartZ || interval.validStartZ;
      const renderEndZ = interval.printRenderEndZ || interval.validEndZ;
      const endX = renderEndZ ? dimensions.xForTime(renderEndZ) : null;
      const startX = renderStartZ ? dimensions.xForTime(renderStartZ) : null;
      const amount = finiteAmount(interval.amountIn);
      const centerX = Number.isFinite(startX) ? (startX + endX) / 2 : endX;
      const width = Number.isFinite(startX) ? Math.max(1, endX - startX) : 0;
      const value = interval.trace ? `T${interval.printClipped ? "†" : ""}` : `${amountDisplay(amount, { compact: true })}${interval.printClipped ? "†" : ""}`;
      return { interval, index, renderStartZ, renderEndZ, endX, startX, amount, centerX, width, value };
    });
    const intervalLabelMask = selectCollisionFreeLabels(geometries.flatMap((geometry) => {
      if (!Number.isFinite(geometry.endX) || !Number.isFinite(geometry.centerX)) return [];
      const labelWidth = Math.max(18, geometry.value.length * 6 + 8);
      if (geometry.centerX - labelWidth / 2 < plotLeft || geometry.centerX + labelWidth / 2 > width) return [];
      return [{
        index: geometry.index,
        x: geometry.centerX,
        halfWidth: labelWidth / 2,
        priority: (geometry.amount || 0) * 1000 + (geometry.interval.trace ? 50 : 0) + geometry.width / 100,
      }];
    }), geometries.length);
    return geometries.map(({ interval, index, renderStartZ, renderEndZ, endX, startX, amount, centerX, width: intervalWidth, value }) => {
      if (!Number.isFinite(endX)) return "";
      const barBottom = row.bottom - 5;
      const barHeight = amount === null || amount === 0 ? 0 : clamp((amount / maximum) * maximumBarHeight, 1.5, maximumBarHeight);
      const classes = `aviation-meteogram-interval aviation-meteogram-${type.toLowerCase()}-interval${interval.kind === "FORECAST" ? " aviation-meteogram-interval-forecast" : " aviation-meteogram-interval-observed"}${interval.printClipped ? " aviation-meteogram-interval-print-clipped" : ""}`;
      const typeMeaning = type === "SNOW"
        ? interval.kind === "FORECAST" ? "FORECAST SNOWFALL" : "SNOW DEPTH INCREASE DURING PAST HOUR"
        : "PRECIP";
      const validity = interval.validStartZ && interval.validEndZ
        ? compactIntervalLabel(interval.validStartZ, interval.validEndZ, model.station)
        : "START UNAVAILABLE";
      const visibleSegment = interval.printClipped
        ? ` · VISIBLE PRINT SEGMENT ${compactIntervalLabel(renderStartZ, renderEndZ, model.station)}; AMOUNT REMAINS THE FULL UNSPLIT SOURCE INTERVAL TOTAL`
        : "";
      return `<g class="${classes}" data-valid-start="${escapeMarkup(interval.validStartZ || "")}" data-valid-end="${escapeMarkup(interval.validEndZ || "")}" data-render-start="${escapeMarkup(renderStartZ || "")}" data-render-end="${escapeMarkup(renderEndZ || "")}" data-amount-in="${amount === null ? "" : amount}" data-interval-label-visible="${intervalLabelMask[index]}">
        <title>${escapeMarkup(`${typeMeaning} ${interval.trace ? "TRACE" : `${amountDisplay(amount)} IN`} · SOURCE INTERVAL ${validity}${visibleSegment} · ${interval.source || interval.sourceToken || "reported source"}`)}</title>
        ${barHeight && intervalWidth ? `<rect class="aviation-meteogram-interval-bar" x="${startX.toFixed(1)}" y="${(barBottom - barHeight).toFixed(1)}" width="${intervalWidth.toFixed(1)}" height="${barHeight.toFixed(1)}"/>` : amount === 0 && intervalWidth ? `<line class="aviation-meteogram-interval-zero" x1="${startX.toFixed(1)}" y1="${barBottom}" x2="${endX.toFixed(1)}" y2="${barBottom}"/>` : ""}
        ${intervalLabelMask[index] ? `<text class="aviation-meteogram-interval-value" x="${centerX.toFixed(1)}" y="${row.top + 14}">${escapeMarkup(value)}</text>` : ""}
      </g>`;
    }).join("");
  };
  const precipitationMarkup = intervalBarsMarkup(precipitationIntervals, rows.precip, "PRECIP");
  const snowfallMarkup = intervalBarsMarkup(snowfallIntervals, rows.snow, "SNOW");
  const snowDepthMarkup = timeline.map((observation, index) => {
    const depth = finiteAmount(observation.precipitation?.snowDepthIn);
    return !isForecast(observation) && depth !== null && visualLabelMask[index]
      ? `<text class="aviation-meteogram-snow-depth" x="${xAt(index).toFixed(1)}" y="${rows.snow.top + 23}">DEPTH ${escapeMarkup(amountDisplay(depth))} IN</text>`
      : "";
  }).join("");

  const labelMarkup = rowLabelsMarkup(normalizedSettings, hasForecast, labelLayout);
  const observedPoints = (points) => points.map((point, index) => isForecast(timeline[index]) ? null : point);
  const forecastPoints = (points) => points.map((point, index) => isForecast(timeline[index]) ? point : null);
  const forecastTemperatureMarkers = timeline.map((observation, index) => {
    if (!isForecast(observation)) return "";
    return (observation.temperatureExtrema || []).map((extreme) => {
      const value = convertTemperature(extreme.valueC, normalizedSettings.temperatureUnit);
      const y = scaledY(value, temperatureGeometry.range, temperatureGeometry.top, temperatureGeometry.bottom);
      if (y === null) return "";
      return `<circle class="aviation-meteogram-temp-forecast-marker" cx="${xAt(index).toFixed(1)}" cy="${y.toFixed(1)}" r="4"><title>${escapeMarkup(`${extreme.type || "TAF temperature extreme"} ${formatTemperature(extreme.valueC, normalizedSettings.temperatureUnit)} · exact TAF extrema, not the NWS hourly value`)}</title></circle>`;
    }).join("");
  }).join("");
  const forecastBackground = hasForecast
    ? `<rect class="aviation-meteogram-forecast-background" x="${dividerX.toFixed(1)}" y="0" width="${Math.max(0, width - dividerX).toFixed(1)}" height="${height}"/>`
    : "";
  const nowDividerMarkup = showNowDivider
    ? `<line class="aviation-meteogram-now-divider" x1="${dividerX.toFixed(1)}" y1="${rows.weather.bottom}" x2="${dividerX.toFixed(1)}" y2="${height}"/>` : "";
  const nowLabelMarkup = showNowDivider
    ? `<g class="aviation-meteogram-now-label" transform="translate(${dividerX.toFixed(1)} 0)">
        <rect x="-54" y="2" width="108" height="16" rx="3"/>
        <text x="0" y="13">NOW / FORECAST</text>
      </g>`
    : "";

  const definitions = `<defs>
    <clipPath id="${idPrefix}WindClip"><rect x="${plotLeft}" y="${rows.wind.top}" width="${Math.max(0, width - plotLeft)}" height="${rows.wind.bottom - rows.wind.top}"/></clipPath>
    <clipPath id="${idPrefix}WindSpeedClip"><rect x="${plotLeft}" y="${rows.windSpeed.top}" width="${Math.max(0, width - plotLeft)}" height="${rows.windSpeed.bottom - rows.windSpeed.top}"/></clipPath>
    <clipPath id="${idPrefix}CloudArtworkClip"><rect x="${cloudAxisBoundary}" y="${rows.clouds.top}" width="${Math.max(0, width - cloudAxisBoundary)}" height="${rows.clouds.bottom - rows.clouds.top}"/></clipPath>
    <clipPath id="${idPrefix}CloudTextClip"><rect x="${cloudAxisBoundary}" y="${rows.clouds.top}" width="${Math.max(0, width - cloudAxisBoundary)}" height="${rows.clouds.bottom - rows.clouds.top}"/></clipPath>
    ${cloudBucketClipMarkup.join("")}
    <clipPath id="${idPrefix}PrecipClip"><rect x="${plotLeft}" y="${rows.precip.top}" width="${Math.max(0, width - plotLeft)}" height="${rows.precip.bottom - rows.precip.top}"/></clipPath>
    <clipPath id="${idPrefix}SnowClip"><rect x="${plotLeft}" y="${rows.snow.top}" width="${Math.max(0, width - plotLeft)}" height="${rows.snow.bottom - rows.snow.top}"/></clipPath>
    <linearGradient id="${idPrefix}CloudFill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#e8f1f2" stop-opacity=".16"/>
      <stop offset=".55" stop-color="#c4d6da" stop-opacity=".52"/>
      <stop offset="1" stop-color="#8eb7c1" stop-opacity=".82"/>
    </linearGradient>
    <linearGradient id="${idPrefix}CloudVerticalFill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#d8e7ea" stop-opacity=".14"/>
      <stop offset="1" stop-color="#86aeb8" stop-opacity=".72"/>
    </linearGradient>
  </defs>`;
  const solarDescription = String(model.station || "").toUpperCase() === "KMEM"
    ? ` For KMEM, explicit clear-sky columns use calculated daylight or nighttime sun/moon symbols. Subtle SUNRISE and SUNSET lines use KMEM coordinates and the standard apparent-horizon solar definition.${solarEvents.length ? ` Solar events in this displayed domain: ${solarEvents.map((event) => solarEventAccessibleLabel(event, model.station)).join("; ")}.` : " No sunrise or sunset falls inside this displayed domain."}`
    : "";

  return `<svg class="aviation-meteogram-svg${printMode ? " aviation-meteogram-svg-print" : ""}" xmlns="${SVG_NS}" width="${width.toFixed(1)}" height="${height}" viewBox="0 0 ${width.toFixed(1)} ${height}" data-label-width="${labelWidth}" data-axis-width="${axisWidth}" data-plot-left="${plotLeft}" data-cloud-axis-width="${METEOGRAM_CLOUD_AXIS_WIDTH}" data-dense-cluster-count="${densityLayout.clusters.length}" role="img" aria-labelledby="${idPrefix}SvgTitle ${idPrefix}SvgDescription">
    <title id="${idPrefix}SvgTitle">${escapeMarkup(model.station)} aviation weather meteogram</title>
    <desc id="${idPrefix}SvgDescription">One shared time-proportional timeline of exact METAR and SPECI observations${forecastSources.hasTaf && forecastSources.hasNws ? " followed by current TAF aviation fields and separately sourced NWS grid supplemental values after a NOW divider" : forecastSources.hasTaf ? " followed by current TAF aviation fields after a NOW divider" : forecastSources.hasNws ? " followed by NWS grid supplemental forecast values after a NOW divider; no current TAF aviation fields are represented" : ""}. Temperature and dew point numeric values use separate rows. Their separate adjacent line rows use one identical vertical domain, so physical separation represents temperature-dew-point spread. Sustained wind and reported gusts use one shared zero-based speed scale. Reported gusts use a distinct cap; when sustained wind is available, a whisker connects the sustained and gust values. Adjacent gust-bearing buckets use a dashed connection; missing gusts are not inferred. Forecast precipitation and snowfall amounts retain exact six-hour valid intervals in inches; observed SNINCR values are labeled as one-hour snow-depth increase.${forecastSources.hasGfsPressure ? " Observed pressure is the METAR altimeter setting; the separate dashed forecast is NOAA model mean sea-level pressure via Open-Meteo and is not an altimeter setting. No line joins the two references across NOW." : ""} Missing values are not inferred.${escapeMarkup(solarDescription)}</desc>
    ${definitions}
    <rect class="aviation-meteogram-background" width="${width.toFixed(1)}" height="${height}"/>
    ${forecastBackground}
    <rect class="aviation-meteogram-label-background" width="${labelWidth}" height="${height}"/>
    <rect class="aviation-meteogram-axis-gutter-background" x="${labelWidth}" width="${axisWidth}" height="${height}"/>
    ${denseClusterBandMarkup}${horizontalLines}${verticalLines}${solarLineMarkup}${nowDividerMarkup}
    <line class="aviation-meteogram-description-divider" x1="${labelWidth}" y1="0" x2="${labelWidth}" y2="${height}"/>
    <line class="aviation-meteogram-label-divider" x1="${plotLeft}" y1="0" x2="${plotLeft}" y2="${height}"/>
    ${weatherMarkup}${timeMarkup}${boundaryTimeMarkup}${historyGapLabels(model, dimensions, normalizedSettings)}
    ${spreadMarkup(tempPoints, dewPoints, timeline)}
    <g class="aviation-meteogram-temp-line-row" data-domain-min="${temperatureGeometry.range.minimum}" data-domain-max="${temperatureGeometry.range.maximum}" aria-label="Temperature trend line using shared temperature and dew-point scale">${trendSeriesMarkup(tempPoints, timeline, "aviation-meteogram-temp-line")}</g>
    <g class="aviation-meteogram-dew-line-row" data-domain-min="${temperatureGeometry.range.minimum}" data-domain-max="${temperatureGeometry.range.maximum}" aria-label="Dew-point trend line using shared temperature and dew-point scale">${trendSeriesMarkup(dewPoints, timeline, "aviation-meteogram-dew-line")}</g>
    <g class="aviation-meteogram-temperature-row">${temperatureValuesMarkup}</g>
    <g class="aviation-meteogram-dew-point-row">${dewPointValuesMarkup}</g>
    ${forecastTemperatureMarkers}
    <g class="aviation-meteogram-wind-row" clip-path="url(#${idPrefix}WindClip)">${windMarkup}</g>
    <g class="aviation-meteogram-wind-speed-row" clip-path="url(#${idPrefix}WindSpeedClip)">${windSpeedSeriesMarkup}</g>
    ${pathMarkup(observedPoints(pressurePoints), "aviation-meteogram-pressure-line", timeline, 1, pressureReferenceChanged)}
    ${pathMarkup(forecastPoints(pressurePoints), "aviation-meteogram-pressure-line aviation-meteogram-line-forecast", timeline, 1, pressureReferenceChanged)}
    ${pressureValuesMarkup}${cloudTickGridMarkup}
    <g class="aviation-meteogram-cloud-row aviation-meteogram-cloud-artwork-row" clip-path="url(#${idPrefix}CloudArtworkClip)">${cloudArtworkMarkup.join("")}</g>
    <g class="aviation-meteogram-cloud-row aviation-meteogram-ceiling-profile-row" clip-path="url(#${idPrefix}CloudTextClip)">${ceilingProfileMarkup}</g>
    <g class="aviation-meteogram-cloud-row aviation-meteogram-dense-cluster-thunder-row" clip-path="url(#${idPrefix}CloudTextClip)">${denseClusterThunderMarkup}</g>
    <g class="aviation-meteogram-cloud-row aviation-meteogram-cloud-text-row" clip-path="url(#${idPrefix}CloudTextClip)">${cloudTextMarkup.join("")}</g>
    <g class="aviation-meteogram-cloud-row aviation-meteogram-cloud-detail-row" clip-path="url(#${idPrefix}CloudTextClip)">${cloudDetailMarkup.join("")}</g>
    ${cloudAltitudeAxisMarkup(cloudScale, labelWidth, { axisWidth })}
    ${pathMarkup(observedPoints(visibilityPoints), "aviation-meteogram-visibility-line", timeline)}
    ${pathMarkup(forecastPoints(visibilityPoints), "aviation-meteogram-visibility-line aviation-meteogram-line-forecast", timeline)}
    ${visibilityValuesMarkup}<g class="aviation-meteogram-precip-row" clip-path="url(#${idPrefix}PrecipClip)">${precipitationMarkup}</g><g class="aviation-meteogram-snow-row" clip-path="url(#${idPrefix}SnowClip)">${snowfallMarkup}${snowDepthMarkup}</g>
    ${solarLabelMarkup}${nowLabelMarkup}${labelMarkup}
  </svg>`;
}

function createToggleGroup(doc, label, setting, values) {
  const group = doc.createElement("div");
  group.className = "aviation-meteogram-toggle-group";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", label);
  for (const value of values) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "aviation-meteogram-toggle";
    button.dataset.meteogramSetting = setting;
    button.dataset.meteogramValue = value.value;
    button.textContent = value.label;
    group.appendChild(button);
  }
  return group;
}

export function renderAviationMeteogram(container, reports, {
  station = "KMEM",
  rangeLabel = "Past 24 hours",
  historyWindow = null,
  tafReports = [],
  supplementalForecast = null,
  pressureForecast = null,
  now = new Date(),
  doc = container?.ownerDocument || document,
  view = doc?.defaultView || window,
  initialViewState = null,
} = {}) {
  if (!container || !doc) return null;
  const model = buildMeteogramModel(reports, { station, tafReports, supplementalForecast, pressureForecast, now, historyWindow });
  if (!model.observations.length) return null;

  const defaultSettings = {
    timeMode: "Z",
    temperatureUnit: "C",
    windUnit: "KT",
    visibilityUnit: "SM",
  };
  const settings = normalizedMeteogramSettings({
    ...defaultSettings,
    ...(initialViewState?.settings || {}),
  }, model);
  const restoredZoomFactor = Number(initialViewState?.zoomFactor);
  let zoomFactor = METEOGRAM_ZOOM_FACTORS.includes(restoredZoomFactor) ? restoredZoomFactor : 1;
  const forecastSources = meteogramForecastSourceState(model);
  const section = doc.createElement("section");
  section.className = "aviation-meteogram";
  section.setAttribute("aria-labelledby", "aviationMeteogramTitle");
  const labelMeasurer = createMeteogramRowLabelMeasurer(doc);

  const header = doc.createElement("header");
  header.className = "aviation-meteogram-header";
  const identity = doc.createElement("div");
  const title = doc.createElement("h3");
  title.id = "aviationMeteogramTitle";
  title.textContent = `${model.station} AVIATION METEOGRAM`;
  const subtitle = doc.createElement("p");
  subtitle.textContent = meteogramSubtitleText(model);
  identity.append(title, subtitle);

  const controls = doc.createElement("div");
  controls.className = "aviation-meteogram-controls";
  controls.append(
    createToggleGroup(doc, "Meteogram time display", "timeMode", [
      { value: "Z", label: "Z" }, { value: "LOCAL", label: "LOCAL" },
    ]),
    createToggleGroup(doc, "Meteogram temperature unit", "temperatureUnit", [
      { value: "C", label: "°C" }, { value: "F", label: "°F" },
    ]),
    createToggleGroup(doc, "Meteogram visibility unit", "visibilityUnit", [
      { value: "SM", label: "SM" }, { value: "M", label: "METERS" },
    ]),
    createToggleGroup(doc, "Meteogram wind speed unit", "windUnit", [
      { value: "KT", label: "KT" }, { value: "MPH", label: "MPH" },
    ]),
  );
  const zoomControls = doc.createElement("div");
  zoomControls.className = "aviation-meteogram-zoom-controls";
  zoomControls.setAttribute("role", "group");
  zoomControls.setAttribute("aria-label", "Meteogram timeline detail zoom");
  const zoomOutButton = doc.createElement("button");
  zoomOutButton.type = "button";
  zoomOutButton.dataset.meteogramZoom = "out";
  zoomOutButton.title = "Show less timeline detail";
  zoomOutButton.setAttribute("aria-label", "Zoom meteogram out");
  zoomOutButton.textContent = "−";
  const zoomResetButton = doc.createElement("button");
  zoomResetButton.type = "button";
  zoomResetButton.dataset.meteogramZoom = "reset";
  zoomResetButton.className = "aviation-meteogram-zoom-status";
  zoomResetButton.title = "Reset timeline detail";
  zoomResetButton.setAttribute("aria-label", "Reset meteogram zoom");
  const zoomInButton = doc.createElement("button");
  zoomInButton.type = "button";
  zoomInButton.dataset.meteogramZoom = "in";
  zoomInButton.title = "Show more timeline detail";
  zoomInButton.setAttribute("aria-label", "Zoom meteogram in");
  zoomInButton.textContent = "+";
  zoomControls.append(zoomOutButton, zoomResetButton, zoomInButton);
  controls.appendChild(zoomControls);
  if (!model.timeZone) {
    const localToggle = controls.querySelector?.('[data-meteogram-setting="timeMode"][data-meteogram-value="LOCAL"]');
    if (localToggle) {
      localToggle.disabled = true;
      localToggle.title = "Station local time zone is unavailable; times remain in UTC/Z.";
    }
  }
  header.append(identity, controls);

  const context = doc.createElement("div");
  context.className = "aviation-meteogram-context";
  const range = doc.createElement("span");
  range.textContent = `${rangeLabel} · ${model.observations.length} exact observed ${model.observations.length === 1 ? "bucket" : "buckets"}${model.forecasts.length ? ` · ${model.forecasts.length} forecast buckets` : ""}`;
  const legend = doc.createElement("span");
  legend.innerHTML = `<i class="aviation-meteogram-key aviation-meteogram-key-observed"></i>OBSERVED <i class="aviation-meteogram-key aviation-meteogram-key-forecast"></i>FORECAST (${escapeMarkup(forecastSources.label)}) <i class="aviation-meteogram-key aviation-meteogram-key-temp"></i>TEMP <i class="aviation-meteogram-key aviation-meteogram-key-dew"></i>DEW`;
  if (model.historyWindow) {
    const gaps = model.timeline.filter((point, i) => i
      && Date.parse(point.observedZ) - Date.parse(model.timeline[i - 1].observedZ) > MAX_CONNECTOR_GAP_MS);
    range.textContent += " · " + compactIntervalLabel(model.startZ, model.endZ, model.station);
    if (gaps.length) range.textContent += ` · ${gaps.length} GAP${gaps.length > 1 ? "S" : ""} OVER 2.5 HR`;
    legend.innerHTML = '<i class="aviation-meteogram-key aviation-meteogram-key-observed"></i>OBSERVED <i class="aviation-meteogram-key aviation-meteogram-key-temp"></i>TEMP <i class="aviation-meteogram-key aviation-meteogram-key-dew"></i>DEW';
  }
  context.append(range, legend);

  const mobileNavigation = doc.createElement("nav");
  mobileNavigation.className = "aviation-meteogram-mobile-nav";
  mobileNavigation.setAttribute("aria-label", "Meteogram timeline navigation");
  const mobileNavigationHint = doc.createElement("span");
  mobileNavigationHint.className = "aviation-meteogram-mobile-nav-hint";
  mobileNavigationHint.textContent = "SWIPE TIMELINE ↔ OR JUMP";
  const mobileNavigationAnchor = meteogramMobileNavigationAnchor(model);
  const mobileNavigationButtons = [
    ["earlier", "← EARLIER"],
    ["now", mobileNavigationAnchor.label],
    ["later", "LATER →"],
  ].map(([action, label]) => {
    const button = doc.createElement("button");
    button.type = "button";
    button.dataset.meteogramPan = action;
    button.setAttribute("aria-controls", "aviationMeteogramTimeline");
    button.textContent = label;
    return button;
  });
  mobileNavigation.append(mobileNavigationHint, ...mobileNavigationButtons);

  const scroller = doc.createElement("div");
  scroller.className = "aviation-meteogram-scroll";
  scroller.id = "aviationMeteogramTimeline";
  scroller.tabIndex = 0;
  scroller.setAttribute("role", "region");
  scroller.setAttribute("aria-label", `${model.station} meteogram shared timeline; horizontally scroll for observed history and ${forecastSources.label} forecast`);
  if (model.historyWindow) scroller.setAttribute("aria-label", `${model.station} METAR/SPECI observation history`);

  const stickyTimeRuler = doc.createElement("div");
  stickyTimeRuler.className = "aviation-meteogram-sticky-time-ruler";
  stickyTimeRuler.hidden = true;
  stickyTimeRuler.setAttribute("aria-hidden", "true");

  const dataDetails = doc.createElement("details");
  dataDetails.className = "aviation-meteogram-data-details";
  const dataSummary = doc.createElement("summary");
  dataSummary.textContent = "TEXT DATA TABLE";
  const dataTableScroller = doc.createElement("div");
  dataTableScroller.className = "aviation-meteogram-data-scroll";
  dataTableScroller.tabIndex = 0;
  dataTableScroller.setAttribute("role", "region");
  dataTableScroller.setAttribute("aria-label", `${model.station} meteogram text data table; horizontally scroll for all weather fields`);
  dataDetails.open = Boolean(initialViewState?.dataTableOpen);
  dataDetails.append(dataSummary, dataTableScroller);

  const notes = doc.createElement("footer");
  notes.className = "aviation-meteogram-notes";
  const truth = doc.createElement("span");
  const forecastTruth = model.forecasts.length
    ? forecastSources.hasTaf && forecastSources.hasNws
      ? "OBSERVED = EXACT METAR/SPECI · AVIATION FIELDS = CURRENT TAF · TEMP/DP/QPF/SNOW = NWS GRID · NOW DIVIDER · TEMPO/PROB REMAIN CONDITIONAL · MISSING VALUES SHOWN AS —"
      : forecastSources.hasTaf
        ? "OBSERVED = EXACT METAR/SPECI · AVIATION FIELDS = CURRENT TAF · NOW DIVIDER · TEMPO/PROB REMAIN CONDITIONAL · MISSING VALUES SHOWN AS —"
        : forecastSources.hasNws
          ? "OBSERVED = EXACT METAR/SPECI · FORECAST FIELDS = NWS GRID ONLY · CURRENT TAF UNAVAILABLE OR NOT SAFELY PLOTTED · NOW DIVIDER · MISSING VALUES SHOWN AS —"
          : forecastSources.hasGfsPressure
            ? "OBSERVED = EXACT METAR/SPECI · PRESSURE FORECAST ONLY · CURRENT TAF / NWS AVIATION FORECAST FIELDS UNAVAILABLE · NOW DIVIDER · MISSING VALUES SHOWN AS —"
            : "OBSERVED = EXACT METAR/SPECI · FORECAST VALUES UNAVAILABLE · MISSING VALUES SHOWN AS —"
    : "OBSERVED REPORTS ONLY · STRAIGHT CONNECTORS · GAPS OVER 2.5 HR DISCONNECTED · MISSING VALUES SHOWN AS —";
  truth.textContent = forecastSources.hasGfsPressure
    ? `${forecastTruth} · PRESSURE FCST = NOAA GFS / HRRR MSLP VIA OPEN-METEO · MSLP IS NOT AN ALTIMETER SETTING`
    : forecastTruth;
  const precip = doc.createElement("span");
  precip.textContent = model.forecasts.length
    ? "PRECIP (IN) = NWS SIX-HOUR LIQUID-EQUIVALENT TOTAL · SNOW (IN) = NWS SIX-HOUR FORECAST SNOWFALL · OBS SNINCR = SNOW-DEPTH INCREASE DURING PAST HOUR · POP IS NOT AMOUNT · TX/TN ARE SEPARATE TAF EXTREMA"
    : "PRECIP (IN) = REPORTED INTERVAL LIQUID EQUIVALENT · TRACE = T · OBS SNINCR = SNOW-DEPTH INCREASE DURING PAST HOUR · TOTAL SNOW DEPTH IS SEPARATE";
  const visibilityNote = doc.createElement("span");
  visibilityNote.textContent = "VISIBILITY: 1 SM = 1609.344 METERS · CONVERSIONS ROUNDED TO 1 M / 0.01 SM · REPORTED LIMITS RETAINED";
  notes.append(truth, precip, visibilityNote);
  if (model.observations.some(observation => observation.trendRaw)) {
    const trendNote = doc.createElement("span");
    trendNote.textContent = "METAR TREND FORECASTS ARE NOT OBSERVATIONS; RETAINED SEPARATELY IN REPORT DETAILS";
    notes.append(trendNote);
  }
  if (model.taf) {
    const issued = formatMeteogramTime(model.taf.issuanceZ, { mode: "Z", station: model.station });
    const tafSource = doc.createElement("span");
    tafSource.textContent = `TAF ISSUED ${issued.date} ${issued.time}Z · VALID TO ${model.taf.validityEndZ.slice(0, 16).replace("T", " ")}Z · SOURCE ${model.taf.source}${model.taf.truncated ? " · DISPLAY CAPPED AT 36 HR" : ""}${model.taf.warning ? ` · ${model.taf.warning}` : ""}`;
    notes.appendChild(tafSource);
  }
  if (model.observedSources.length) {
    const observedSource = doc.createElement("span");
    observedSource.textContent = `OBS SOURCE${model.observedSources.length === 1 ? "" : "S"} ${model.observedSources.join(" + ")}`;
    notes.appendChild(observedSource);
  }
  if (model.supplemental && forecastSources.hasNws) {
    const supplementalSource = doc.createElement("span");
    supplementalSource.textContent = `SUPPLEMENTAL SOURCE ${model.supplemental.source} · NWS GRID ${model.supplemental.grid?.id || "—"}/${model.supplemental.grid?.x ?? "—"},${model.supplemental.grid?.y ?? "—"} · UPDATED ${model.supplemental.updateZ || "—"} · QPF/SNOW TOTALS REMAIN ON SOURCE INTERVALS`;
    notes.appendChild(supplementalSource);
  }
  if (model.pressureForecast && forecastSources.hasGfsPressure) {
    const pressureSource = doc.createElement("span");
    pressureSource.appendChild(doc.createTextNode(`PRESSURE FORECAST SOURCE ${model.pressureForecast.source} · MODEL ${model.pressureForecast.model || "—"} · FETCHED ${model.pressureForecast.fetchedZ || "—"} · MODEL CYCLE NOT EXPOSED BY SOURCE · HOURLY INSTANTANEOUS MSLP · NOT AN ALTIMETER SETTING · `));
    const attribution = doc.createElement("a");
    attribution.href = "https://open-meteo.com/";
    attribution.target = "_blank";
    attribution.rel = "noopener noreferrer";
    attribution.textContent = "WEATHER DATA BY OPEN-METEO.COM";
    pressureSource.appendChild(attribution);
    notes.appendChild(pressureSource);
  }
  if (model.revisedBuckets) {
    const revisions = doc.createElement("span");
    revisions.textContent = `${model.revisedBuckets} SAME-TIME REVISED BUCKET${model.revisedBuckets === 1 ? "" : "S"} COLLAPSED`;
    if (model.historyWindow) revisions.textContent = `${model.revisedBuckets} REVISED TIMES · ALL REPORTS IN TEXT DATA TABLE`;
    notes.appendChild(revisions);
  }
  section.append(header, context, mobileNavigation, scroller, dataDetails, notes);
  if (labelMeasurer.element) section.appendChild(labelMeasurer.element);
  container.append(stickyTimeRuler, section);

  const restoredScrollLeft = Number(initialViewState?.scrollLeft);
  const hasRestoredScroll = Number.isFinite(restoredScrollLeft);
  const restoredDataTableScrollLeft = Number(initialViewState?.dataTableScrollLeft);
  const hasRestoredDataTableScroll = Number.isFinite(restoredDataTableScrollLeft);
  const restoredFocusKey = String(initialViewState?.focusKey || "");
  let firstDraw = true;
  let frame = 0;
  let destroyed = false;
  let activeWindTooltipSample = null;
  let windTooltipPinned = false;
  let windTooltipScrollFrame = 0;
  let activeCloudTooltipSample = null;
  let cloudTooltipPinned = false;
  let latestDimensions = null;
  let pendingZoomCenterTime = null;
  let historySlice = null;
  let tableSettings = "";
  function drawTable() {
    if (model.historyWindow && !dataDetails.open) return;
    const key = JSON.stringify(settings);
    if (key === tableSettings) return;
    dataTableScroller.innerHTML = buildMeteogramAccessibleTableMarkup(model, settings);
    tableSettings = key;
  }
  if (model.historyWindow) dataDetails.addEventListener("toggle", drawTable);
  function updateStickyTimeRuler() {
    const dimensions = latestDimensions;
    const stage = scroller.querySelector?.(".aviation-meteogram-stage");
    const frame = stickyTimeRuler.querySelector?.(".aviation-meteogram-sticky-time-frame");
    const track = stickyTimeRuler.querySelector?.(".aviation-meteogram-sticky-time-track");
    if (!dimensions || !stage || !frame || !track) {
      stickyTimeRuler.hidden = true;
      return;
    }
    frame.style.width = `${Math.max(0, Number(scroller.clientWidth) || Number(container.clientWidth) || dimensions.viewportWidth)}px`;
    track.style.transform = `translateX(${-(Number(scroller.scrollLeft || 0) + dimensions.plotLeft)}px)`;
    const resultsRect = container.getBoundingClientRect?.();
    const stageRect = stage.getBoundingClientRect?.();
    if (!resultsRect || !stageRect || !Number.isFinite(resultsRect.top) || !Number.isFinite(stageRect.top)) {
      stickyTimeRuler.hidden = true;
      return;
    }
    const originalTimeRowBottom = stageRect.top + METEOGRAM_ROWS.time.bottom;
    stickyTimeRuler.hidden = !(originalTimeRowBottom <= resultsRect.top + 1 && stageRect.bottom > resultsRect.top + METEOGRAM_ROWS.time.bottom);
  }
  function updateToggleState() {
    for (const button of controls.querySelectorAll("[data-meteogram-setting]")) {
      const selected = settings[button.dataset.meteogramSetting] === button.dataset.meteogramValue;
      button.classList.toggle("aviation-meteogram-toggle-active", selected);
      button.setAttribute("aria-pressed", selected ? "true" : "false");
    }
    const zoomIndex = METEOGRAM_ZOOM_FACTORS.indexOf(zoomFactor);
    zoomOutButton.disabled = zoomIndex <= 0;
    zoomInButton.disabled = zoomIndex >= METEOGRAM_ZOOM_FACTORS.length - 1;
    zoomResetButton.textContent = zoomFactor === 1 ? "DETAIL 1×" : `DETAIL ${zoomFactor}×`;
    zoomResetButton.setAttribute("aria-pressed", zoomFactor === 1 ? "true" : "false");
  }
  function draw() {
    if (destroyed) return;
    frame = 0;
    const previousScrollLeft = scroller.scrollLeft;
    const availableWidth = scroller.clientWidth || container.clientWidth || 1100;
    const viewportWidth = Math.max(320, availableWidth);
    const displaySettings = normalizedMeteogramSettings(settings, model);
    const compact = view.matchMedia?.("(max-width: 768px)")?.matches ?? Number(view.innerWidth || availableWidth) <= 768;
    const labelLayout = meteogramRowLabelLayout(displaySettings, availableWidth, {
      hasForecast: model.forecasts.length > 0,
      hasGfsPressure: forecastSources.hasGfsPressure,
      compact,
      measureText: labelMeasurer.measureText,
    });
    const baseDimensions = meteogramDimensions(model.timeline, viewportWidth, {
      extraTimes: intervalExtraTimes(model),
      labelWidth: labelLayout.width,
    });
    const dimensions = zoomFactor === 1
      ? baseDimensions
      : meteogramDimensions(model.timeline, viewportWidth, {
        extraTimes: intervalExtraTimes(model),
        labelWidth: labelLayout.width,
        pixelsPerHour: baseDimensions.pixelsPerHour * zoomFactor,
      });
    latestDimensions = dimensions;
    const windSpeedGeometry = meteogramWindSpeedGeometry(model, displaySettings, dimensions);
    const cloudScale = meteogramCloudScaleDefinition(model.timeline);
    const initialLeft = hasRestoredScroll ? restoredScrollLeft : Math.max(0, dimensions.width - availableWidth);
    const zoomLeft = Number.isFinite(pendingZoomCenterTime)
      ? dimensions.xForTime(new Date(pendingZoomCenterTime)) - (availableWidth + dimensions.plotLeft) / 2
      : previousScrollLeft;
    historySlice = meteogramHistorySlice(model, dimensions, firstDraw ? initialLeft : zoomLeft);
    const plotted = historySlice?.model || model;
    const svg = buildMeteogramSvgMarkup(plotted, settings, {
      viewportWidth,
      labelLayout,
      pixelsPerHour: dimensions.pixelsPerHour,
      timeBounds: historySlice?.timeBounds,
      scaleOverrides: historySlice ? meteogramSelectedRangeScales(model, settings) : null,
    });
    activeWindTooltipSample = null;
    windTooltipPinned = false;
    activeCloudTooltipSample = null;
    cloudTooltipPinned = false;
    scroller.innerHTML = `<div class="aviation-meteogram-stage" style="width:${dimensions.width}px;height:${dimensions.height}px">${svg}${buildMeteogramStickyLabelsMarkup(displaySettings, dimensions, model.forecasts.length > 0, labelLayout, windSpeedGeometry, cloudScale, forecastSources.hasGfsPressure)}<div id="aviationMeteogramWindTooltip" class="aviation-meteogram-wind-tooltip" role="tooltip" hidden></div><div id="aviationMeteogramCloudTooltip" class="aviation-meteogram-cloud-tooltip" role="tooltip" tabindex="0" hidden></div></div>`;
    stickyTimeRuler.innerHTML = buildMeteogramStickyTimeRulerMarkup(plotted, displaySettings, historySlice?.dimensions || dimensions);
    drawTable();
    updateToggleState();
    if (firstDraw) {
      firstDraw = false;
      view.requestAnimationFrame?.(() => {
        const divider = dimensions.xForTime(model.dividerZ || model.forecasts[0]?.validZ);
        const visibleTimelineWidth = Math.max(0, scroller.clientWidth - dimensions.plotLeft);
        const desiredDividerPosition = dimensions.plotLeft + visibleTimelineWidth * 0.38;
        scroller.scrollLeft = hasRestoredScroll
          ? clamp(restoredScrollLeft, 0, Math.max(0, scroller.scrollWidth - scroller.clientWidth))
          : model.forecasts.length
            ? clamp(divider - desiredDividerPosition, 0, Math.max(0, scroller.scrollWidth - scroller.clientWidth))
            : Math.max(0, scroller.scrollWidth - scroller.clientWidth);
        if (hasRestoredDataTableScroll) {
          dataTableScroller.scrollLeft = clamp(
            restoredDataTableScrollLeft,
            0,
            Math.max(0, dataTableScroller.scrollWidth - dataTableScroller.clientWidth),
          );
        }
        const focusTarget = restoredFocusKey === "timeline"
          ? scroller
          : restoredFocusKey === "table-summary"
            ? dataSummary
            : restoredFocusKey === "table-scroll"
              ? dataTableScroller
              : restoredFocusKey.startsWith("toggle:")
                ? controls.querySelector?.(`[data-meteogram-setting="${restoredFocusKey.split(":")[1]}"][data-meteogram-value="${restoredFocusKey.split(":")[2]}"]`)
                : restoredFocusKey.startsWith("zoom:")
                  ? zoomControls.querySelector?.(`[data-meteogram-zoom="${restoredFocusKey.split(":")[1]}"]`)
                : null;
        focusTarget?.focus?.({ preventScroll: true });
      });
    } else if (Number.isFinite(pendingZoomCenterTime)) {
      const visibleTimelineWidth = Math.max(0, Number(scroller.clientWidth || viewportWidth) - dimensions.plotLeft);
      const centerX = dimensions.xForTime(new Date(pendingZoomCenterTime));
      scroller.scrollLeft = clamp(
        centerX - dimensions.plotLeft - visibleTimelineWidth / 2,
        0,
        Math.max(0, scroller.scrollWidth - scroller.clientWidth),
      );
      pendingZoomCenterTime = null;
    } else {
      scroller.scrollLeft = clamp(previousScrollLeft, 0, Math.max(0, scroller.scrollWidth - scroller.clientWidth));
    }
    updateStickyTimeRuler();
  }
  function hideWindTooltip({ force = false } = {}) {
    if (windTooltipPinned && !force) return;
    const tooltip = scroller.querySelector?.(".aviation-meteogram-wind-tooltip");
    if (tooltip) tooltip.hidden = true;
    activeWindTooltipSample = null;
    if (force) windTooltipPinned = false;
  }
  function showWindTooltip(sample, { pin = false } = {}) {
    const tooltip = scroller.querySelector?.(".aviation-meteogram-wind-tooltip");
    if (!tooltip || !sample?.dataset?.windTooltip) return;
    activeWindTooltipSample = sample;
    windTooltipPinned = pin;
    tooltip.textContent = sample.dataset.windTooltip;
    tooltip.hidden = false;
    const visibleWidth = Math.max(120, Number(scroller.clientWidth) || 320);
    tooltip.style.maxWidth = `${Math.max(112, Math.min(230, visibleWidth - 16))}px`;
    const tooltipWidth = Math.min(Number(tooltip.offsetWidth) || 210, visibleWidth - 16);
    const sampleX = Number(sample.dataset.tooltipX);
    const left = clamp(
      Number.isFinite(sampleX) ? sampleX - tooltipWidth / 2 : scroller.scrollLeft + 8,
      scroller.scrollLeft + 8,
      scroller.scrollLeft + visibleWidth - tooltipWidth - 8,
    );
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${METEOGRAM_ROWS.windSpeed.top + 3}px`;
  }
  function hideCloudTooltip({ force = false } = {}) {
    if (cloudTooltipPinned && !force) return;
    const tooltip = scroller.querySelector?.(".aviation-meteogram-cloud-tooltip");
    if (tooltip) {
      tooltip.hidden = true;
      tooltip.classList?.remove("is-pinned");
    }
    activeCloudTooltipSample = null;
    if (force) cloudTooltipPinned = false;
  }
  function showCloudTooltip(sample, { pin = false } = {}) {
    const tooltip = scroller.querySelector?.(".aviation-meteogram-cloud-tooltip");
    if (!tooltip || !sample?.dataset?.cloudDetail) return;
    activeCloudTooltipSample = sample;
    cloudTooltipPinned = pin;
    tooltip.textContent = sample.dataset.cloudDetail;
    tooltip.hidden = false;
    tooltip.classList?.toggle("is-pinned", pin);
    const viewport = Math.max(120, Number(scroller.clientWidth) || 320);
    const protectedLeft = Number(latestDimensions?.plotLeft) || 0;
    const visibleLeft = Number(scroller.scrollLeft || 0) + protectedLeft + 8;
    const visibleRight = Number(scroller.scrollLeft || 0) + viewport - 8;
    const available = Math.max(100, visibleRight - visibleLeft);
    tooltip.style.maxWidth = `${Math.max(100, Math.min(300, available))}px`;
    const tooltipWidth = Math.min(Number(tooltip.offsetWidth) || 250, available);
    const sampleX = Number(sample.dataset.tooltipX);
    tooltip.style.left = `${clamp(
      Number.isFinite(sampleX) ? sampleX - tooltipWidth / 2 : visibleLeft,
      visibleLeft,
      Math.max(visibleLeft, visibleRight - tooltipWidth),
    )}px`;
    tooltip.style.top = `${METEOGRAM_ROWS.clouds.top + 4}px`;
  }
  function scheduleDraw() {
    if (destroyed) return;
    if (frame) view.cancelAnimationFrame?.(frame);
    frame = view.requestAnimationFrame ? view.requestAnimationFrame(draw) : 0;
    if (!view.requestAnimationFrame) draw();
  }
  controls.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-meteogram-setting]");
    if (!button) return;
    const setting = button.dataset.meteogramSetting;
    if (!(setting in settings)) return;
    settings[setting] = button.dataset.meteogramValue;
    draw();
  });
  zoomControls.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-meteogram-zoom]");
    if (!button || !latestDimensions) return;
    const currentIndex = METEOGRAM_ZOOM_FACTORS.indexOf(zoomFactor);
    const nextIndex = button.dataset.meteogramZoom === "reset"
      ? 0
      : button.dataset.meteogramZoom === "in"
        ? Math.min(METEOGRAM_ZOOM_FACTORS.length - 1, currentIndex + 1)
        : Math.max(0, currentIndex - 1);
    const nextFactor = METEOGRAM_ZOOM_FACTORS[nextIndex];
    if (nextFactor === zoomFactor) return;
    const scale = Number(latestDimensions.pixelsPerHour) / (60 * 60 * 1000);
    const firstPointX = Number(latestDimensions.plotLeft) + Number(latestDimensions.columnWidth) / 2;
    const visibleTimelineWidth = Math.max(0, Number(scroller.clientWidth || latestDimensions.viewportWidth) - latestDimensions.plotLeft);
    const visibleCenterX = Number(scroller.scrollLeft || 0) + latestDimensions.plotLeft + visibleTimelineWidth / 2;
    pendingZoomCenterTime = Number.isFinite(scale) && scale > 0
      ? clamp(
        Number(latestDimensions.firstTime) + (visibleCenterX - firstPointX) / scale,
        Number(latestDimensions.firstTime),
        Number(latestDimensions.lastTime),
      )
      : null;
    zoomFactor = nextFactor;
    draw();
  });
  for (const button of mobileNavigationButtons) {
    button.addEventListener("click", () => {
      const dimensions = latestDimensions;
      if (!dimensions) return;
      const anchorTime = mobileNavigationAnchor.time;
      const dividerX = Number.isFinite(Date.parse(anchorTime))
        ? dimensions.xForTime(anchorTime)
        : null;
      scroller.scrollLeft = meteogramMobileNavigationScrollLeft(button.dataset.meteogramPan, {
        currentScrollLeft: scroller.scrollLeft,
        scrollWidth: scroller.scrollWidth,
        clientWidth: scroller.clientWidth,
        plotLeft: dimensions.plotLeft,
        dividerX,
      });
      updateStickyTimeRuler();
    });
  }
  scroller.addEventListener("pointerover", (event) => {
    const cloudSample = event.target.closest?.("[data-cloud-detail-sample]");
    if (cloudSample && !cloudTooltipPinned) {
      showCloudTooltip(cloudSample);
      return;
    }
    if (windTooltipPinned) return;
    const sample = event.target.closest?.("[data-wind-speed-sample]");
    if (sample) showWindTooltip(sample);
  });
  scroller.addEventListener("pointerout", (event) => {
    const cloudSample = event.target.closest?.("[data-cloud-detail-sample]");
    if (cloudSample) {
      if (!cloudSample.contains?.(event.relatedTarget)) hideCloudTooltip();
      return;
    }
    const sample = event.target.closest?.("[data-wind-speed-sample]");
    if (sample?.contains?.(event.relatedTarget)) return;
    hideWindTooltip();
  });
  scroller.addEventListener("focusin", (event) => {
    const cloudSample = event.target.closest?.("[data-cloud-detail-sample]");
    if (cloudSample) {
      showCloudTooltip(cloudSample);
      return;
    }
    const sample = event.target.closest?.("[data-wind-speed-sample]");
    if (sample) showWindTooltip(sample);
  });
  scroller.addEventListener("focusout", (event) => {
    const cloudSample = event.target.closest?.("[data-cloud-detail-sample]");
    if (cloudSample) {
      if (!cloudSample.contains?.(event.relatedTarget)) hideCloudTooltip();
      return;
    }
    const sample = event.target.closest?.("[data-wind-speed-sample]");
    if (sample?.contains?.(event.relatedTarget)) return;
    hideWindTooltip();
  });
  scroller.addEventListener("click", (event) => {
    if (event.target.closest?.(".aviation-meteogram-cloud-tooltip")) return;
    const cloudSample = event.target.closest?.("[data-cloud-detail-sample]");
    if (cloudSample) {
      hideWindTooltip({ force: true });
      if (cloudTooltipPinned && cloudSample === activeCloudTooltipSample) hideCloudTooltip({ force: true });
      else showCloudTooltip(cloudSample, { pin: true });
      return;
    }
    const sample = event.target.closest?.("[data-wind-speed-sample]");
    if (!sample) {
      hideWindTooltip({ force: true });
      hideCloudTooltip({ force: true });
      return;
    }
    hideCloudTooltip({ force: true });
    if (windTooltipPinned && sample === activeWindTooltipSample) {
      hideWindTooltip({ force: true });
      return;
    }
    showWindTooltip(sample, { pin: true });
  });
  scroller.addEventListener("keydown", (event) => {
    const cloudSample = event.target.closest?.("[data-cloud-detail-sample]");
    if (cloudSample && ["Enter", " "].includes(event.key)) {
      event.preventDefault?.();
      showCloudTooltip(cloudSample, { pin: true });
      return;
    }
    if (cloudSample && cloudTooltipPinned && ["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End"].includes(event.key)) {
      const cloudTooltip = scroller.querySelector?.(".aviation-meteogram-cloud-tooltip");
      if (cloudTooltip) {
        event.preventDefault?.();
        const pageStep = Math.max(32, Number(cloudTooltip.clientHeight || 0) * 0.8);
        if (event.key === "Home") cloudTooltip.scrollTop = 0;
        else if (event.key === "End") cloudTooltip.scrollTop = cloudTooltip.scrollHeight;
        else cloudTooltip.scrollTop += ["ArrowDown", "PageDown"].includes(event.key)
          ? event.key === "ArrowDown" ? 24 : pageStep
          : event.key === "ArrowUp" ? -24 : -pageStep;
      }
      return;
    }
    if (event.key === "Escape") {
      const returnTarget = activeCloudTooltipSample;
      hideWindTooltip({ force: true });
      hideCloudTooltip({ force: true });
      returnTarget?.focus?.({ preventScroll: true });
    }
  });
  scroller.addEventListener("scroll", () => {
    if (!frame && historySlice && Math.abs(scroller.scrollLeft - historySlice.left) > historySlice.buffer / 2) scheduleDraw();
    updateStickyTimeRuler();
    hideCloudTooltip({ force: true });
    if (windTooltipScrollFrame) view.cancelAnimationFrame?.(windTooltipScrollFrame);
    const settleTooltipAfterScroll = () => {
      windTooltipScrollFrame = 0;
      if (activeWindTooltipSample && doc.activeElement === activeWindTooltipSample) {
        showWindTooltip(activeWindTooltipSample, { pin: windTooltipPinned });
        return;
      }
      hideWindTooltip({ force: true });
    };
    windTooltipScrollFrame = view.requestAnimationFrame
      ? view.requestAnimationFrame(settleTooltipAfterScroll)
      : 0;
    if (!view.requestAnimationFrame) settleTooltipAfterScroll();
  }, { passive: true });
  container.addEventListener?.("scroll", updateStickyTimeRuler, { passive: true });

  const ResizeObserverCtor = view.ResizeObserver;
  const resizeObserver = ResizeObserverCtor ? new ResizeObserverCtor(scheduleDraw) : null;
  resizeObserver?.observe(scroller);
  if (!resizeObserver) view.addEventListener?.("resize", scheduleDraw);
  view.addEventListener?.("orientationchange", scheduleDraw);
  doc.addEventListener?.("fullscreenchange", scheduleDraw);
  Promise.resolve(doc.fonts?.ready).then(() => {
    if (doc.fonts?.ready) scheduleDraw();
  });
  draw();

  return {
    model,
    settings,
    redraw: draw,
    getViewState() {
      const activeElement = doc.activeElement;
      const focusKey = activeElement === scroller
        ? "timeline"
        : activeElement === dataSummary
          ? "table-summary"
          : activeElement === dataTableScroller
            ? "table-scroll"
            : activeElement?.dataset?.meteogramSetting && activeElement?.dataset?.meteogramValue
              ? `toggle:${activeElement.dataset.meteogramSetting}:${activeElement.dataset.meteogramValue}`
              : activeElement?.dataset?.meteogramZoom
                ? `zoom:${activeElement.dataset.meteogramZoom}`
              : "";
      return {
        settings: { ...settings },
        zoomFactor,
        scrollLeft: scroller.scrollLeft,
        dataTableOpen: Boolean(dataDetails.open),
        dataTableScrollLeft: dataTableScroller.scrollLeft,
        focusKey,
      };
    },
    getPrintState() {
      const dimensions = latestDimensions;
      const timelineStart = Number(dimensions?.firstTime);
      const timelineScale = Number(dimensions?.pixelsPerHour) / (60 * 60 * 1000);
      const plotLeft = Number(dimensions?.plotLeft || dimensions?.labelWidth || 0);
      const firstPointX = plotLeft + Number(dimensions?.columnWidth || 0) / 2;
      const visibleStageLeft = Number(scroller.scrollLeft || 0) + plotLeft;
      const visibleStageRight = Number(scroller.scrollLeft || 0) + Number(scroller.clientWidth || 0);
      const inverseTime = (stageX) => timelineStart + (stageX - firstPointX) / timelineScale;
      const visibleStartTime = Number.isFinite(timelineStart) && Number.isFinite(timelineScale) && timelineScale > 0
        ? Math.max(timelineStart, inverseTime(visibleStageLeft))
        : NaN;
      const visibleEndTime = Number.isFinite(visibleStartTime)
        ? Math.min(Number(dimensions?.lastTime), inverseTime(visibleStageRight))
        : NaN;
      const visibleStart = Number.isFinite(visibleStartTime) ? new Date(visibleStartTime).toISOString() : null;
      const visibleEnd = Number.isFinite(visibleEndTime) ? new Date(visibleEndTime).toISOString() : null;
      return {
        model,
        settings: { ...settings },
        rangeLabel,
        visibleRange: visibleStart && visibleEnd && Date.parse(visibleEnd) > Date.parse(visibleStart)
          ? { startZ: visibleStart, endZ: visibleEnd }
          : null,
      };
    },
    destroy() {
      destroyed = true;
      resizeObserver?.disconnect();
      if (!resizeObserver) view.removeEventListener?.("resize", scheduleDraw);
      view.removeEventListener?.("orientationchange", scheduleDraw);
      doc.removeEventListener?.("fullscreenchange", scheduleDraw);
      if (frame) view.cancelAnimationFrame?.(frame);
      if (windTooltipScrollFrame) view.cancelAnimationFrame?.(windTooltipScrollFrame);
      container.removeEventListener?.("scroll", updateStickyTimeRuler);
      if (model.historyWindow) dataDetails.removeEventListener("toggle", drawTable);
      labelMeasurer.element?.remove?.();
      stickyTimeRuler.remove?.();
    },
  };
}
