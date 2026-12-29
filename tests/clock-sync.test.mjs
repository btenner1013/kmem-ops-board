import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const clockSource = readFileSync(new URL('../clock-sync.js', import.meta.url), 'utf8');
const context = { module: { exports: {} }, Date, URL, performance, setTimeout, clearTimeout, AbortController, fetch };
vm.runInNewContext(clockSource, context);
const sync = context.module.exports;
const { CLOCK_LIMITS, validateHttpSample, chooseTimeEstimate, ClockDiscipline, sampleHttpTime, boundaryDelay, formatClockStatus, waitForSample } = sync;
const epoch = Date.parse('2026-10-16T16:00:00Z');
const reading = (wallMs = epoch, monoMs = 1000) => ({ wallMs, monoMs });
const response = (headers = {}, status = 200) => new Response(null, { status, headers: { Date: new Date(epoch).toUTCString(), ...headers } });
const sample = (offsetMs = 28000, delta = 0) => ({ offsetMs, roundTripMs: 100, uncertaintyMs: 550, serverDateMs: epoch + delta + 28000, received: reading(epoch + delta, 1000 + delta) });
const estimate = (offsetMs = 28000) => ({ ...sample(offsetMs), samples: 3 });

// Network validation executes the production code with deterministic wall/monotonic times.
test('whole-second Date bucket and request midpoint are both included in correction', () => {
  const result = validateHttpSample(response(), reading(epoch - 28000, 100), reading(epoch - 27900, 200));
  assert.equal(result.sample.offsetMs, 28450);
  assert.equal(result.sample.uncertaintyMs, 550);
  assert.equal(result.sample.roundTripMs, 100);
});
test('object Age is never added to a regenerated edge Date; malformed Age is rejected', () => {
  for (const headers of [{ Age: '-1' }, { Age: 'NaN' }, { Age: '1.5' }, { Age: '9007199254740993' }]) {
    assert.equal(validateHttpSample(response(headers), reading(), reading(epoch + 100, 1100)).error, 'INVALID CACHE METADATA', JSON.stringify(headers));
  }
  for (const headers of [{ Age: '0', 'X-Cache': 'MISS' }, { Age: '28', 'X-Cache': 'HIT' }, { Age: '400', 'X-Cache': 'MISS, HIT' }]) {
    const result = validateHttpSample(response(headers), reading(), reading(epoch + 100, 1100));
    assert.equal(result.sample.offsetMs, 450, 'cache age must not become clock skew');
  }
});
test('frozen cached Date is rejected while a regenerated Date can produce a fresh estimate', () => {
  const frozen = [], advancing = [];
  for (const delta of [0, 1100, 2200]) {
    const start = reading(epoch + delta, 1000 + delta), end = reading(epoch + delta + 100, 1100 + delta);
    frozen.push(validateHttpSample(response({ Age: String(28 + Math.floor(delta / 1000)), 'X-Cache': 'HIT' }), start, end).sample);
    advancing.push(validateHttpSample(response({ Date: new Date(epoch + Math.floor(delta / 1000) * 1000).toUTCString(), Age: String(28 + Math.floor(delta / 1000)), 'X-Cache': 'HIT' }), start, end).sample);
  }
  assert.equal(chooseTimeEstimate(frozen), null);
  assert.equal(chooseTimeEstimate(advancing).samples, 3);
  assert.ok(Math.abs(chooseTimeEstimate(advancing).offsetMs) < 1000);
});
test('HTTP errors, redirected responses, and missing or malformed dates are rejected', () => {
  assert.equal(validateHttpSample(response({}, 503), reading(), reading(epoch + 100, 1100)).error, 'HTTP ERROR');
  assert.equal(validateHttpSample({ ok: true, redirected: true, headers: response().headers }, reading(), reading()).error, 'HTTP ERROR');
  for (const value of ['', '2026-10-16', 'Fri, 32 Oct 2026 16:00:00 GMT', 'nonsense']) assert.equal(validateHttpSample(response({ Date: value }), reading(), reading()).error, 'INVALID DATE');
  assert.equal(validateHttpSample(new Response(null), reading(), reading()).error, 'INVALID DATE');
});
test('latency is monotonic and in-request wall-clock jumps cannot produce an offset', () => {
  for (const elapsed of [-1, 1501, Infinity, NaN]) assert.equal(validateHttpSample(response(), reading(), reading(epoch + elapsed, 1000 + elapsed)).error, 'SLOW RESPONSE');
  assert.equal(validateHttpSample(response(), reading(), reading(epoch + 28100, 1100)).error, 'SYSTEM TIME CHANGED');
  assert.equal(validateHttpSample(response(), reading(), reading(epoch - 28000, 1100)).error, 'SYSTEM TIME CHANGED');
});
test('request is same-origin HEAD with no cache, credentials, or redirected time source', async () => {
  let count = 0, request;
  const result = await sampleHttpTime({ read: () => count++ ? reading(epoch + 100, 1100) : reading(), fetcher: async (url, init) => { request = { url, ...init }; return response(); } });
  assert.ok(result.sample); assert.match(request.url, /^\.\/\?clockcheck=/);
  assert.equal(request.method, 'HEAD'); assert.equal(request.cache, 'no-store'); assert.equal(request.credentials, 'omit'); assert.equal(request.redirect, 'error');
  assert.match(request.headers['Cache-Control'], /no-cache/);
});
test('hung requests time out even if a fetch implementation ignores abort', async () => {
  let signal;
  const result = await sampleHttpTime({ timeoutMs: 5, fetcher: (_url, init) => { signal = init.signal; return new Promise(() => {}); } });
  assert.equal(result.error, 'SLOW RESPONSE'); assert.equal(signal.aborted, true);
});
test('network failure and abort have bounded explicit results', async () => {
  assert.equal((await sampleHttpTime({ fetcher: async () => { throw Error('offline'); } })).error, 'NETWORK UNAVAILABLE');
  const parent = new AbortController(); parent.abort();
  let called = false;
  assert.equal((await sampleHttpTime({ signal: parent.signal, fetcher: async () => { called = true; return response(); } })).error, 'CANCELLED');
  assert.equal(called, false);
  const live = new AbortController();
  const pending = sampleHttpTime({ signal: live.signal, fetcher: () => new Promise(() => {}) });
  live.abort(); assert.equal((await pending).error, 'CANCELLED');
  const delay = waitForSample(10000, live.signal); await delay;
});
test('two advancing consistent dates confirm correction; one or frozen dates cannot', () => {
  assert.equal(chooseTimeEstimate([]), null); assert.equal(chooseTimeEstimate([sample()]), null);
  assert.equal(chooseTimeEstimate([sample(), { ...sample(28010, 100), serverDateMs: sample().serverDateMs }]), null);
  const result = chooseTimeEstimate([sample(28000), sample(28100, 1100)]);
  assert.equal(result.samples, 2); assert.equal(result.offsetMs, 28050);
});
test('one outlier is rejected and no coherent pair means no correction', () => {
  assert.equal(chooseTimeEstimate([sample(28000), sample(28100, 1100), sample(-15000, 2200)]).offsetMs, 28050);
  assert.equal(chooseTimeEstimate([sample(28000), sample(-15000, 1100), sample(100000, 2200)]), null);
  assert.equal(chooseTimeEstimate([sample(NaN), sample(Infinity, 1100)]), null);
});
test('system fallback works immediately without any network time', () => {
  const clock = new ClockDiscipline(); const first = clock.read(reading());
  assert.equal(first.nowMs, epoch); assert.equal(first.status.source, 'SYSTEM CLOCK');
  clock.failed(false, 'NETWORK UNAVAILABLE');
  assert.equal(clock.read(reading(epoch + 1000, 2000)).status.state, 'OFFLINE');
});
test('positive and negative correction both apply to an absolute anchor without cumulative tick drift', () => {
  for (const offset of [28000, -28000, 0]) {
    const clock = new ClockDiscipline(); assert.equal(clock.accept(estimate(offset), reading()), true);
    const current = clock.read(reading(epoch + 13786, 14786));
    assert.equal(current.nowMs, epoch + 13786 + offset);
    assert.equal(current.status.source, 'GITHUB HTTP'); assert.equal(current.status.state, 'OK');
    assert.equal(current.status.estimatedOffsetMs, offset); assert.equal(current.recheck, true);
  }
});
test('offline checks retain a labeled bounded holdover and then expire to system time', () => {
  const clock = new ClockDiscipline(); clock.accept(estimate(), reading()); clock.failed(false, 'NETWORK UNAVAILABLE');
  const held = clock.read(reading(epoch + 60_000, 61_000));
  assert.equal(held.nowMs, epoch + 88_000); assert.equal(held.status.source, 'HTTP HOLDOVER'); assert.equal(held.status.state, 'OFFLINE');
  assert.ok(held.status.uncertaintyMs > 550);
  const expired = clock.read(reading(epoch + CLOCK_LIMITS.holdoverMs, 1000 + CLOCK_LIMITS.holdoverMs));
  assert.equal(expired.nowMs, epoch + CLOCK_LIMITS.holdoverMs); assert.equal(expired.status.source, 'SYSTEM CLOCK'); assert.equal(expired.status.estimatedOffsetMs, null);
  assert.equal(expired.status.state, 'OFFLINE'); assert.equal(expired.status.detail, 'CORRECTION EXPIRED');
});
test('online failed checks preserve useful correction with warning and expiry remains visible', () => {
  const clock = new ClockDiscipline(); clock.accept(estimate(), reading()); clock.failed(true, 'NO CONSISTENT FRESH SAMPLES');
  const held = clock.read(reading(epoch + 1000, 2000)); assert.equal(held.status.source, 'HTTP HOLDOVER'); assert.equal(held.status.state, 'WARNING');
  const expired = clock.read(reading(epoch + CLOCK_LIMITS.holdoverMs, 1000 + CLOCK_LIMITS.holdoverMs)); assert.equal(expired.status.state, 'STALE');
  assert.match(formatClockStatus(expired.status), /CORRECTION EXPIRED/);
});
test('Windows correcting its own clock does not double-apply the prior network offset', () => {
  const clock = new ClockDiscipline(); clock.accept(estimate(), reading());
  const correctedSystem = clock.read(reading(epoch + 29000, 2000));
  assert.equal(correctedSystem.nowMs, epoch + 29000); assert.equal(correctedSystem.status.source, 'SYSTEM CLOCK'); assert.equal(correctedSystem.recheck, true);
  const later = { ...estimate(0), received: reading(epoch + 30000, 3000) };
  clock.accept(later, later.received); assert.equal(clock.read(reading(epoch + 31000, 4000)).nowMs, epoch + 31000);
});
test('sleep where performance clock pauses drops correction; sleep where it ticks catches up', () => {
  const paused = new ClockDiscipline(); paused.accept(estimate(), reading());
  const p = paused.read(reading(epoch + 60_000, 1001)); assert.equal(p.nowMs, epoch + 60_000); assert.equal(p.status.source, 'SYSTEM CLOCK'); assert.equal(p.recheck, true);
  const ticking = new ClockDiscipline(); ticking.accept(estimate(), reading());
  const t = ticking.read(reading(epoch + 60_000, 61_000)); assert.equal(t.nowMs, epoch + 88_000); assert.equal(t.recheck, true);
});
test('jump between response and applying result rejects that batch; reload has no inherited correction', () => {
  const clock = new ClockDiscipline(); assert.equal(clock.accept(estimate(), reading(epoch + 30000, 1100)), false);
  assert.equal(clock.read(reading()).status.source, 'SYSTEM CLOCK');
  assert.equal(new ClockDiscipline().read(reading()).nowMs, epoch);
});
test('tick boundary follows corrected time, including negative epoch values', () => {
  assert.equal(boundaryDelay(epoch + 28050), 975);
  assert.equal(boundaryDelay(epoch + 28000), 1025);
  assert.equal(boundaryDelay(-50), 75);
});
test('footer states correction and uncertainty without calling HTTP a precise or verified source', () => {
  const clock = new ClockDiscipline(); clock.accept(estimate(), reading());
  assert.equal(formatClockStatus(clock.read(reading()).status), 'SRC GITHUB HTTP · CORR +28.0S · EST ±0.6S · 1600Z');
  clock.failed(false, 'NETWORK UNAVAILABLE'); assert.match(formatClockStatus(clock.read(reading()).status), /SRC HTTP HOLDOVER · OFFLINE/);
  assert.doesNotMatch(formatClockStatus(clock.read(reading()).status), /WINDOWS SYSTEM|VERIFIED|NTP/);
});


