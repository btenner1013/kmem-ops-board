import { openMeteogramPrintPreview } from "./meteogram-print-preview.js";
import {
  LOOKUP_RANGES, HISTORY_RANGES, resolveStationTimeZone,
  decodeMetarReport,
  decodeTafReport,
  formatDecodedTafText,
  formatStationLocalTime,
  isValidIcao,
  lookupAviationWeather,
  normalizeIcao,
} from "./aviation-weather-lookup-core.js";
import { meteogramLookupRequest, parseNwsGridForecast } from "./weather-meteogram-core.js";
import { meteogramForecastSourceState, renderAviationMeteogram } from "./weather-meteogram.js";
import {
  buildMeteogramPrintPagesMarkup,
  buildMeteogramPrintPlan,
  meteogramPrintDefaultValues,
  paginateMeteogramPrintModel,
  resolveMeteogramPrintRange,
} from "./weather-meteogram-print.js";

import { calendarDate, historyBounds } from "./aviation-weather-history.js";

import { SIG_FILTERS, significantMatches } from "./aviation-sigwx.js";

const PRODUCT_NAMES = new Set(["ATIS", "REPORTS", "METEOGRAM"]);
const LOOKUP_TIMEOUT_MS = 30000;
const METEOGRAM_REFRESH_MS = 5 * 60 * 1000;
const TAF_SNAPSHOT_SCHEMA_VERSION = 1;
const TAF_SNAPSHOT_SOURCE_POLICY = "NOAA_AWC_COMPLETE_CURRENT_CACHE";
const NWS_KMEM_POINT = Object.freeze({ latitude: 35.0424, longitude: -89.9767 });
const NWS_KMEM_POINT_URL = `https://api.weather.gov/points/${NWS_KMEM_POINT.latitude},${NWS_KMEM_POINT.longitude}`;
const NWS_KMEM_STATION_URL = "https://api.weather.gov/stations/KMEM";
const NWS_GRID_PATH_PATTERN = /^\/gridpoints\/[A-Z0-9]{3}\/\d+,\d+$/;
const GFS_PRESSURE_API_URL = "https://api.open-meteo.com/v1/gfs";
const GFS_PRESSURE_MODEL = "gfs_seamless";
const GFS_PRESSURE_SOURCE = "NOAA GFS / HRRR via Open-Meteo";
const ATIS_GURU_REFERENCE_BASE_URL = "https://atis.guru/atis/";
const ATIS_GURU_REFERENCE_LABEL = "ATIS.guru reference ↗";
const ATIS_GURU_REFERENCE_WARNING = "External reference only — currentness not validated";
const ATIS_GURU_REFERENCE_STATES = new Set(["unsupported", "unavailable", "empty", "error"]);

export function applyLookupDialogState(elements, open, scheduleFocus = (callback) => callback()) {
  const { overlay, body, focusTarget, returnFocus } = elements || {};
  if (!overlay) return;
  overlay.hidden = !open;
  overlay.setAttribute("aria-hidden", open ? "false" : "true");
  body?.classList?.toggle("aviation-lookup-open", open);
  const target = open ? focusTarget : returnFocus;
  if (target?.focus) scheduleFocus(() => target.focus());
}

export function formatZulu(timestamp) {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime())
    ? `${date.toISOString().slice(8, 10)}${date.toISOString().slice(11, 16).replace(":", "")}Z`
    : "TIME UNKNOWN";
}

export function formatAtisAge(ageMinutes) {
  const numeric = Number(ageMinutes);
  if (!Number.isFinite(numeric) || numeric < 0) return "";
  const minutes = Math.max(0, Math.round(numeric));
  if (minutes < 120) return `${minutes} MIN OLD`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder ? `${hours}H ${remainder}M OLD` : `${hours}H OLD`;
}

export function getAtisGuruReference({ station, product, range, response } = {}) {
  const icao = normalizeIcao(station);
  const reports = Array.isArray(response?.reports) ? response.reports : [];
  if (
    !isValidIcao(icao)
    || icao === "KMEM"
    || String(product || "").trim().toUpperCase() !== "ATIS"
    || String(range || "") !== "recent"
    || !ATIS_GURU_REFERENCE_STATES.has(response?.state)
    || reports.length
  ) {
    return null;
  }
  return {
    href: `${ATIS_GURU_REFERENCE_BASE_URL}${icao}`,
    label: ATIS_GURU_REFERENCE_LABEL,
    warning: ATIS_GURU_REFERENCE_WARNING,
    target: "_blank",
    rel: "noopener noreferrer",
  };
}

export function renderAtisGuruReference(container, reference) {
  if (!container || !reference) return null;
  const ownerDocument = container.ownerDocument || document;
  const block = ownerDocument.createElement("div");
  block.className = "aviation-lookup-external-reference";

  const link = ownerDocument.createElement("a");
  link.textContent = reference.label;
  link.setAttribute("href", reference.href);
  link.setAttribute("target", reference.target);
  link.setAttribute("rel", reference.rel);

  const warning = ownerDocument.createElement("span");
  warning.textContent = reference.warning;
  block.append(link, warning);
  container.appendChild(block);
  return block;
}

function clearChildren(element) {
  while (element?.firstChild) element.removeChild(element.firstChild);
}

export function formatReportIdentity(report) {
  const product = String(report?.product || "").trim().toUpperCase();
  const station = String(report?.station || "").trim().toUpperCase();
  const rawVariant = String(report?.variant || "").trim().toUpperCase();
  const isLocalAtisArchive = report?.source === "KMEM local D-ATIS archive";
  const hideGenericArchiveVariant = isLocalAtisArchive && ["COMBINED", "OTHER"].includes(rawVariant);
  const variant = rawVariant && !hideGenericArchiveVariant ? ` ${rawVariant}` : "";
  const rawLetter = String(report?.letterName || report?.letter || "").trim().toUpperCase();
  const letter = rawLetter ? ` INFO ${rawLetter}` : "";
  return `${product}${variant} ${station}${letter}`.trim();
}

function renderWindMarkedText(element, value, detail, replaceDetail = false) {
  const windIcon = globalThis.boardWindIcon;
  if (typeof windIcon !== "function" || !detail) {
    element.textContent = value;
    return;
  }
  const icon = document.createElement("span");
  icon.innerHTML = windIcon();
  element.append(value.slice(0, detail.index), icon, " " + value.slice(detail.index + (replaceDetail ? detail[0].length : 0)));
}

