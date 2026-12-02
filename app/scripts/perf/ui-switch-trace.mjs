#!/usr/bin/env node
// Headless page-switch trace for the Eve main window renderer.
//
// Builds the renderer with the synthetic app-perf fixture, serves it with
// `vite preview`, drives a HEADLESS Chrome/Edge over CDP, clicks the bottom
// navigation like a user, and reports per-switch input-to-paint latency,
// long animation frames, dropped rAF frames and per-thread busy time.
// It never launches Electron and never reads real profile data.
//
// Usage (from app/):
//   node scripts/perf/ui-switch-trace.mjs [--cpu 4] [--entries 600] [--rounds 3]
//     [--chrome <path>] [--json out.json] [--deep-history] [--no-build]
//     [--no-frame-sampling] [--idle-only] [--inject-css <css>] [--trace-out t.json] [--profile-out p.cpuprofile]
// Exits 1 when a runtime behaviour check fails: scroll kept, fade-out before
// content-visibility hides the page, reveal animations released, Home grid stable.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build, preview } from 'vite';

const appRoot = resolve(import.meta.dirname, '../..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);

const cpuRate = Number(option('cpu', '1'));
const entries = Number(option('entries', '600'));
const rounds = Number(option('rounds', '3'));
const jsonOut = option('json', '');
const deepHistory = flag('deep-history');
// Attribution experiments only: inject CSS before measuring, e.g. --inject-css ".cactus * { animation: none !important }".
const injectCss = option('inject-css', '');
const onlyIdle = flag('idle-only');
// Without rAF sampling no extra frames are requested; dropped-frame counts are then unavailable.
const sampleFrames = !flag('no-frame-sampling');
const traceOut = option('trace-out', '');
// Writes a V8 CPU profile of the first switch to this path (.cpuprofile).
const profileOut = option('profile-out', '');
const outDir = resolve(option('out-dir', join(tmpdir(), 'eve-ui-perf-build')));
const chromePath = option('chrome', [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((candidate) => existsSync(candidate)));
if (!chromePath) throw new Error('No Chrome/Edge found; pass --chrome <path>.');

const configFile = join(appRoot, 'tests/support/vite-fixture.config.mjs');
const fixtureInput = join(appRoot, 'tests/fixtures/ui/app-perf-fixture.html');

if (!flag('no-build')) {
  await build({
    configFile,
    logLevel: 'warn',
    build: { outDir, emptyOutDir: true, rollupOptions: { input: { perf: fixtureInput } } },
  });
}
const server = await preview({ configFile, logLevel: 'warn', build: { outDir }, preview: { port: 0, strictPort: false, open: false } });
const baseUrl = server.resolvedUrls?.local?.[0];
if (!baseUrl) throw new Error('vite preview did not report a URL');

const profileDir = mkdtempSync(join(tmpdir(), 'eve-ui-perf-profile-'));
const chrome = spawn(chromePath, [
  '--headless=new',
  '--remote-debugging-port=0',
  `--user-data-dir=${profileDir}`,
  '--window-size=600,900',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--enable-gpu',
  '--use-angle=default',
  'about:blank',
], { stdio: 'ignore' });

let cleanedUp = false;
async function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  chrome.kill();
  await server.close();
  await delay(300);
  try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* Chrome may still hold files. */ }
}