test('a between-request wall jump invalidates the whole sample batch', () => {
  const one = sample(), two = sample(28050, 1100), three = sample(28100, 2200);
  two.received.wallMs += 500; three.received.wallMs += 500;
  assert.equal(chooseTimeEstimate([one, two, three]), null);
});
test('localhost and non-Pages origins never use their own HTTP Date as independent time', async () => {
  for (const location of [{ protocol: 'http:', hostname: 'localhost' }, { protocol: 'http:', hostname: '127.0.0.1' }, { protocol: 'https:', hostname: 'example.com' }, { protocol: 'file:', hostname: '' }]) {
    const endpoint = sync.timeEndpoint(location);
    assert.equal(endpoint.url, 'https://btenner1013.github.io/kmem-ops-board/');
    assert.equal(endpoint.crossOrigin, true);
  }
  const pages = sync.timeEndpoint({ protocol: 'https:', hostname: 'btenner1013.github.io' });
  assert.equal(pages.url, './'); assert.equal(pages.crossOrigin, false);
  let request, count = 0;
  const result = await sampleHttpTime({ ...sync.timeEndpoint({ hostname: 'localhost' }), read: () => count++ ? reading(epoch + 100, 1100) : reading(), fetcher: async (url, init) => { request = { url, ...init }; return response(); } });
  assert.ok(result.sample); assert.match(request.url, /^https:\/\/btenner1013\.github\.io\/kmem-ops-board\/\?clockcheck=/);
  assert.equal(request.headers, undefined, 'cross-origin HEAD must not trigger a custom-header preflight');
  assert.equal(request.credentials, 'omit');
});