function appendDecodedReport(container, decoded) {
  if (decoded?.product === "TAF") {
    const text = document.createElement("pre");
    text.className = "aviation-lookup-message-text";
    const message = formatDecodedTafText(decoded);
    if (typeof globalThis.boardWindIcon === "function") {
      for (const [index, line] of message.split("\n").entries()) {
        if (index) text.append("\n");
        const shear = line.match(/^⚠️\s+(?=Low-level wind shear:)/u);
        const gust = line.startsWith("Surface wind:") ? line.match(/\bgusting\b/i) : null;
        const squall = /^(?:\p{Extended_Pictographic}\uFE0F?\s+)*Weather:/u.test(line) ? line.match(/\bsqualls?\b/i) : null;
        const windDetail = shear || gust || squall;
        if (windDetail) {
          const detail = document.createElement("span");
          renderWindMarkedText(detail, line, windDetail, Boolean(shear));
          text.append(detail);
        } else {
          text.append(line);
        }
      }
    } else {
      text.textContent = message;
    }
    container.appendChild(text);
    return message;
  }
  const heading = document.createElement("div");
  heading.className = "aviation-lookup-decoded-heading";
  heading.textContent = decoded?.title || "DECODED REPORT";

  const disclaimer = document.createElement("div");
  disclaimer.className = "aviation-lookup-decoded-disclaimer";
  disclaimer.textContent = "DECODED — FOR REFERENCE ONLY";
  container.append(heading, disclaimer);

  for (const section of Array.isArray(decoded?.sections) ? decoded.sections : []) {
    const block = document.createElement("section");
    block.className = "aviation-lookup-decoded-section";
    const title = document.createElement("h3");
    title.textContent = section.heading || "DETAILS";
    const list = document.createElement("dl");
    for (const line of Array.isArray(section.lines) ? section.lines : []) {
      const term = document.createElement("dt");
      term.textContent = String(line?.label || "DETAIL");
      const detail = document.createElement("dd");
      const value = String(line?.value || "UNKNOWN");
      const windDetail = term.textContent === "Wind" ? value.match(/\bgusting\b/i)
        : /^(?:Present|Recent) Weather$/.test(term.textContent) ? value.match(/\bsqualls?\b/i) : null;
      renderWindMarkedText(detail, value, windDetail);
      list.append(term, detail);
    }
    block.append(title, list);
    container.appendChild(block);
  }

  const undecoded = Array.isArray(decoded?.undecoded) ? decoded.undecoded.filter(Boolean) : [];
  if (undecoded.length) {
    const unknown = document.createElement("section");
    unknown.className = "aviation-lookup-decoded-section aviation-lookup-undecoded";
    const title = document.createElement("h3");
    title.textContent = "UNDECODED";
    const value = document.createElement("p");
    value.textContent = undecoded.map((token) => `[${token}]`).join(" ");
    unknown.append(title, value);
    container.appendChild(unknown);
  }
}

export async function fetchCurrentTafSnapshot({
  station,
  now = new Date(),
  signal,
  fetchImpl = fetch,
  baseUrl = "http://localhost/",
} = {}) {
  const requestedStation = normalizeIcao(station);
  const url = new URL("./taf_current.json", baseUrl);
  url.searchParams.set("lookup", String(new Date(now).getTime()));
  const response = await fetchImpl(url.toString(), {
    cache: "no-store",
    signal,
    headers: { Accept: "application/json" },
  });
  if (!response?.ok) throw new Error(`HTTP ${response?.status || "ERROR"}`);
  const payload = await response.json();
  if (
    payload?.schemaVersion !== TAF_SNAPSHOT_SCHEMA_VERSION
    || payload?.sourcePolicy !== TAF_SNAPSHOT_SOURCE_POLICY
    || !Array.isArray(payload?.reports)
  ) {
    throw new Error("Current TAF snapshot schema is invalid");
  }
  return payload.reports
    .filter((report) => normalizeIcao(report?.station) === requestedStation)
    .map((report) => ({
      ...report,
      timestamp: report.issueTime,
      issuanceTime: report.issueTime,
      source: "NOAA Aviation Weather Center current TAF cache",
    }));
}

function validatedNwsGridUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:"
      || url.hostname !== "api.weather.gov"
      || url.port
      || url.username
      || url.password
      || url.search
      || url.hash
      || !NWS_GRID_PATH_PATTERN.test(url.pathname)
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function isNwsGridPayload(payload) {
  return Boolean(
    payload
    && !Array.isArray(payload)
    && payload.type === "Feature"
    && payload.properties
    && typeof payload.properties === "object"
    && !Array.isArray(payload.properties),
  );
}

export async function fetchNwsMeteogramSupplement({
  station,
  signal,
  fetchImpl = fetch,
  fetchedAt = () => new Date(),
} = {}) {
  if (normalizeIcao(station) !== "KMEM") return null;
  const requestOptions = {
    signal,
    headers: { Accept: "application/geo+json" },
  };
  const pointResponse = await fetchImpl(NWS_KMEM_POINT_URL, requestOptions);
  if (!pointResponse?.ok) throw new Error(`NWS point HTTP ${pointResponse?.status || "ERROR"}`);
  const pointPayload = await pointResponse.json();
  const sourceUrl = validatedNwsGridUrl(pointPayload?.properties?.forecastGridData);
  if (!sourceUrl) throw new Error("NWS point response has an invalid forecastGridData URL");

  const gridResponse = await fetchImpl(sourceUrl, requestOptions);
  if (!gridResponse?.ok) throw new Error(`NWS grid HTTP ${gridResponse?.status || "ERROR"}`);
  const payload = await gridResponse.json();
  if (!isNwsGridPayload(payload)) throw new Error("NWS grid response is malformed");

  const fetchedDate = fetchedAt();
  const fetchedZ = fetchedDate instanceof Date ? fetchedDate.toISOString() : new Date(fetchedDate).toISOString();
  const envelope = {
    payload,
    sourceUrl,
    pointUrl: NWS_KMEM_POINT_URL,
    stationUrl: NWS_KMEM_STATION_URL,
    fetchedZ,
    point: { ...NWS_KMEM_POINT },
  };
  if (!parseNwsGridForecast(envelope, { station: "KMEM", now: fetchedDate })) {
    throw new Error("NWS grid response failed identity, validity, or field validation");
  }
  return envelope;
}

export async function fetchGfsMeteogramPressureForecast({
  station,
  signal,
  fetchImpl = fetch,
  fetchedAt = () => new Date(),
} = {}) {
  const requestedStation = normalizeIcao(station);
  if (requestedStation !== "KMEM") return null;
  const url = new URL(GFS_PRESSURE_API_URL);
  url.searchParams.set("latitude", String(NWS_KMEM_POINT.latitude));
  url.searchParams.set("longitude", String(NWS_KMEM_POINT.longitude));
  url.searchParams.set("hourly", "pressure_msl");
  url.searchParams.set("forecast_hours", "48");
  url.searchParams.set("timezone", "UTC");
  url.searchParams.set("models", GFS_PRESSURE_MODEL);
  const response = await fetchImpl(url.toString(), {
    cache: "no-store",
    signal,
    headers: { Accept: "application/json" },
  });
  if (!response?.ok) throw new Error(`GFS pressure HTTP ${response?.status || "ERROR"}`);
  const payload = await response.json();
  if (!payload || Array.isArray(payload) || typeof payload !== "object") {
    throw new Error("GFS pressure response is malformed");
  }
  const fetchedDate = fetchedAt();
  const fetchedZ = fetchedDate instanceof Date ? fetchedDate.toISOString() : new Date(fetchedDate).toISOString();
  return {
    product: "OPEN_METEO_GFS_MSLP",
    station: requestedStation,
    source: GFS_PRESSURE_SOURCE,
    sourceUrl: url.toString(),
    fetchedZ,
    point: { ...NWS_KMEM_POINT },
    model: GFS_PRESSURE_MODEL,
    payload,
  };
}

export function toggleDecodedReport(toggle, panel) {
  if (!toggle || !panel) return false;
  const expanded = toggle.getAttribute("aria-expanded") !== "true";
  toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
  toggle.textContent = expanded ? "HIDE DECODED" : "DECODE";
  panel.hidden = !expanded;
  return expanded;
}

function decodedReport(report) {
  const product = String(report?.product || "").toUpperCase();
  const options = {
    station: report?.station,
    timestamp: report?.timestamp,
    variant: report?.variant,
    referenceTime: report?.timestamp,
  };
  if (product === "METAR" || product === "SPECI") return decodeMetarReport(report, options);
  if (product === "TAF") return decodeTafReport(report, options);
  return null;
}

