import { view } from './route.mjs';
import { chromium } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  cpSync,
  mkdirSync,
  existsSync,
  mkdtempSync,
  statSync,
  readFileSync,
  rmSync,
  statfsSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { io, idbProbe } from './io-probe.mjs';
const measure = process.env.GF_MEASURE === '1';
let sqlWrites = 0,
  context;
if (measure) mkdirSync('test-results', { recursive: true });
const mode = process.argv[2],
  local = mode === 'audio' && process.env.GF_PRIVATE === '1',
  dir = mkdtempSync(measure ? resolve('test-results/gf-endurance-') : '/tmp/gf-endurance-'),
  packages = local ? mkdtempSync('/tmp/gf-device-') : undefined,
  file = dir + '/test.sqlite',
  port = local ? '4391' : mode === 'audio' ? '4395' : '4393',
  url = 'http://127.0.0.1:' + port,
  password = randomUUID(),
  secret = randomUUID() + randomUUID();
let uploadBytes = 0,
  apiCalls = 0;
let browser,
  server,
  db,
  p,
  cdp,
  errors = 0,
  pushFailures = 0,
  pushes = 0,
  previous;
const log = (x) => console.log(JSON.stringify({ utc: new Date().toISOString(), ...x }));
const button = (k) => p.locator('[aria-label="' + k + '"]'),
  click = (k) => button(k).click(),
  set = (k, v) => button(k).fill(String(v));
