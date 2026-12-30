import { view } from './route.mjs';
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtempSync, statSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
const dir = mkdtempSync('/tmp/gf-check-'),
  path = dir + '/test.sqlite',
  port = 4397,
  url = 'http://127.0.0.1:' + port;
const password = randomUUID(),
  env = { ...process.env, GF_PORT: String(port), GF_DB: path, GF_SECRET: randomUUID() };
let server, browser, db;
async function start() {
  server = spawn(process.execPath, ['--experimental-transform-types', 'apps/api/server.ts'], {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await Promise.race([
    once(server.stdout, 'data'),
    once(server, 'exit').then(() => {
      throw Error('server startup');
    }),
  ]);
}
async function stop() {
  if (server?.exitCode === null && !server.killed) {
    server.kill();
    await once(server, 'exit');
  }
}
const btn = (p, k) => p.locator('[aria-label="' + k + '"]');
const click = (p, k) => btn(p, k).click();
const ready = async (p) => {
  if (process.env.GF_CRITICAL) {
    const take = p.getByText('接管播放', { exact: true });
    await btn(p, 'Play').or(take).first().waitFor();
    if (await take.isVisible()) await take.click();
  }
  await btn(p, 'Play')
    .waitFor({ timeout: 8000 })
    .catch(async (e) => {
      console.log((await p.locator('body').innerText()).slice(0, 200));
      throw e;
    });
};
async function page(ctx) {
  const p = await (ctx ?? (await browser.newContext())).newPage();
  p.setDefaultTimeout(7500);
  p.on('dialog', (d) => d.accept());
  p.on('pageerror', (e) => console.log('pageerror', e.message));
  p.on('response', (r) => {
    if (r.status() >= 400) console.log(r.status(), r.url());
  });
  await p.goto(url);
  await ready(p);
  return p;
}
async function login(p, action = 'login', user = 'river') {
  await click(p, 'Account');
  await btn(p, 'Username').fill(user);
  await btn(p, 'Password').fill(password);
  await Promise.all([p.waitForEvent('load'), click(p, action)]);
  await ready(p);
}
async function read(p) {
  return p.evaluate(async () => {
    const a = sessionStorage.getItem('gf-account');
    const db = await new Promise((ok) => {
      const r = indexedDB.open('GlottoFlux.sessions' + (a ? '.' + a : ''));
      r.onsuccess = () => ok(r.result);
    });
    const all = async (k) =>
      new Promise((ok) => {
        const r = db.transaction(k).objectStore(k).getAll();
        r.onsuccess = () => ok(r.result);
      });
    const state = (await all('sessions'))
      .filter((s) => s.context.bookId === (new URLSearchParams(location.search).get('book') ?? 'F-A'))
      .sort((a, b) => b.cp.writerFence - a.cp.writerFence)[0];
    const count = (await all('outbox')).length;
    db.close();
    return { a, cp: state?.cp, count };
  });
}
async function until(p, fn) {
  for (let i = 0; i < 100; i++) {
    const r = await read(p);
    if (fn(r)) return r;
    await delay(140);
  }
  throw Error('timeout ' + fn + ' ' + JSON.stringify(await read(p)));
}
const grain = async (p, g) => {
  await view(p, 'editor');
  return p.locator('[data-grain="' + g + '"]').click();
};
async function apply(p, g) {
  await grain(p, g);
  await btn(p, 'When').selectOption('now');
  await p.locator('aside .apply').click();
  await until(p, (r) => r.cp.activePolicy.grain.kind === g);
}
async function rpc(p, k, x = {}, id) {
  return p.evaluate(
    async ([k, x, id]) => {
      const r = await fetch('/api/' + k, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Account': id ?? sessionStorage.getItem('gf-account'),
          'X-Tab': sessionStorage.getItem('gf-tab'),
        },
        body: JSON.stringify({ version: k === 'login' ? 1 : 2, ...x }),
      });
      return { status: r.status, data: r.ok ? (await r.json()).data : null };
    },
    [k, x, id],
  );
}
async function regression(baseline, size) {
  const a = await page();
  await apply(a, 'phrase');
  await view(a, 'settings');
  for (let i = 0; i < 50; i++) await a.locator('.autoplay input:not([aria-label])').click();
  await until(a, (r) => r.cp.revision >= 51);
  await a.reload();
  await ready(a);
  assert.equal((await read(a)).cp.activePolicy.grain.kind, 'phrase');
  console.log('A04 guest');
  await login(a, 'register');
  const id = (await read(a)).a;
  assert(id);
  assert.equal(
    (await rpc(a, 'login', { name: 'river', password: randomUUID(), device: randomUUID() })).status,
    401,
  );
  assert.equal(
    (
      await fetch(url + '/api/profile', {
        method: 'POST',
        headers: {
          Origin: 'https://invalid.example',
          'X-Tab': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: '{}',
      })
    ).status,
    403,
  );
  console.log('A01 credentials and foreign Origin');
  await click(a, 'Account');
  await Promise.all([a.waitForEvent('load'), click(a, 'Import')]);
  await ready(a);
  await until(a, (r) => r.cp.activePolicy.grain.kind === 'phrase' && !r.count);
  assert.equal(db.prepare('select count(*) n from stamps').get().n, 1);
  await click(a, 'Account');
  await click(a, 'Import');
  await a.getByText(/已迁入|Already imported/).waitFor();
  await click(a, 'Close');
  assert.equal(db.prepare('select count(*) n from stamps').get().n, 1);
  console.log('A05 import');
  await grain(a, 'sentence');
  await click(a, 'Save default');
  await btn(a, 'Restore default').waitFor();
  await a.waitForFunction(() => !document.querySelector('[aria-label="Restore default"]').disabled);
  await grain(a, 'chapter');
  await click(a, 'Save F-A');
  await a.waitForFunction(() => !document.querySelector('[aria-label="Restore F-A"]').disabled);
  await apply(a, 'phrase');
  await click(a, 'Play');
  await until(a, (r) => r.cp.storyCursor > 0);
  await click(a, 'Pause');
  const last = await until(a, (r) => !r.count && r.cp.status === 'paused');
  console.log('A07 A08 A14', last.cp.storyCursor, last.cp.revision);
  const copy = await rpc(a, 'pull', { b: 'F-A' });
  const saved = db.prepare('select * from stamps where a=?').get(id);
  const retry = {
    b: 'F-A',
    v: saved.v - 1,
    key: saved.token,
    stamp: copy.data.stamp,
    delta: JSON.parse(saved.delta),
  };
  assert.equal((await rpc(a, 'push', retry)).status, 200);
  assert.deepEqual((await rpc(a, 'pull', { b: 'F-A' })).data, copy.data);
  console.log('A12 repeated stamp');
  const modes = {
    version: 1,
    items: [{ id: randomUUID(), name: 'Morning', policy: last.cp.activePolicy }],
    stars: [],
    hidden: [],
  };
  assert.equal((await rpc(a, 'setting', { scope: 'modes', value: modes, v: 0 })).data, 1);
  await a.context().close();
  await stop();
  await start();
  const b = await page();
  let pulls = 0;
  await b.route('**/api/pull', async (route) => {
    pulls++;
    if (pulls === 1) {
      const r = await route.fetch();
      const json = await r.json();
      json.data.v = 0;
      await route.fulfill({ json });
    } else await route.continue();
  });
  await click(b, 'Account');
  await btn(b, 'Username').fill('river');
  await btn(b, 'Password').fill(password);
  await click(b, 'login');
  await b
    .getByText(/Error: CONFLICT/)
    .first()
    .waitFor();
  assert.equal(await btn(b, 'Play').count(), 0);
  const t = performance.now();
  await b.reload();
  await ready(b);
  assert.equal(pulls, 2);
  console.log('D-R01 stale stamp blocked, single recovery ms', performance.now() - t);
  const restored = await until(b, (r) => !r.count && r.cp.status === 'paused');
  assert.equal(restored.cp.journeyId, last.cp.journeyId);
  assert.notEqual(restored.cp.runId, last.cp.runId);
  if (last.cp.focus) assert.notEqual(restored.cp.focus.job.attemptId, last.cp.focus.job.attemptId);
  assert.equal(restored.cp.storyCursor, last.cp.storyCursor);
  assert.deepEqual(restored.cp.activePolicy, last.cp.activePolicy);
  const settings = (await rpc(b, 'profile')).data.settings;
  assert.equal(JSON.parse(settings.find((x) => x.scope === 'default').data).grain.kind, 'sentence');
  assert.equal(JSON.parse(settings.find((x) => x.scope === 'F-A').data).grain.kind, 'chapter');
  console.log('A06 A09 A10 A15 A18 restored');
  assert.deepEqual(JSON.parse(settings.find((s) => s.scope === 'modes').data), modes);
  await b.locator('[data-panel=modes]').click();
  await b.locator('[data-mode="' + modes.items[0].id + '"]').waitFor();
  await b.locator('.drawer>button').first().click();
  assert.equal((await rpc(b, 'setting', { scope: 'modes', value: { ...modes, items: [] }, v: 1 })).data, 2);
  assert.equal((await rpc(b, 'setting', { scope: 'modes', value: modes, v: 1 })).status, 409);
  console.log('E15 E35 remote library survives restart, stale resurrection rejected');
  await click(b, 'Account');
  for (const [w, h, file] of [
    [1280, 920, 'desktop'],
    [390, 844, 'mobile'],
  ]) {
    await b.setViewportSize({ width: w, height: h });
    assert(await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await b.screenshot({ path: 'test-results/' + file + '.png' });
  }
  await click(b, 'Close');
  await b.setViewportSize({ width: 1280, height: 920 });
  await click(b, 'Play');
  await delay(1600);
  await click(b, 'Pause');
  await until(b, (r) => !r.count && r.cp.status === 'paused');
  await b.context().setOffline(true);
  await apply(b, 'sentence');
  await delay(2900);
  assert((await read(b)).count > 0);
  await b.context().setOffline(false);
  await until(b, (r) => !r.count);
  console.log('A11 offline retry');
  let dropped = false;
  await b.route(
    '**/api/push',
    async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      dropped = true;
      await route.abort();
    },
    { times: 1 },
  );
  await apply(b, 'semantic');
  await until(b, (r) => dropped && r.count > 0);
  await apply(b, 'phrase');
  await until(b, (r) => !r.count);
  console.log('A12 lost committed response and subsequent edit');
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON stamps BEGIN SELECT RAISE(ABORT,'fault');END");
  await apply(b, 'paragraph');
  await delay(2900);
  assert((await read(b)).count > 0);
  db.exec('DROP TRIGGER broken');
  await until(b, (r) => !r.count);
  console.log('A13 transaction retry');
  const other = await page(b.context());
  await apply(other, 'phrase');
  await login(other, 'register', 'other');
  assert.equal((await rpc(other, 'profile', {}, id)).status, 401);
  assert.equal((await rpc(other, 'profile')).data.books.length, 0);
  assert.equal((await read(other)).cp.storyCursor, 0);
  assert.equal((await read(b)).a, id);
  await other.route('**/api/push', (r) => r.abort());
  await apply(other, 'chapter');
  await click(other, 'Account');
  await click(other, 'Import');
  await other
    .getByText(/CONFLICT/)
    .first()
    .waitFor();
  assert.equal((await read(other)).cp.activePolicy.grain.kind, 'chapter');
  assert((await read(other)).count > 0);
  assert.equal((await rpc(other, 'profile')).data.books.length, 0);
  console.log('R4 public unsent account branch protected');
  await Promise.all([other.waitForEvent('load'), click(other, 'Logout')]);
  await ready(other);
  assert(!(await read(other)).a);
  console.log('A01 A02 A17 logout isolation');
  await other.close();
  const c = await page();
  await login(c);
  await until(c, (r) => !r.count);
  await apply(c, 'sentence');
  await until(c, (r) => !r.count);
  await apply(b, 'chapter');
  await delay(3000);
  assert((await read(b)).count > 0);
  assert.match(await btn(b, 'Account').innerText(), /冲突|Conflict/);
  console.log('A16 divergent revisions');
  const exportRows = await rpc(c, 'exportPage', { table: 'stamps', after: 0 });
  assert.equal(exportRows.data.length, 1);
  assert.equal((await rpc(c, 'exportPage', { table: 'sessions', after: 0 })).status, 400);
  console.log('D-R04 D-R05 paginated export / denied sessions');
  await view(c, 'library');
  await Promise.all([c.waitForEvent('load'), c.locator('.books .ferry').click()]);
  await ready(c);
  await c.context().setOffline(true);
  await apply(c, 'paragraph');
  const bookConfirmed = c.waitForResponse(
    (r) => r.url().endsWith('/push') && r.request().postDataJSON().b === 'F-B' && r.ok(),
    { timeout: 10000 },
  );
  await c.context().setOffline(false);
  await view(c, 'library');
  await Promise.all([c.waitForEvent('load'), c.locator('.books .letter').click()]);
  await ready(c);
  await bookConfirmed;
  console.log('D-R03 retry inactive F-B');
  const d = await c.context().newPage();
  d.on('dialog', (x) => x.accept());
  await d.goto(url);
  await click(d, 'Account');
  await btn(d, 'Username').fill('river');
  await btn(d, 'Password').fill(password);
  await click(d, 'login');
  await d
    .getByText(/接管播放|Take over/)
    .first()
    .click();
  await ready(d);
  await d.reload();
  await ready(d);
  await c
    .getByText(/READ_ONLY/)
    .first()
    .waitFor();
  await d.close();
  await c.getByText('接管播放').click();
  await ready(c);
  console.log('D-R02 same account takeover and reload');
  assert.equal((await rpc(c, 'profile', { version: 9 })).status, 400);
  const broken = structuredClone(retry);
  broken.stamp.schema = 6;
  assert.equal((await rpc(c, 'push', broken)).status, 400);
  console.log('A19 incompatible version');
  // Synthetic totals over real HTTP with three separately authenticated installations.
  const key = randomUUID(),
    title = randomUUID();
  const stamp = { ...copy.data.stamp, b: title, edition: randomUUID(), media: randomUUID() };
  const first = { key, b: title, v: 0, stamp, delta: [10000, 0, 0] };
  const third = await page();
  await login(third);
  const devices = await Promise.all(
    [b, c, third].map((p) => p.evaluate(() => localStorage.getItem('gf-device'))),
  );
  assert.equal(new Set(devices).size, 3);
  await b.route(
    '**/api/push',
    async (route) => {
      const r = await route.fetch();
      assert.equal(r.status(), 200);
      await route.abort();
    },
    { times: 1 },
  );
  await assert.rejects(rpc(b, 'push', first), /fetch/i);
  assert.equal((await rpc(c, 'push', { ...first, key: randomUUID(), v: 1 })).status, 200);
  const claim = { key, b: title, v: 0, delta: first.delta };
  for (const p of [third, b, third]) assert.equal((await rpc(p, 'settle', claim)).status, 200);
  assert.equal((await rpc(third, 'settle', { ...claim, delta: [10001, 0, 0] })).status, 409);
  assert.deepEqual((await rpc(third, 'pull', { b: title })).data.counters, [20000, 0, 0]);
  await third.evaluate(() => localStorage.removeItem('gf-device'));
  await click(third, 'Account');
  await Promise.all([third.waitForEvent('load'), click(third, 'Logout')]);
  await ready(third);
  await login(third);
  assert.equal(await third.evaluate(() => localStorage.getItem('gf-device')), devices[2]);
  await third.context().close();
  console.log('R1 HTTP response lost, handoff, third identity, retry and LS repair: 20000ms');
  const profile = (await rpc(c, 'profile')).data;
  const h = (await rpc(b, 'profile')).data.handle;
  await rpc(c, 'revoke', { handle: h });
  assert.equal((await rpc(b, 'profile')).status, 401);
  const startTime = performance.now();
  for (let i = 0; i < 200; i++)
    assert.equal(
      (await rpc(c, 'setting', { scope: 'language', value: i % 2 ? 'en' : 'zh', v: i })).status,
      200,
    );
  console.log(
    'SQLite baseline',
    baseline,
    'after journeys + 200 HTTP preference commits',
    size(),
    'bytes',
    performance.now() - startTime,
    'ms',
  );
  db.prepare('update sessions set expires=0 where handle=?').run(profile.handle);
  assert.equal((await rpc(c, 'profile')).status, 401);
  console.log('A03 revoke/expiry');
  await c.reload();
  await c.waitForFunction(() => !sessionStorage.getItem('gf-account'));
  await ready(c);
  await login(c);
  assert((await rpc(c, 'export')).data.stamps.length > 0);
  await click(c, 'Account');
  await Promise.all([c.waitForEvent('load'), click(c, 'Delete')]);
  await ready(c);
  assert.equal(db.prepare('select count(*) n from stamps where a=?').get(id).n, 0);
  assert(
    !(await c.evaluate(
      async (id) => (await indexedDB.databases()).some((x) => x.name === 'GlottoFlux.sessions.' + id),
      id,
    )),
  );
  console.log('A20 export delete OK');
  let status;
  for (let i = 0; i < 13; i++) status = (await rpc(c, 'login', {})).status;
  assert.equal(status, 429);
  console.log('A01 throttling OK');
}
try {
  await start();
  db = new DatabaseSync(path);
  const size = () => statSync(path).size;
  const baseline = size();
  assert.equal(db.prepare('pragma user_version').get().user_version, 3);
  browser = await chromium.launch({ executablePath: '/usr/bin/chromium' });
  console.log(browser.version(), process.version, process.arch);
  if (process.env.GF_CRITICAL) {
    await (
      await import('./critical.mjs')
    ).critical({ page, login, ready, click, btn, read, until, apply, rpc });
  } else await regression(baseline, size);
} finally {
  await browser?.close();
  db?.close();
  await stop();
  rmSync(dir, { recursive: true, force: true });
}