const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function runtimeHarness(overrideSample) {
  let now = reading(), nextId = 0, calls = 0, signal;
  const timeouts = new Map(), intervals = new Map(), events = new Map(), snapshots = [];
  const host = {
    location: { protocol: 'https:', hostname: 'btenner1013.github.io' },
    addEventListener(name, fn) { const fns = events.get(name) ?? new Set(); fns.add(fn); events.set(name, fns); },
    removeEventListener(name, fn) { const fns = events.get(name); fns?.delete(fn); if (!fns?.size) events.delete(name); },
    setTimeout(fn, ms) { timeouts.set(++nextId, { fn, ms }); return nextId; },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn, ms) { intervals.set(++nextId, { fn, ms }); return nextId; },
    clearInterval(id) { intervals.delete(id); },
  };
  const doc = { ...host, visibilityState: 'visible' }, nav = { onLine: true };
  const clock = sync.createClock({ window: host, document: doc, navigator: nav, read: () => now,
    onTick: value => snapshots.push(value), wait: async () => {}, sample: async options => {
      calls++; signal = options.signal;
      if (overrideSample) return overrideSample(options, { calls, now, setReading: value => { now = value; } });
      now = reading(epoch + calls * 1100, 1000 + calls * 1100);
      return { sample: { ...sample(28000, calls * 1100), received: now } };
    },
  });
  clock.start();
  return { clock, nav, doc, timeouts, intervals, events, snapshots,
    get calls() { return calls; }, get signal() { return signal; }, get latest() { return snapshots.at(-1); },
    setReading(value) { now = value; },
    emit(name) { for (const fn of events.get(name) ?? []) fn(); },
    tick() { const [id, timer] = [...timeouts][0]; timeouts.delete(id); timer.fn(); },
  };
}
test('runtime validates startup, realigns tick, checks every five minutes, and cleans up', async () => {
  const h = runtimeHarness(); await settle();
  assert.equal(h.calls, 3); assert.equal(h.latest.nowMs, epoch + 31300);
  assert.equal(h.latest.status.source, 'GITHUB HTTP'); assert.equal(h.timeouts.size, 1);
  assert.equal([...h.timeouts.values()][0].ms, boundaryDelay(h.latest.nowMs));
  assert.equal([...h.intervals.values()][0].ms, 300000);
  h.clock.start(); assert.equal(h.intervals.size, 1, 'repeated starts are idempotent');
  h.clock.stop(); assert.equal(h.signal.aborted, true); assert.equal(h.timeouts.size, 0);
  assert.equal(h.intervals.size, 0); assert.equal(h.events.size, 0);
});
test('offline holdover keeps ticking and expires even without a weather fetch', async () => {
  const h = runtimeHarness(); await settle();
  h.nav.onLine = false; h.emit('offline');
  assert.equal(h.latest.status.source, 'HTTP HOLDOVER'); assert.equal(h.latest.status.state, 'OFFLINE');
  h.setReading(reading(epoch + 63300, 64300)); h.tick();
  assert.equal(h.latest.nowMs, epoch + 91300);
  h.setReading(reading(epoch + 3300 + CLOCK_LIMITS.holdoverMs, 4300 + CLOCK_LIMITS.holdoverMs)); h.tick();
  assert.equal(h.latest.status.source, 'SYSTEM CLOCK'); assert.equal(h.latest.status.state, 'OFFLINE');
  assert.equal(h.latest.nowMs, epoch + 3300 + CLOCK_LIMITS.holdoverMs);
  assert.equal(h.calls, 3); h.clock.stop();
});
test('resume, reconnect, focus, and visibility checks coalesce without duplicate timers', async () => {
  const h = runtimeHarness(); await settle();
  h.emit('focus'); h.emit('online'); h.emit('visibilitychange'); await settle();
  assert.equal(h.calls, 9, 'one active batch plus one coalesced recheck');
  assert.equal(h.timeouts.size, 1); assert.equal(h.intervals.size, 1);
  h.doc.visibilityState = 'hidden'; h.emit('visibilitychange'); await settle(); assert.equal(h.calls, 9);
  h.clock.stop();
});
test('late results after pagehide cannot update display; a new lifecycle resets correction', async () => {
  let resolve;
  const h = runtimeHarness(() => new Promise(r => { resolve = r; }));
  h.emit('focus'); h.clock.stop(); const before = h.snapshots.length;
  resolve({ sample: sample() }); await settle();
  assert.equal(h.snapshots.length, before); assert.equal(h.timeouts.size, 0);
  h.clock.start(); assert.equal(h.latest.status.source, 'SYSTEM CLOCK'); assert.equal(h.calls, 2);
  h.clock.stop();
});
test('an in-flight jump queues a fresh check instead of waiting five minutes', async () => {
  let resolveThird;
  const h = runtimeHarness((_options, { calls, now, setReading }) => {
    if (calls === 3) return new Promise(resolve => { resolveThird = resolve; });
    const delta = calls <= 2 ? calls * 1100 : 30000 + calls * 1100;
    const result = sample(calls <= 2 ? 28000 : 0, delta); setReading(result.received);
    return { sample: result };
  });
  await settle(); assert.equal(h.calls, 3);
  h.setReading(reading(epoch + 33000, 4300)); h.tick();
  resolveThird({ error: 'SYSTEM TIME CHANGED' }); await settle();
  assert.equal(h.calls, 6); assert.equal(h.timeouts.size, 1); h.clock.stop();
});
test('offline during verification cannot finish with healthy online status', async () => {
  let resolveThird;
  const h = runtimeHarness((_options, { calls, setReading }) => {
    if (calls === 3) return new Promise(resolve => { resolveThird = resolve; });
    const result = sample(28000, calls * 1100); setReading(result.received); return { sample: result };
  });
  await settle(); h.nav.onLine = false; h.emit('offline'); resolveThird({ error: 'NETWORK UNAVAILABLE' }); await settle();
  assert.equal(h.latest.status.source, 'HTTP HOLDOVER'); assert.equal(h.latest.status.state, 'OFFLINE'); h.clock.stop();
});
test('failed or CORS-hidden Date leaves runtime on an explicit system fallback', async () => {
  const h = runtimeHarness(async () => ({ error: 'INVALID DATE' })); await settle();
  assert.equal(h.latest.nowMs, epoch); assert.equal(h.latest.status.source, 'SYSTEM CLOCK');
  assert.equal(h.latest.status.state, 'WARNING'); assert.equal(h.latest.status.detail, 'INVALID DATE'); h.clock.stop();
});

