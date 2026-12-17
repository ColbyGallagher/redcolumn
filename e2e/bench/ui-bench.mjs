// Speed benchmark of the app as a person uses it: opening a large drawing set, zooming and panning,
// drawing a markup, and the Markups list with thousands of markups. It drives a production build
// (with the test hook, VITE_E2E=1) in headless Chromium and prints one table of timings; `--out`
// also writes them as JSON, so two runs (before and after a change) can be compared.
//
//   pnpm bench:ui [--no-build] [--dist dist-bench] [--port 5283] [--runs 3] [--out result.json] [--only zoom,place,list,search,tabs]
//
// The drawing set is e2e/bench/out/big-plans.pdf, written by make-big-plans.mjs on the first run.
// Times are for this machine only; every number is the median of `--runs` runs, in milliseconds.
//  - `*.p50`, `*.p95`, `*.max`: from each input event (wheel, pointer move, list scroll) to the
//    frame after it has been drawn. Frames are not held to the display's rate, so this is the
//    work the event costs: under 16.7 keeps up with a 60 Hz screen.
//  - `*.busyPerEvent`: main-thread time per event (Chrome's own counter, includes the benchmark's
//    own calls); `*.commitsPerEvent`: React renders per event; `*.longTaskMs`: tasks over 50 ms.
//  - Single actions (open, upToPainted, undo, list open, filter, sort, select all, search, tab
//    switch): from the action until the frame showing its result has been drawn. `search.big`
//    searches minutes after opening, `search.afterOpen` as soon as the set is open.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const web = join(root, 'apps', 'web');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : fallback;
};
const PORT = Number(opt('port', process.env.E2E_PORT ?? 5283));
const RUNS = Number(opt('runs', 3));
const OUT = opt('out', null);
const ONLY = opt('only', null)?.split(',');
const BIG = join(here, 'out', 'big-plans.pdf');
const SMALL = join(here, '..', 'fixtures', 'plan.pdf');
// Vite's own JS entry, run with this Node: no shell (a .cmd shim needs one on Windows, which
// mangles paths with spaces and warns DEP0190) and no wrapper process between us and the server.
const viteRequire = createRequire(join(web, 'package.json'));
const VITE = join(dirname(viteRequire.resolve('vite/package.json')), 'bin', 'vite.js');
const DIST = opt('dist', 'dist-bench');

if (!existsSync(BIG)) {
  const made = spawnSync(process.execPath, [join(here, 'make-big-plans.mjs')], { stdio: 'inherit' });
  if (made.status !== 0) process.exit(made.status ?? 1);
}
if (!args.includes('--no-build')) {
  console.log('Building the web app (VITE_E2E=1) ...');
  const r = spawnSync(process.execPath, [VITE, 'build', '--outDir', DIST, '--emptyOutDir', '--logLevel', 'warn'], { cwd: web, stdio: 'inherit', env: { ...process.env, VITE_E2E: '1' } });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const server = spawn(process.execPath, [VITE, 'preview', '--outDir', DIST, '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: web, stdio: 'ignore', detached: process.platform !== 'win32' });
// Stops the server and anything it started: its process group on POSIX, its process tree on Windows.
const stopServer = () => {
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/t', '/f'], { stdio: 'ignore' });
    else process.kill(-server.pid);
  } catch {}
};
// 'exit' also runs after an uncaught error; a signal has to be turned into an exit to reach it.
process.on('exit', stopServer);
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));
const URL = `http://127.0.0.1:${PORT}/`;
for (let i = 0; ; i++) {
  try {
    if ((await fetch(URL)).ok) break;
  } catch {}
  if (i > 200) throw new Error(`No server on ${URL}`);
  await new Promise((r) => setTimeout(r, 100));
}