async function start() {
  server = spawn(
    process.execPath,
    [
      '--experimental-transform-types',
      ...(measure ? ['--import', resolve('scripts/sql-probe.mjs')] : []),
      resolve('apps/api/server.ts'),
    ],
    {
      cwd: local ? dir : process.cwd(),
      env: { ...process.env, GF_PORT: port, GF_DB: file, GF_SECRET: secret },
      stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
    },
  );
  server.on('message', (m) => {
    if (m === 'write') sqlWrites++;
  });
  await Promise.race([
    once(server.stdout, 'data'),
    once(server, 'exit').then(() => {
      throw Error('api');
    }),
  ]);
  log({ api: server.pid });
}
function monitor() {
  const read = (f) => readFileSync(f, 'utf8'),
    kb = (key) => Number(read('/proc/meminfo').match(new RegExp(key + ': +([0-9]+)'))[1]),
    fs = statfsSync('.');
  const rows = execFileSync('ps', ['-eo', 'pid=,ppid=,rss=,times='], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .map((l) => l.trim().split(/ +/).map(Number)),
    tree = new Set([process.pid]);
  for (let n = 0; n < tree.size;) {
    n = tree.size;
    for (const [id, parent] of rows) if (tree.has(parent)) tree.add(id);
  }
  let chromiumKiB = 0,
    cpu = 0,
    apiKiB = 0;
  for (const [id, , rss, t] of rows)
    if (tree.has(id)) {
      cpu += t;
      if (id === server.pid) apiKiB = rss;
      else if (id !== process.pid) chromiumKiB += rss;
    }
  const vm = read('/proc/vmstat'),
    swap = Number(vm.match(/pswpout (\d+)/)[1]) + Number(vm.match(/pswpin (\d+)/)[1]),
    now = performance.now() / 1000;
  const info = {
    ...(measure ? { sqlWrites, ...io(tree, server.pid, file, dir) } : {}),
    chromiumKiB,
    apiKiB,
    nodeRSS: process.memoryUsage().rss,
    nodeHeap: process.memoryUsage().heapUsed,
    availableKiB: kb('MemAvailable'),
    swapKiB: kb('SwapTotal') - kb('SwapFree'),
    zramKiB: Number(read('/proc/swaps').match(/zram0\s+\S+\s+\d+\s+(\d+)/)?.[1] ?? 0),
    temp: Number(read('/sys/class/thermal/thermal_zone0/temp')) / 1000,
    diskGiB: (fs.bavail * fs.bsize) / 2 ** 30,
    load: read('/proc/loadavg').split(' ')[0],
    cpuPct: previous ? (100 * (cpu - previous.cpu)) / (now - previous.now) : null,
    swapPagesSec: previous ? (swap - previous.swap) / (now - previous.now) : 0,
  };
  previous = { cpu, now, swap };
  if (info.availableKiB < 1048576 || info.temp >= 75 || info.diskGiB < 5 || info.swapPagesSec > 256) {
    log(info);
    throw Error('resource guard');
  }
  return info;
}
async function open(ctx, action) {
  p = await ctx.newPage();
  p.setDefaultTimeout(25000);
  p.on('pageerror', () => errors++);
  // Playwright's long-lived request handlers retain protocol objects. For single-tab endurance
  // count UTF-8 request bodies where fetch is called, retaining four integers only.
  if (mode === 'audio') {
    await p.addInitScript(() => {
      const k = 'gf-probe-stats';
      const stats = (window.wire = JSON.parse(sessionStorage.getItem(k) ?? 'null') ?? {
        apiCalls: 0,
        pushes: 0,
        uploadBytes: 0,
        pushFailures: 0,
      });
      const original = window.fetch;
      const persist = () => sessionStorage.setItem(k, JSON.stringify(stats));
      window.fetch = async (input, init) => {
        const u = new URL(input instanceof Request ? input.url : input, location.href);
        if (u.origin !== location.origin || !u.pathname.startsWith('/api/')) return original(input, init);
        if (typeof init?.body !== 'string') throw Error('unexpected probe transport');
        stats.apiCalls++;
        stats.uploadBytes += new TextEncoder().encode(init.body).length;
        persist();
        const push = u.pathname === '/api/push';
        try {
          const r = await original(input, init);
          if (push) {
            stats.pushes++;
            if (!r.ok) stats.pushFailures++;
          }
          return r;
        } catch (e) {
          if (push) stats.pushFailures++;
          throw e;
        } finally {
          persist();
        }
      };
    });
  } else {
    p.on('request', (r) => {
      if (r.url().includes('/api/')) {
        apiCalls++;
        uploadBytes += r.postDataBuffer()?.length ?? 0;
      }
    });
    p.on('response', (r) => {
      if (r.url().endsWith('/push')) {
        pushes++;
        if (!r.ok()) pushFailures++;
      }
    });
    p.on('requestfailed', (r) => {
      if (r.url().endsWith('/push')) pushFailures++;
    });
  }
  await p.addInitScript(() => {
    const s = (window.meter = {
      pauses: 0,
      resumes: 0,
      contexts: 0,
      intervals: 0,
      frames: 0,
      starts: 0,
      failed: 0,
      nodes: 0,
      peak: 0,
      stale: 0,
      gen: 0,
    });
    const connect = AudioWorkletNode.prototype.connect;
    const Base = window.AudioContext;
    window.AudioContext = class extends Base {
      constructor(...args) {
        super(...args);
        s.contexts++;
        let playing = false;
        this.addEventListener('statechange', () => {
          if (this.state === 'running') {
            if (playing) s.resumes++;
            playing = true;
          } else if (playing) s.pauses++;
        });
      }
    };
    const add = window.setInterval,
      remove = window.clearInterval,
      ids = new Set();
    window.setInterval = (...args) => {
      const id = add(...args);
      ids.add(id);
      s.intervals = ids.size;
      return id;
    };
    window.clearInterval = (id) => {
      ids.delete(id);
      s.intervals = ids.size;
      remove(id);
    };
    AudioWorkletNode.prototype.connect = function (node, ...args) {
      s.nodes++;
      const a = this.context.createAnalyser(),
        buf = new Float32Array(512);
      connect.call(this, a);
      this.port.addEventListener('message', ({ data: d }) => {
        if (d.kind === 'started') {
          if (d.gen < s.gen) s.stale++;
          s.gen = d.gen;
          s.starts++;
        }
        if (d.kind === 'failed') s.failed++;
        if (d.kind === 'progress') {
          s.events = (s.events ?? 0) + 1;
          a.getFloatTimeDomainData(buf);
          s.peak = Math.max(...buf, s.peak);
          s.frames += d.frames;
          s.rate = this.context.sampleRate;
        }
      });
      return connect.call(this, node, ...args);
    };
  });
  if (measure) await p.addInitScript(idbProbe);
  await p.goto(url + '/?book=F-B');
  await click('Account');
  await set('Username', 'nightreader');
  await set('Password', password);
  await Promise.all([p.waitForEvent('load'), click(action)]);
  if (local) {
    await click('Account');
    await p.locator('.private-shelf summary').click();
    await button('Import package').setInputFiles(packages + '/F-B.gflux');
    await Promise.all([p.waitForEvent('load'), click('Open private')]);
    assert(
      await p.evaluate(() => !!sessionStorage.getItem('gf-private-' + sessionStorage.getItem('gf-account'))),
    );
  }
  const takeover = p.getByText('接管播放', { exact: true });
  await button('Play').or(takeover).first().waitFor();
  if (await takeover.isVisible()) {
    p.once('dialog', (d) => d.accept());
    await takeover.click();
    log({ takeover: true });
  }
  await button('Play')
    .waitFor()
    .catch(async (e) => {
      log({ error: 'PLAYER_NOT_READY' });
      throw e;
    });
  cdp = await ctx.newCDPSession(p);
  if (!local) assert(new URL(p.url()).searchParams.get('book') === 'F-B');
}
async function read(check = false) {
  return p.evaluate(async (check) => {
    const db = await new Promise((ok) => {
      const r = indexedDB.open('GlottoFlux.sessions.' + sessionStorage.getItem('gf-account'));
      r.onsuccess = () => ok(r.result);
    });
    try {
      const tx = db.transaction(['meta', 'sessions', 'heads', 'outbox']),
        get = (r) =>
          new Promise((ok, no) => {
            r.onsuccess = () => ok(r.result);
            r.onerror = no;
          });
      const state = (await get(tx.objectStore('sessions').getAll())).find((x) => x.context.bookId === 'F-B');
      if (!state) return {};
      const cp = state.cp,
        id = cp.journeyId;
      const head = await get(tx.objectStore('heads').get(id));
      if (check && JSON.parse(head.seal).cp.storyCursor !== cp.storyCursor) throw Error('seal');
      return {
        cp,
        started: state.started,
        counts: check
          ? await Promise.all(
              ['sessions', 'heads', 'outbox', 'meta'].map((n) => get(tx.objectStore(n).count())),
            )
          : [],
        localBytes: check ? new TextEncoder().encode(JSON.stringify([state, head])).length : 0,
        meter: window.meter,
        outbox: await get(tx.objectStore('outbox').count()),
        ack: head.dirty ? head.ack : cp.revision,
        v: head.v,
      };
    } finally {
      db.close();
    }
  }, check);
}
async function until(fn, timeout = 30000) {
  const end = Date.now() + timeout;
  let s;
  while (Date.now() < end) {
    s = await read();
    if (s.cp && fn(s)) return s;
    await sleep(175);
  }
  log({ status: s.cp?.status, cursor: s.cp?.storyCursor, outbox: s.outbox, meter: s.meter });
  throw Error('timeout ' + fn);
}
const synced = () => until((s) => !s.outbox && s.ack === s.cp.revision);
async function plan(grain, roles, rate, repeat, cycles, gap, when = 'now') {
  await view(p, 'editor');
  await p.locator('[data-grain="' + grain + '"]').click();
  if (grain === 'count') await set('N', 3);
  if (grain === 'duration') await set('D', process.env.GF_SCENARIO ? 30000 : 12000);
  let n = await p.locator('select[aria-label^="Step "]').count();
  while (n > roles.length) await click('Remove ' + n--);
  while (n++ < roles.length) await p.locator('.add button').click();
  for (let i = 0; i < roles.length; i++) {
    await button('Step ' + (i + 1)).selectOption(roles[i]);
    await set('Repeat ' + (i + 1), i ? 1 : repeat);
  }
  await set('Cycles', cycles);
  const details = p.locator('aside details').first();
  if (!(await details.evaluate((x) => x.open))) await details.locator('summary').click();
  await set('target', rate);
  await set('repeatGapMs', gap / 1000);
  await button('When').selectOption(when);
  const before = (await read()).cp.activePolicy.revision;
  const approve = p.getByText(/^授权重听前缀/);
  if ((mode === 'scenes' || process.env.GF_SCENARIO === 'B') && (await approve.isVisible())) {
    log({ approval: await approve.innerText() });
    p.once('dialog', (d) => d.accept());
    await approve.click();
  } else await p.locator('aside .apply').click();
  const s = await until(({ cp }) => (when === 'now' ? cp.activePolicy.revision > before : cp.pending));
  const policy = s.cp.pending?.policy ?? s.cp.activePolicy;
  assert.equal(policy.grain.kind, grain);
  assert.equal(policy.steps[0].count, repeat);
  assert.equal(policy.cycleCount, cycles);
  assert.deepEqual(
    policy.steps.map((x) => x.selector.supportKind ?? x.selector.role),
    roles,
  );
  assert.equal(policy.rates.target, rate);
  log({ grain, roles, rate, repeat, cycles, gap, when, cursor: s.cp.storyCursor });
}
const T = 'target_full',
  N = 'native_full';
async function sample(begin) {
  const s = await read(true),
    c = s.cp,
    m = s.meter;
  if (mode === 'audio') {
    const wire = await p.evaluate(() => window.wire);
    assert(wire.apiCalls > 0 && wire.uploadBytes > 0);
    ({ pushFailures, pushes, apiCalls, uploadBytes } = wire);
  }
  const perf = await cdp.send('Memory.getDOMCounters');
  log({
    elapsed: (performance.now() - begin) / 1000,
    seconds: m.frames / m.rate,
    m,
    status: c.status,
    cursor: c.storyCursor,
    repeat: c.focus?.job.repeatIndex,
    cycle: c.focus?.job.cycleIndex,
    step: c.focus?.job.stepId === c.activePolicy.steps[0].id ? 1 : 0,
    range: c.cycle?.range,
    grain: c.activePolicy.grain.kind,
    depth: c.cycle ? 1 + (c.cycle.frames?.length ?? 0) : 0,
    pending: c.pending?.when ?? null,
    revision: c.revision,
    ack: s.ack,
    v: s.v,
    outbox: s.outbox,
    pushFailures,
    pushes,
    errors,
    counts: s.counts,
    localBytes: s.localBytes,
    journals: ['-journal', '-wal', '-shm'].map((k) => (existsSync(file + k) ? statSync(file + k).size : 0)),
    uploadBytes,
    apiCalls,
    stateBytes: Buffer.byteLength(JSON.stringify(c)),
    receipts: db.prepare('select count(*) n from receipts').get().n,
    counters: JSON.parse(db.prepare('select counters from stamps').get()?.counters ?? '[0,0,0]'),
    stats: db.prepare('select count(*) records,length(data) bytes from stamps').get(),
    freePages: db.prepare('pragma freelist_count').get().freelist_count,
    sqlite: statSync(file).size,
    sessions: db.prepare('select count(*) n from sessions').get().n,
    ...perf,
    ...(await p.evaluate(async () => ({
      idb: window.idbMeter ? { ...window.idbMeter, j: undefined } : undefined,
      heap: performance.memory.usedJSHeapSize,
      storage: (await navigator.storage.estimate()).usage,
    }))),
    ...monitor(),
  });
  return s;
}
async function logout() {
  await click('Account');
  await Promise.all([p.waitForEvent('load'), click('Logout')]);
  assert(await p.evaluate(() => !sessionStorage.getItem('gf-account')));
  await p.close();
}
async function paused() {
  await click('Pause');
  await until((s) => s.cp.status === 'paused');
  await sleep(250);
  const a = await read(true);
  await sleep(400);
  assert.equal((await read()).meter.frames, a.meter.frames);
  return a;
}
async function relay() {
  const contexts = [await browser.newContext(), await browser.newContext()];
  let last;
  for (let i = 0; i <= 50; i++) {
    const begin = performance.now();
    await open(contexts[i % 2], i ? 'login' : 'register');
    const restored = await until((s) => !!s.cp);
    if (last) {
      assert.equal(restored.cp.journeyId, last.journeyId);
      assert.notEqual(restored.cp.runId, last.runId);
      assert.equal(restored.cp.storyCursor, last.storyCursor);
      assert.deepEqual(restored.cp.activePolicy, last.activePolicy);
      assert.deepEqual(restored.cp.pending, last.pending);
      assert.equal(restored.cp.status, 'paused');
      assert.equal(restored.meter.frames, 0);
      assert.equal(restored.cp.focus?.job.repeatIndex, last.focus?.job.repeatIndex);
      log({ handoff: i, cursor: last.storyCursor, pending: !!last.pending, status: last.status });
    }
    if (i === 50) break;
    if (i === 3) await p.context().setOffline(true);
    if (i === 5)
      await p.route(
        '**/api/push',
        async (r) => {
          assert.equal((await r.fetch()).status(), 200);
          await r.abort();
        },
        { times: 1 },
      );
    if (i === 7) {
      server.kill('SIGKILL');
      await once(server, 'exit');
    }
    await plan(
      ['sentence', 'phrase', 'paragraph', 'count', 'duration'][i % 5],
      i % 2 ? [N, T] : [T, N],
      1.25,
      2,
      2,
      100,
    );
    if (i === 3 || i === 7) {
      await sleep(2600);
      assert((await read()).outbox > 0);
      if (i === 3) await p.context().setOffline(false);
      else await start();
    }
    await click('Play');
    await until((s) => s.started && s.meter.frames > 0);
    if (i % 10 === 0) await until((s) => s.cp.storyCursor > restored.cp.storyCursor);
    if (i % 4 === 0) await plan('chapter', [T], 1.5, 1, 1, 0, 'next_cycle');
    if (i !== 49) await paused();
    last = (await synced()).cp;
    assert(last.storyCursor >= restored.cp.storyCursor);
    if (i % 5 === 0) await sample(begin);
    if (i === 49) {
      await p.close();
      assert.equal(JSON.parse(db.prepare('select data from stamps').get().data).cursor, last.storyCursor);
    } else await logout();
    monitor();
    await sleep(Math.max(0, 6100 - (performance.now() - begin)));
  }
  assert(pushFailures > 0);
  log({ handoffs: 50, pushFailures, errors });
}
async function scenes() {
  const ctx = await browser.newContext();
  await open(ctx, 'register');
  let seed = 20261229;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const begin = performance.now();
  for (let round = 0; round < 2; round++) {
    const list = [
      ['chapter', [T], rand() < 0.5 ? 1.25 : 1.5, 1, 1, 0],
      ['sentence', [T, N, T], 1, 2, 2, 180],
      ['sentence', [T, 'simplified'], 0.75, 1, 1, 150],
      ['paragraph', [T, 'summary'], 1, 1, 1, 0],
      ['count', [T], 1, 1, 1, 0],
      ['duration', [T, N], 1.25, 1, 1, 0],
      ['phrase', [N, T], 0.9, 2, 1, 250],
    ];
    for (const [i, args] of list.entries()) {
      const old = await read(true);
      await plan(...args);
      if (!i || (await read()).cp.status === 'paused') await click('Play');
      const active = await until((s) => s.started && s.meter.starts > old.meter.starts);
      assert(active.cp.storyCursor >= old.cp.storyCursor);
      const dwell = Math.round(2300 + rand() * 2000);
      log({ round, i, dwell });
      await sleep(dwell);
      if ([1, 2, 3].includes(i))
        await until((s) => s.cp.focus?.job.stepId === s.cp.activePolicy.steps[1].id && s.started, 90000);
      const after = await sample(begin);
      assert(!after.meter.stale && !after.meter.failed && after.meter.nodes === 1);
    }
    const before = await paused();
    for (let i = 0; i < 6; i++) {
      await sleep(30000);
      monitor();
      assert.equal((await read()).meter.frames, before.meter.frames);
    }
    await click('Play');
    await until((s) => s.started && s.meter.frames > before.meter.frames);
    await paused();
    const end = await synced();
    await logout();
    await open(ctx, 'login');
    const next = await read(true);
    assert.equal(next.cp.storyCursor, end.cp.storyCursor);
    assert.equal(next.cp.status, 'paused');
    assert.notEqual(next.cp.runId, end.cp.runId);
    log({ round, restored: next.cp.storyCursor });
  }
}
async function lifecycle() {
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => {
    const s = (window.counts = { opened: 0, closed: 0 });
    const open = indexedDB.open;
    indexedDB.open = function (...args) {
      const req = open.apply(this, args);
      req.addEventListener('success', () => {
        s.opened++;
        const close = req.result.close.bind(req.result);
        let done = false;
        req.result.close = () => {
          if (!done) s.closed++;
          done = true;
          close();
        };
      });
      return req;
    };
  });
  await open(ctx, 'register');
  for (let i = 0; i < 10; i++) {
    await p.getByRole('button', { name: i % 2 ? '中文' : 'EN', exact: true }).click();
    await sleep(550);
  }
  await sleep(3000);
  const { opened, closed } = await p.evaluate(() => window.counts);
  log({ opened, closed });
  assert(opened >= 10 && opened - closed <= 2);
}
async function workload(scenario) {
  assert(measure && local && ['B', 'C'].includes(scenario));
  await open(context, 'register');
  const begin = performance.now();
  await plan('sentence', [T, N, T], 1.25, 2, 1, 0);
  await synced();
  await click('Play');
  await until((s) => s.meter.frames > 0);
  await sample(begin);
  if (scenario === 'C') {
    server.kill('SIGKILL');
    await once(server, 'exit');
    await plan('paragraph', [T, N], 1.5, 3, 1, 200);
    const s = await until((x) => x.cp.storyCursor > 0 && x.outbox === 1);
    assert(s.meter.frames > 0);
    await paused();
    await sample(begin);
    await start();
    await p.evaluate(() => window.dispatchEvent(new Event('online')));
  } else {
    await paused();
    await synced();
    const before = await read();
    const grains = ['phrase', 'sentence', 'paragraph', 'chapter', 'semantic', 'count', 'duration'];
    for (let i = 0; i < 200; i++) {
      if (i >= 100) {
        const grain = p.locator('[data-grain="' + grains[i % 7] + '"]');
        await grain.click();
        assert.equal(await grain.getAttribute('aria-pressed'), 'true');
      }
      const n = await p.evaluate((i) => {
        const field = document.querySelector('[aria-label="' + (i < 100 ? 'target' : 'Repeat 1') + '"]');
        const value = i < 100 ? 1 + (i % 2) / 2 : 1 + (i % 2);
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, String(value));
        field.dispatchEvent(new Event('input', { bubbles: true }));
        return window.idbMeter.revision;
      }, i);
      await p.evaluate(() => document.querySelector('aside .apply').click());
      await p.waitForFunction((n) => window.idbMeter.revision > n, n, { timeout: 3500 });
      const { cp } = await read();
      assert.equal(cp.storyCursor, before.cp.storyCursor);
      assert.equal(cp.status, 'paused');
      if (i < 100) assert.equal(cp.activePolicy.rates.target, 1 + (i % 2) / 2);
      else {
        assert.equal(cp.activePolicy.grain.kind, grains[i % 7]);
        assert.equal(cp.activePolicy.steps[0].count, 1 + (i % 2));
      }
      if (i % 25 === 24) monitor();
    }
    await synced();
    const after = await read(true);
    assert(after.v - before.v < 20);
    log({ confirmedEdits: 200, pushesDuringEdits: after.v - before.v });
    await click('Play');
    await until((x) => x.meter.frames > before.meter.frames);
    for (const [grain, roles] of [
      ['sentence', [T, N, T]],
      ['paragraph', [T, N]],
      ['count', [T]],
      ['duration', [T]],
      ['chapter', [T]],
      ['paragraph', [T, N, 'summary', T]],
    ]) {
      const old = await read();
      await plan(grain, roles, 1.25, 1, 1, 0);
      const next = await until((x) => x.started && x.meter.starts > old.meter.starts);
      assert(next.cp.storyCursor >= old.cp.storyCursor);
      assert.equal(next.meter.stale, 0);
      monitor();
    }
    await paused();
  }
  await synced();
  const end = await sample(begin);
  const remote = db.prepare('select data from stamps').get();
  assert.equal(JSON.parse(remote.data).cursor, end.cp.storyCursor);
  assert.equal(JSON.parse(remote.data).active.revision, end.cp.activePolicy.revision);
  assert(!end.meter.failed && !end.meter.stale && !errors);
  assert.deepEqual(end.counts.slice(0, 3), [1, 1, 0]);
  assert(end.localBytes < 65536);
}

