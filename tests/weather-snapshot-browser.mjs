// Exercise the actual Board and its saved observation without network access.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import { chromium } from "playwright-core";
import quebec from "./fixtures/weather-quebec-20261224.json" with { type: "json" };

const root = resolve(import.meta.dirname, "..");
const pages = "https://btenner1013.github.io/kmem-ops-board/";
const feeds = new Set([
  pages + "weather.json",
  "https://raw.githubusercontent.com/btenner1013/kmem-ops-board/main/weather.json",
]);
const observed = Date.parse("2026-12-24T16:54:00Z");
const executablePath = process.env.CHROME_PATH || process.env.CHROME_BIN || [
  "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
assert.ok(executablePath, "Set CHROME_PATH to a Chrome, Chromium or Edge executable");

async function readDisplay(page, age, outage) {
  await page.waitForFunction(({ age, outage }) =>
    window.kmemWeatherFetchFailed === outage &&
    document.querySelector("#metarAge")?.innerText.trim() === age + " MIN", { age, outage });
  return page.evaluate(async () => {
    await document.fonts.ready;
    // The raw report fits its font to the available panel in two layout passes.
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    const read = id => document.getElementById(id).innerText.replace(/\s+/g, " ").trim();
    const ids = ["category", "visibility", "visibilityLabel", "ceiling", "ceilingLabel", "wind", "tempDp", "atisLetter",
      "metarAgeLabel", "metarAge", "weather", "dataUpdated", "feedHealth", "staleWarning"];
    const clipped = [];
    for (const id of ["category", "visibility", "visibilityLabel", "ceiling", "ceilingLabel", "wind", "atisLetter", "metarAge", "weather"]) {
      const node = document.getElementById(id);
      const rect = node.getBoundingClientRect();
      if (!node.checkVisibility({ visibilityProperty: true }) || !rect.width || !rect.height ||
          rect.left < -1 || rect.right > innerWidth + 1 || node.scrollWidth > node.clientWidth + 1 ||
          (id === "weather" && node.scrollHeight > node.clientHeight + 2)) clipped.push(id);
    }
    return {
      ...Object.fromEntries(ids.map(id => [id, read(id)])),
      clipped, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      report: window.kmemWeatherData,
    };
  });
}

function checkDisplay(display, age, outage) {
  assert.deepEqual(display.clipped, []);
  assert.equal(display.overflow, 0);
  for (const key of ["metar", "taf", "atisText", "metarObservedZ", "atisObservedZ", "allFeedsUpdatedZ"]) {
    assert.equal(display.report[key], quebec[key], key);
  }
  assert.equal(display.dataUpdated, "16:55Z");
  assert.equal(display.category, "VFR");
  assert.equal(display.visibility, "10 SM");
  assert.equal(display.ceiling, "UNL");
  assert.equal(display.tempDp, "03/M08");
  assert.match(display.wind, /280 @ 13 G24/);
  assert.match(display.weather, /241654Z 28013G24KT 10SM CLR.*241455Z 2415\/2518 26012G20KT P6SM FEW200.*FM250000 24005KT/);
  assert.equal(display.metarAgeLabel, "ATIS AGE");
  assert.equal(display.metarAge, age + " MIN");
  assert.equal(display.visibilityLabel, "VIS►");
  assert.equal(display.ceilingLabel, "CEILING►");
  const cue = age >= 90 ? "STALE" : age >= 60 ? "NOT CURRENT" : "";
  assert.equal(display.atisLetter, "ATIS: QUEBEC" + (cue ? ` ATIS ${cue} · ${age} MIN OLD` : ""));
  // Publication at 16:55Z is one minute later than the observation.
  assert.equal(display.staleWarning.includes("DATA STALE"), age > 31);
  if (outage) {
    assert.match(display.feedHealth, /weather\.json BAD/i);
  } else {
    const metar = age >= 75 ? "STALE " + age + "M" : age >= 55 ? "WARN " + age + "M" : "OK";
    const atis = age >= 90 ? "STALE " + age + "M" : age >= 60 ? "WARN " + age + "M" : "OK";
    assert.match(display.feedHealth, new RegExp("(?:METAR|MTR) " + metar));
    assert.ok(display.feedHealth.includes("ATIS " + atis), display.feedHealth);
    assert.match(display.feedHealth, /TAF OK/);
  }
}

async function replay(browser, width, height) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 900,
    hasTouch: width < 900, locale: "en-US", timezoneId: "America/Chicago", serviceWorkers: "block", reducedMotion: "reduce" });
  const requests = new Set(), errors = [];
  let outage = false;
  await context.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url());
    const endpoint = url.origin + url.pathname;
    if (request.method() !== "GET") return route.abort();
    const send = json => route.fulfill({ json, headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } });
    if (feeds.has(endpoint)) {
      requests.add(endpoint);
      return outage ? route.abort("internetdisconnected") : send(quebec);
    }
    if (endpoint.endsWith("/host_status.json")) return send({});
    if (endpoint.endsWith("/manual_alert.json")) return send({ active: false });
    if (!endpoint.startsWith(pages)) return route.abort();
    const path = resolve(root, decodeURIComponent(endpoint.slice(pages.length)) || "index.html");
    if (!path.startsWith(root + sep) || !/\.(?:html|css|js|svg|png|woff2)$/.test(path)) return route.abort();
    if (existsSync(path)) return route.fulfill({ path });
    errors.push("Missing local asset " + path);
    return route.fulfill({ status: 404 });
  });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(15000);
  const setAge = minutes => page.clock.setFixedTime(observed + minutes * 60000);
  let state;
  async function check(name, age = 10) {
    state = name;
    const display = await readDisplay(page, age, outage);
    assert.deepEqual(errors, []);
    if (age === 10) {
      assert.deepEqual(requests, feeds);
      requests.clear();
    }
    checkDisplay(display, age, outage);
  }
  try {
    await setAge(10);
    await page.goto(pages, { waitUntil: "domcontentloaded" });
    await check("17:04Z");
    outage = true;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await check("both feeds down");
    await page.reload({ waitUntil: "domcontentloaded" });
    await check("reload from saved report");
    outage = false;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await check("reconnected");
    for (const age of [31, 32, 54, 55, 59, 60, 74, 75, 89, 90]) {
      await setAge(age);
      await check(age + " minutes", age);
    }
    console.log(`PASS Board ${width}x${height} • December 24 weather, outage, reload, recovery and age warnings`);
  } catch (error) {
    console.error("Board replay failed", width, height, state, ...errors);
    throw error;
  } finally {
    await context.close();
  }
}

const browser = await chromium.launch({ executablePath, headless: true,
  args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"] });
try {
  for (const [width, height] of [[1440, 810], [390, 844], [844, 390]]) await replay(browser, width, height);
} finally {
  await browser.close();
}