/** Runs in the page before the app: counts React commits and keeps frame and long-task timings. */
function instrument() {
  const b = { commits: 0, longTasks: [], frames: null };
  Object.assign(window, { __bench: b });
  // React reports every commit to the DevTools hook, in production builds too.
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    isDisabled: false,
    supportsFiber: true,
    renderers: new Map(),
    inject: () => 1,
    onCommitFiberRoot: () => void b.commits++,
    onCommitFiberUnmount: () => {},
    onPostCommitFiberRoot: () => {},
    onScheduleFiberRoot: () => {},
    checkDCE: () => {},
  };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) b.longTasks.push(e.duration);
    }).observe({ type: 'longtask', buffered: false });
  } catch {}
  /**
   * Starts recording, for every input event of these types, the time from the event until the frame
   * after it has been drawn: the second animation frame after the event starts once the first (the
   * one showing the event's effect) is done. Frames are not held to the display's rate (see the
   * launch flags), so this is the work the event costs, not a wait for vsync.
   */
  b.startFrames = (types) => {
    const lat = [];
    b.frames = lat;
    const on = (e) => {
      if (b.frames !== lat) return;
      const t0 = e.timeStamp;
      requestAnimationFrame(() => requestAnimationFrame((t) => lat.push(t - t0)));
    };
    b.stopListening = () => types.forEach((t) => window.removeEventListener(t, on, true));
    types.forEach((t) => window.addEventListener(t, on, true));
  };
  b.stopFrames = () => {
    const lat = b.frames ?? [];
    b.frames = null;
    b.stopListening?.();
    return lat;
  };
  /** Resolves after `n` animation frames. */
  b.frames_ = (n) => new Promise((done) => {
    const step = () => (--n <= 0 ? done() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  });
  /** Resolves once the viewer has had no render in flight for 5 frames in a row (or after 60 s). */
  // Quiet for longer than the viewer waits before its sharp render (SETTLE_MS, 200 ms), so that
  // render is not missed; resolves with when the last render finished.
  b.settled = () => new Promise((done) => {
    let quietSince = null;
    const t0 = performance.now();
    const step = () => {
      const v = window.__nb?.viewer;
      const now = performance.now();
      if (v && v.doc && v.inFlight.size === 0) quietSince ??= now;
      else quietSince = null;
      if ((quietSince !== null && now - quietSince > 500) || now - t0 > 60_000) done(quietSince ?? now);
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  /** Time from now until `test()` is true and the frame after it has started (it has been painted). */
  b.until = (test, timeout = 60_000) => new Promise((done, fail) => {
    const t0 = performance.now();
    const step = () => {
      if (test()) {
        requestAnimationFrame(() => requestAnimationFrame((t) => done(t - t0)));
        return;
      }
      if (performance.now() - t0 > timeout) fail(new Error('timed out'));
      else requestAnimationFrame(step);
    };
    step();
  });
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : NaN;
};
const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((s.length * p) / 100))] : NaN;
};

// Frames are drawn as fast as the page can make them, not at the display's rate (headless
// Chromium has no display and would otherwise hand out frames every 50-130 ms). It draws in
// software: with the GPU, headless frames came late by 100 ms or more whatever the page did.
const browser = await chromium.launch({ args: ['--disable-gpu-vsync', '--disable-frame-rate-limit'] });

async function fresh() {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', locale: 'en-US', timezoneId: 'UTC' });
  const page = await context.newPage();
  await page.addInitScript(() => {
    try {
      localStorage.setItem('nb.author', 'Bench');
      localStorage.setItem('nb.settings', JSON.stringify({ unitSystem: 'imperial', lengthUnit: 'ft', areaUnit: 'ft', volumeUnit: 'ft' }));
      localStorage.setItem('nb.profiles', JSON.stringify({ profiles: [{ id: 'bench', name: 'Default', state: { toolbarStyle: 'simplified' } }], activeId: 'bench' }));
    } catch {}
  });
  await page.addInitScript(instrument);
  page.on('dialog', (d) => void d.accept().catch(() => {}));
  await page.goto(URL);
  await page.waitForFunction(() => !!window.__nb?.commands, null, { timeout: 60_000 });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  return { context, page, cdp };
}

/** Main-thread busy time (ms) since the last call, from Chrome's own counters. */
async function busy(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  return metrics.find((m) => m.name === 'TaskDuration').value * 1000;
}