try {
  const portFile = join(profileDir, 'DevToolsActivePort');
  for (let attempt = 0; attempt < 100 && !existsSync(portFile); attempt += 1) await delay(100);
  const port = readFileSync(portFile, 'utf8').split('\n')[0].trim();
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pageTarget = targets.find((target) => target.type === 'page');
  const cdp = await connect(pageTarget.webSocketDebuggerUrl);

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Performance.enable', { timeDomain: 'timeTicks' });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 600, height: 900, deviceScaleFactor: 1, mobile: false });
  const browserTarget = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const browserCdp = await connect(browserTarget.webSocketDebuggerUrl);
  const gpu = await browserCdp.send('SystemInfo.getInfo').catch(() => null);
  browserCdp.close();
  const gpuRenderer = gpu?.gpu?.auxAttributes?.glRenderer ?? gpu?.gpu?.devices?.[0]?.deviceString ?? 'unknown';

  const url = new URL(`tests/fixtures/ui/app-perf-fixture.html?entries=${entries}`, baseUrl).toString();
  await cdp.send('Page.navigate', { url });
  await waitFor(cdp, `!!document.querySelector('.app-nav [data-view="home"]')`, 10_000);
  await delay(1500);
  if (cpuRate > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
  await evaluate(cdp, observerSource());
  if (injectCss) await evaluate(cdp, `(() => { const style = document.createElement('style'); style.textContent = ${JSON.stringify(injectCss)}; document.head.append(style); })()`);

  const sequence = ['insights', 'history', 'settings', 'home'];
  const plan = [];
  for (let round = 0; round < (onlyIdle ? 0 : rounds); round += 1) for (const view of sequence) plan.push({ view, round });
  // Idle windows: the same view stays open and nothing is clicked. This shows
  // background renderer cost that competes with every switch.
  for (const view of sequence) plan.push({ view, round: 'idle' });

  if (deepHistory) {
    // Visit History once and page through it like a user scrolling back.
    await clickView(cdp, 'history');
    await delay(1200);
    for (let page = 0; page < 40; page += 1) {
      await evaluate(cdp, `(() => { const el = document.querySelector('[data-scroll-owner="history"]'); el.scrollTop = el.scrollHeight; })()`);
      await delay(120);
    }
    await evaluate(cdp, `document.querySelector('[data-scroll-owner="history"]').scrollTop = 0`);
    await clickView(cdp, 'home');
    await delay(1500);
  }

  await cdp.send('Tracing.start', {
    transferMode: 'ReturnAsStream',
    traceConfig: {
      recordMode: 'recordContinuously',
      includedCategories: ['devtools.timeline', 'blink.user_timing', 'toplevel', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame', 'benchmark', 'cc', 'viz', 'gpu'],
    },
  });

  const switches = [];
  for (const step of plan) {
    if (step.round === 'idle') {
      await clickView(cdp, step.view);
      await delay(2000);
    }
    const before = metricsMap((await cdp.send('Performance.getMetrics')).metrics);
    // Idle windows do not sample rAF: the sampling loop would itself request a
    // frame every vsync and hide whether the page is truly idle.
    await evaluate(cdp, `window.__evePerf.begin(${JSON.stringify(step.view)}, ${sampleFrames && step.round !== 'idle'})`);
    const profiling = profileOut && switches.length === 0;
    if (profiling) {
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
      await cdp.send('Profiler.start');
    }
    if (step.round !== 'idle') await clickView(cdp, step.view);
    await delay(1400);
    if (profiling) {
      const { profile } = await cdp.send('Profiler.stop');
      writeFileSync(resolve(profileOut), JSON.stringify(profile));
    }
    const page = await evaluate(cdp, 'window.__evePerf.end()');
    const after = metricsMap((await cdp.send('Performance.getMetrics')).metrics);
    switches.push({
      ...step,
      ...page,
      scriptMs: (after.ScriptDuration - before.ScriptDuration) * 1000,
      styleMs: (after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000,
      layoutMs: (after.LayoutDuration - before.LayoutDuration) * 1000,
      taskMs: (after.TaskDuration - before.TaskDuration) * 1000,
    });
    await delay(200);
  }

  const traceEvents = await stopTracing(cdp);

  const failures = await verifyBehavior(cdp);
  if (traceOut) writeFileSync(resolve(traceOut), JSON.stringify({ traceEvents }));
  attachThreadBusy(switches, traceEvents);
  cdp.close();

  const result = { chrome: chromePath, gpuRenderer, cpuRate, entries, deepHistory, rounds, switches, summary: summarize(switches) };
  printReport(result);
  if (jsonOut) writeFileSync(resolve(jsonOut), JSON.stringify(result, null, 2));
  if (failures.length) {
    console.error(['behaviour checks failed:', ...failures.map((failure) => `- ${failure}`)].join('\n'));
    process.exitCode = 1;
  }
} finally {
  await cleanup();
}

// Runtime checks on the built renderer; any failure makes the run exit 1.
async function verifyBehavior(cdp) {
  const failures = [];
  const check = (ok, label, detail) => {
    console.log(`check ${ok ? 'OK  ' : 'FAIL'} ${label}: ${detail}`);
    if (!ok) failures.push(`${label}: ${detail}`);
  };

  // 1. Kept-alive pages keep their scroll position across a switch.
  await clickView(cdp, 'history');
  await delay(800);
  const scrollBefore = await evaluate(cdp, `(() => { const el = document.querySelector('[data-scroll-owner="history"]'); el.scrollTop = 600; return el.scrollTop; })()`);
  await clickView(cdp, 'home');
  await delay(800);
  await clickView(cdp, 'history');
  await delay(100);
  const scrollAfter = await evaluate(cdp, `document.querySelector('[data-scroll-owner="history"]').scrollTop`);
  check(scrollBefore === scrollAfter, 'history scroll kept', `${scrollBefore} -> ${scrollAfter}`);

  // 2. The outgoing page fades out before it stops rendering.
  await clickView(cdp, 'home');
  await delay(1200);
  await evaluate(cdp, `(() => {
    const layer = document.querySelector('[data-primary-page="home"]').closest('.app-page-layer');
    const samples = window.__eveFade = [];
    const start = performance.now();
    const sample = () => {
      const style = getComputedStyle(layer);
      samples.push({ t: performance.now() - start, opacity: Number(style.opacity), cv: style.contentVisibility });
      if (performance.now() - start < 500) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  })()`);
  await clickView(cdp, 'insights');
  await delay(700);
  const fade = await evaluate(cdp, 'window.__eveFade');
  const midFade = fade.filter((entry) => entry.opacity > 0.05 && entry.opacity < 0.95);
  const last = fade.at(-1);
  check(midFade.length > 0 && midFade.every((entry) => entry.cv === 'visible') && last?.cv === 'hidden',
    'fade-out before content-visibility hidden',
    `${midFade.length} mid-fade frames, content-visibility during fade: ${[...new Set(midFade.map((entry) => entry.cv))].join('/') || 'none'}, final ${last?.cv}`);

  // 3. Finished reveal animations leave no animations (and layers) behind.
  await delay(2500);
  const lingering = await evaluate(cdp, `[...document.querySelectorAll('.heat-grid i, [data-primary-page="insights"] [data-r]')].filter((el) => el.getAnimations().length > 0).length`);
  check(lingering === 0, 'reveal animations released on Insights', `${lingering} elements still animating`);

  // 4. The Home activity grid does not rebuild on the per-second clock.
  await clickView(cdp, 'home');
  await delay(1500);
  const mutations = await evaluate(cdp, `new Promise((resolve) => {
    let count = 0;
    const grid = document.querySelector('.home-activity-grid');
    const observer = new MutationObserver((records) => { count += records.length; });
    observer.observe(grid, { subtree: true, childList: true, attributes: true, characterData: true });
    setTimeout(() => { observer.disconnect(); resolve(count); }, 2500);
  })`);
  check(mutations === 0, 'home activity grid stable across clock ticks', `${mutations} mutations in 2.5 s`);
  return failures;
}

function observerSource() {
  return `(() => {
    const state = { events: [], loafs: [], frames: [], recording: false, sampling: false, view: null, start: 0 };
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!state.recording) continue;
        if (entry.name === 'pointerdown' || entry.name === 'pointerup' || entry.name === 'click') {
          state.events.push({ name: entry.name, duration: entry.duration, processing: entry.processingEnd - entry.processingStart, delay: entry.processingStart - entry.startTime });
        }
      }
    }).observe({ type: 'event', durationThreshold: 16, buffered: false });
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!state.recording) continue;
          state.loafs.push({ duration: entry.duration, blocking: entry.blockingDuration, styleLayout: entry.styleAndLayoutStart ? entry.startTime + entry.duration - entry.styleAndLayoutStart : 0 });
        }
      }).observe({ type: 'long-animation-frame', buffered: false });
    } catch {}
    function tick(now) {
      if (!state.recording || !state.sampling) return;
      state.frames.push(now);
      requestAnimationFrame(tick);
    }
    window.__evePerf = {
      begin(view, sampleFrames) {
        state.events = []; state.loafs = []; state.frames = []; state.view = view;
        state.recording = true; state.sampling = sampleFrames; state.start = performance.now();
        performance.mark('eve-switch:' + view);
        if (sampleFrames) requestAnimationFrame(tick);
      },
      end() {
        state.recording = false;
        const deltas = state.frames.slice(1).map((time, index) => time - state.frames[index]);
        const click = state.events.find((entry) => entry.name === 'click') ?? state.events.find((entry) => entry.name === 'pointerup');
        // Event Timing only reports events of 16 ms or more, so a click without
        // an entry was faster than that; it stays null rather than becoming 0.
        return {
          inputToPaintMs: click ? click.duration : null,
          inputProcessingMs: click ? click.processing : null,
          frames: state.sampling ? state.frames.length : null,
          droppedFrames: state.sampling ? deltas.filter((delta) => delta > 25).length : null,
          worstFrameMs: deltas.length ? Math.max(...deltas) : null,
          longFrames: state.loafs.length,
          longFrameTotalMs: state.loafs.reduce((sum, entry) => sum + entry.duration, 0),
          longFrameStyleLayoutMs: state.loafs.reduce((sum, entry) => sum + entry.styleLayout, 0),
          worstLongFrameMs: state.loafs.length ? Math.max(...state.loafs.map((entry) => entry.duration)) : 0,
        };
      },
    };
  })()`;
}

async function clickView(cdp, view) {
  const box = await evaluate(cdp, `(() => { const r = document.querySelector('.app-nav [data-view="${view}"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
}

function metricsMap(metrics) {
  return Object.fromEntries(metrics.map((metric) => [metric.name, metric.value]));
}

async function waitFor(cdp, expression, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(cdp, expression).catch(() => false)) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${expression}`);
}

async function evaluate(cdp, expression) {
  const response = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
  return response.result.value;
}

async function stopTracing(cdp) {
  const complete = cdp.once('Tracing.tracingComplete');
  await cdp.send('Tracing.end');
  const { stream } = await complete;
  let text = '';
  for (;;) {
    const chunk = await cdp.send('IO.read', { handle: stream, size: 1 << 20 });
    text += chunk.base64Encoded ? Buffer.from(chunk.data, 'base64').toString('utf8') : chunk.data;
    if (chunk.eof) break;
  }
  await cdp.send('IO.close', { handle: stream });
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : parsed.traceEvents;
}

// Busy time per thread inside each switch window, from the union of top-level
// task intervals, so nested trace slices are not double counted.
function attachThreadBusy(switches, events) {
  const threadNames = new Map();
  for (const event of events) {
    if (event.ph === 'M' && event.name === 'thread_name') threadNames.set(`${event.pid}:${event.tid}`, event.args.name);
  }
  const marks = events
    .filter((event) => event.cat?.includes('blink.user_timing') && event.name?.startsWith('eve-switch:'))
    .sort((a, b) => a.ts - b.ts);
  const tasks = events.filter((event) => event.ph === 'X' && (event.name === 'ThreadControllerImpl::RunTask' || event.name === 'RunTask') && event.dur > 0);
  const threadKey = (event) => `${event.pid}:${event.tid}`;
  const groupName = (key) => (threadNames.get(key) ?? 'unknown').replace(/\d+$/, '');
  const paints = events.filter((event) => event.ph === 'X' && ['Paint', 'PrePaint', 'Layerize', 'UpdateLayoutTree', 'Layout', 'RasterTask'].includes(event.name));
  for (let index = 0; index < switches.length && index < marks.length; index += 1) {
    const start = marks[index].ts;
    const end = start + 1_400_000;
    const busy = {};
    const perThread = new Map();
    for (const task of tasks) {
      if (task.ts + task.dur < start || task.ts > end) continue;
      // Union per real thread; numbered worker threads are summed afterwards.
      const key = threadKey(task);
      if (!perThread.has(key)) perThread.set(key, []);
      perThread.get(key).push([Math.max(start, task.ts), Math.min(end, task.ts + task.dur)]);
    }
    for (const [key, intervals] of perThread) {
      intervals.sort((a, b) => a[0] - b[0]);
      let total = 0;
      let cursorStart = -1;
      let cursorEnd = -1;
      for (const [s, e] of intervals) {
        if (s > cursorEnd) {
          if (cursorEnd > cursorStart) total += cursorEnd - cursorStart;
          cursorStart = s;
          cursorEnd = e;
        } else cursorEnd = Math.max(cursorEnd, e);
      }
      if (cursorEnd > cursorStart) total += cursorEnd - cursorStart;
      const name = groupName(key);
      busy[name] = (busy[name] ?? 0) + total / 1000;
    }
    for (const name of Object.keys(busy)) busy[name] = round(busy[name]);
    const slices = {};
    for (const event of paints) {
      if (event.ts < start || event.ts > end) continue;
      slices[event.name] = (slices[event.name] ?? 0) + event.dur / 1000;
    }
    switches[index].threadBusyMs = busy;
    switches[index].sliceMs = Object.fromEntries(Object.entries(slices).map(([key, value]) => [key, Math.round(value * 10) / 10]));
  }
}

function summarize(switches) {
  const groups = {
    first: switches.filter((item) => item.round === 0),
    warm: switches.filter((item) => typeof item.round === 'number' && item.round > 0),
    idle: switches.filter((item) => item.round === 'idle'),
  };
  const out = {};
  for (const [name, items] of Object.entries(groups)) {
    if (!items.length) continue;
    const inputs = items.map((item) => item.inputToPaintMs).filter((value) => value !== null && value !== undefined);
    const sampled = items.filter((item) => item.droppedFrames !== null);
    out[name] = {
      // A click without an Event Timing entry is reported as missing; it is
      // usually under the 16 ms threshold, but no bound is asserted.
      inputSamples: inputs.length,
      inputsMissing: name === 'idle' ? null : items.length - inputs.length,
      inputToPaintP50: inputs.length ? percentile(inputs, 0.5) : null,
      inputToPaintMax: inputs.length ? Math.max(...inputs) : null,
      droppedFrames: sampled.length ? sampled.reduce((sum, item) => sum + item.droppedFrames, 0) : null,
      longFrames: items.reduce((sum, item) => sum + item.longFrames, 0),
      mainBusyMs: round(items.reduce((sum, item) => sum + (item.threadBusyMs?.CrRendererMain ?? 0), 0) / items.length),
      rasterMs: round(items.reduce((sum, item) => sum + (item.sliceMs?.RasterTask ?? 0), 0) / items.length),
    };
  }
  return out;
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function round(value) {
  return Math.round(value * 10) / 10;
}

function printReport(result) {
  console.log(`Chrome: ${result.chrome}`);
  console.log(`GPU: ${result.gpuRenderer} | CPU throttle: ${result.cpuRate}x | history entries: ${result.entries}${result.deepHistory ? ' (deep-scrolled)' : ''}`);
  console.log('round view      input→paint  dropped worstFrame longFrames(ms) script style layout  mainBusy raster  threads');
  for (const item of result.switches) {
    const threads = Object.entries(item.threadBusyMs ?? {}).filter(([key]) => key !== 'CrRendererMain').sort((a, b) => b[1] - a[1]).slice(0, 3).map(([key, value]) => `${key}=${value}`).join(' ');
    console.log([
      String(item.round).padEnd(5),
      item.view.padEnd(9),
      String(item.inputToPaintMs ?? '-').padStart(11),
      String(item.droppedFrames ?? '-').padStart(8),
      String(item.worstFrameMs === null || item.worstFrameMs === undefined ? '-' : round(item.worstFrameMs)).padStart(10),
      `${item.longFrames}(${round(item.longFrameTotalMs)})`.padStart(14),
      String(round(item.scriptMs)).padStart(6),
      String(round(item.styleMs)).padStart(5),
      String(round(item.layoutMs)).padStart(6),
      `${item.threadBusyMs?.CrRendererMain ?? 0}/${round(item.taskMs)}`.padStart(11),
      String(item.sliceMs?.RasterTask ?? 0).padStart(6),
      ` ${threads}`,
    ].join(' '));
  }
  console.log('summary', JSON.stringify(result.summary));
}

async function connect(wsUrl) {
  const socket = new WebSocket(wsUrl);
  await new Promise((resolveOpen, rejectOpen) => {
    socket.addEventListener('open', resolveOpen, { once: true });
    socket.addEventListener('error', rejectOpen, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const waiters = new Map();
  const failPending = (reason) => {
    for (const { rejectCall } of pending.values()) rejectCall(reason);
    pending.clear();
    for (const list of waiters.values()) for (const { rejectEvent } of list) rejectEvent(reason);
    waiters.clear();
  };
  socket.addEventListener('close', () => failPending(new Error('CDP connection closed')));
  socket.addEventListener('error', () => failPending(new Error('CDP connection error')));
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolveCall, rejectCall } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) rejectCall(new Error(`${message.error.message} (${message.error.code})`));
      else resolveCall(message.result);
    } else if (message.method && waiters.has(message.method)) {
      for (const { resolveEvent } of waiters.get(message.method)) resolveEvent(message.params);
      waiters.delete(message.method);
    }
  });
  return {
    send(method, params = {}) {
      if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`CDP connection is not open (${method})`));
      const id = nextId++;
      const result = new Promise((resolveCall, rejectCall) => pending.set(id, { resolveCall, rejectCall }));
      socket.send(JSON.stringify({ id, method, params }));
      return result;
    },
    once(method) {
      if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`CDP connection is not open (${method})`));
      return new Promise((resolveEvent, rejectEvent) => {
        if (!waiters.has(method)) waiters.set(method, []);
        waiters.get(method).push({ resolveEvent, rejectEvent });
      });
    },
    close() { socket.close(); },
  };
}
