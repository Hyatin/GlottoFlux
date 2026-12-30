import assert from 'node:assert/strict';
import { readFileSync as file } from 'node:fs';
import { view } from './route.mjs';
export async function audit(browser, p, url) {
  const browserSession = await browser.newBrowserCDPSession();
  const cdp = await p.context().newCDPSession(p);
  await cdp.send('Performance.enable');
  await p.addInitScript(() => {
    const stats = (window.liveStats = {
      contexts: 0,
      worklets: 0,
      frames: 0,
      errors: 0,
      intervals: 0,
      puts: 0,
    });
    const open = new Set(),
      create = window.setInterval,
      clear = window.clearInterval;
    window.setInterval = (...args) => {
      const id = create(...args);
      open.add(id);
      stats.intervals = open.size;
      return id;
    };
    window.clearInterval = (id) => {
      open.delete(id);
      stats.intervals = open.size;
      clear(id);
    };
    const orig = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'sessions') stats.puts++;
      return orig.apply(this, args);
    };
    window.AudioContext = class extends AudioContext {
      constructor(...a) {
        super(...a);
        stats.contexts++;
      }
    };
    window.AudioWorkletNode = class extends AudioWorkletNode {
      constructor(...a) {
        super(...a);
        stats.worklets++;
        this.port.addEventListener('message', ({ data: d }) => {
          stats.frames += d.frames || 0;
          if (d.kind === 'failed') stats.errors++;
        });
      }
    };
  });
  let requests = 0;
  p.on('request', () => requests++);
  const start = performance.now();
  const sample = async (tag) => {
    await cdp.send('HeapProfiler.collectGarbage');
    const { processInfo } = await browserSession.send('SystemInfo.getProcessInfo');
    const usage = processInfo.reduce(
      (a, x) => {
        try {
          a.rssKiB += +file('/proc/' + x.id + '/status', 'utf8').match(/VmRSS:\s+(\d+)/)[1];
          a.cpuSec += x.cpuTime;
        } catch {
          /* transient child */
        }
        return a;
      },
      { rssKiB: 0, cpuSec: 0 },
    );
    const { metrics } = await cdp.send('Performance.getMetrics');
    const metric = (k) => metrics.find((m) => m.name === k).value;
    const state = await p.evaluate(() => window.liveStats);
    const row = {
      tag,
      time: Math.round(performance.now() - start),
      ...state,
      requests,
      ...usage,
      heap: metric('JSHeapUsedSize'),
      listeners: metric('JSEventListeners'),
      nodes: metric('Nodes'),
      temp: +file('/sys/class/thermal/thermal_zone0/temp', 'utf8') / 1000,
    };
    console.log(JSON.stringify(row));
    return row;
  };
  await p.goto(url);
  await p.waitForSelector('.play');
  const click = (k) => p.locator(k).first().click();
  await p.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await p.waitForFunction(() => document.documentElement.classList.contains('night'));
  assert.deepEqual(
    await p.locator('.play').evaluate((el) => {
      const css = getComputedStyle(el);
      return [css.animationName, css.transitionDuration, css.scrollBehavior];
    }),
    ['none', '0s', 'auto'],
  );
  await p.emulateMedia({ colorScheme: 'light' });
  await p.waitForFunction(() => !document.documentElement.classList.contains('night'));
  await click('.play');
  await p.waitForFunction(() => window.liveStats.frames > 0);
  const s = await sample('steady-start');
  await p.waitForTimeout(10000);
  const stable = await sample('steady-end');
  assert(stable.frames > s.frames);
  await click('.play');
  await p.waitForTimeout(500);
  await view(p, 'library');
  await p.getByRole('searchbox').fill('夜渡');
  assert.equal(await p.locator('.books button').count(), 1);
  assert.equal(await p.locator('.books .ferry').count(), 1);
  await view(p, 'player');
  const before = await sample('paused');
  for (let i = 0; i < 100; i++) {
    await view(p, ['lyrics', 'library', 'settings', 'modes', 'player'][i % 5]);
    if (i === 49) await sample('paused-50');
  }
  const after = await sample('paused-100');
  assert.equal(after.puts, before.puts);
  assert.equal(after.intervals, before.intervals);
  assert.equal(after.requests, before.requests);
  assert(after.listeners <= before.listeners + 10);
  await view(p, 'lyrics');
  await click('.pageText .current');
  await click('.actionLine button');
  await p.waitForSelector('[data-exit]');
  await view(p, 'library');
  await p.waitForSelector('[data-exit]');
  await view(p, 'player');
  await click('[data-exit]');
  await p.waitForSelector('[aria-label=Play]');
  await click('[data-panel=focus]');
  await p.locator('[aria-label="Focus range"]').selectOption('sentence');
  await p.locator('.drawer input[type=checkbox]').first().check();
  await click('[data-hear]');
  await p.waitForSelector('[data-exit]');
  await click('[data-panel=sleep]');
  await p.locator('.drawer').getByText('句末', { exact: true }).click();
  await view(p, 'settings');
  await p.waitForSelector('[data-exit]', { state: 'detached', timeout: 16000 });
  await view(p, 'player');
  await p.waitForSelector('[aria-label=Play]');
  await click('[data-panel=modes]');
  await p.locator('[aria-label="Mode timing"]').selectOption('next_cycle');
  await click('[data-mode="6"]');
  await p.waitForSelector('.experience [role=status]');
  await view(p, 'lyrics');
  await p.locator('.pageText').dispatchEvent('wheel');
  await p.getByText('回到当前', { exact: true }).click();
  await view(p, 'player');
  await p.waitForSelector('.experience [role=status]');
  const end = await sample('after focus');
  assert.equal(end.contexts, 1);
  assert.equal(end.worklets, 1);
  assert.equal(end.errors, 0);
  await view(p, 'editor');
  await click('aside .link');
  const tree = p.locator('aside .layers');
  const grains = tree.locator('[aria-label="Layer grain"]');
  const undo = p.locator('aside').getByText('撤销', { exact: true }).first();
  for (let i = 1; i <= 3; i++) {
    await click('aside .layers>button');
    assert.equal(await grains.count(), i);
  }
  const first = tree.locator('.branchTools').first();
  await first.locator('summary').click();
  await first.getByText('复制', { exact: true }).click();
  assert.equal(await grains.count(), 6);
  await first.getByLabel('Move branch down').click();
  await first.getByText('删除', { exact: true }).click();
  assert.equal(await grains.count(), 3);
  await undo.click();
  assert.equal(await grains.count(), 6);
  await undo.click();
  await undo.click();
  assert.equal(await grains.count(), 3);
  assert.equal(end.puts, await p.evaluate(() => window.liveStats.puts));
  console.log('PASS audit');
}
