import { view } from './route.mjs';
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync as file, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
const dir = mkdtempSync('/tmp/gf-fr-'),
  url = 'http://127.0.0.1:4393',
  life = process.argv[2] === 'life',
  password = randomUUID();
const server = spawn(process.execPath, ['--experimental-transform-types', 'apps/api/server.ts'], {
  env: { ...process.env, GF_PORT: '4393', GF_DB: dir + '/test.sqlite', GF_SECRET: randomUUID() },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let browser;
try {
  await Promise.race([
    once(server.stdout, 'data'),
    once(server, 'exit').then(() => {
      throw Error('server');
    }),
  ]);
  browser = await chromium.launch({ executablePath: '/usr/bin/chromium' });
  const p = await browser.newPage({ viewport: { width: 1440, height: 900 }, hasTouch: true });
  p.setDefaultTimeout(6500);
  const click = (k) => p.locator(k).first().click(),
    field = (k) => p.getByLabel(k, { exact: true }),
    go = (k) => view(p, k);
  p.on('pageerror', (e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
  let yes = true;
  p.on('dialog', (d) => (yes ? d.accept() : d.dismiss()));
  const shot = async (n) => {
    await delay(200);
    await p.screenshot({ path: 'docs/evidence/if1/' + n + '.jpg', quality: 86 });
  };
  const browserSession = await browser.newBrowserCDPSession();
  const cdp = await p.context().newCDPSession(p);
  await cdp.send('Performance.enable');
  await p.addInitScript(() => {
    window.__gfAudit = {};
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
      stats.writes = (stats.writes ?? 0) + 1;
      if (this.name === 'sessions') stats.puts++;
      return orig.apply(this, args);
    };
    window.AudioContext = class extends AudioContext {
      constructor(...a) {
        super(...a);
        stats.contexts++;
        stats.rate = this.sampleRate;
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
    const raw = (await cdp.send('Performance.getMetrics')).metrics
      .filter((x) => ['JSHeapUsedSize', 'JSEventListeners', 'Nodes'].includes(x.name))
      .map((m) => [m.name, m.value]);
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
    const state = await p.evaluate(() => ({ ...window.liveStats, ...window.__gfAudit }));
    const row = {
      tag,
      raw: Object.fromEntries(raw),
      driver: process.memoryUsage().rss,
      driverHeap: process.memoryUsage().heapUsed,
      api: +file('/proc/' + server.pid + '/status', 'utf8').match(/VmRSS:\s+(\d+)/)[1],
      mem: +file('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)/)[1],
      sqlite: statSync(dir + '/test.sqlite').size,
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
  await p.goto(url + '/?book=F-B#player');
  await p.waitForSelector('.play');
  if (process.argv[2] === 'transitions')
    await (await import('./seek-roles.mjs')).transitions({ p, go, click, field, browser, url, password });
  else if (process.argv[2] === 'layers')
    await (await import('./seek-roles.mjs')).savedLayers({ p, go, click, field });
  else if (process.argv[2] === 'roles')
    await (await import('./seek-roles.mjs')).seekRoles({ p, url, go, click, field });
  else if (life) {
    await field('Account').click();
    await field('Username').fill('reader');
    await field('Password').fill(password);
    await Promise.all([p.waitForEvent('load'), field('register').click()]);
    await p.waitForSelector('.play');
    if (!p.url().includes('F-B')) await p.goto(url + '/?book=F-B#player');
    await go('editor');
    await field('Remove 3').click();
    await field('Remove 2').click();
    await click('[data-grain=chapter]');
    await field('Repeat 1').fill('40');
    await field('When').selectOption('now');
    await click('aside .apply');
    await delay(600);
    await go('player');
    await click('.play');
    await p.waitForFunction(() => window.liveStats.frames > 0);
    const begin = performance.now(),
      period = process.env.GF_REHEARSE ? 1600 : 52500;
    let before = await sample('start');
    for (let j = 1; j <= 24; j++) {
      if (j === 7) await go('lyrics');
      if (j === 19) {
        await go('player');
        await click('[data-panel=focus]');
        await p.locator('.drawer input[type=checkbox]').first().check();
        await click('[data-hear]');
        await p.waitForSelector('[data-exit]');
      }
      if (j === 21) {
        await click('[data-exit]');
        await go('editor');
        await click('aside .layers>button');
        await go('player');
        await click('[data-panel=modes]');
        await field('Mode timing').selectOption('now');
        await click('[data-mode="7"]');
        await delay(800);
        if (await field('Play').isVisible()) await click('.play');
      }
      if (j === 22) {
        await click('[data-panel=focus]');
        await p.locator('.drawer input[type=checkbox]').first().check();
        await click('[data-hear]');
      }
      const deadline = process.env.GF_REHEARSE ? performance.now() + period : begin + period * j;
      while (performance.now() < deadline) {
        if (j >= 13 && j <= 18)
          await go(
            ['library', 'lyrics', 'settings', 'modes', 'player'][
              Math.floor((performance.now() - begin) / 6000) % 5
            ],
          );
        await delay(Math.max(0, Math.min(6000, deadline - performance.now())));
      }
      const row = await sample('ABCD'[Math.floor((j - 1) / 6)] + j);
      assert(row.frames > before.frames && row.contexts === 1 && row.worklets === 1 && !row.errors);
      before = row;
    }
    if (await p.locator('[data-exit]').isVisible()) await click('[data-exit]');
    if (await field('Pause').isVisible()) await click('.play');
    console.log(process.env.GF_REHEARSE ? 'PASS rehearsal' : 'PASS life', performance.now() - begin);
  } else {
    await (
      await import('./interaction.mjs')
    ).interaction({ p, browser, url, password, shot, requests: () => requests });
    console.log('PASS fr');
  }
} finally {
  await browser?.close();
  if (server.exitCode === null) {
    server.kill();
    await once(server, 'exit');
  }
  rmSync(dir, { recursive: true, force: true });
}