async function writeDecodedTafClipboard(clipboard, text) {
  if (!clipboard) throw new Error("Clipboard unavailable");
  if (clipboard.write && typeof globalThis.ClipboardItem === "function") {
    const escape = value => value.replace(/[&<>]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]);
    // Give rich-text destinations real paragraphs, including the blank lines
    // that distinguish forecast periods. Plain text is the same visible text.
    const html = text.split("\n").map(line => `<p style="margin:0">${line ? escape(line) : "&nbsp;"}</p>`).join("");
    try {
      await clipboard.write([new globalThis.ClipboardItem({
        "text/plain": new Blob([text], { type: "text/plain" }),
        "text/html": new Blob([html], { type: "text/html" }),
      })]);
      return;
    } catch {
      // Plain text remains usable where writing rich clipboard data is restricted.
    }
  }
  if (!clipboard.writeText) throw new Error("Clipboard unavailable");
  await clipboard.writeText(text);
}

// Keep data attached to its own rendered card, including off-page print rows.
// Building a print view must never toggle a decoder or fetch a report.
const cardReport = new WeakMap();

export function lookupPrintTimes(station, range, window, asOf) {
  const hours = LOOKUP_RANGES.find(item=>item.value===range)?.hours;
  const end = window ? Math.min(window.endMs,asOf) : asOf;
  const start = window?.startMs ?? (hours ? asOf - hours*3600000 : null);
  const zone = resolveStationTimeZone(station);
  const interval = fmt => start === null ? "As of " + fmt(end)
    : fmt(start) + " – " + fmt(end) + (window && window.endMs <= asOf ? " (end excluded)" : "");
  return [
    ["ZULU",interval(t=>new Date(t).toISOString().slice(0,19).replace("T"," ")+"Z")],
    ["LOCAL",zone ? interval(t=>formatStationLocalTime(new Date(t),station)
      .replace(/(\d{2})(\d{2})L/,(_,h,m)=>h+":"+m+":"+new Date(t).toISOString().slice(17,19)+"L"))+" · "+zone : "Station local time unavailable"],
  ];
}

// Use the existing decoder. Remove pictograms in the print-only copy so
// weather information is legible on monochrome printers without emoji fonts.
export function lookupPrintDecode(report) {
  const decoded = decodedReport(report);
  if (!decoded) return [];
  const clean = value=>String(value).replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, "").trim();
  const sections = decoded.sections.filter(section=>section.heading !== "Report").map(section=>{
    const heading = section.heading === "Conditions" ? "Conditions"
      : section.heading.replace("TEMPORARY","TEMPO").replace("BECOMING","BECMG");
    const text = section.lines.map(({label,value})=>{
      const detail = clean(value);
      return label.toLowerCase() === detail.toLowerCase() ? detail : label+" "+detail;
    }).join(" · ");
    return [heading,text];
  }).filter(([,text])=>text);
  if (decoded.undecoded?.length) sections.push(["Undecoded",decoded.undecoded.join(" ")]);
  return sections;
}

function appendPrintDecode(card) {
  const report = cardReport.get(card);
  if (!report || report.product === "ATIS" || card.querySelector(".aviation-print-decode")) return;
  const sections = lookupPrintDecode(report);
  if (!sections.length) return;
  const doc = card.ownerDocument;
  const box = doc.createElement("div");
  box.className = "aviation-print-decode";
  const title = doc.createElement("strong");
  title.textContent = "DECODED  /  FOR REFERENCE ONLY";
  box.append(title);
  for (const [heading,text] of sections) {
    const section = doc.createElement("div");
    const label = doc.createElement("b");
    label.textContent = heading;
    section.append(label,doc.createTextNode("  "+text));
    box.append(section);
  }
  card.append(box);
}

export function renderResultCards(container, reports) {
  clearChildren(container);
  for (const report of reports) {
    const card = document.createElement("article");
    card.className = "aviation-lookup-result";
    cardReport.set(card,report);

    const meta = document.createElement("div");
    meta.className = "aviation-lookup-result-meta";
    const identity = document.createElement("strong");
    identity.textContent = formatReportIdentity(report);
    const timeStack = document.createElement("span");
    timeStack.className = "aviation-lookup-result-times";
    const zulu = document.createElement("span");
    zulu.className = "aviation-lookup-result-zulu";
    zulu.textContent = formatZulu(report.timestamp);
    const local = document.createElement("span");
    local.className = "aviation-lookup-result-local";
    const localTime = formatStationLocalTime(report.timestamp, report.station, { includeYear: false });
    local.textContent = localTime === "LOCAL TIME UNAVAILABLE" ? localTime : `LOCAL: ${localTime}`;
    timeStack.append(zulu, local);
    meta.append(identity, timeStack);

    const rawLabel = document.createElement("div");
    rawLabel.className = "aviation-lookup-raw-label";
    rawLabel.textContent = "RAW";

    const raw = document.createElement("pre");
    raw.className = "aviation-lookup-raw";
    raw.textContent = report.displayText || report.raw;

    card.appendChild(meta);
    if (report.lastReported === true) {
      card.classList.add("aviation-lookup-result-last-reported");
      const warning = document.createElement("div");
      warning.className = "aviation-lookup-last-reported-warning";
      const ageLabel = formatAtisAge(report.ageMinutes);
      const age = ageLabel ? ` · ${ageLabel}` : "";
      warning.textContent = `LAST REPORTED ATIS · NOT OPERATIONAL-CURRENT${age}`;
      card.appendChild(warning);
    }
    for (const match of report.sigMatches || []) {
      const line = document.createElement("div");
      line.className = "aviation-sig-match";
      const phase = document.createElement("strong");
      phase.textContent = match.label;
      line.append(phase, document.createTextNode(match.reasons.join(" · ")));
      card.appendChild(line);
    }
    card.append(rawLabel, raw);

    if (["METAR", "SPECI", "TAF"].includes(report.product)) {
      const controls = document.createElement("div");
      controls.className = "aviation-lookup-result-controls";
      const toggle = document.createElement("button");
      toggle.className = "aviation-lookup-decode-toggle";
      toggle.type = "button";
      toggle.textContent = "DECODE";
      toggle.setAttribute("aria-expanded", "false");
      const decodePanel = document.createElement("div");
      decodePanel.className = "aviation-lookup-decoded";
      decodePanel.hidden = true;
      // Long history windows can contain hundreds of reports. Only build a
      // decoder when opened, then keep its DOM and copy text until refresh.
      let onScreenText;
      function toggleDecode() {
        if (onScreenText === undefined) {
          onScreenText = appendDecodedReport(decodePanel, decodedReport(report)) ?? "";
        }
        return toggleDecodedReport(toggle, decodePanel);
      }
      controls.appendChild(toggle);
      card.appendChild(controls);
      if (report.product === "TAF") {
        const copy = document.createElement("button");
        copy.type = "button";
        controls.className += " aviation-lookup-taf-actions";
        copy.className = "aviation-lookup-decode-toggle aviation-lookup-copy";
        copy.textContent = "COPY TEXT";
        copy.hidden = true;
        copy.setAttribute("aria-label", "Copy decoded TAF text");
        const status = document.createElement("span");
        status.className = "aviation-lookup-copy-status";
        status.setAttribute("role", "status");
        const fallback = document.createElement("textarea");
        fallback.className = "aviation-lookup-copy-fallback";
        fallback.readOnly = true;
        fallback.hidden = true;
        fallback.setAttribute("aria-label", "Decoded TAF text to copy");
        copy.addEventListener("click", async () => {
          const text = onScreenText;
          try {
            await writeDecodedTafClipboard(globalThis.navigator?.clipboard, text);
            if (decodePanel.hidden) return;
            fallback.hidden = true;
            status.textContent = "Copied as shown.";
          } catch {
            if (decodePanel.hidden) return;
            fallback.value = text;
            fallback.hidden = false;
            fallback.focus();
            fallback.select();
            fallback.setSelectionRange(0, text.length);
            status.textContent = "Select and copy the text below.";
          }
        });
        controls.append(copy, status);
        card.appendChild(fallback);
        toggle.addEventListener("click", () => {
          const expanded = toggleDecode();
          copy.hidden = !expanded;
          if (!expanded) {
            fallback.hidden = true;
            status.textContent = "";
          }
        });
      } else {
        toggle.addEventListener("click", toggleDecode);
      }
      card.appendChild(decodePanel);
    }
    container.appendChild(card);
  }
}