const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const boardClockCode = page.slice(page.indexOf('// Keep these synchronous globals:'), page.indexOf('\nfunction fitClockPanels()'));
function displayHarness() {
  const ids = ['local', 'localDate', 'zulu', 'zuluDate', 'clockHealth'];
  const elements = Object.fromEntries(ids.map(id => [id, { textContent: '', className: '', title: '' }]));
  const events = [], intervals = new Map(); let nextId = 0;
  const window = { KmemClockSync: sync };
  const context = vm.createContext({ window, Date, document: { getElementById: id => elements[id] },
    setInterval(fn) { intervals.set(++nextId, fn); return nextId; }, clearInterval(id) { intervals.delete(id); },
    validatedAtisObservedMs() { return null; }, setAtisDisplay() {}, setClosedRunwayDisplay() {},
    fitClockPanels() {}, updateWindShear(value) { events.push(['wind-shear', value]); }, setObservationAge(value) { events.push(['observation-age', value]); }, updateStaleWarning(value) { events.push(['stale', value]); },
    updateSourceHealth(data, updated) { events.push(['feeds', data, updated]); }, renderHostHealth(data) { events.push(['host', data]); },
  });
  vm.runInContext(boardClockCode, context);
  return { context, elements, window, events, intervals, render(iso, correction = 0) {
    const wall = Date.parse(iso), clock = new ClockDiscipline();
    clock.accept({ ...estimate(correction), received: reading(wall, 0) }, reading(wall, 0));
    context.updateClock(clock.read(reading(wall, 0)));
  } };
}
test('board clocks use corrected UTC/local dates across both New Year rollovers', () => {
  const h = displayHarness(); h.render('2026-12-31T23:59:40Z', 28000);
  assert.equal(h.elements.zulu.textContent, '00:00:08z'); assert.equal(h.elements.zuluDate.textContent, 'UTC Date: 2027-01-01');
  assert.equal(h.elements.local.textContent, '18:00:08'); assert.match(h.elements.localDate.textContent, /December 31, 2026/);
  h.render('2027-01-01T05:59:40Z', 28000);
  assert.equal(h.elements.local.textContent, '00:00:08'); assert.match(h.elements.localDate.textContent, /January 1, 2027/);
});
test('board local time preserves Memphis DST, leap day, and h23 midnight', () => {
  const h = displayHarness(); h.render('2026-03-08T07:59:40Z', 28000); assert.equal(h.elements.local.textContent, '03:00:08');
  h.render('2026-11-01T06:59:40Z', 28000); assert.equal(h.elements.local.textContent, '01:00:08');
  h.render('2028-02-29T06:00:00Z'); assert.equal(h.elements.local.textContent, '00:00:00'); assert.match(h.elements.localDate.textContent, /February 29, 2028/);
});
test('footer reports source/uncertainty separately and correction re-evaluates age without mutating data', () => {
  const h = displayHarness(); const data = Object.freeze({ metar: 'OBSERVATION', allFeedsUpdatedZ: '2026-10-16T15:55:00Z' });
  h.window.kmemWeatherData = data;
  h.window.kmemHostCheck = [Object.freeze({ heartbeatUtc: '2026-10-16T15:55:00Z' }),null,false];
  h.render('2026-10-16T16:00:00Z', 28000);
  assert.match(h.elements.clockHealth.textContent, /GITHUB HTTP · EST ±0.6S/); assert.equal(h.elements.clockHealth.className, 'clock-health clock-ok');
  assert.match(h.elements.clockHealth.title, /CORR \+28.0S/);
  assert.equal(h.events.filter(e => e[0] === 'stale').length, 1); assert.equal(h.events.filter(e => e[0] === 'host').length, 1);
  assert.equal(h.events.find(e => e[0] === 'feeds')[1], data);
  assert.equal(h.events.find(e => e[0] === 'observation-age')[1], data);
  assert.equal(h.events.find(e => e[0] === 'wind-shear')[1], data);
  assert.equal(h.events.find(e => e[0] === 'feeds')[2], '2026-10-16T15:55:00Z');
  h.render('2026-10-16T16:00:00Z', 0); assert.equal(h.events.filter(e => e[0] === 'stale').length, 2);
  const sourceHealth = page.slice(page.indexOf('function updateSourceHealth('), page.indexOf('function parseCaoDate('));
  assert.doesNotMatch(sourceHealth, /clockOffset|clockToken|clockHealth/);
});
test('missing clock module still ticks system time and page lifecycle has no duplicate intervals', () => {
  const h = displayHarness(); h.window.KmemClockSync = undefined;
  h.context.startBoardClock(); h.context.startBoardClock(); assert.equal(h.intervals.size, 1);
  assert.match(h.elements.clockHealth.textContent, /CLOCK SYSTEM CLOCK · WARNING/);
  assert.match(h.elements.clockHealth.title, /module unavailable/);
  assert.match(h.elements.zulu.textContent, /^\d{2}:\d{2}:\d{2}z$/);
  h.context.stopBoardClock(); assert.equal(h.intervals.size, 0);
  h.context.startBoardClock(); assert.equal(h.intervals.size, 1); h.context.stopBoardClock();
  assert.match(page, /addEventListener\("pagehide",stopBoardClock\)/);
  assert.match(page, /addEventListener\("pageshow",event=>\{\s*startBoardClock\(\)/);
  assert.doesNotMatch(page, /updateClockOffsetFromResponse|clockOffsetMs|checkClockWatchdog/);
});


test('clock correction preserves weather fetch failures until a successful snapshot', () => {
  const h = displayHarness(); h.window.kmemWeatherData = Object.freeze({ metar: 'OBSERVATION', allFeedsUpdatedZ: '2026-10-16T15:55:00Z' });
  h.window.kmemWeatherFetchFailed = true;
  h.render('2026-10-16T16:00:00Z', 28000);
  h.render('2026-10-16T16:01:00Z', 28000);
  assert.equal(h.events.filter(e => e[0] === 'feeds').length, 0, 'cached feed successes must not erase weather.json BAD');
  assert.equal(h.events.filter(e => e[0] === 'stale').length, 2);
  assert.equal(h.events.filter(e => e[0] === 'observation-age').length, 2, 'visible observation ages still follow corrected time');
  h.window.kmemWeatherFetchFailed = false;
  h.render('2026-10-16T16:02:00Z', 28000);
  assert.equal(h.events.filter(e => e[0] === 'feeds').length, 1);
  const snapshotCode = page.slice(page.indexOf('function applyWeatherSnapshot('), page.indexOf('async function fetchWeatherSnapshot('));
  const fetchCode = page.slice(page.indexOf('async function loadWeatherJson('), page.indexOf('async function loadHostStatus('));
  assert.match(snapshotCode, /window\.kmemWeatherFetchFailed=false/);
  assert.match(fetchCode, /catch\(e\)\{\s*window\.kmemWeatherFetchFailed=true/);
});

test('consistent network UTC corrects either direction of a one-hour PC error', () => {
  for (const skew of [-3_600_000, 3_600_000]) {
    const samples = [0, 1100, 2200].map(delta => {
      const start = reading(epoch + delta + skew, 1000 + delta);
      return validateHttpSample(response({ Date: new Date(epoch + Math.floor(delta / 1000) * 1000).toUTCString() }),
        start, reading(start.wallMs + 100, start.monoMs + 100)).sample;
    });
    const result = chooseTimeEstimate(samples);
    assert.equal(result.samples, 3);
    const clock = new ClockDiscipline();
    assert.equal(clock.accept(result, result.received), true);
    const delta = 3000;
    const actual = clock.read(reading(epoch + delta + skew, 1000 + delta));
    assert.ok(Math.abs(actual.nowMs - epoch - delta) < 1000);
    assert.equal(actual.status.source, 'GITHUB HTTP');
  }
});

test('loopback relay pins the Pages origin, frame and request ID before accepting time', async () => {
  let load, sent, receive;
  const frameWindow = { postMessage(message, origin) { sent = { message, origin }; } };
  const frame = { contentWindow: frameWindow, addEventListener(_, callback) { load = callback; }, setAttribute() {}, remove() {} };
  const doc = { createElement: () => frame, body: { appendChild() { load(); } } };
  const host = { setTimeout, clearTimeout, addEventListener(_, f) { receive = f; }, removeEventListener() { receive = null; } };
  const relay = sync.createLoopbackRelay(host, doc), signal = new AbortController().signal;
  let count = 0;
  const pending = relay.sample({ read: () => count++ ? reading(epoch + 100, 1100) : reading(), signal });
  await Promise.resolve();
  assert.equal(sent.origin, 'https://btenner1013.github.io');
  assert.match(frame.src, /^https:\/\/btenner1013\.github\.io\/kmem-ops-board\/clock-time-relay\.html$/);
  const data = { type: 'kmem-clock-response', id: sent.message.id, ok: true, date: new Date(epoch).toUTCString(), age: '0' };
  receive({ origin: 'https://unrelated.example', source: frameWindow, data });
  receive({ origin: sent.origin, source: {}, data });
  receive({ origin: sent.origin, source: frameWindow, data: { ...data, id: 'old-response' } });
  assert.equal(count, 1);
  receive({ origin: sent.origin, source: frameWindow, data });
  assert.ok((await pending).sample);
  assert.equal(receive, null);
  relay.clear();
});

test('Pages time relay only answers the actual loopback kiosk and uses a fresh HEAD', async () => {
  const source = readFileSync(new URL('../clock-time-relay.js', import.meta.url), 'utf8');
  const request = { type: 'kmem-clock-request', id: 'abc' };
  let receive, probe, reply;
  const parent = { postMessage(data, origin) { reply = { data, origin }; } };
  const window = { parent, addEventListener(_, f) { receive = f; } };
  vm.runInNewContext(source, { window, AbortSignal, fetch: async (...args) => { probe = args; return response({ Age: '0' }); } });
  await receive({ source: parent, origin: 'http://localhost:8766', data: request });
  await receive({ source: {}, origin: 'http://localhost:8765', data: request });
  assert.equal(probe, undefined);
  await receive({ source: parent, origin: 'http://localhost:8765', data: request });
  assert.equal(probe[0], './?clockrelay=abc');
  assert.equal(probe[1].method, 'HEAD');
  assert.equal(probe[1].redirect, 'error');
  assert.equal(probe[1].credentials, 'omit');
  assert.equal(reply.origin, 'http://localhost:8765');
  assert.equal(reply.data.type, 'kmem-clock-response');
  assert.equal(reply.data.date, new Date(epoch).toUTCString());
});

test('board shows one colored age for the limiting observed source', () => {
  const pick=(start,end)=>page.slice(page.indexOf("function "+start+"("),page.indexOf("function "+end+"("));
  const header={},value={classList:{add(cls){value.className+=" "+cls;}}};
  const elements={metarAgeLabel:header,metarAge:value};
  const c=vm.createContext({Date,document:{getElementById:id=>elements[id]},
    getBoardNow:()=>new Date("2026-11-30T00:06:00Z"),getBoardNowMs:()=>Date.parse("2026-11-30T00:06:00Z")});
  vm.runInContext([pick("parseVisibilitySM","determineFlightCategoryFromData"),pick("ceilingConditionClass","updateDetails"),pick("parseAviationTime","safeValue"),pick("parseUpdatedZ","isWeatherStale"),pick("parseAtisTime","feedClassForStatus")].join("\n"),c);
  const snapshot={metar:"SPECI KMEM 292330Z 23013G27KT 10SM BKN024", metarObservedZ:"2026-11-29T23:30:00Z",atisObservedZ:"2026-11-30T00:01:00Z",atisAgeMinutes:99};
  const state=(data,label,age,color)=>{c.setObservationAge(data);assert.equal(header.textContent,label);assert.equal(value.textContent,age);assert.equal(value.className,"detail-value"+(color?" "+color:""));};
  state({...snapshot,obsSource:"ATIS"},"ATIS AGE","5 MIN","age-good");
  state({...snapshot,obsSource:"METAR"},"SPECI AGE","36 MIN","age-warn");
  state({...snapshot,metarObservedZ:"2026-11-29T23:05:00Z",metar:snapshot.metar.replace("SPECI","METAR"),obsSource:"METAR"},"METAR AGE","61 MIN","age-bad");
  const mixed={...snapshot,obsSource:"MIXED",obsFieldSources:{ceiling:"METAR",visibility:"ATIS"}};
  state({...mixed,ceilingFt:600,visibilitySm:8},"SPECI AGE","36 MIN","age-warn");
  state({...mixed,ceilingFt:600,visibilitySm:0.5},"ATIS AGE","5 MIN","age-good");
  state({...mixed,ceilingFt:4200,visibilitySm:10},"ATIS AGE","5 MIN","age-good");
  state({...mixed,ceilingFt:800,visibilitySm:2},"ATIS AGE","5 MIN","age-good");
  state({...snapshot,obsSource:"ATIS",atisObservedZ:null},"ATIS AGE","--");
  state({...snapshot,obsSource:"ATIS",atisObservedZ:null,atisText:"KMEM ATIS INFO Q 2359Z"},"ATIS AGE","7 MIN","age-good");
  state({...snapshot,metarObservedZ:null},"SPECI AGE","36 MIN","age-warn");
  state(null,"OBS AGE","--");
});

test('board uses published ATIS unlimited ceiling for the row and flight category', () => {
  const pick=(start,end)=>page.slice(page.indexOf("function "+start+"("),page.indexOf("function "+end+"("));
  const c=vm.createContext({});
  vm.runInContext([pick("parseVisibilitySM","setCategoryDisplay"),pick("ceilingConditionClass","updateDetails")].join("\n"),c);
  const oldMetar="METAR KMEM 150954Z 29004KT 10SM BKN004 01/M01 A2996 RMK AO2";
  const report={ceilingFt:null,ceilingDisplay:"UNL",obsFieldSources:{ceiling:"ATIS"},visibilitySm:10,
    atisText:"MEM ATIS INFO P 1054Z. 29004KT 10SM FEW030 SCT050 01/M01 A2996"};
  assert.equal(c.ceilingConditionClass(report,400),"cat-vfr");
  assert.equal(c.determineFlightCategoryFromData(report,oldMetar),"VFR");
  assert.equal(c.determineFlightCategoryFromData({...report,visibilitySm:2},oldMetar),"IFR");
  for(const sky of ["","VV///","RMK CLR","SCT020 BKN///","A2996. METAR KMEM 151054Z 10SM CLR"]){
    const atisText="MEM ATIS INFO P 1054Z. 29004KT 10SM "+sky;
    assert.equal(c.determineFlightCategoryFromData({...report,atisText},oldMetar),"--");
  }
  assert.equal(c.determineFlightCategoryFromData({visibilitySm:10},oldMetar),"LIFR");
});

function trendHarness(){
  const pick=(start,end)=>page.slice(page.indexOf("function "+start+"("),page.indexOf("function "+end+"("));
  const label=()=>({set textContent(value){this.innerHTML=value;}});
  const nodes={ceilingLabel:label(),visibilityLabel:label()};
  const context=vm.createContext({document:{getElementById:id=>nodes[id]}});
  vm.runInContext([pick("parseVisibilitySM","setCategoryDisplay"),pick("formatAltimeterTrend","formatWindDisplay"),
    pick("parseUpdatedZ","isWeatherStale")].join("\n"),context);
  return data=>{
    context.setObservationTrends(data,data.ceilingDisplay,context.visibilityForDisplay(data,null));
    return Object.values(nodes).map(node=>node.innerHTML.replace(/<[^>]+>/g,""));
  };
}
// Relevant fields from the 15:15Z weather snapshot (58a4fcc1).
const bravoTrends={
  allFeedsUpdatedZ:"2026-12-29 15:15Z",trendReferenceTimestampZ:"2026-12-29T12:15:52Z",
  trendLookbackHours:3,trendSampleCount:22,trendReferenceSource:"3HR_HISTORY",
  atisFetchStatus:"OK",atisObservedZ:"2026-12-29T14:54:00Z",atisSourceIsCurrent:true,
  visibilitySm:10,obsFieldSources:{visibility:"ATIS",ceiling:"ATIS"},
  ceilingDisplay:"3200 FT",ceilingTrend:"↓",ceilingTrendText:"FALLING",visibilityTrend:"→",visibilityTrendText:"STEADY",
};

test("Dec 29 report trends stay with valid readings across stale sources and update on recovery",()=>{
  const show=trendHarness(),expected=["CEILING▼","VIS►"];
  assert.deepEqual(show(bravoTrends),expected);
  for(const atisFetchStatus of ["WARN_SOURCE","STALE_SOURCE","USED_LAST_GOOD"]){
    assert.deepEqual(show({...bravoTrends,atisFetchStatus,atisSourceIsCurrent:false}),expected);
  }
  assert.deepEqual(show({...bravoTrends,obsFieldSources:{visibility:"METAR"},metarFetchStatus:"WARN_SOURCE",
    visibilityTrend:"▲",visibilityTrendText:"RISING"}),["CEILING▼","VIS▲"]);
  assert.deepEqual(show({...bravoTrends,ceilingDisplay:"UNL",ceilingTrend:"↑",ceilingTrendText:"RISING"}),["CEILING▲","VIS►"]);
  assert.doesNotMatch(page,/VIS LAST KNOWN|visibility-last-known/);
});

test("missing or contradictory comparisons use an outline only when there is a validated reading",()=>{
  const show=trendHarness();
  for(const invalid of [{trendReferenceSource:"LAST_GOOD_FALLBACK"},{trendSampleCount:0},{trendLookbackHours:2},
    {trendReferenceTimestampZ:"2026-12-29 15:15Z"},{trendReferenceTimestampZ:"2026-12-29 12:13Z"},
    {trendReferenceTimestampZ:"2026-12-29T15:10:00"},{trendReferenceTimestampZ:"2026-12-29T15:16:00Z"},
    {visibilityTrendText:"RISING",ceilingTrend:"▲"},{visibilityTrend:null,ceilingTrendText:null}]){
    assert.deepEqual(show({...bravoTrends,...invalid}),["CEILING▷","VIS▷"]);
  }
  const missing={...bravoTrends,ceilingDisplay:"--",visibilitySm:null,obsFieldSources:{visibility:"NONE"}};
  assert.deepEqual(show(missing),["CEILING","VIS"]);
  assert.deepEqual(show({...missing,visibilityLastKnown:{value:2,display:"2 SM",source:"ATIS",observedZ:"2026-12-29T14:54:00Z"}}),
    ["CEILING","VIS▷"]);
});

test('explicitly missing published visibility never reintroduces a raw fallback',()=>{
  const pick=(start,end)=>page.slice(page.indexOf("function "+start+"("),page.indexOf("function "+end+"("));
  const context=vm.createContext({});
  vm.runInContext([pick("parseVisibilitySM","setCategoryDisplay"),pick("ceilingConditionClass","updateDetails")].join("\n"),context);
  const metar="METAR KMEM 180154Z 00000KT CLR 04/00 A3024 RMK TWR VIS 1SM";
  const report={visibilitySm:null,obsFieldSources:{visibility:"NONE"}};
  assert.equal(context.visibilityConditionClass(report,1),"cat-vfr");
  assert.equal(context.determineFlightCategoryFromData(report,metar),"--");
  assert.equal(context.visibilityConditionClass({},1),"cat-ifr");
});

test('retained visibility uses the same validated reading for its value, color and category',()=>{
  const pick=(start,end)=>page.slice(page.indexOf("function "+start+"("),page.indexOf("function "+end+"("));
  const context=vm.createContext({});
  vm.runInContext([pick("parseVisibilitySM","setCategoryDisplay"),pick("parseUpdatedZ","isWeatherStale"),pick("ceilingConditionClass","updateDetails")].join("\n"),context);
  const metar="METAR KMEM 180254Z 00000KT CLR 04/00 A3024";
  const report={
    allFeedsUpdatedZ:"2026-12-18 02:55Z",visibilitySm:null,obsFieldSources:{visibility:"NONE"},
    visibilityLastKnown:{value:1.5,display:"1 1/2 SM",source:"ATIS",observedZ:"2026-12-18T01:54:00Z"},
  };
  assert.equal(context.retainedVisibilityForDisplay(report).display,"1 1/2 SM");
  assert.equal(context.determineFlightCategoryFromData(report,metar),"IFR");
  assert.equal(context.visibilityConditionClass(report,null),"cat-ifr");
  assert.equal(context.determineFlightCategoryFromData({...report,ceilingFt:600},metar),"IFR");
  const inconsistent={...report,visibilityLastKnown:{...report.visibilityLastKnown,value:8,display:"6 SM"}};
  assert.equal(context.retainedVisibilityForDisplay(inconsistent),null);
  assert.equal(context.determineFlightCategoryFromData(inconsistent,metar),"--");
  assert.equal(context.retainedVisibilityForDisplay({...report,visibilityLastKnown:{...report.visibilityLastKnown,observedZ:"2026-12-18T03:00:00Z"}}),null);
  assert.equal(context.retainedVisibilityForDisplay({...report,visibilitySm:10,obsFieldSources:{visibility:"METAR"}}),null);
  assert.equal(context.determineFlightCategoryFromData({...report,visibilitySm:10,obsFieldSources:{visibility:"METAR"}},metar),"VFR");
});

test('22 Dec 2356Z Bravo remains VFR through Charlie and the subsequent METAR catch-up',()=>{
  const context=vm.createContext({});
  const pick=(start,end)=>page.slice(page.indexOf("function "+start+"("),page.indexOf("function "+end+"("));
  vm.runInContext([pick("parseVisibilitySM","setCategoryDisplay"),pick("parseUpdatedZ","isWeatherStale")].join("\n"),context);
  const bravo={
    metar:"METAR KMEM 222254Z 12008KT 10SM BKN045 OVC050 16/10 A2971",
    atisText:"MEM ATIS INFO B 2254Z. 12008KT 10SM BKN045 OVC050 16/10 A2971",
    metarFetchStatus:"OK",atisFetchStatus:"OK",atisSourceIsCurrent:true,
    metarObservedZ:"2026-12-22T22:54:00Z",atisObservedZ:"2026-12-22T22:54:00Z",
    visibilitySm:10,visibilityDisplay:"10 SM",ceilingFt:4500,obsFieldSources:{visibility:"ATIS",ceiling:"ATIS"},
  };
  const charlie={...bravo,atisText:"MEM ATIS INFO C 2354Z. 13015G21KT 10SM OVC060 17/09 A2969",
    atisObservedZ:"2026-12-22T23:54:00Z",metarFetchStatus:"WARN_SOURCE",atisCeilingFt:6000,
    obsFieldSources:{visibility:"ATIS",ceiling:"METAR"}};
  const caughtUp={...charlie,metar:"METAR KMEM 222354Z 13015G21KT 10SM OVC060 17/09 A2969",
    metarFetchStatus:"OK",metarObservedZ:charlie.atisObservedZ,ceilingFt:6000,obsFieldSources:bravo.obsFieldSources};
  for(const [report,time] of [[bravo,"2026-12-22T23:56:00Z"],[charlie,"2026-12-22T23:57:00Z"],[caughtUp,"2026-12-23T00:06:10Z"]]){
    assert.equal(context.determineFlightCategoryFromData(report,report.metar,Date.parse(time)),"VFR");
  }
});

test('stale observations preserve category thresholds, including zero, and missing fields are never assumed VFR',()=>{
  const context=vm.createContext({});
  const pick=(start,end)=>page.slice(page.indexOf("function "+start+"("),page.indexOf("function "+end+"("));
  vm.runInContext([pick("parseVisibilitySM","setCategoryDisplay"),pick("parseUpdatedZ","isWeatherStale")].join("\n"),context);
  for(const source of ["ATIS","METAR"]){
    const report={obsFieldSources:{visibility:source,ceiling:source},atisFetchStatus:"USED_LAST_GOOD",metarFetchStatus:"STALE_SOURCE",
      atisObservedZ:"2026-12-22T22:54:00Z",metarObservedZ:"2026-12-22T22:54:00Z"};
    for(const [visibilitySm,ceilingFt,expected] of [
      [10,4500,"VFR"],[5,4500,"MVFR"],[3,4500,"MVFR"],[2,4500,"IFR"],[1,4500,"IFR"],[0.5,4500,"LIFR"],[0,4500,"LIFR"],
      [10,3000,"MVFR"],[10,1000,"MVFR"],[10,500,"IFR"],[10,400,"LIFR"],
      [10,null,"--"],[null,4500,"--"],[null,null,"--"],[null,400,"LIFR"],[0.5,null,"LIFR"],[-1,4500,"--"],["",4500,"--"]
    ])assert.equal(context.determineFlightCategoryFromData({...report,visibilitySm,ceilingFt},""),expected);
  }
  const unconfirmed={visibilitySm:10,ceilingFt:null,ceilingDisplay:"UNL",obsFieldSources:{visibility:"METAR",ceiling:"NONE"}};
  for(const sky of ["","RMK BKN004","VV///","SCT030 BKN///"])assert.equal(context.determineFlightCategoryFromData(unconfirmed,"KMEM 222254Z 10SM "+sky),"--");
  for(const sky of ["CLR","FEW030 SCT060"])assert.equal(context.determineFlightCategoryFromData(unconfirmed,"KMEM 222254Z 10SM "+sky),"VFR");
});

test('qualified visibility boundaries and conflicting source fields do not produce a misleading category',()=>{
  const context=vm.createContext({});
  const pick=(start,end)=>page.slice(page.indexOf("function "+start+"("),page.indexOf("function "+end+"("));
  vm.runInContext(pick("parseVisibilitySM","setCategoryDisplay"),context);
  const sample={ceilingFt:4500,visibilitySm:10,atisFetchStatus:"STALE_LAST_GOOD",obsFieldSources:{visibility:"ATIS",ceiling:"ATIS"}};
  for(const [visibilitySm,visibilityDisplay,expected] of [[1,"M1 SM","LIFR"],[3,"M3 SM","IFR"],[5,"P5 SM","VFR"],[1.5,"1 1/2 SM","IFR"]]){
    assert.equal(context.determineFlightCategoryFromData({...sample,visibilitySm,visibilityDisplay},""),expected);
  }
  for(const changes of [{atisCeilingFt:400},{ceilingDisplay:"400 FT"},{atisVisibilitySm:2},{visibilityDisplay:"1/0 SM"},
    {atisFetchStatus:"UNAVAILABLE"},{obsFieldSources:{visibility:"ATIS",ceiling:"NONE"}}]){
    assert.equal(context.determineFlightCategoryFromData({...sample,...changes},""),"--");
  }
  assert.equal(context.parseVisibilitySM("KMEM 222254Z 12008KT 1 1/2SM BKN045 RMK TWR VIS 1SM"),1.5);
  assert.equal(context.parseVisibilitySM("KMEM 222254Z 12008KT BKN045 RMK TWR VIS 1SM"),null);
});