async function openFile(page, file) {
  const name = file.split(/[\\/]/).pop().replace(/\.pdf$/i, '');
  const t = page.evaluate(
    (name) =>
      new Promise((done) => {
        const t0 = performance.now();
        const input = document.querySelector('input[type=file][accept*="pdf"]');
        input.addEventListener('change', () => void 0, { once: true });
        const step = async () => {
          const docs = (await window.__nb.assistant('list_open_documents', {})).documents;
          if (docs.some((d) => d.active && d.name.startsWith(name) && d.pageCount > 0)) {
            const shown = performance.now() - t0;
            const settled = (await window.__bench.settled()) - t0;
            done({ shown, settled });
          } else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    name,
  );
  await page.locator('input[type=file][accept*="pdf"]').first().setInputFiles(file);
  return t;
}

/** Adds `n` markups to the active document in one batch: rectangles, clouds, lines and area measurements, spread over the first pages. */
async function seedMarkups(page, n, pages = 10) {
  return page.evaluate(
    ([n, pages]) => {
      const store = window.__nb.tools.store;
      const types = ['rect', 'ellipse', 'line', 'cloud', 'polyline'];
      const colors = ['#e11d48', '#2563eb', '#16a34a', '#d97706'];
      // Every sheet at 1:100, as in a takeoff (a measurement on a sheet with no scale asks for one).
      const count = window.__nb.viewer.pageSize ? Array.from({ length: 200 }, (_, i) => i).filter((i) => window.__nb.viewer.pageSize(i)) : [];
      store.setScale(count, { metersPerPoint: (100 * 0.0254) / 72, unit: 'm', feetInches: false, precision: 2, label: '1:100' });
      const t0 = performance.now();
      store.batch(() => {
        for (let i = 0; i < n; i++) {
          const type = types[i % types.length];
          // A quarter on the first page, the rest spread over the others.
          const pageIndex = i % 4 === 0 ? 0 : 1 + (i % (pages - 1));
          const x = 120 + ((i * 37) % 2000);
          const y = 120 + ((i * 53) % 1400);
          const points = type === 'polyline' ? [[x, y], [x + 40, y + 10], [x + 60, y + 50], [x + 10, y + 60]] : [[x, y], [x + 50, y + 30]];
          store.add({
            id: `bench-${i}`,
            type,
            pageIndex,
            points,
            style: { stroke: colors[i % colors.length], strokeWidth: 2, opacity: 1 },
            author: i % 3 ? 'Reviewer' : 'Checker',
            createdAt: 1_700_000_000_000 + i * 1000,
            modifiedAt: 1_700_000_000_000 + i * 1000,
            status: 'none',
            subject: `Item ${String(i).padStart(5, '0')}`,
            comment: i % 7 === 0 ? `Check dimension ${i}` : undefined,
          });
        }
      });
      return window.__bench.frames_(2).then(() => performance.now() - t0);
    },
    [n, pages],
  );
}

/** Runs `gesture`, recording input-to-frame times, React commits, long tasks and main-thread time per event. */
async function measureGesture(ctx, events, gesture, types = ['wheel', 'pointermove']) {
  const { page, cdp } = ctx;
  await page.evaluate((types) => {
    window.__bench.commits = 0;
    window.__bench.longTasks.length = 0;
    window.__bench.startFrames(types);
  }, types);
  const b0 = await busy(cdp);
  const t0 = Date.now();
  await gesture();
  await page.evaluate(() => window.__bench.frames_(2));
  const wall = Date.now() - t0;
  const b1 = await busy(cdp);
  const r = await page.evaluate(() => ({ gaps: window.__bench.stopFrames(), commits: window.__bench.commits, longTasks: [...window.__bench.longTasks] }));
  return {
    p50: median(r.gaps),
    p95: pct(r.gaps, 95),
    max: Math.max(...r.gaps),
    busyPerEvent: (b1 - b0) / events,
    commitsPerEvent: r.commits / events,
    longTaskMs: r.longTasks.reduce((a, b) => a + b, 0),
    wall,
  };
}

const pace = (page) => page.waitForTimeout(16);

async function canvasCentre(page) {
  const box = await page.locator('canvas').first().boundingBox();
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function zoomGesture(ctx) {
  const { page } = ctx;
  const c = await canvasCentre(page);
  await page.mouse.move(c.x, c.y);
  return measureGesture(ctx, 60, async () => {
    await page.keyboard.down('Control');
    const z0 = await page.evaluate(() => window.__nb.viewer.currentZoom);
    for (let i = 0; i < 30; i++) {
      await page.mouse.wheel(0, -12);
      await pace(page);
    }
    const z1 = await page.evaluate(() => window.__nb.viewer.currentZoom);
    if (!(z1 > z0 * 1.5)) {
      const under = await page.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return `${e?.tagName}.${e?.className}`; }, [c.x, c.y]);
      console.warn(`  warning: the wheel did not zoom in (${z0} -> ${z1}); under the pointer: ${under}`);
    }
    for (let i = 0; i < 30; i++) {
      await page.mouse.wheel(0, 12);
      await pace(page);
    }
    await page.keyboard.up('Control');
  });
}

async function panGesture(ctx) {
  const { page } = ctx;
  const c = await canvasCentre(page);
  await page.evaluate(() => window.__nb.viewer.zoomBy(3));
  await page.evaluate(() => window.__bench.settled());
  await page.mouse.move(c.x, c.y);
  const r = await measureGesture(ctx, 60, async () => {
    await page.mouse.down({ button: 'middle' });
    for (let i = 0; i < 60; i++) {
      const a = (i / 60) * Math.PI * 2;
      await page.mouse.move(c.x + Math.sin(a) * 250, c.y + (1 - Math.cos(a)) * 120);
      await pace(page);
    }
    await page.mouse.up({ button: 'middle' });
  });
  await page.evaluate(() => window.__nb.viewer.fit());
  await page.evaluate(() => window.__bench.settled());
  return r;
}

async function setTool(page, tool) {
  await page.evaluate((t) => {
    const c = window.__nb.commands().get(`tool.${t}`);
    if (c) c.run();
    else window.__nb.tools.setTool(t);
  }, tool);
  await page.waitForFunction((t) => window.__nb.tools.getState().tool === t, tool);
}

async function at(page, x, y) {
  return page.evaluate(([x, y]) => {
    const v = window.__nb.viewer;
    const [cx, cy] = v.pageToClient([x, y], v.currentPageIndex);
    return { x: cx, y: cy };
  }, [x, y]);
}

/** Draws a rectangle: returns the drag's frame times, and the time from releasing the button until it is drawn. */
async function placeRect(ctx, k) {
  const { page } = ctx;
  await setTool(page, 'rect');
  const a = await at(page, 400 + k * 20, 300 + k * 15);
  const b = await at(page, 700 + k * 20, 500 + k * 15);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  const drag = await measureGesture(ctx, 20, async () => {
    for (let i = 1; i <= 20; i++) {
      await page.mouse.move(a.x + ((b.x - a.x) * i) / 20, a.y + ((b.y - a.y) * i) / 20);
      await pace(page);
    }
  });
  // Start watching before the button goes up, then wait for what the watcher saw.
  await page.evaluate(() => {
    const before = window.__nb.tools.store.all().length;
    window.__bench.pending = window.__bench.until(() => window.__nb.tools.store.all().length > before);
  });
  const b0 = await busy(ctx.cdp);
  await page.mouse.up();
  const upToPainted = await page.evaluate(() => window.__bench.pending);
  const upCpu = (await busy(ctx.cdp)) - b0;
  await setTool(page, 'select');
  return { drag, upToPainted, upCpu };
}

async function measureDrag(ctx) {
  const { page } = ctx;
  await setTool(page, 'length');
  const a = await at(page, 300, 900);
  const b = await at(page, 1500, 1100);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  const r = await measureGesture(ctx, 40, async () => {
    for (let i = 1; i <= 40; i++) {
      await page.mouse.move(a.x + ((b.x - a.x) * i) / 40, a.y + ((b.y - a.y) * i) / 40);
      await pace(page);
    }
  });
  await page.mouse.up();
  await page.keyboard.press('Escape');
  await closeModals(page);
  await setTool(page, 'select');
  return r;
}

/** Closes any dialog left open (a first measurement on a page with no scale offers to set one). */
async function closeModals(page) {
  if (process.env.BENCH_DEBUG && (await page.locator('.modal').count())) console.log(`  dialog: ${(await page.locator('.modal').last().innerText()).slice(0, 200)}`);
  for (let i = 0; i < 4 && (await page.locator('.modal-backdrop').count()); i++) {
    const btn = page.locator('.modal .actions button, .modal button').filter({ hasText: /^(Cancel|Close|Not now|Skip)$/ }).last();
    if (await btn.count()) await btn.click({ timeout: 2000 }).catch(() => {});
    else await page.keyboard.press('Escape');
    await page.evaluate(() => window.__bench.frames_(3));
  }
  if (await page.locator('.modal-backdrop').count()) throw new Error(`A dialog stays open: ${await page.locator('.modal').last().innerText()}`);
}

/** Runs command `id` and times it until the test that `makeTest` (run in the page first) returns is true. */
async function timeCommand(page, id, makeTest) {
  const test = await page.evaluateHandle(makeTest);
  try {
    return await page.evaluate(
      ([id, test]) => {
        const done = window.__bench.until(test);
        window.__nb.commands().get(id).run();
        return done;
      },
      [id, test],
    );
  } finally {
    await test.dispose();
  }
}

async function openMarkupsList(page) {
  await page.evaluate(async () => {
    if (!document.querySelector('.markups-scroll')) return;
    window.__nb.commands().get('window.markups').run();
    await window.__bench.frames_(5);
  });
  return page.evaluate(() => {
    const done = window.__bench.until(() => document.querySelectorAll('.markups tbody tr[data-id]').length > 0);
    window.__nb.commands().get('window.markups').run();
    return done;
  });
}

async function listScroll(ctx) {
  const { page } = ctx;
  return measureGesture(ctx, 40, async () => {
    for (let i = 0; i < 40; i++) {
      await page.evaluate((i) => void (document.querySelector('.markups-scroll').scrollTop = i * 240), i);
      await pace(page);
    }
  }, ['scroll']);
}

async function listFilter(page, text) {
  return page.evaluate((text) => {
    const input = document.querySelector('.markups-search');
    const first = () => document.querySelector('.markups tbody tr[data-id]')?.textContent;
    const before = document.querySelectorAll('.markups tbody tr[data-id]').length;
    const was = first();
    const done = window.__bench.until(() => document.querySelectorAll('.markups tbody tr[data-id]').length !== before || first() !== was);
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return done;
  }, text);
}

/** Sorts the list by Subject, then times sorting it the other way round (so the first row must change). */
async function listSort(page) {
  await page.evaluate(async () => {
    [...document.querySelectorAll('.markups thead th')].find((t) => /Subject/.test(t.textContent ?? '')).click();
    await window.__bench.frames_(5);
  });
  return page.evaluate(() => {
    const th = [...document.querySelectorAll('.markups thead th')].find((t) => /Subject/.test(t.textContent ?? ''));
    const first = () => document.querySelector('.markups tbody tr[data-id]')?.textContent;
    const was = first();
    const done = window.__bench.until(() => first() !== was);
    th.click();
    return done;
  });
}

async function search(page, query) {
  return page.evaluate(async (query) => {
    if (!document.querySelector('.search-bar input[placeholder="Search text"]')) window.__nb.commands().get('edit.find').run();
    await window.__bench.frames_(3);
    const input = document.querySelector('.search-bar input[placeholder="Search text"]');
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    set.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await window.__bench.frames_(2);
    const t0 = performance.now();
    input.form.requestSubmit();
    // "1,234 matches on 120 pages" once it is done ("Searching…" until then).
    await window.__bench.until(() => [...document.querySelectorAll('.search p.empty')].some((p) => /^(No matches\.|[\d,.\s\u00a0\u202f]+ match)/.test(p.textContent ?? '')), 120_000);
    return performance.now() - t0;
  }, query);
}

const results = {};
/** Runs one scenario; a failure is reported and the run goes on with the next. */
async function scenario(name, page, fn) {
  try {
    await fn();
  } catch (err) {
    console.warn(`  ${name} failed: ${err instanceof Error ? err.message.split('\n')[0] : err}`);
    (results[`failed.${name}`] ??= []).push(1);
    await closeModals(page).catch(() => {});
  }
}

/** Records how long `action` took (ms, until its result is drawn) and the main thread's busy time meanwhile (`.cpu`). */
async function timed(key, ctx, action) {
  const b0 = await busy(ctx.cdp);
  const ms = await action();
  record(key, ms);
  record(`${key}.cpu`, (await busy(ctx.cdp)) - b0);
}

const record = (key, value) => {
  (results[key] ??= []).push(value);
  console.log(`  ${key} ${typeof value === 'number' ? value.toFixed(1) : value}`);
};
const want = (name) => !ONLY || ONLY.includes(name);

for (let run = 0; run < RUNS; run++) {
  console.log(`Run ${run + 1} of ${RUNS}`);
  const ctx = await fresh();
  const { page } = ctx;
  try {
    const open = await openFile(page, BIG);
    record('open.shown', open.shown);
    record('open.settled', open.settled);
    await page.evaluate(() => window.__nb.viewer.fit());
    await page.evaluate(() => window.__bench.settled());

    if (want('zoom')) {
      const z = await zoomGesture(ctx);
      for (const [k, v] of Object.entries(z)) record(`zoom.0.${k}`, v);
      const p = await panGesture(ctx);
      for (const [k, v] of Object.entries(p)) record(`pan.0.${k}`, v);
    }
    if (want('place')) {
      const r = await placeRect(ctx, 0);
      for (const [k, v] of Object.entries(r.drag)) record(`place.0.drag.${k}`, v);
      record('place.0.upToPainted', r.upToPainted);
      record('place.0.upToPainted.cpu', r.upCpu);
    }

    for (const n of [1000, 5000]) {
      await page.evaluate(() => window.__nb.tools.store.remove(window.__nb.tools.store.all().map((m) => m.id)));
      record(`seed.${n}`, await seedMarkups(page, n));
      await page.evaluate(() => window.__nb.viewer.goToPage(0));
      await page.evaluate(() => window.__bench.settled());
      if (want('zoom')) {
        const z = await zoomGesture(ctx);
        for (const [k, v] of Object.entries(z)) record(`zoom.${n}.${k}`, v);
        const p = await panGesture(ctx);
        for (const [k, v] of Object.entries(p)) record(`pan.${n}.${k}`, v);
      }
      if (want('place')) await scenario(`place.${n}`, page, async () => {
        const r = await placeRect(ctx, 1);
        for (const [k, v] of Object.entries(r.drag)) record(`place.${n}.drag.${k}`, v);
        record(`place.${n}.upToPainted`, r.upToPainted);
        record(`place.${n}.upToPainted.cpu`, r.upCpu);
        await timed(`undo.${n}`, ctx, () => timeCommand(page, 'edit.undo', () => { const n = window.__nb.tools.store.all().length; return () => window.__nb.tools.store.all().length < n; }));
        const m = await measureDrag(ctx);
        for (const [k, v] of Object.entries(m)) record(`measureDrag.${n}.${k}`, v);
      });
      if (want('list')) await scenario(`list.${n}`, page, async () => {
        await timed(`list.${n}.open`, ctx, () => openMarkupsList(page));
        const s = await listScroll(ctx);
        for (const [k, v] of Object.entries(s)) record(`list.${n}.scroll.${k}`, v);
        await timed(`list.${n}.filter`, ctx, () => listFilter(page, 'item 0012'));
        await timed(`list.${n}.unfilter`, ctx, () => listFilter(page, ''));
        await timed(`list.${n}.sort`, ctx, () => listSort(page));
        await timed(`selectAll.${n}`, ctx, () => timeCommand(page, 'edit.selectAll', () => () => window.__nb.tools.getState().selected.size > 0));
        await page.keyboard.press('Escape');
        await page.evaluate(() => window.__nb.tools.select([]));
        await page.evaluate(() => window.__bench.frames_(3));
        // Close the list again, so the next size starts the same way.
        await page.evaluate(() => window.__nb.commands().get('window.markups').run());
        await page.evaluate(() => window.__bench.frames_(3));
      });
    }

    if (want('search')) await scenario('search', page, async () => timed('search.big', ctx, () => search(page, 'OFFICE')));
    if (want('tabs')) await scenario('tabs', page, async () => {
      const small = await openFile(page, SMALL);
      record('tabs.openSmall', small.settled);
      record('tabs.switch', await page.evaluate(async () => {
        const t0 = performance.now();
        window.__nb.commands().get('view.nextDocument').run();
        await window.__bench.frames_(2);
        return (await window.__bench.settled()) - t0;
      }));
      record('tabs.switchBack', await page.evaluate(async () => {
        const t0 = performance.now();
        window.__nb.commands().get('view.nextDocument').run();
        await window.__bench.frames_(2);
        return (await window.__bench.settled()) - t0;
      }));
    });
  } finally {
    await ctx.context.close();
  }
  // Searching as soon as the drawing set is open, while it is still being indexed.
  if (want('search')) {
    const fresh2 = await fresh();
    try {
      await openFile(fresh2.page, BIG);
      await scenario('searchAfterOpen', fresh2.page, async () => timed('search.afterOpen', fresh2, () => search(fresh2.page, 'OFFICE')));
    } finally {
      await fresh2.context.close();
    }
  }
}
await browser.close();
stopServer();

const summary = Object.fromEntries(Object.entries(results).map(([k, v]) => [k, median(v)]));
const width = Math.max(...Object.keys(summary).map((k) => k.length));
for (const [k, v] of Object.entries(summary)) console.log(`${k.padEnd(width)}  ${v.toFixed(1).padStart(10)}`);
if (OUT) mkdirSync(dirname(OUT), { recursive: true });
if (OUT) writeFileSync(OUT, JSON.stringify({ when: new Date().toISOString(), runs: RUNS, summary, results }, null, 2));
process.exit(0);
