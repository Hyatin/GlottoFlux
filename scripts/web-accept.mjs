import { view } from './route.mjs';
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
let restartProfile;
const mode = process.argv[2] ?? 'smoke';
const port =
  mode === 'ux'
    ? 4298
    : mode === 'soak'
      ? 4297
      : mode === 'ten'
        ? 4295
        : mode === 'long'
          ? 4291
          : mode === 'gold'
            ? 4293
            : mode === 'preserve'
              ? 4294
              : 4292;
const url = 'http://127.0.0.1:' + port;
const server = createServer(async (req, res) => {
  const file = new URL(req.url, url).pathname;
  const path = file === '/' ? '/index.html' : file;
  if (!/^\/[a-zA-Z0-9_/-]+\.(html|js|css|json|flac|svg)$/.test(path)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(resolve('apps/web/dist' + path));
    res.setHeader(
      'content-type',
      {
        svg: 'image/svg+xml',
        js: 'text/javascript',
        html: 'text/html',
        css: 'text/css',
        json: 'application/json',
        flac: 'audio/flac',
      }[path.split('.').at(-1)],
    );
    res.end(data);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
let browser, page;
async function snapshot() {
  return page.evaluate(async () => {
    const db = await new Promise((ok, no) => {
      const r = indexedDB.open('GlottoFlux.sessions');
      r.onsuccess = () => ok(r.result);
      r.onerror = no;
    });
    const all = await new Promise((ok) => {
      const r = db.transaction('sessions').objectStore('sessions').getAll();
      r.onsuccess = () => ok(r.result);
    });
    db.close();
    return all
      .filter((s) => s.context.bookId === (new URLSearchParams(location.search).get('book') ?? 'F-A'))
      .sort((a, b) => b.cp.writerFence - a.cp.writerFence)[0];
  });
}
async function waitFor(test, ms = 12000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const s = await snapshot();
    if (s && test(s)) return s;
    await delay(120);
  }
  throw Error('timeout ' + test + ' ' + JSON.stringify((await snapshot())?.cp));
}
const field = (k) => page.locator('[aria-label="' + k + '"]');
const click = (k) => field(k).click();
const apply = () => page.locator('aside .apply').click();
const ready = () => field('Play').waitFor({ timeout: 8000 });
const grain = (k) => page.locator('[data-grain="' + k + '"]').click();
const set = (k, v) => field(k).fill(String(k.endsWith('GapMs') || k.endsWith('override') ? v / 1000 : v));
async function pure() {
  await view(page, 'editor');
  await click('Remove 3');
  await click('Remove 2');
  await page.locator('aside > details summary').first().click();
  await set('target', 2.5);
  await set('unitGapMs', 0);
  await set('stepGapMs', 0);
  await field('When').selectOption('now');
}
try {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url)).ok) break;
    } catch {
      /* starting */
    }
    await delay(100);
  }
  browser = await chromium.launch({
    executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium',
    headless: true,
  });
  console.log(browser.version(), mode);
  page = await (await browser.newContext({ viewport: { width: 1440, height: 1040 } })).newPage();
  page.on('pageerror', (e) => console.log('pageerror', e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') console.log(m.text());
  });
  page.on('dialog', (d) => d.accept());
  page.setDefaultTimeout(7500);
  await page.goto(url + (['long', 'gold', 'preserve', 'soak'].includes(mode) ? '/?book=F-B' : ''));
  await ready();
  if (['gold', 'preserve', 'gaps', 'access', 'ten'].includes(mode)) await view(page, 'editor');
  if (mode === 'practical')
    await (
      await import('./ie-accept.mjs')
    ).practical({ page, field, click, ready, snapshot, waitFor, pure, apply, grain, set });
  if (mode === 'actions')
    await (await import('./media-actions.mjs')).mediaActions(page, ready, click, waitFor);
  if (mode === 'pages')
    await (await import('./paged-test.mjs')).pages(page, url, ready, click, grain, apply, field);
  if (mode === 'ux') await (await import('./ux.mjs')).ux(page, click, field, apply, waitFor);
  if (mode === 'pitch') await (await import('./pitch.mjs')).pitch(page);
  if (mode === 'soak')
    await (await import('./soak.mjs')).soak(page, { ready, click, set, apply, grain, waitFor });
  if (mode === 'smoke') {
    await page.screenshot({
      path: 'test-results/regression-desktop.png',
      fullPage: true,
    });
    await click('Play');
    const s = await waitFor((s) => s.cp.storyCursor > 0);
    console.log('first boundary', s.cp.storyCursor, s.cp.status);
    await click('Pause');
    await waitFor((s) => s.cp.status === 'paused');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({
      path: 'test-results/regression-mobile.png',
      fullPage: true,
    });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.reload();
    await ready();
    assert.equal((await snapshot()).cp.status, 'paused');
    console.log('reload ok');
  }
  if (mode === 'long') {
    await pure();
    await grain('chapter');
    await apply();
    await waitFor((s) => s.cp.activePolicy.grain.kind === 'chapter');
    const start = Date.now();
    await click('Play');
    for (let f = 8; f <= 96; f += 8) {
      const s = await waitFor((s) => s.cp.storyCursor >= f, 45000);
      console.log('F-B', s.cp.storyCursor, s.cp.status, (Date.now() - start) / 1000);
    }
    await waitFor((s) => s.cp.status === 'finished');
  }
  if (mode === 'gold' || mode === 'preserve') {
    await view(page, 'editor');
    await page.locator('aside > details summary').first().click();
    await set('target', 0.9);
    await set('native', 1.5);
    await set('stepGapMs', 150);
    await set('unitGapMs', 200);
    await field('When').selectOption('now');
    await apply();
    await waitFor((s) => s.cp.activePolicy.rates.target === 0.9);
    const started = Date.now();
    await click('Play');
    for (let f = 2; f <= 18; f += 2) {
      await waitFor((s) => s.cp.storyCursor >= f, 45000);
      console.log('bilingual', f, (Date.now() - started) / 1000);
    }
    await waitFor((s) => s.cp.cycle?.stepIndex === 1 && s.started);
    await grain('paragraph');
    await field('When').selectOption('next_anchor');
    if (mode === 'preserve') await field('Disposition').selectOption('keep');
    await apply();
    await waitFor((s) => s.cp.pending);
    const changed = await waitFor((s) => s.cp.activePolicy.grain.kind === 'paragraph', 30000);
    assert.equal(changed.cp.cycle.range.start, 18);
    console.log('switch', mode, changed.cp.storyCursor);
    await set('target', 1.25);
    await set('Repeat 1', 2);
    await set('repeatGapMs', 220);
    await field('Step 2').selectOption('simplified');
    await field('Disposition').selectOption('cancel');
    await field('When').selectOption('now');
    await apply();
    await waitFor((s) => s.cp.activePolicy.steps[1].selector.supportKind === 'simplified');
    await field('Step 2').selectOption('summary');
    await apply();
    await waitFor((s) => s.cp.status === 'blocked');
    await page.locator('aside .notice button').click();
    await waitFor((s) => !s.cp.pending);
    await click('Remove 3');
    await click('Remove 2');
    await set('Repeat 1', 1);
    await grain('chapter');
    await apply();
    const chapter = await waitFor((s) => s.cp.activePolicy.grain.kind === 'chapter');
    assert.equal(chapter.cp.cycle.range.start, chapter.cp.storyCursor);
    await click('Play');
    await waitFor((s) => s.cp.storyCursor > chapter.cp.storyCursor);
    await click('Pause');
    await waitFor((s) => s.cp.status === 'paused');
    await page.reload();
    await ready();
    const restart = await snapshot();
    assert.equal(restart.cp.status, 'paused');
    await grain('count');
    await set('N', 3);
    await apply();
    await waitFor((s) => s.cp.activePolicy.grain.kind === 'count');
    await click('Play');
    await waitFor((s) => s.started);
    await grain('duration');
    await set('D', 30000);
    await apply();
    await waitFor((s) => s.cp.activePolicy.grain.targetMs === 30000);
    console.log('golden', mode, (await snapshot()).cp.storyCursor, (Date.now() - started) / 1000);
  }
  if (mode === 'controls') {
    await pure();
    await apply();
    await waitFor((s) => s.cp.activePolicy.steps.length === 1);
    await click('Play');
    await waitFor((s) => s.started);
    for (const k of ['chapter', 'phrase', 'count', 'paragraph', 'semantic', 'duration', 'sentence']) {
      await grain(k);
      await apply();
      const s = await waitFor((s) => s.cp.activePolicy.grain.kind === k && s.started);
      console.log('grain', k, s.cp.storyCursor);
    }
    await waitFor((s) => s.cp.storyCursor >= 1);
    await set('target', 1.25);
    await apply();
    await waitFor((s) => s.started && s.cp.focus.job.rate === 1.25);
    await field('New role').selectOption('native_full');
    await page.locator('.add button').click();
    await field('When').selectOption('next_anchor');
    await apply();
    await waitFor((s) => s.cp.activePolicy.steps.length === 2);
    await page.reload();
    await ready();
    const paused = await snapshot();
    assert.equal(paused.cp.status, 'paused');
    assert(paused.cp.storyCursor > 0);
    console.log('recovered', paused.cp.storyCursor);
    await field('When').selectOption('now');
    await click('Options 2');
    await click('Move up');
    await set('Repeat 1', 2);
    await set('Step rate', 2);
    await click('More cycles');
    await apply();
    const reordered = await waitFor((s) => s.cp.activePolicy.cycleCount === 2);
    assert.equal(reordered.cp.activePolicy.steps[0].selector.role, 'native_full');
    await click('Play');
    await waitFor((s) => s.started);
    await field('When').selectOption('next_cycle');
    await grain('semantic');
    await apply();
    await waitFor((s) => s.cp.pending);
    await grain('chapter');
    await apply();
    await waitFor((s) => s.cp.pending?.policy.grain.kind === 'chapter');
    await click('Pause');
    await waitFor((s) => s.cp.status === 'paused');
    await page.reload();
    await ready();
    assert.equal((await snapshot()).cp.pending.policy.grain.kind, 'chapter');
    const other = await page.context().newPage();
    other.on('dialog', (d) => d.accept());
    await other.goto(url);
    await other.getByText('接管播放').click();
    await other.locator('[aria-label=Play]').waitFor();
    await page.getByText('接管播放').waitFor({ timeout: 6000 });
    console.log('takeover passed');
  }
  if (mode === 'gaps') {
    await view(page, 'editor');
    await page.locator('aside > details summary').first().click();
    await set('target', 2.5);
    await set('native', 2.5);
    await click('Remove 3');
    await set('Repeat 1', 2);
    await set('Cycles', 2);
    for (const k of ['repeat', 'step', 'cycle', 'unit']) await set(k + 'GapMs', k === 'repeat' ? 1200 : 500);
    await grain('phrase');
    await apply();
    await waitFor((s) => s.cp.activePolicy.cycleCount === 2);
    await click('Play');
    await waitFor((s) => s.cp.gap?.kind === 'repeat');
    await delay(240);
    await click('Pause');
    const paused = await waitFor((s) => s.cp.status === 'paused');
    assert(paused.cp.gap.remainingMs < 1200 && paused.cp.gap.remainingMs > 0);
    await page.reload();
    await ready();
    assert.equal((await snapshot()).cp.gap.remainingMs, paused.cp.gap.remainingMs);
    await click('Play');
    for (const kind of ['step', 'cycle', 'unit']) {
      const s = await waitFor((s) => s.cp.gap?.kind === kind, 20000);
      console.log('gap', kind, s.cp.gap.remainingMs);
    }
  }
  if (mode === 'end') {
    await pure();
    await grain('paragraph');
    await field('New role').selectOption('native_full');
    await page.locator('.add button').click();
    await field('New role').selectOption('summary');
    await page.locator('.add button').click();
    await set('native', 2.5);
    await apply();
    await waitFor((s) => s.cp.activePolicy.steps[2]?.selector.supportKind === 'summary');
    await view(page, 'player');
    await field('Chapter').selectOption('1');
    await waitFor((s) => s.cp.storyCursor === 7);
    await page.locator('.moreNav summary').click();
    await click('Next unit');
    await waitFor((s) => s.cp.storyCursor === 10);
    await click('Play');
    await waitFor(
      (s) =>
        s.cp.storyCursor === 13 &&
        s.cp.status === 'playing' &&
        s.cp.focus.job.stepId === s.cp.activePolicy.steps[1].id,
    );
    const axis = page.locator('.axis input');
    await axis.press('Home');
    await page.locator('.axis output').waitFor();
    await axis.press('Escape');
    assert.equal((await snapshot()).cp.storyCursor, 13);
    await page.locator('[data-panel=sleep]').click();
    await page.locator('.drawer').getByText('章末', { exact: true }).click();
    await waitFor((s) => s.cp.cycle?.stepIndex === 2);
    await waitFor((s) => s.cp.status === 'finished');
  }
  if (mode === 'review') {
    await pure();
    await apply();
    await click('Play');
    await waitFor((s) => s.cp.storyCursor >= 2);
    await click('Pause');
    const before = await waitFor((s) => s.cp.status === 'paused');
    const time = () =>
      page.evaluate(async () => {
        const db = await new Promise((ok) => {
          const r = indexedDB.open('GlottoFlux.sessions');
          r.onsuccess = () => ok(r.result);
        });
        const result = await new Promise((ok) => {
          const r = db.transaction('heads').objectStore('heads').getAll();
          r.onsuccess = () => ok(r.result[0].counters[0]);
        });
        db.close();
        return result;
      });
    const t = await time();
    await view(page, 'player');
    await click('Review sentence');
    await field('Pause').waitFor({ timeout: 3000 });
    await ready();
    assert.deepEqual(await snapshot(), before);
    assert((await time()) > t);
    await view(page, 'player');
    await click('Review sentence');
    await click('Pause');
    await ready();
    assert.deepEqual(await snapshot(), before);
    console.log('R-S11 temporary target review finished and cancelled, unchanged main and counted time');
  }
  if (mode === 'latest') {
    const { build } = await import('vite');
    const result = await build({
      configFile: false,
      logLevel: 'error',
      build: {
        write: false,
        lib: { entry: resolve('tests/browser-latest.ts'), formats: ['es'] },
      },
    });
    const body = (Array.isArray(result) ? result[0] : result).output[0].code;
    await page.route('**/latest.js', (r) => r.fulfill({ contentType: 'text/javascript', body }));
    page.on('console', (m) => {
      if (m.text().startsWith('R-S')) console.log(m.text());
    });
    const q = await browser.newPage();
    q.on('console', (m) => {
      if (m.text().startsWith('R-S')) console.log(m.text());
    });
    await q.route('**/latest.js', (r) => r.fulfill({ contentType: 'text/javascript', body }));
    await q.route('**/blank.html', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
    await q.goto(url + '/blank.html');
    await q.evaluate(async () => {
      const { latest } = await import('/latest.js');
      await latest();
    });
    await q.close();
  }
  if (mode === 'storage') {
    const { build } = await import('vite');
    const result = await build({
      configFile: false,
      logLevel: 'error',
      build: {
        write: false,
        lib: { entry: resolve('tests/browser-storage.ts'), formats: ['es'] },
      },
    });
    const bundle = (Array.isArray(result) ? result[0] : result).output[0].code;
    await page.route('**/storage-qa.js', (r) => r.fulfill({ contentType: 'text/javascript', body: bundle }));
    const stats = await page.evaluate(async () => {
      const { storage } = await import('/storage-qa.js');
      return storage();
    });
    console.log(JSON.stringify(stats));
    assert.equal(stats.race.filter((x) => x.kind === 'committed').length, 1);
    assert.equal(stats.stale.reason, 'STALE_WRITER');
    assert(stats.rejected);
  }
  if (mode === 'fault') {
    await page.route('**/*.flac', (r) => r.fulfill({ status: 404 }));
    await click('Play');
    const blocked = await waitFor((s) => s.cp.status === 'blocked');
    assert.equal(blocked.cp.storyCursor, 0);
    await page.unroute('**/*.flac');
    await click('Play');
    await waitFor((s) => s.started);
    await page.evaluate(() => {
      const add = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'sessions') {
          this.transaction.abort();
          IDBObjectStore.prototype.put = add;
        }
        return add.apply(this, args);
      };
    });
    await page.locator('[role="alert"]').waitFor();
    assert.equal((await snapshot()).cp.storyCursor, 0);
    await page.reload();
    await ready();
    assert.equal((await snapshot()).cp.status, 'paused');
    console.log('404 + transaction abort + paused reload');
  }
  if (mode === 'meter') {
    await page.addInitScript(() => {
      window.samples = [];
      const original = AudioWorkletNode.prototype.connect;
      AudioWorkletNode.prototype.connect = function (node, ...args) {
        const meter = this.context.createAnalyser();
        original.call(this, meter);
        const buff = new Float32Array(2048);
        this.port.addEventListener('message', (e) => {
          meter.getFloatTimeDomainData(buff);
          window.samples.push({
            ...e.data,
            now: performance.now(),
            clock: this.context.currentTime,
            hz: this.context.sampleRate,
            peak: Math.max(...buff),
          });
        });
        return original.call(this, node, ...args);
      };
    });
    await page.reload();
    await ready();
    await pure();
    await set('target', 1);
    await grain('chapter');
    await apply();
    await waitFor((s) => s.cp.activePolicy.grain.kind === 'chapter');
    await click('Play');
    await waitFor((s) => s.cp.storyCursor >= 2, 18000);
    await set('target', 1.5);
    await apply();
    await waitFor((s) => s.cp.focus.job.rate === 1.5);
    await waitFor((s) => s.cp.storyCursor >= 4, 18000);
    await click('Pause');
    const samples = await page.evaluate(() => window.samples);
    const groups = Object.groupBy(samples, (x) => x.gen);
    const rows = Object.values(groups)
      .filter((g) => g.length > 1)
      .map((g) => {
        const first = g[0],
          last = g.at(-1),
          elapsed = g.slice(1).reduce((a, e) => a + (e.frames / e.hz) * 1000, 0);
        return {
          gen: first.gen,
          peak: Math.max(...g.map((x) => x.peak)),
          from: first.mediaMs,
          to: last.toMs,
          wall: elapsed,
          clock: (last.clock - first.clock) * 1000,
          observed: last.now - first.now,
        };
      });
    console.log(JSON.stringify(rows));
    assert(rows.some((g) => g.peak > 0.01));
  }
  if (mode === 'restart') {
    const { mkdtemp } = await import('node:fs/promises');
    const profile = await mkdtemp('/tmp/glotto-profile-');
    restartProfile = profile;
    const start = () =>
      chromium.launchPersistentContext(profile, {
        executablePath: '/usr/bin/chromium',
        headless: true,
      });
    await browser.close();
    browser = await start();
    page = browser.pages()[0];
    await page.goto(url);
    await ready();
    await click('Play');
    const old = await waitFor((s) => s.cp.storyCursor >= 1);
    await browser.close();
    await delay(12300);
    browser = await start();
    page = browser.pages()[0];
    await page.goto(url);
    await ready();
    const current = await snapshot();
    assert(current.cp.storyCursor >= old.cp.storyCursor);
    assert.equal(current.cp.status, 'paused');
    assert.notEqual(old.cp.runId, current.cp.runId);
    console.log('reopen', current.cp.storyCursor, current.cp.writerFence);
  }
  if (mode === 'background' || mode === 'hidden') {
    await browser.close();
    const { visibility } = await import('./visibility.mjs');
    await visibility(url, mode === 'hidden');
  }
  if (mode === 'timing') {
    await page.addInitScript(() => {
      const original = AudioWorkletNode.prototype.connect;
      AudioWorkletNode.prototype.connect = function (node, ...args) {
        window.port = this.port;
        this.port.addEventListener('message', (e) => {
          if (e.data.kind === 'progress' && !window.oldTick) window.oldTick = e.data;
        });
        return original.call(this, node, ...args);
      };
    });
    await page.reload();
    await ready();
    await page.route('**/*.flac', async (r) => {
      await delay(900);
      await r.continue().catch(() => {});
    });
    await click('Play');
    await page.getByText('加载中', { exact: true }).waitFor();
    const unstarted = await snapshot();
    assert(!unstarted.started && !unstarted.evidence.length && !unstarted.prefix);
    await waitFor((s) => s.prefix?.wall > 0 && s.prefix.to === s.cp.focus?.confirmedMediaMs);
    await view(page, 'editor');
    await page.locator('aside > details summary').first().click();
    await field('When').selectOption('now');
    await set('target', 1.25);
    await apply();
    const rate = await waitFor((s) => s.cp.focus?.job.rate === 1.25 && s.started);
    await page.evaluate(() => {
      if (!window.oldTick) throw Error('missing tick');
      window.port.onmessage({ data: window.oldTick });
    });
    await waitFor((s) => s.cp.storyCursor > rate.cp.storyCursor);
    await click('Pause');
    assert.equal(await page.locator('[role=alert]').count(), 0);
    console.log('buffer, stale render generation, rate change OK');
  }
  if (mode === 'access') {
    await page.locator('.tools button').click();
    await page.setViewportSize({ width: 360, height: 800 });
    await page.locator('aside > details summary').nth(1).click();
    await field('Step 1').selectOption('summary');
    await click('Remove 3');
    await click('Remove 2');
    await grain('paragraph');
    await field('Primary').selectOption('s0');
    assert(await page.locator('aside .apply').isDisabled());
    await page.locator('aside details input[type=checkbox]').check();
    await apply();
    await waitFor((s) => s.cp.activePolicy.advancement.allowReduced);
    await page.locator('body').click({ position: { x: 1, y: 1 } });
    await page.keyboard.press('Space');
    await waitFor((s) => s.cp.storyCursor === 4);
    await click('Pause');
    await view(page, 'player');
    await page.locator('.moreNav summary').click();
    await click('Restart unit');
    await waitFor((s) => s.cp.journeyStart === 4 && s.cp.revision === 0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    console.log('English mobile, reduced opt-in, keyboard and reread OK');
  }
  if (mode === 'ten') {
    await view(page, 'editor');
    await page.locator('aside > details summary').first().click();
    await set('target', 2.5);
    await set('native', 2.5);
    await grain('paragraph');
    await set('Repeat 1', 2);
    await set('Cycles', 2);
    await page.locator('.add button').click();
    await click('Options 4');
    await click('Move up');
    await set('Step rate', 2.4);
    await set('Step override', 250);
    await apply();
    await waitFor((s) => s.cp.activePolicy.steps.length === 4);
    await view(page, 'player');
    await field('Chapter').selectOption('1');
    await waitFor((s) => s.cp.storyCursor === 7);
    await page.locator('.moreNav summary').click();
    await click('Next unit');
    await waitFor((s) => s.cp.storyCursor === 10);
    // Observe committed transitions in this test page only. No production event history.
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      const trace = (window.qa = { plays: 0, credit: [], roles: [], gaps: 0 });
      let old;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'sessions') {
          const state = args[0],
            cp = state.cp;
          this.transaction.addEventListener('complete', () => {
            if (old) {
              if (cp.storyCursor > old.storyCursor && old.focus?.job.primary)
                trace.credit.push(old.storyCursor);
              if (cp.gap && !old.gap) trace.gaps++;
              if (
                old.focus &&
                old.status === 'playing' &&
                (!cp.cycle ||
                  ['stepIndex', 'repeatIndex', 'cycleIndex'].some((k) => cp.cycle[k] !== old.cycle[k]))
              )
                trace.plays++;
            }
            if (state.started && cp.cycle)
              trace.roles.push(cp.activePolicy.steps[cp.cycle.stepIndex].selector.role);
            old = cp;
          });
        }
        return put.apply(this, args);
      };
    });
    await click('Play');
    await waitFor((s) => s.cp.status === 'finished', 75000);
    const data = await page.evaluate(() => ({
      ...window.qa,
      roles: [...new Set(window.qa.roles)].sort(),
    }));
    console.log(data);
    assert.deepEqual(data, {
      plays: 10,
      credit: [10, 11, 12],
      roles: ['native_full', 'native_support', 'target_full'],
      gaps: 9,
    });
  }
  if (mode === 'boundary') {
    const { createHash } = await import('node:crypto');
    const canonical = (x) =>
      JSON.stringify(x, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      );
    const data = JSON.parse(await readFile('apps/web/public/F-B/book.json', 'utf8'));
    const m = data.manifest;
    m.assets[0].boundaries[1] = {
      ordinal: 1,
      status: 'unavailable',
      evidenceRef: 'qa-untrusted',
    };
    m.content.manifestDigest = '';
    m.content.manifestDigest = 'sha256:' + createHash('sha256').update(canonical(m)).digest('hex');
    await page.route('**/F-B/book.json', (r) => r.fulfill({ json: data }));
    await page.goto(url + '/?book=F-B');
    await ready();
    await view(page, 'editor');
    await grain('phrase');
    await apply();
    await page.getByText(/没有可信切分点/).waitFor();
    assert.equal((await snapshot()).cp.storyCursor, 0);
    await page.locator('aside .notice button').click();
    await page.route('**/*.flac', (r) => r.fulfill({ status: 200, body: 'damaged' }));
    await click('Play');
    await page.getByText(/音频校验失败/).waitFor();
    await page.unroute('**/*.flac');
    await click('Play');
    await waitFor((s) => s.cp.storyCursor === 2, 17000);
    await click('Pause');
    console.log('unavailable cut blocked; damaged payload rejected; verified combined interval accepted');
  }
  if (mode === 'diagnostics') {
    await view(page, 'settings');
    for (let i = 0; i < 36; i++) await page.locator('.autoplay input:not([aria-label])').click();
    const s = await waitFor((s) => s.cp.revision >= 36);
    await click('Diagnostics');
    const log = await page.locator('.diagnostics pre').innerText();
    assert.equal(log.split('\n').length, 34);
    assert(!log.includes(s.cp.runId) && !log.includes(s.cp.journeyId) && !log.includes('rain'));
    console.log('bounded trace', log.split('\n').slice(-2));
  }
  if (mode === 'clock') {
    await pure();
    await set('Repeat 1', 2);
    await set('repeatGapMs', 800);
    await set('stepGapMs', 600);
    await set('cycleGapMs', 700);
    await set('unitGapMs', 500);
    await set('Cycles', 2);
    await field('New role').selectOption('native_full');
    await page.locator('.add button').click();
    await set('native', 2.5);
    await grain('phrase');
    await apply();
    await waitFor((s) => s.cp.activePolicy.cycleCount === 2);
    await page.evaluate(() => {
      window.gaps = [];
      let current = null;
      const observe = () => {
        const m = document.querySelector('.media').dataset.gap.match(/^(step|repeat|unit|cycle) · (\d+)/);
        if (m && !current) current = { kind: m[1], initial: +m[2], start: performance.now() };
        if (!m && current) {
          window.gaps.push({
            ...current,
            elapsed: performance.now() - current.start,
          });
          current = null;
        }
      };
      new MutationObserver(observe).observe(document.querySelector('.transport'), {
        subtree: true,
        characterData: true,
        childList: true,
      });
    });
    await click('Play');
    await page.waitForFunction(() => window.gaps.length >= 6, null, {
      timeout: 35000,
    });
    const result = await page.evaluate(() => window.gaps);
    console.log(JSON.stringify(result));
    assert.deepEqual(
      result.map((x) => x.kind),
      ['repeat', 'step', 'cycle', 'repeat', 'step', 'unit'],
    );
  }
  console.log('PASS', mode);
} catch (e) {
  console.error(e);
  console.log(
    (
      await page
        ?.locator('body')
        .innerText()
        .catch(() => '')
    )?.slice(0, 800),
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.close();
  if (restartProfile) await rm(restartProfile, { recursive: true, force: true });
}