const panel = async (k) => {
  if (await p.locator('.studio[data-view=editor]').count()) await view(p, 'player');
  if (
    (await p.locator('.drawer').count()) &&
    (await p.locator('[data-panel="' + k + '"][aria-pressed=false]').count())
  )
    await p.locator('.drawer>button').first().click();
  const btn = p.locator('[data-panel="' + k + '"]');
  if ((await btn.getAttribute('aria-pressed')) !== 'true') await btn.click();
};
async function choose(i, when = 'now') {
  await panel('modes');
  await button('Mode timing').selectOption(when);
  const v = (await read()).cp.activePolicy.revision;
  await p.locator('[data-mode="' + i + '"]').click();
  return until(({ cp }) =>
    when === 'now' ? cp.activePolicy.revision > v : cp.pending || cp.activePolicy.revision > v,
  );
}
async function mixed() {
  await choose(6);
  await click('Play');
  await until(({ cp, started }) => started && cp.cycle.frames.length === 1);
  await sleep(3500);
  await panel('focus');
  await p.locator('[data-hear]').click();
  await p.locator('[data-exit]').waitFor();
  const frozen = await read();
  await sleep(1400);
  assert.equal((await read()).cp.storyCursor, frozen.cp.storyCursor);
  if (await p.locator('[data-exit]').isVisible()) await p.locator('[data-exit]').click();
  await button('Play').waitFor();
  await choose(0);
  await p.route('**/api/push', (r) => r.abort());
  await click('Play');
  await sleep(1700);
  await click('Pause');
  await sleep(1200);
  await p.unroute('**/api/push');
  await p.evaluate(() => window.dispatchEvent(new Event('online')));
  await synced();
  log({ mixed: true, cursor: (await read()).cp.storyCursor });
}
async function modeConflict() {
  assert(local && !measure);
  const idle = (page) =>
    page.waitForFunction(
      () => !JSON.parse(localStorage.getItem('gf-modes-' + sessionStorage.getItem('gf-account'))).dirty,
    );
  await open(await browser.newContext(), 'register');
  await panel('modes');
  await p.locator('[data-edit="6"]').click();
  const sent = p.waitForRequest((r) => r.url().endsWith('/api/setting'));
  await p.route('**/api/setting', async (r) => {
    const response = await r.fetch();
    await sleep(850);
    await r.fulfill({ response });
  });
  await set('Mode name', 'First draft');
  await p.locator('[data-save]').click();
  await sent;
  await set('Mode name', 'Original');
  await p.getByText('更新当前模式', { exact: true }).click();
  await idle(p);
  await p.unroute('**/api/setting');
  log({ rapid: 'in-flight mode and later edit confirmed' });
  const a = p;
  await open(await browser.newContext(), 'login');
  await panel('modes');
  const row = p.locator('.entry').filter({ hasText: 'Original' });
  await row.waitFor();
  await a.context().setOffline(true);
  await a.locator('[aria-label="Mode name"]').fill('Offline edit');
  await a.getByText('更新当前模式', { exact: true }).click();
  await a.getByText(/待同步.*Offline/).waitFor();
  p.once('dialog', (d) => d.accept());
  await row.getByText('删除').click();
  await idle(p);
  await a.context().setOffline(false);
  await a.evaluate(() => window.dispatchEvent(new Event('online')));
  await a.getByText(/模式库冲突/).waitFor();
  await a
    .locator('.drawer .message')
    .screenshot({ path: 'docs/evidence/if1/learn-conflict.jpg', quality: 90 });
  const draft = await a.evaluate(() =>
    JSON.parse(localStorage.getItem('gf-modes-' + sessionStorage.getItem('gf-account'))),
  );
  assert(draft.dirty && draft.value.items[0].name === 'Offline edit');
  const remote = () => JSON.parse(db.prepare("select data from settings where scope='modes'").get().data);
  assert.equal(remote().items.length, 0);
  log({ cas: 'E35 A offline edit retained, B deletion preserved, conflict visible' });
  await panel('focus');
  await button('Focus range').selectOption('phrase');
  await p.locator('.drawer input[type=checkbox]').first().check();
  const before = await read();
  await p.locator('[data-hear]').click();
  await p.waitForFunction(() => window.meter.starts >= 3, undefined, { timeout: 45000 });
  const during = await read();
  await p.locator('[data-exit]').click();
  await button('Play').waitFor();
  await synced();
  const after = await read();
  assert.equal(after.cp.storyCursor, before.cp.storyCursor);
  assert.deepEqual(after.cp.cycle, before.cp.cycle);
  assert.equal(after.meter.failed, 0);
  assert.equal(after.meter.stale, 0);
  assert.equal(remote().items.length, 0);
  log({
    loop: 'E22',
    starts: during.meter.starts,
    frames: during.meter.frames,
    cursor: after.cp.storyCursor,
    outbox: after.outbox,
  });
}
async function libraryTest() {
  await open(context ?? (await browser.newContext()), 'register');
  const list = () =>
    p.evaluate(() => JSON.parse(localStorage.getItem('gf-modes-' + sessionStorage.getItem('gf-account'))));
  const idle = () =>
    p.waitForFunction(
      () => !JSON.parse(localStorage.getItem('gf-modes-' + sessionStorage.getItem('gf-account'))).dirty,
    );
  await panel('modes');
  await p.locator('[data-edit="6"]').click();
  await set('Mode name', 'Commute');
  await p.locator('[data-save]').click();
  await idle();
  const id = (await list()).value.items[0].id;
  await p.locator('.experience').screenshot({ path: 'test-results/if-create.jpg', quality: 82 });
  await view(p, 'editor');
  const scoped = async (k) => {
    const result = p.waitForResponse((r) => r.url().endsWith('/api/setting') && r.status() === 200);
    await click('Save ' + k);
    await result;
    await p.waitForFunction((k) => !document.querySelector('[aria-label="Restore ' + k + '"]').disabled, k);
  };
  await scoped('default');
  const book = await p.evaluate(() =>
    sessionStorage.getItem('gf-private-' + sessionStorage.getItem('gf-account')),
  );
  await set('Repeat 1', 3);
  await scoped(book);
  await click('Restore default');
  assert.equal(await button('Repeat 1').inputValue(), '1');
  await click('Restore ' + book);
  assert.equal(await button('Repeat 1').inputValue(), '3');
  assert(!(await read()).cp.activePolicy.hierarchy);
  await click('Restore default');
  log({ levels: 'independent default, book, draft, current' });

  await view(p, 'player');
  await panel('quick');
  await set('Mode name', 'Changed');
  await p.getByText('更新当前模式', { exact: true }).click();
  await idle();
  assert.equal((await list()).value.items[0].name, 'Changed');
  await set('Mode name', 'Copy');
  await p.locator('[data-save]').click();
  await idle();
  const copy = (await list()).value.items[1].id;
  await panel('modes');
  await p.locator('.experience').screenshot({ path: 'test-results/if-management.jpg', quality: 82 });
  const row = p.locator('.entry').filter({ hasText: 'Copy' });
  await row.getByText('↑').click();
  await row.locator('[title]').click();
  await idle();
  assert.equal((await list()).value.items[0].id, copy);
  assert.deepEqual((await list()).value.stars, [copy]);
  await choose(copy);
  await click('Play');
  await until((x) => x.started);
  await panel('modes');
  p.once('dialog', (d) => d.accept());
  await row.getByText('删除').click();
  await idle();
  assert.equal((await list()).value.items.length, 1);
  const cp = (await read()).cp;
  assert(cp.activePolicy.hierarchy && cp.status === 'playing');
  await click('Pause');
  await button('Play').waitFor();
  await p.locator('.entry').filter({ hasText: '自然泛听' }).getByText('隐藏').click();
  assert.equal(await p.locator('[data-mode="0"]').count(), 0);
  await p.getByText('恢复内置模板').click();
  await p.locator('[data-mode="0"]').waitFor();
  await idle();
  assert.equal((await list()).value.items[0].id, id);
  log({
    modeBytes: db
      .prepare("select length(cast(data as blob)) as bytes from settings where scope='modes'")
      .get().bytes,
    modeRows: db.prepare("select count(*) n from settings where scope='modes'").get().n,
  });
  log({ modes: 'E12–14 edited, copied, sorted, starred, deleted while playing, templates restored' });
}
async function day() {
  await open(context ?? (await browser.newContext()), 'register');
  const begin = performance.now();
  const shot = async (name) => p.screenshot({ path: 'test-results/if-' + name + '.jpg', quality: 80 });
  await shot('desktop');
  for (const w of [320, 360, 390, 412, 768, 1024, 1366, 1920]) {
    await p.setViewportSize({ width: w, height: 850 });
    await panel('quick');
    assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'layout ' + w);
    if (w === 390) {
      await shot('quick');
      await p.locator('.drawer>button').first().click();
      await p.evaluate(() => scrollTo(0, 0));
      await shot('mobile');
    }
  }
  await p.setViewportSize({ width: 1280, height: 940 });
  await panel('modes');
  await shot('modes');
  await mixed();
  for (let i = 0; i < 2; i++) {
    await plan('chapter', [T], 1.25, 1, 1, 0);
    await click('Play');
    await sleep(3300);
    await click('Pause');
    await sample(begin);
    await choose(2);
    await click('Play');
    const base = (await read()).cp.storyCursor;
    await until(({ cp }) => cp.storyCursor >= base + 3, 75000);
    await choose(6, 'next_cycle');
    await shot('pending');
    await choose(6);
    await until(({ cp }) => cp.cycle?.frames?.length === 1);
    await panel('quick');
    const layers = p.locator('.drawer .layers');
    await p.locator('.drawer .advanced>summary').click();
    await layers.locator('.twig .twig .branchTools .branchRow').first().click();
    await layers.getByText('嵌套', { exact: true }).first().click();
    await layers.locator('.twig .twig .branchRow').first().click();
    await layers.locator('[aria-label="Layer grain"]').first().selectOption('phrase');
    await set('Quick repeat 1', 2);
    await p.locator('.drawer input[type=number]').first().fill('0.8');
    await set('Mode name', 'Practice ' + i);
    await shot('layers');
    await p.context().setOffline(true);
    await p.locator('[data-save]').click();
    await p.locator('[data-use]').click();
    await until(({ cp }) => cp.cycle?.frames?.length === 2);
    await sleep(2400);
    await sample(begin);
    await click('Pause');
    await button('Play').waitFor();
    assert((await read()).outbox > 0);
    await p.context().setOffline(false);
    await p.evaluate(() => window.dispatchEvent(new Event('online')));
    await p.waitForFunction(
      () => !JSON.parse(localStorage.getItem('gf-modes-' + sessionStorage.getItem('gf-account'))).dirty,
    );
    assert.equal(
      JSON.parse(db.prepare("select data from settings where scope='modes'").get().data).items.length,
      i + 1,
    );
    await synced();
    const a = await read();
    await p.reload();
    await button('Play').waitFor();
    assert.deepEqual((await read()).cp.cycle, a.cp.cycle);
    await panel('quick');
    await p.locator('[data-preview]').click();
    await p.locator('[data-exit]').waitFor();
    await sleep(1100);
    await p.locator('[data-exit]').click();
    assert.deepEqual((await read()).cp.cycle, a.cp.cycle);
    await panel('focus');
    await button('Focus range').selectOption('previous');
    await button('Focus role').selectOption('4');
    await p.locator('.drawer input[type=number]').nth(1).fill('3');
    await p.locator('[data-hear]').click();
    await p.locator('[data-exit]').waitFor();
    await p.locator('[data-exit]').waitFor({ state: 'hidden', timeout: 60000 });
    assert.equal((await read()).cp.storyCursor, a.cp.storyCursor);
    assert.deepEqual((await read()).cp.cycle, a.cp.cycle);
    await panel('focus');
    await button('Focus role').selectOption('0');
    await p.locator('.drawer input[type=number]').nth(1).fill('1');
    await button('Focus range').selectOption('phrase');
    await p.locator('.drawer input[type=checkbox]').first().check();
    await p.locator('[data-hear]').click();
    await p.locator('[data-exit]').waitFor();
    await shot('focused');
    await sleep(800);
    await p.locator('[data-hold]').click();
    await sleep(300);
    const held = (await read()).meter.frames;
    await sleep(600);
    assert.equal((await read()).meter.frames, held);
    await p.locator('[data-hold]').click();
    await sleep(2400);
    await panel('modes');
    await p.locator('.drawer input[type=checkbox]').last().check();
    await p.locator('[data-mode="0"]').click();
    await p.locator('[data-exit]').click();
    await until(({ cp }) => cp.activePolicy.grain.kind === 'chapter' && cp.status === 'paused');
    assert.equal((await read()).cp.storyCursor, a.cp.storyCursor);
    await panel('modes');
    await p.locator('[data-mode="4"]').click();
    const approve = p.getByText(/^授权重听前缀/);
    if (await approve.isVisible()) {
      assert.equal((await read()).cp.activePolicy.grain.kind, 'chapter');
      await shot('unavailable');
      p.once('dialog', (d) => d.accept());
      await approve.click();
    }
    await until(({ cp }) => cp.activePolicy.grain.kind === 'paragraph');
    await click('Play');
    await sleep(1200);
    await click('Pause');
    await button('Play').waitFor();
    assert((await read()).cp.storyCursor >= a.cp.storyCursor);
    await choose(7);
    await panel('sleep');
    await set('Sleep minutes', 0.06);
    await shot('sleep');
    await p.locator('.drawer button').filter({ hasText: '0.06' }).click();
    await click('Play');
    await button('Pause').waitFor();
    await button('Play').waitFor({ timeout: 8000 });
    await synced();
    await sample(begin);
    log({ round: i + 1 });
  }
  await p.getByText('深浅主题', { exact: true }).click();
  await p.getByText('EN', { exact: true }).click();
  await panel('quick');
  await shot('english-dark');
  assert.equal(errors, 0);
}
async function endurance() {
  await open(context ?? (await browser.newContext()), 'register');
  const begin = performance.now();
  if (process.env.GF_IE) await mixed();
  await plan('chapter', [T], 1.25, 100, 10, 0);
  const duration = Number(process.env.GF_SECONDS ?? 22200);
  assert(duration > 0 && duration <= 25200);
  const baseline = (await read()).meter.frames;
  await click('Play');
  await until((s) => s.meter.frames > baseline);
  let last = 0,
    next = 0;
  for (let i = 0; i < 900; i++) {
    const s = await read(),
      m = s.meter;
    if (performance.now() - begin >= next || m.frames / m.rate >= duration) {
      await sample(begin);
      next += 300000;
    } else monitor();
    if (m.frames <= last || s.cp.status === 'paused')
      log({ stalled: m.frames <= last, unexpectedPause: s.cp.status === 'paused', recoveries: 0 });
    assert(
      m.frames > last &&
        s.cp.status !== 'paused' &&
        m.failed === 0 &&
        m.stale === 0 &&
        m.nodes === 1 &&
        m.contexts === 1 &&
        m.peak > 0 &&
        !errors,
      'stalled or failed',
    );
    last = m.frames;
    if (m.frames / m.rate >= duration) {
      await click('Pause');
      await synced();
      await sample(begin);
      if (process.env.GF_GC_PROBE === '1') {
        const snapshot = async () => ({
          ...(await cdp.send('Memory.getDOMCounters')),
          heap: (await cdp.send('Runtime.getHeapUsage')).usedSize,
        });
        const before = await snapshot();
        await cdp.send('HeapProfiler.collectGarbage');
        const after = await snapshot();
        log({ gcProbe: { before, after } });
      }
      return;
    }
    if (process.env.GF_IE && i === 20) {
      await choose(6);
      await until((x) => x.cp.cycle?.frames?.length === 1 && x.started);
      await sleep(9000);
      await choose(0);
      await plan('chapter', [T], 1.25, 100, 10, 0);
      log({ midpointSwitch: true });
    }
    await sleep(30000);
  }
  throw Error('deadline');
}
try {
  log({
    mode,
    pid: process.pid,
    source: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  });
  if (local) {
    const dist = dir + '/apps/web/dist';
    mkdirSync(dist, { recursive: true });
    for (const k of ['index.html', 'assets', 'render.js'])
      cpSync('apps/web/dist/' + k, dist + '/' + k, { recursive: true });
    execFileSync(process.execPath, ['--experimental-transform-types', 'scripts/portable.mjs', packages]);
    assert(!existsSync(dist + '/F-B'));
    log({ privateSource: true, contentBytes: statSync(packages + '/F-B.gflux').size, serverBooks: 0 });
  }
  await start();
  db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=2000');
  monitor();
  if (measure)
    context = await chromium.launchPersistentContext(dir + '/profile', {
      executablePath: '/usr/bin/chromium',
    });
  else browser = await chromium.launch({ executablePath: '/usr/bin/chromium' });
  if (process.env.GF_MODE_CONFLICT) await modeConflict();
  else if (process.env.GF_LIBRARY) await libraryTest();
  else if (process.env.GF_DAY) await day();
  else if (process.env.GF_SCENARIO) await workload(process.env.GF_SCENARIO);
  else if (mode === 'audio') await endurance();
  else if (mode === 'relay') await relay();
  else if (mode === 'scenes') await scenes();
  else if (mode === 'lifecycle') await lifecycle();
  else throw Error('mode');
  log({ pass: mode });
} finally {
  await context?.close();
  await browser?.close();
  db?.close();
  if (server?.exitCode === null && server.signalCode === null) {
    server.kill();
    await once(server, 'exit');
  }
  rmSync(dir, { recursive: true });
  if (packages) rmSync(packages, { recursive: true });
}