function setStatus(statusElement, headline, detail = "", tone = "normal") {
  statusElement.className = `aviation-lookup-status aviation-lookup-status-${tone}`;
  statusElement.textContent = "";
  const heading = document.createElement("strong");
  heading.textContent = headline;
  statusElement.appendChild(heading);
  if (detail) {
    const explanation = document.createElement("span");
    explanation.textContent = detail;
    statusElement.appendChild(explanation);
  }
}

function focusableElements(panel) {
  return [...panel.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
  )].filter((element) => !element.hidden && element.offsetParent !== null);
}

export function initializeAviationWeatherLookup(doc = document) {
  const overlay = doc.getElementById("aviationWeatherLookupOverlay");
  const panel = doc.getElementById("aviationWeatherLookupPanel");
  const closeButton = doc.getElementById("aviationWeatherLookupClose");
  const printButton = doc.getElementById("aviationWeatherLookupPrint");
  const form = doc.getElementById("aviationWeatherLookupForm");
  const stationInput = doc.getElementById("aviationWeatherLookupStation");
  const rangeSelect = doc.getElementById("aviationWeatherLookupRange");
  const submitButton = doc.getElementById("aviationWeatherLookupSubmit");
  const status = doc.getElementById("aviationWeatherLookupStatus");
  const results = doc.getElementById("aviationWeatherLookupResults");
  const printSummary = doc.getElementById("aviationWeatherLookupPrintSummary");
  const meteogramPrintSetup = doc.getElementById("aviationMeteogramPrintSetup");
  const meteogramPrintPanel = doc.getElementById("aviationMeteogramPrintPanel");
  const meteogramPrintForm = doc.getElementById("aviationMeteogramPrintForm");
  const meteogramPrintBasis = doc.getElementById("aviationMeteogramPrintBasis");
  const meteogramPrintStatus = doc.getElementById("aviationMeteogramPrintStatus");
  const meteogramPrintPages = doc.getElementById("aviationMeteogramPrintPages");
  const meteogramPrintClose = doc.getElementById("aviationMeteogramPrintClose");
  const meteogramPrintCancel = doc.getElementById("aviationMeteogramPrintCancel");
  const meteogramPrintCalendarDate = doc.getElementById("aviationMeteogramPrintCalendarDate");
  const meteogramPrintStartDate = doc.getElementById("aviationMeteogramPrintStartDate");
  const meteogramPrintStartTime = doc.getElementById("aviationMeteogramPrintStartTime");
  const meteogramPrintEndDate = doc.getElementById("aviationMeteogramPrintEndDate");
  const meteogramPrintEndTime = doc.getElementById("aviationMeteogramPrintEndTime");
  const productButtons = [...doc.querySelectorAll("[data-aviation-product]")];
  const filters = doc.getElementById("aviationWeatherLookupFilters");
  const reportSwitches = [...doc.querySelectorAll("[data-aviation-report]")];
  if (!overlay || !panel || !closeButton || !printButton || !form || !stationInput || !rangeSelect || !submitButton || !status || !results || !printSummary) return null;

  const dates = doc.getElementById("aviationHistoryDates");
  const zone = doc.getElementById("aviationHistoryZone");
  const day = doc.getElementById("aviationHistoryDate");
  const start = doc.getElementById("aviationHistoryStart");
  const end = doc.getElementById("aviationHistoryEnd");
  let searchWindow = null;
  let searchedAt = null;
  const pages = new Map();

  function dateFields() {
    if (!dates) return;
    const value = rangeSelect.value;
    const tz = resolveStationTimeZone(stationInput.value);
    dates.hidden = !["date", "custom", "today", "yesterday"].includes(value);
    if (!tz && stationInput.value.length === 4) zone.value = "Z";
    zone.disabled = !tz;
    const calendar = zone.value === "Z" ? "UTC" : tz || "UTC";
    const now = Date.now();
    const local = ms => new Intl.DateTimeFormat("sv-SE", {
      timeZone:calendar, year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hourCycle:"h23",
    }).format(ms).replace(" ","T");
    for (const field of [day,start,end]) {
      field.disabled = dates.hidden || value !== (field === day ? "date" : "custom");
      field.parentElement.hidden = field.disabled;
      field.min = field === day ? calendarDate(now-30*86400000,calendar) : local(now-30*86400000+60000);
      field.max = field === day ? calendarDate(now,calendar) : local(now);
    }
    if (!day.value) day.value = day.max;
    if (!start.value) start.value = local(now-86400000);
    if (!end.value) end.value = end.max;
  }

  function historyNote(node, response) {
    const coverage = response.coverage;
    if (!coverage) return;
    const detail = doc.createElement("details");
    detail.className = "aviation-history-note";
    const summary = doc.createElement("summary");
    const sources = new Set(response.reports.flatMap(r=>r.sources?.length ? r.sources : [r.source])
      .map(name=>({ATIS_INFO_API:"ATIS.info",ATIS_RELAY:"ATIS Relay"})[name] || name));
    summary.textContent = [...sources].join(" / ") + " · " + response.detail;
    detail.appendChild(summary);
    const content = doc.createElement("div");
    content.textContent = coverage.gaps.length ? "Intervals without archived reports (UTC)\n"+coverage.gaps.join("\n")
      : "Coverage is based on received reports. Additional broadcasts may not have been archived.";
    detail.appendChild(content);
    node.appendChild(detail);
  }

  // Filter the immutable search response before paging. Coverage, provider
  // warnings, gaps and age always describe the original source response.
  function filtered(reports) {
    if (!sigToggle?.checked || product === "METEOGRAM") return reports;
    return reports.flatMap(report => {
      const sigMatches = significantMatches(report, sigSelection);
      return sigMatches.length ? [{...report, sigMatches}] : [];
    });
  }

  function showReports(node,response,reports) {
    if (!response.coverage) return renderResultCards(node,reports);
    clearChildren(node);
    historyNote(node,response);
    const size=40;
    const list=doc.createElement("div");
    list.className="aviation-history-list";
    const page={list,reports,offset:0};
    pages.set(node,page);
    if(reports.length>size){
      const bar=doc.createElement("div");
      bar.className="aviation-history-pages";
      const back=doc.createElement("button"),next=doc.createElement("button"),position=doc.createElement("span");
      function draw() {
        back.disabled=page.offset===0;
        next.disabled=page.offset+size>=reports.length;
        position.textContent=(page.offset+1)+"–"+Math.min(reports.length,page.offset+size)+" / "+reports.length;
        renderResultCards(list,reports.slice(page.offset,page.offset+size));
      }
      for(const [button,delta,label] of [[back,-size,"Previous"],[next,size,"Next"]]){
        button.type="button";
        button.textContent=label;
        button.addEventListener("click",()=>{page.offset+=delta;draw();bar.scrollIntoView({block:"nearest"});});
      }
      bar.append(back,position,next);
      node.appendChild(bar);
      draw();
    } else renderResultCards(list,reports);
    node.appendChild(list);
  }

  // Preserve any open decoder on the visible page. Build the other pages
  // only during printing and keep disabled report groups out of the job.
  function prepareHistoryPrint() {
    for (const [node,{list,reports,offset}] of pages) {
      if(node.hidden || reports.length<=40 || node.querySelector(".aviation-history-print"))continue;
      for(const [rows,side] of [[reports.slice(0,offset),"before"],[reports.slice(offset+40),"after"]]){
        if(!rows.length)continue;
        const rest=doc.createElement("div");
        rest.className="aviation-history-print";
        renderResultCards(rest,rows);
        list[side](rest);
      }
    }
  }

  let product = "ATIS";
  const rangeByProduct = new Map([[product, rangeSelect.value]]);
  let returnFocus = null;
  let requestNumber = 0;
  let activeController = null;
  let activeMeteogram = null;
  let meteogramRefreshTimer = 0;
  let currentReports = [];
  let updateReportSelection = null;
  let meteogramPrintSnapshot = null;
  let meteogramPrintReturnFocus = null;
  const view = doc.defaultView || window;
  const sharedFetch = (...args) => view.fetch(...args);

  const sigControls = doc.getElementById("aviationSigControls");
  const sigToggle = doc.getElementById("aviationSigToggle");
  const sigOptions = doc.getElementById("aviationSigOptions");
  const sigMenu = doc.getElementById("aviationSigMenu");
  const sigChoices = doc.getElementById("aviationSigChoices");
  let sigSelection = ["all"];
  let refreshMatches = null;
  if (sigToggle) {
    const choices = Object.entries(SIG_FILTERS).map(([key,text]) => {
      const label = doc.createElement("label");
      const box = doc.createElement("input");
      box.type = "checkbox";
      box.dataset.sigFilter = key;
      box.checked = key === "all";
      label.append(box,doc.createTextNode(text));
      sigChoices.appendChild(label);
      return box;
    });
    function select(keys) {
      sigSelection = keys.length ? keys : ["all"];
      for (const box of choices) box.checked = sigSelection.includes(box.dataset.sigFilter);
      sigOptions.hidden = !sigToggle.checked;
      const short = sigSelection.length > 1 ? sigSelection.length + " selected"
        : sigSelection[0] === "all" ? "All" : SIG_FILTERS[sigSelection[0]].split(" / ")[0];
      sigOptions.textContent = short;
      sigOptions.title = sigSelection.map(k=>SIG_FILTERS[k]).join(" · ");
      sigOptions.setAttribute("aria-label","Choose SIG WX filters, " + sigOptions.title);
      refreshMatches?.();
      results.scrollTop = 0;
    }
    sigToggle.addEventListener("change",()=>select(["all"]));
    sigOptions.addEventListener("click",()=>sigMenu.showModal());
    sigMenu.addEventListener("click",e=>{ if(e.target===sigMenu){
      const r=sigMenu.getBoundingClientRect();
      if(e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) sigMenu.close();
    }});
    sigChoices.addEventListener("change",e=>{
      const keys = choices.filter(box=>box.checked && box.dataset.sigFilter!=="all").map(box=>box.dataset.sigFilter);
      select(e.target.dataset.sigFilter === "all" ? ["all"] : keys);
    });
    doc.getElementById("aviationSigDone").addEventListener("click",()=>sigMenu.close());
    doc.getElementById("aviationSigReset").addEventListener("click",()=>{
      sigMenu.close();
      sigToggle.checked = false;
      select(["all"]);
      sigToggle.focus();
    });
  }

  function disposeMeteogram() {
    activeMeteogram?.destroy?.();
    activeMeteogram = null;
  }

  function stopMeteogramRefresh() {
    if (!meteogramRefreshTimer) return;
    view.clearTimeout(meteogramRefreshTimer);
    meteogramRefreshTimer = 0;
  }

  function scheduleMeteogramRefresh() {
    stopMeteogramRefresh();
    if (overlay.hidden || product !== "METEOGRAM" || !isValidIcao(stationInput.value)) return;
    meteogramRefreshTimer = view.setTimeout(async () => {
      meteogramRefreshTimer = 0;
      if (overlay.hidden || product !== "METEOGRAM") return;
      await runLookup({ preserveMeteogramView: true });
    }, METEOGRAM_REFRESH_MS);
  }

  function clearResultState(headline = "READY", detail = "") {
    stopMeteogramRefresh();
    requestNumber += 1;
    activeController?.abort();
    activeController = null;
    updateReportSelection = null;
    refreshMatches = null;
    submitButton.disabled = false;
    disposeMeteogram();
    currentReports = [];
    pages.clear();
    printButton.disabled = true;
    clearChildren(results);
    setStatus(status, headline, detail);
  }

  function updatePrintSummary() {
    const rangeLabel = rangeSelect.options?.[rangeSelect.selectedIndex]?.textContent || rangeSelect.value;
    const station = normalizeIcao(stationInput.value);
    const filtered = sigToggle?.checked && product !== "METEOGRAM";
    const selected = product === "REPORTS" ? reportSwitches.filter(input=>input.checked).map(input=>input.dataset.aviationReport) : [product];
    const totals = selected.map(name=>{
      const n = currentReports.filter(r=>(r.product === "SPECI" ? "METAR" : r.product) === name).length;
      return n+" "+(name==="METAR" ? "METAR/SPECI" : name);
    });
    const count = currentReports.length;
    const warning = status.classList.contains("aviation-lookup-status-warning") ? status.innerText.trim().replace(/\s+/g," ") : "";
    printSummary.textContent = "";
    for (const [label,value] of [
      ["AIRPORT",station],
      ["PRODUCT",selected.join(" / ")],
      ["RANGE",rangeLabel],
      ["GENERATED",new Date().toISOString().slice(0,16).replace("T"," ")+"Z"],
      ...lookupPrintTimes(station,rangeSelect.value,searchWindow,searchedAt),
      ["REPORTS",count+" total · "+totals.join(" / ")],
      ["SIG WX",filtered ? sigOptions.title : "Off"],
      ...(warning ? [["NOTICE",warning]] : []),
    ]) {
      const row = doc.createElement("div");
      const term = doc.createElement("strong");
      if (["ZULU","LOCAL","NOTICE"].includes(label)) row.className = "aviation-print-span";
      term.textContent = label + ": ";
      row.append(term, doc.createTextNode(value));
      printSummary.appendChild(row);
    }
  }

  function meteogramPrintElementsAvailable() {
    return Boolean(
      meteogramPrintSetup
      && meteogramPrintPanel
      && meteogramPrintForm
      && meteogramPrintBasis
      && meteogramPrintStatus
      && meteogramPrintPages
      && meteogramPrintClose
      && meteogramPrintCancel
      && meteogramPrintCalendarDate
      && meteogramPrintStartDate
      && meteogramPrintStartTime
      && meteogramPrintEndDate
      && meteogramPrintEndTime,
    );
  }

  function selectedMeteogramPrintChoice() {
    return meteogramPrintForm?.querySelector?.('input[name="meteogramPrintRange"]:checked')?.value || "current";
  }

  function meteogramPrintValues() {
    return {
      calendarDate: meteogramPrintCalendarDate?.value || "",
      startDate: meteogramPrintStartDate?.value || "",
      startTime: meteogramPrintStartTime?.value || "",
      endDate: meteogramPrintEndDate?.value || "",
      endTime: meteogramPrintEndTime?.value || "",
    };
  }

  function setMeteogramPrintStatus(message, tone = "") {
    if (!meteogramPrintStatus) return;
    meteogramPrintStatus.textContent = message;
    if (tone) meteogramPrintStatus.dataset.tone = tone;
    else delete meteogramPrintStatus.dataset.tone;
  }

  function currentMeteogramPrintRange() {
    if (!meteogramPrintSnapshot) return { ok: false, error: "The meteogram is not ready to print." };
    return resolveMeteogramPrintRange({
      choice: selectedMeteogramPrintChoice(),
      model: meteogramPrintSnapshot.model,
      settings: meteogramPrintSnapshot.settings,
      values: meteogramPrintValues(),
      visibleRange: meteogramPrintSnapshot.visibleRange,
    });
  }

  function currentMeteogramPrintPlan() {
    const range = currentMeteogramPrintRange();
    return range.ok
      ? buildMeteogramPrintPlan({
        model: meteogramPrintSnapshot.model,
        settings: meteogramPrintSnapshot.settings,
        range,
        rangeLabel: selectedMeteogramPrintChoice() === "current"
          ? meteogramPrintSnapshot.rangeLabel
          : selectedMeteogramPrintChoice() === "calendar"
            ? "Calendar day"
            : selectedMeteogramPrintChoice() === "visible"
              ? "Current visible window"
              : "Custom range",
      })
      : range;
  }

  function refreshMeteogramPrintSetup() {
    if (!meteogramPrintElementsAvailable()) return;
    const choice = selectedMeteogramPrintChoice();
    for (const fields of meteogramPrintForm.querySelectorAll?.("[data-print-fields]") || []) {
      fields.hidden = fields.dataset.printFields !== choice;
    }
    const range = currentMeteogramPrintRange();
    if (!range.ok) {
      setMeteogramPrintStatus(range.error || "Choose a valid print range.", "error");
      return;
    }
    const hours = range.durationHours;
    const pageCount = paginateMeteogramPrintModel(meteogramPrintSnapshot.model, range).length;
    const warning = range.warnings?.join(" ") || "";
    setMeteogramPrintStatus(
      `${hours.toFixed(hours % 1 ? 1 : 0)} HR · ${pageCount} LANDSCAPE ${pageCount === 1 ? "PAGE" : "PAGES"} · up to 12 hours per page; dense reports use additional pages.${warning ? ` ${warning}` : ""}`,
      warning ? "warning" : "",
    );
  }

  function closeMeteogramPrintSetup({ restoreFocus = true, preserveReturnFocus = false } = {}) {
    if (!meteogramPrintSetup) return;
    meteogramPrintSetup.hidden = true;
    meteogramPrintSetup.setAttribute("aria-hidden", "true");
    panel.inert = false;
    panel.setAttribute("aria-hidden", "false");
    const focusTarget = meteogramPrintReturnFocus;
    meteogramPrintSnapshot = null;
    if (restoreFocus) {
      meteogramPrintReturnFocus = null;
      focusTarget?.focus?.();
    } else if (!preserveReturnFocus) {
      meteogramPrintReturnFocus = null;
    }
  }

  function openMeteogramPrintSetup() {
    if (!meteogramPrintElementsAvailable() || !activeMeteogram?.getPrintState) return false;
    meteogramPrintSnapshot = activeMeteogram.getPrintState();
    meteogramPrintReturnFocus = doc.activeElement || printButton;
    const defaults = meteogramPrintDefaultValues(meteogramPrintSnapshot);
    meteogramPrintCalendarDate.value = defaults.calendarDate;
    meteogramPrintStartDate.value = defaults.startDate;
    meteogramPrintStartTime.value = defaults.startTime;
    meteogramPrintEndDate.value = defaults.endDate;
    meteogramPrintEndTime.value = defaults.endTime;
    const currentRadio = meteogramPrintForm.querySelector?.('input[name="meteogramPrintRange"][value="current"]');
    if (currentRadio) currentRadio.checked = true;
    const visibleRadio = meteogramPrintForm.querySelector?.('input[name="meteogramPrintRange"][value="visible"]');
    if (visibleRadio) visibleRadio.disabled = !meteogramPrintSnapshot.visibleRange;
    const settings = meteogramPrintSnapshot.settings;
    meteogramPrintBasis.textContent = `TIME BASIS: ${settings.timeMode}${settings.timeMode === "LOCAL" ? ` · ${meteogramPrintSnapshot.model.timeZone}` : " · UTC/Z"} · °${settings.temperatureUnit} · ${settings.windUnit} · VIS ${settings.visibilityUnit === "M" ? "METERS" : "SM"}`;
    panel.inert = true;
    panel.setAttribute("aria-hidden", "true");
    meteogramPrintSetup.hidden = false;
    meteogramPrintSetup.setAttribute("aria-hidden", "false");
    refreshMeteogramPrintSetup();
    currentRadio?.focus?.();
    return true;
  }

  function setProduct(nextProduct) {
    const normalized = String(nextProduct || "").toUpperCase();
    if (!PRODUCT_NAMES.has(normalized)) return;
    stopMeteogramRefresh();
    if (normalized !== product) {
      const outgoingRange = rangeSelect.value;
      rangeByProduct.set(product, outgoingRange);
      product = normalized;
      rangeSelect.value = rangeByProduct.get(normalized)
        || (normalized === "METEOGRAM" && outgoingRange === "recent" ? "24" : outgoingRange);
      rangeByProduct.set(normalized, rangeSelect.value);
    }
    panel.classList.toggle("aviation-lookup-panel-meteogram", normalized === "METEOGRAM");
    filters.hidden = normalized !== "REPORTS";
    if (sigControls) sigControls.hidden = normalized === "METEOGRAM";
    dateFields();
    for (const button of productButtons) {
      const selected = button.dataset.aviationProduct === normalized;
      button.classList.toggle("aviation-lookup-product-active", selected);
      button.setAttribute("aria-pressed", selected ? "true" : "false");
    }
  }

  function close() {
    requestNumber += 1;
    activeController?.abort();
    activeController = null;
    updateReportSelection = null;
    refreshMatches = null;
    stopMeteogramRefresh();
    disposeMeteogram();
    closeMeteogramPrintSetup({ restoreFocus: false });
    if (sigToggle) {
      if (sigMenu.open) sigMenu.close();
      sigToggle.checked = false;
      sigOptions.hidden = true;
      sigSelection = ["all"];
    }
    doc.body.classList.remove("aviation-meteogram-printing");
    if (meteogramPrintPages) {
      meteogramPrintPages.hidden = true;
      meteogramPrintPages.textContent = "";
    }
    applyLookupDialogState(
      { overlay, body: doc.body, focusTarget: stationInput, returnFocus },
      false,
    );
  }

  function runReports(options, request) {
    const groups = reportSwitches.map((input) => {
      const node = doc.createElement("div");
      node.className = "aviation-lookup-report-group";
      results.appendChild(node);
      return { input, node, name: input.dataset.aviationReport, task: null, response: null };
    });

    function updateSummary() {
      const visible = groups.filter(({ input }) => input.checked);
      currentReports = visible.flatMap(group => group.filtered || []);
      const pending = visible.filter(({ response }) => !response);
      printButton.disabled = !currentReports.length || (pending.length>0 && !!searchWindow);
      submitButton.disabled = pending.length > 0;
      const details = [];
      for (const { name, response } of visible) {
        if (!response) continue;
        const age = (Date.now() - Date.parse(response.reports[0]?.timestamp)) / 60000;
        if (name === "METAR" && options.range === "recent" && age >= 60) {
          details.push(`METAR · ${formatAtisAge(age)}`);
        } else if (response.state !== "success" || response.partialFailures) {
          details.push(`${name} · ${response.detail || response.headline || "ONE SOURCE UNAVAILABLE"}`);
        }
      }
      const warning = details.length > 0;
      const count = currentReports.length;
      if (count && pending.length) details.push(`${pending[0].name} LOADING...`);
      const headline = count ? `${count} ${count === 1 ? "REPORT" : "REPORTS"}`
        : pending.length ? "LOADING..." : sigToggle?.checked && visible.some(g=>g.response?.reports.length)
          ? "NO SIG WX MATCHES" : details.shift();
      const tone = warning ? (count || pending.length ? "warning" : "error")
        : pending.length ? "loading" : "success";
      setStatus(status, headline, details.join(" · "), tone);
    }

    function show(group, response) {
      if (request !== requestNumber || options.signal.aborted) return;
      const previous = group.response?.reports[0];
      const next = response.reports[0];
      group.response = response;
      // A late peer must not reset an open decoder. Only replace the
      // preview card when the final provider comparison changes the winner.
      if (!previous || previous.raw !== next?.raw || previous.timestamp !== next?.timestamp
        || previous.variant !== next?.variant || previous.product !== next?.product) {
        const expanded = group.node.querySelector?.('[aria-expanded="true"]');
        group.filtered = filtered(response.reports);
        showReports(group.node, response, group.filtered);
        if (expanded) group.node.querySelector(".aviation-lookup-decode-toggle")?.click();
      }
      updateSummary();
    }

    async function load(group, now) {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      options.signal.addEventListener("abort", cancel, { once: true });
      const timeout = setTimeout(cancel, LOOKUP_TIMEOUT_MS);
      const preview = (report) => show(group, { state: "success", reports: [report] });
      try {
        const response = await lookupAviationWeather({
          ...options, product: group.name, now, signal: controller.signal,
          useNwsMetar: true, onCurrentMetar: preview, onCurrentTaf: preview,
        });
        show(group, response);
      } finally {
        clearTimeout(timeout);
        options.signal.removeEventListener("abort", cancel);
      }
    }

    refreshMatches = () => {
      for (const group of groups) {
        if (!group.response) continue;
        group.filtered = filtered(group.response.reports);
        showReports(group.node, group.response, group.filtered);
      }
      updateSummary();
    };

    // Retain results and decoder state within this exact station/range.
    // A product disabled before a new search is fetched only if enabled.
    updateReportSelection = (now = new Date()) => {
      for (const group of groups) {
        group.node.hidden = !group.input.checked;
        if (group.input.checked && !group.task) group.task = load(group, HISTORY_RANGES.has(options.range)?options.now:now);
      }
      updateSummary();
      return Promise.all(groups.map(({ task }) => task));
    };
    return updateReportSelection(options.now);
  }

  async function runLookup(options = {}) {
    const preservedMeteogramView = options?.preserveMeteogramView
      ? activeMeteogram?.getViewState?.() || null
      : null;
    stopMeteogramRefresh();
    if (product === "METEOGRAM" && rangeSelect.value === "recent") rangeSelect.value = "24";
    rangeByProduct.set(product, rangeSelect.value);
    const entered = normalizeIcao(stationInput.value);
    const station = product === "REPORTS" && entered === "TCM" ? "KTCM" : entered;
    stationInput.value = station;
    const meteogramRequest = product === "METEOGRAM"
      ? meteogramLookupRequest({ station, range: rangeSelect.value })
      : null;
    requestNumber += 1;
    const currentRequest = requestNumber;
    activeController?.abort();
    updateReportSelection = null;
    refreshMatches = null;
    const controller = new AbortController();
    activeController = controller;

    submitButton.disabled = true;
    printButton.disabled = true;
    currentReports = [];
    disposeMeteogram();
    setStatus(status, "LOADING...", "", "loading");
    clearChildren(results);

    pages.clear();
    dateFields();
    const lookupNow = new Date();
    searchedAt = lookupNow.getTime();
    const history = HISTORY_RANGES.has(rangeSelect.value);
    const selection = {timeMode:zone?.disabled?"Z":zone?.value, date:day?.value, start:start?.value, end:end?.value};
    searchWindow = null;
    if (history) {
      try { searchWindow = historyBounds(station,rangeSelect.value,lookupNow,selection); }
      catch (error) { clearResultState("INVALID RANGE",error.message);return; }
    }
    const liveMeteogram = product === "METEOGRAM" && !history;
    const lookupOptions = {
      station: meteogramRequest?.station || station,
      product: meteogramRequest?.product || product,
      range: meteogramRequest?.range || rangeSelect.value,
      now: lookupNow, selection,
      fetchImpl: sharedFetch,
      currentTafProvider: (providerRequest) => fetchCurrentTafSnapshot({
        ...providerRequest,
        fetchImpl: view.fetch.bind(view),
        baseUrl: doc.baseURI,
      }),
      baseUrl: doc.baseURI,
      signal: controller.signal,
    };
    if (product === "REPORTS") {
      if (!isValidIcao(station)) {
        submitButton.disabled = false;
        setStatus(status, "INVALID ICAO", "Enter a four-letter ICAO identifier.", "error");
        return;
      }
      return runReports(lookupOptions, currentRequest);
    }
    const timeout = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
    const responsePromise = lookupAviationWeather(lookupOptions);
    const tafResponsePromise = liveMeteogram
      ? lookupAviationWeather({ ...lookupOptions, product: "TAF", range: "recent" })
      : Promise.resolve(null);
    const supplementalForecastPromise = liveMeteogram && station === "KMEM"
      ? fetchNwsMeteogramSupplement({
        station,
        signal: controller.signal,
        fetchImpl: view.fetch.bind(view),
      }).catch(() => null)
      : Promise.resolve(null);
    const pressureForecastPromise = liveMeteogram && station === "KMEM"
      ? fetchGfsMeteogramPressureForecast({
        station,
        signal: controller.signal,
        fetchImpl: view.fetch.bind(view),
      }).catch(() => null)
      : Promise.resolve(null);
    const [response, tafResponse, supplementalForecast, pressureForecast] = await Promise.all([
      responsePromise,
      tafResponsePromise,
      supplementalForecastPromise,
      pressureForecastPromise,
    ]);
    clearTimeout(timeout);
    if (currentRequest !== requestNumber) return;
    if (activeController === controller) activeController = null;
    submitButton.disabled = false;
    if (!history) scheduleMeteogramRefresh();

    if (response.state === "success") {
      const count = response.reports.length;
      if (product === "METEOGRAM") {
        const rangeLabel = rangeSelect.options?.[rangeSelect.selectedIndex]?.textContent || `Past ${meteogramRequest.range} hours`;
        activeMeteogram = renderAviationMeteogram(results, response.reports, {
          station,
          rangeLabel,
          historyWindow:searchWindow,
          tafReports: tafResponse?.state === "success" ? tafResponse.reports : [],
          supplementalForecast,
          pressureForecast,
          now: lookupNow,
          doc,
          view,
          initialViewState: preservedMeteogramView,
        });
        if (!activeMeteogram) {
          setStatus(status, "INSUFFICIENT HISTORY", "No complete METAR/SPECI observations could be plotted.", "warning");
          return;
        }
        if (history) {
          currentReports=response.reports;
          printButton.disabled=false;
          setStatus(status,activeMeteogram.model.observations.length+" OBS","",
            response.partialFailures?"warning":"success");
          const note=doc.createElement("div");
          historyNote(note,response);
          results.prepend(note);
          return;
        }
        const forecastSources = meteogramForecastSourceState(activeMeteogram.model);
        const normalizedSupplementAvailable = forecastSources.hasNws;
        const pressureDetail = forecastSources.hasGfsPressure
          ? "Predictive pressure is NOAA GFS / HRRR mean sea-level pressure (MSLP) via Open-Meteo; it is shown separately from observed METAR altimeter settings."
          : "Predictive pressure is unavailable and remains missing.";
        const futureDetail = forecastSources.hasTaf && forecastSources.hasNws
          ? `The future side combines current valid TAF aviation fields with separately sourced NWS grid supplemental fields; TEMPO/PROB remain conditional and uncoded values stay missing. ${pressureDetail}`
          : forecastSources.hasTaf
            ? `The future side uses current valid TAF aviation fields; NWS supplemental fields are unavailable and remain missing. ${pressureDetail}`
            : forecastSources.hasNws
              ? `Current TAF aviation fields are unavailable or not safely plotted; only separately sourced NWS grid supplemental fields are shown where valid. ${pressureDetail}`
              : forecastSources.hasGfsPressure
                ? "Current TAF aviation fields and NWS supplemental fields are unavailable or not safely plotted; only separately labeled NOAA GFS / HRRR MSLP guidance is shown where valid."
                : activeMeteogram.model.taf?.warning
                || "No current forecast fields are safely available; exact METAR/SPECI history remains displayed.";
        setStatus(
          status,
          `${activeMeteogram.model.observations.length} OBS · ${activeMeteogram.model.forecasts.length} FCST`,
          [
            response.detail,
            tafResponse?.detail,
            normalizedSupplementAvailable
              ? "NWS supplemental grid forecast available."
              : "NWS supplemental grid forecast unavailable; unsupported values remain missing.",
            futureDetail,
          ].filter(Boolean).join(" "),
          response.partialFailures
            || tafResponse?.partialFailures
            || !activeMeteogram.model.forecasts.length
            || !normalizedSupplementAvailable
            || !forecastSources.hasTaf
            ? "warning"
            : "success",
        );
        currentReports = [...response.reports, ...(tafResponse?.state === "success" ? tafResponse.reports : [])];
        printButton.disabled = false;
        return;
      }
      refreshMatches = () => {
        currentReports = filtered(response.reports);
        const count = currentReports.length;
        const headline = !count ? "NO SIG WX MATCHES"
          : response.lastReported ? count + " LAST REPORTED " + (count === 1 ? "ATIS" : "REPORTS")
          : count + (count === 1 ? " REPORT" : " REPORTS");
        setStatus(status, headline, response.coverage ? "" : response.detail,
          response.partialFailures || response.lastReported ? "warning" : "success");
        printButton.disabled = !count;
        showReports(results, response, currentReports);
      };
      refreshMatches();
      return;
    }

    const tone = response.state === "invalid" || response.state === "error" || response.state === "unavailable"
      ? "error"
      : "warning";
    setStatus(status, response.headline, response.detail, tone);
    const externalReference = getAtisGuruReference({
      station,
      product,
      range: rangeSelect.value,
      response,
    });
    if (externalReference) renderAtisGuruReference(results, externalReference);
  }

  function open(opener) {
    returnFocus = opener || doc.activeElement;
    setProduct("ATIS");
    stationInput.value = "KMEM";
    rangeSelect.value = "recent";
    dateFields();
    printButton.disabled = true;
    applyLookupDialogState(
      { overlay, body: doc.body, focusTarget: stationInput, returnFocus },
      true,
      (callback) => window.requestAnimationFrame(callback),
    );
    runLookup();
  }

  doc.addEventListener("click", (event) => {
    const opener = event.target.closest?.("#aviationWeatherLookupButton");
    if (!opener) return;
    event.preventDefault();
    open(opener);
  });

  closeButton.addEventListener("click", close);
  let printReturn = null;
  printButton.addEventListener("click", () => {
    if (!currentReports.length) return;
    if (product === "METEOGRAM" && openMeteogramPrintSetup()) return;
    printReturn = {top:results.scrollTop,request:requestNumber,focused:doc.activeElement===printButton};
    prepareHistoryPrint();
    for (const card of results.querySelectorAll(".aviation-lookup-result")) {
      if (card.closest("[hidden]")) continue;
      // SIG WX prints every matching decode. Unfiltered printing keeps the
      // original behavior of including only decoders explicitly opened.
      if (sigToggle?.checked || card.querySelector(".aviation-lookup-decoded:not([hidden])")) appendPrintDecode(card);
    }
    updatePrintSummary();
    doc.body.classList.add("aviation-lookup-printing");
    view.print();
  });
  view.addEventListener("afterprint", () => {
    results.querySelectorAll?.(".aviation-history-print, .aviation-print-decode").forEach(node=>node.remove());
    doc.body.classList.remove("aviation-lookup-printing");
    const prior = printReturn;
    printReturn = null;
    if (prior && prior.request===requestNumber && !overlay.hidden) {
      results.scrollTop = prior.top;
      if (prior.focused) printButton.focus({preventScroll:true});
    }
    doc.body.classList.remove("aviation-meteogram-printing");
    if (meteogramPrintPages) {
      meteogramPrintPages.hidden = true;
      meteogramPrintPages.textContent = "";
    }
    const focusTarget = meteogramPrintReturnFocus;
    meteogramPrintReturnFocus = null;
    focusTarget?.focus?.();
  });
  if (meteogramPrintElementsAvailable()) {
    meteogramPrintClose.addEventListener("click", () => closeMeteogramPrintSetup());
    meteogramPrintCancel.addEventListener("click", () => closeMeteogramPrintSetup());
    meteogramPrintForm.addEventListener("change", refreshMeteogramPrintSetup);
    meteogramPrintForm.addEventListener("input", refreshMeteogramPrintSetup);
    meteogramPrintForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const plan = currentMeteogramPrintPlan();
      if (!plan.ok) {
        setMeteogramPrintStatus(plan.error || "Choose a valid print range.", "error");
        return;
      }
      try {
        const opened = openMeteogramPrintPreview({
          doc, view, station: plan.station, markup: buildMeteogramPrintPagesMarkup(plan),
        });
        if (!opened) {
          setMeteogramPrintStatus("Allow the print preview tab, then tap CONTINUE TO PRINT again.", "error");
          return;
        }
        closeMeteogramPrintSetup();
      } catch (error) {
        setMeteogramPrintStatus(error?.message || "Could not prepare the print preview. Try again.", "error");
      }
    });
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    runLookup();
  });
  stationInput.addEventListener("input", () => {
    stationInput.value = stationInput.value.toUpperCase();
    dateFields();
    clearResultState("READY", "Press Enter or LOOK UP for the new airport.");
  });
  stationInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    runLookup();
  });
  rangeSelect.addEventListener("change", () => {
    dateFields();
    if (["date","custom"].includes(rangeSelect.value)) {
      clearResultState("READY","Choose a date or interval and press LOOK UP.");
    } else runLookup();
  });
  for(const field of [zone,day,start,end]) field?.addEventListener("change",()=>{
    dateFields();
    clearResultState("READY","Press LOOK UP for the selected time range.");
  });
  for (const input of reportSwitches) {
    input.addEventListener("change", () => {
      // Keep at least one report visible.
      const oneSelected = reportSwitches.filter((item) => item.checked).length === 1;
      for (const item of reportSwitches) item.disabled = oneSelected && item.checked;
      updateReportSelection?.();
      results.scrollTop = 0;
    });
  }
  for (const button of productButtons) {
    button.addEventListener("click", () => {
      if (button.dataset.aviationProduct === "REPORTS" && product === "REPORTS" && updateReportSelection) return;
      setProduct(button.dataset.aviationProduct);
      runLookup();
    });
  }

  overlay.addEventListener("keydown", (event) => {
    if (sigMenu?.open) return; // Native dialog handles focus and Escape.
    const printSetupOpen = Boolean(meteogramPrintSetup && !meteogramPrintSetup.hidden);
    if (event.key === "Escape") {
      event.preventDefault();
      if (printSetupOpen) closeMeteogramPrintSetup();
      else close();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = focusableElements(printSetupOpen ? meteogramPrintPanel : panel);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && doc.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && doc.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  setProduct("ATIS");
  return { open, close, runLookup, setProduct, ranges: LOOKUP_RANGES };
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => initializeAviationWeatherLookup(document));
  } else {
    initializeAviationWeatherLookup(document);
  }
}
