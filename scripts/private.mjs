import { view } from './route.mjs';
import { chromium } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, cpSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
const cwd = mkdtempSync('/tmp/gf-private-'),
  dir = mkdtempSync('/tmp/gf-author-'),
  url = 'http://127.0.0.1:4394',
  password = randomUUID();
const dist = cwd + '/apps/web/dist';
mkdirSync(dist, { recursive: true });
for (const k of ['index.html', 'assets', 'render.js'])
  cpSync('apps/web/dist/' + k, dist + '/' + k, { recursive: true });
assert(!existsSync(dist + '/F-A'));
execFileSync(process.execPath, ['--experimental-transform-types', 'scripts/portable.mjs', dir]);
let browser,
  db,
  server,
  logs = '',
  requests = 0,
  leaks = 0,
  demoReads = 0;
const prohibited = [
  'GF_PRIVATE_CANARY_7824',
  'Private F-A',
  'Private F-B',
  'renamed.gflux',
  'F-A.gflux',
  'F-B.gflux',
  'GlottoFlux.gflux',
  'target_full-full0',
  'sourceLocator',
  'manifestDigest',
  'translation',
  'sha256:',
  '/tmp/',
  'fLaC',
];
for (const demo of ['F-A', 'F-B']) {
  const { texts } = JSON.parse(readFileSync('apps/web/public/' + demo + '/book.json', 'utf8'));
  for (const text of Object.values(texts)) if (text.length > 8) prohibited.push(text.slice(0, 20));
}
const clean = (s) => {
  if (prohibited.some((mark) => s.includes(mark))) leaks++;
};
const field = (p, k) => p.locator('[aria-label="' + k + '"]'),
  click = (p, k) => field(p, k).click();
async function page(ctx) {
  const p = await (ctx ?? (await browser.newContext())).newPage();
  p.setDefaultTimeout(10500);
  p.on('request', (r) => {
    requests++;
    if (new URL(r.url()).pathname.includes('/F-B/book.json')) demoReads++;
    clean(decodeURIComponent(r.url()) + JSON.stringify(r.headers()) + (r.postData() ?? ''));
  });
  p.on('dialog', (d) => d.accept());
  p.on('pageerror', (e) => {
    clean(e.message);
    console.log('page error', e.name);
  });
  await p.goto(url);
  return p;
}
async function auth(p, action, name = 'listener') {
  await click(p, 'Account');
  await field(p, 'Username').fill(name);
  await field(p, 'Password').fill(password);
  await Promise.all([p.waitForEvent('load'), click(p, action)]);
}
async function library(p) {
  await click(p, 'Account');
  if (!(await p.locator('.private-shelf').evaluate((e) => e.open)))
    await p.locator('.private-shelf summary').click();
}
async function upload(p, k) {
  await field(p, 'Import package').setInputFiles(dir + '/' + k + '.gflux');
}
async function open(p) {
  await Promise.all([p.waitForEvent('load'), field(p, 'Open private').first().click()]);
  const take = p.getByText('接管播放', { exact: true });
  await field(p, 'Play').or(take).first().waitFor();
  if (await take.isVisible()) await take.click();
  await field(p, 'Play').waitFor();
}
async function state(p) {
  return p.evaluate(async () => {
    const db = await new Promise((ok) => {
      const r = indexedDB.open(
        'GlottoFlux.sessions' +
          (sessionStorage.getItem('gf-account') ? '.' + sessionStorage.getItem('gf-account') : ''),
      );
      r.onsuccess = () => ok(r.result);
    });
    const cp = await new Promise((ok) => {
      const r = db.transaction('sessions').objectStore('sessions').getAll();
      r.onsuccess = () => ok(r.result[0]?.cp);
    });
    db.close();
    return cp;
  });
}
async function wait(p, fn) {
  for (let i = 0; i < 100; i++) {
    const c = await state(p);
    if (fn(c)) return c;
    await delay(120);
  }
  throw Error('state ' + fn);
}
async function localCases() {
  const p = await page();
  await library(p);
  await upload(p, 'F-A');
  await field(p, 'Open private').waitFor();
  await click(p, 'Close');
  await auth(p, 'register', 'localcases');
  await library(p);
  await click(p, 'Guest library');
  await field(p, 'Select guest').check();
  await p.route('**/api/**', (r) => r.abort());
  await Promise.all([p.waitForEvent('load'), click(p, 'Copy selected')]);
  await library(p);
  await field(p, 'Open private').waitFor();
  await p.unroute('**/api/**');
  // An existing guest copy with a different voice must never be replaced.
  await upload(p, 'voice');
  await p.waitForFunction(async () => {
    async function get(owner) {
      const db = await new Promise((ok) => {
        const r = indexedDB.open('GlottoFlux.private.' + owner);
        r.onsuccess = () => ok(r.result);
      });
      const media = await new Promise((ok) => {
        const r = db.transaction('list').objectStore('list').getAll();
        r.onsuccess = () => ok(r.result[0]?.media);
      });
      db.close();
      return media;
    }
    return (await get('guest')) !== (await get(sessionStorage.getItem('gf-account')));
  });
  await click(p, 'Delete');
  await click(p, 'Transfer to guest');
  await p.getByText(/LOCAL_CONFLICT/).waitFor();
  await field(p, 'Open private').waitFor();
  assert.equal(await field(p, 'After export').isDisabled(), true);
  const [backup] = await Promise.all([p.waitForEvent('download'), click(p, 'Download backup')]);
  assert(readFileSync(await backup.path()).equals(readFileSync(dir + '/voice.gflux')));
  await p.route('**/api/delete', (r) => r.fulfill({ status: 503 }), { times: 1 });
  await click(p, 'After export');
  await p
    .getByText(/TEMPORARY_API/)
    .first()
    .waitFor();
  assert.equal(db.prepare("select count(*) n from accounts where name='localcases'").get().n, 1);
  await p.reload();
  await library(p);
  assert.equal(await field(p, 'Open private').count(), 0);
  await Promise.all([p.waitForEvent('load'), click(p, 'Delete')]);
  await library(p);
  await field(p, 'Open private').waitFor();
  assert.equal(db.prepare("select count(*) n from accounts where name='localcases'").get().n, 0);
  const [guest] = await Promise.all([p.waitForEvent('download'), click(p, 'Export package')]);
  assert(readFileSync(await guest.path()).equals(readFileSync(dir + '/F-A.gflux')));
  await click(p, 'Close');
  await auth(p, 'register', 'localwipe');
  await library(p);
  await upload(p, 'text');
  await field(p, 'Open private').waitFor();
  await click(p, 'Delete');
  await Promise.all([p.waitForEvent('load'), click(p, 'Erase local')]);
  assert.equal(db.prepare("select count(*) n from accounts where name='localwipe'").get().n, 0);
  await p.context().close();
  console.log(
    'R4/R5 offline local copy, conflicting guest, export, delete failure and retry, explicit erase',
  );
}

async function ownershipTest() {
  let p = await page();
  const ctx = p.context();
  await library(p);
  await upload(p, 'F-A');
  await open(p);
  await view(p, 'editor');
  await p.locator('[data-grain="sentence"]').click();
  await field(p, 'When').selectOption('now');
  await field(p, 'Repeat 1').fill('2');
  await field(p, 'Step 2').selectOption('native_full');
  await field(p, 'Step 3').selectOption('target_full');
  await p.locator('aside .apply').click();
  await wait(p, (c) => c.activePolicy.steps[0].count === 2);
  await click(p, 'Play');
  await wait(p, (c) => c.storyCursor > 0);
  await click(p, 'Pause');
  const last = await wait(p, (c) => c.status === 'paused');
  await p.close();
  p = await page(ctx);
  await library(p);
  await open(p);
  const takeover = p.getByText('接管播放', { exact: true });
  if (await takeover.isVisible()) await takeover.click();
  assert.equal((await state(p)).storyCursor, last.storyCursor);
  await library(p);
  await upload(p, 'F-B');
  await field(p, 'Open private').nth(1).waitFor();
  await click(p, 'Close');
  await auth(p, 'register', 'guestcopy');
  await library(p);
  assert.equal(await field(p, 'Open private').count(), 0);
  await click(p, 'Guest library');
  const boxes = field(p, 'Select guest');
  await boxes.nth(1).waitFor();
  for (let i = 0; i < 2; i++) await boxes.nth(i).check();
  await field(p, 'Copy selected').scrollIntoViewIfNeeded();
  await p.screenshot({ path: 'test-results/migration.png' });
  p.removeAllListeners('dialog');
  p.once('dialog', (d) => d.dismiss());
  await click(p, 'Copy selected');
  assert.equal(await field(p, 'Open private').count(), 0);
  p.on('dialog', (d) => d.accept());
  const owner = await p.evaluate(() => sessionStorage.getItem('gf-account'));
  const row = () => db.prepare('select data,counters from stamps where a=?').get(owner);
  assert(!row());
  // Inject faults only in this test page's real IDB write path.
  await p.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    const faults = ['books', 'sessions'];
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === faults[0]) {
        faults.shift();
        if (this.name === 'books') throw new DOMException('test quota', 'QuotaExceededError');
        this.transaction.abort();
        throw Error('TEST_ABORT');
      }
      return put.apply(this, args);
    };
  });
  for (const name of ['QuotaExceededError', 'TEST_ABORT']) {
    await click(p, 'Copy selected');
    await p.getByText(new RegExp(name)).first().waitFor();
    assert(!row());
  }
  await Promise.all([p.waitForEvent('load'), click(p, 'Copy selected')]);
  const first = row();
  assert(JSON.parse(first.counters)[0] > 0);
  const stamp = JSON.parse(first.data);
  assert.equal(stamp.j, last.journeyId);
  assert.equal(stamp.cursor, last.storyCursor);
  assert.equal(stamp.active.steps[0].count, 2);
  assert.deepEqual(
    stamp.active.steps.map((x) => x.selector.role),
    ['target_full', 'native_full', 'target_full'],
  );
  await library(p);
  await field(p, 'Open private').nth(1).waitFor();
  await click(p, 'Guest library');
  await boxes.nth(0).check();
  await boxes.nth(1).check();
  await Promise.all([p.waitForEvent('load'), click(p, 'Copy selected')]);
  assert.deepEqual(row(), first);
  const q = await page();
  await auth(q, 'login', 'guestcopy');
  await library(q);
  await q.getByText(/本地缺书/).waitFor();
  await upload(q, 'F-A');
  await open(q);
  const restored = await state(q);
  assert.equal(restored.storyCursor, last.storyCursor);
  assert.deepEqual(restored.activePolicy, last.activePolicy);
  await click(q, 'Play');
  await delay(1200);
  await click(q, 'Pause');
  await field(q, 'Play').waitFor();
  await click(q, 'Account');
  await Promise.all([q.waitForEvent('load'), click(q, 'Logout')]);
  await library(q);
  await upload(q, 'edition');
  await field(q, 'Open private').waitFor();
  await click(q, 'Close');
  await auth(q, 'login', 'guestcopy');
  await library(q);
  await click(q, 'Guest library');
  await field(q, 'Select guest').waitFor();
  assert(await field(q, 'Select guest').isDisabled());
  await q.context().close();
  await library(p);
  await Promise.all([p.waitForEvent('load'), click(p, 'Logout')]);
  await library(p);
  await field(p, 'Open private').nth(1).waitFor();
  await click(p, 'Close');
  assert.equal((await state(p)).storyCursor, last.storyCursor);
  await p.context().close();
  console.log(
    'R4 guest pause/reopen, cancel, quota, abort, retry, two books, idempotency, remote resume, guest source intact',
    last.storyCursor,
  );
}

async function accepted(p) {
  const c = await state(p);
  for (let i = 0; i < 90; i++) {
    const r = db.prepare('select data from stamps').get();
    if (
      r &&
      JSON.parse(r.data).cursor === c.storyCursor &&
      JSON.parse(r.data).group?.offset === c.focus?.confirmedMediaMs
    )
      return;
    await delay(150);
  }
  throw Error('sync');
}
try {
  server = spawn(process.execPath, ['--experimental-transform-types', resolve('apps/api/server.ts')], {
    cwd,
    env: { ...process.env, GF_PORT: '4394', GF_DB: cwd + '/state.sqlite' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (x) => (logs += x));
  server.stdout.on('data', (x) => (logs += x));
  await once(server.stdout, 'data');
  db = new DatabaseSync(cwd + '/state.sqlite');
  db.exec('PRAGMA busy_timeout=2000');
  browser = await chromium.launch({ executablePath: '/usr/bin/chromium' });
  const a = await page();
  await auth(a, 'register');
  await library(a);
  for (const name of ['bad', 'damaged']) {
    await upload(a, name);
    await a.locator('.private-shelf [role=alert]').waitFor();
    assert.equal(await field(a, 'Open private').count(), 0);
  }
  await upload(a, 'F-A');
  await field(a, 'Open private').waitFor();
  const [download] = await Promise.all([a.waitForEvent('download'), click(a, 'Export package')]);
  await download.saveAs(dir + '/renamed.gflux');
  assert(readFileSync(dir + '/renamed.gflux').equals(readFileSync(dir + '/F-A.gflux')));
  await upload(a, 'edition');
  await a.getByText(/EDITION_MISMATCH/).waitFor();
  await open(a);
  await view(a, 'player');
  const track = a.locator('.axis input');
  const box = await track.boundingBox();
  const cursor = (await state(a)).storyCursor;
  await a.mouse.move(box.x + 4, box.y + box.height / 2);
  await a.mouse.down();
  await a.mouse.move(box.x + box.width * 0.42, box.y + box.height / 2, { steps: 16 });
  await a.keyboard.press('Escape');
  await a.mouse.up();
  assert.equal((await state(a)).storyCursor, cursor);
  await track.press('End');
  await track.press('Enter');
  await wait(a, (c) => c.storyCursor > 0);
  await track.press('Home');
  await track.press('Enter');
  await wait(a, (c) => c.storyCursor === 0);
  console.log('Private seek cancellation, explicit jump and rewind passed');

  for (const grain of ['chapter', 'paragraph', 'semantic', 'duration', 'count', 'sentence', 'phrase']) {
    await view(a, 'editor');
    await a.locator('[data-grain="' + grain + '"]').click();
    await field(a, 'When').selectOption('now');
    await a.locator('aside .apply').click();
    await wait(a, (c) => c.activePolicy.grain.kind === grain);
  }
  await field(a, 'Step 2').selectOption('target_full');
  await field(a, 'Step 3').selectOption('native_full');
  await field(a, 'Repeat 1').fill('2');
  await field(a, 'Cycles').fill('2');
  await a.locator('aside details summary').first().click();
  await field(a, 'target').fill('1.25');
  await field(a, 'repeatGapMs').fill('0.18');
  await a.locator('aside .apply').click();
  await wait(a, (c) => c.activePolicy.cycleCount === 2);
  if (process.env.GF_IE) {
    await view(a, 'player');
    await a.locator('[data-panel=modes]').click();
    await a.locator('[data-mode="6"]').click();
    await wait(a, (c) => c.activePolicy.hierarchy);
  }
  await click(a, 'Play');
  await wait(a, (c) => c.storyCursor > 0);
  await delay(650);
  await click(a, 'Pause');
  const last = await wait(a, (c) => c.status === 'paused');
  await accepted(a);
  console.log('R-S01/02 private FLAC, no server books, seven granularities, paused', last.storyCursor);
  await library(a);
  const [data] = await Promise.all([a.waitForEvent('download'), click(a, 'Export')]);
  clean(readFileSync(await data.path(), 'utf8'));
  await click(a, 'Close');
  const b = await page();
  await auth(b, 'login');
  await library(b);
  await b.getByText(/本地缺书/).waitFor();
  assert.equal(JSON.parse(db.prepare('select data from stamps').get().data).cursor, last.storyCursor);
  await upload(b, 'renamed');
  await field(b, 'Open private').waitFor();
  await b.setViewportSize({ width: 390, height: 844 });
  await b.screenshot({ path: 'test-results/private-mobile.png' });
  await open(b);
  await b.waitForFunction(() =>
    document.querySelector('[aria-label="Account"]').innerText.includes('已同步'),
  );
  assert(
    await b.evaluate(
      () =>
        document.documentElement.scrollWidth <= innerWidth &&
        !document.body.innerText.includes(
          sessionStorage.getItem('gf-private-' + sessionStorage.getItem('gf-account')),
        ),
    ),
  );
  await b.screenshot({ path: 'test-results/private-phone-player.png' });
  await b.setViewportSize({ width: 1366, height: 900 });
  const old = await state(b);
  assert.equal(old.storyCursor, last.storyCursor);
  assert.equal(old.journeyId, last.journeyId);
  assert.notEqual(old.runId, last.runId);
  assert.deepEqual(old.activePolicy, last.activePolicy);
  if (process.env.GF_IE) {
    assert.equal(old.cycle.frames.length, 1);
    assert.deepEqual(old.cycle, last.cycle);
    console.log('E23 E31 nested private handoff');
  }
  assert.equal(old.focus.confirmedMediaMs, last.focus.confirmedMediaMs);
  await b.screenshot({ path: 'test-results/private-desktop.png' });
  await click(b, 'Play');
  await delay(2500);
  await click(b, 'Pause');
  await wait(b, (c) => c.status === 'paused');
  await accepted(b);
  console.log('R-S04/05/21 missing, renamed, reconnected, new run and resume');
  await a.reload();
  await field(a, 'Play').waitFor();
  const returned = await state(a);
  assert.equal(returned.storyCursor, (await state(b)).storyCursor);
  assert.equal(returned.focus?.confirmedMediaMs, (await state(b)).focus?.confirmedMediaMs);
  await a.context().close();
  console.log('R-S05 handoff back to first browser');
  const c = await page();
  await auth(c, 'login');
  await library(c);
  await upload(c, 'voice');
  await field(c, 'Open private').waitFor();
  await open(c);
  const changed = await state(c);
  assert.equal(changed.focus.confirmedMediaMs, changed.focus.job.slice.startMs);
  assert.equal(changed.storyCursor, (await state(b)).storyCursor);
  console.log('R-S06/07 B rewinds offset and C blocked');
  // Release the third renderer while the two-tab ownership tests run.
  const resumeUrl = c.url();
  await c.goto('about:blank');
  const other = await page(b.context());
  await library(other);
  assert.equal(await field(other, 'Open private').count(), 0);
  await click(other, 'Close');
  await auth(other, 'register', 'otherreader');
  await library(other);
  assert.equal(await field(other, 'Open private').count(), 0);
  await upload(other, 'text');
  await other.getByText(/0\/18/).waitFor();
  await upload(other, 'partial');
  await other.getByText(/1\/18/).waitFor();
  await click(other, 'Delete audio');
  await other.getByText(/0\/18/).waitFor();
  await click(other, 'Delete book');
  await field(other, 'Open private').waitFor({ state: 'detached' });
  console.log('R-S18/19 isolated guest and other user, text, partial and local removal');
  await upload(other, 'renamed');
  await field(other, 'Open private').waitFor();
  const oldAccount = await other.evaluate(() => sessionStorage.getItem('gf-account'));
  await click(other, 'Delete');
  await click(other, 'Cancel deletion');
  assert.equal(await field(other, 'Open private').count(), 1);
  await click(other, 'Delete');
  await field(other, 'Transfer to guest').scrollIntoViewIfNeeded();
  await other.screenshot({ path: 'test-results/deletion.png' });
  await Promise.all([other.waitForEvent('load'), click(other, 'Transfer to guest')]);
  const entries = await other.evaluate(async (a) => {
    const db = await new Promise((ok) => {
      const r = indexedDB.open('GlottoFlux.private.' + a);
      r.onsuccess = () => ok(r.result);
    });
    const files = await new Promise((ok) => {
      const r = db.transaction('books').objectStore('books').getAll();
      r.onsuccess = () => ok(r.result);
    });
    db.close();
    return files.map((x) => x.file.size);
  }, oldAccount);
  assert.deepEqual(entries, []);
  assert.equal(db.prepare('select count(*) n from stamps where a=?').get(oldAccount).n, 0);
  await library(other);
  await field(other, 'Open private').waitFor();
  const [backup] = await Promise.all([other.waitForEvent('download'), click(other, 'Export package')]);
  assert(readFileSync(await backup.path()).equals(readFileSync(dir + '/renamed.gflux')));
  console.log('R-S19 explicit transfer preserved bytes after cancellation and account deletion');
  clean(logs);
  clean(readFileSync(cwd + '/state.sqlite').toString('latin1'));
  assert.equal(leaks, 0);
  console.log(
    'R-S03 canary matches',
    leaks,
    'requests',
    requests,
    'including export, inspected SQLite and service output',
  );
  await other.close();
  await b.route('**/api/**', (r) => r.abort());
  await b.reload();
  await field(b, 'Play').waitFor();
  await click(b, 'Play');
  await delay(2000);
  await click(b, 'Pause');
  await field(b, 'Play').waitFor();
  assert.equal((await state(b)).status, 'paused');
  console.log('R-S20 offline authorized reload with static shell');
  await b.evaluate(() => {
    const x = JSON.parse(sessionStorage.getItem('gf-offline'));
    x.tab = crypto.randomUUID();
    sessionStorage.setItem('gf-offline', JSON.stringify(x));
  });
  await b.reload();
  await b.getByText(/恢复中断/).waitFor();
  assert.equal(await field(b, 'Account').count(), 0);
  await b.evaluate(() => sessionStorage.removeItem('gf-offline'));
  await b.reload();
  await b.getByText(/恢复中断/).waitFor();
  assert.equal(await field(b, 'Play').count(), 0);
  assert.equal(await field(b, 'Account').count(), 0);
  assert(!(await b.locator('body').innerText()).includes('Private F-A'));
  console.log('R-S18/20 invalid offline access has no shelf or player');
  await b.context().close();
  await ownershipTest();
  await localCases();
  await c.goto(resumeUrl);
  const takeover = c.getByText('接管播放', { exact: true });
  await field(c, 'Play').or(takeover).first().waitFor();
  if (await takeover.isVisible()) await takeover.click();
  await field(c, 'Play').waitFor();
  assert.equal((await state(c)).storyCursor, changed.storyCursor);
  const guest = await page();
  await library(guest);
  await upload(guest, 'F-B');
  await field(guest, 'Open private').waitFor();
  await open(guest);
  // The host also serves render.js. Unlock both contexts while its shell is still available.
  for (const p of [guest, c]) {
    await click(p, 'Play');
    await delay(800);
    await click(p, 'Pause');
    await field(p, 'Play').waitFor();
  }
  await delay(3500);
  const meter = (p) =>
    p.evaluate(async () => {
      const a = sessionStorage.getItem('gf-account');
      const db = await new Promise((ok) => {
        const r = indexedDB.open('GlottoFlux.sessions' + (a ? '.' + a : ''));
        r.onsuccess = () => ok(r.result);
      });
      const amount = await new Promise((ok) => {
        const r = db.transaction('heads').objectStore('heads').getAll();
        r.onsuccess = () =>
          ok({
            tail: r.result[0].counters.reduce((t, n) => t + n, 0),
            frozen: r.result[0].sending?.delta.reduce((t, n) => t + n, 0) ?? 0,
          });
      });
      db.close();
      return amount;
    });
  const before = new Map();
  for (const p of [guest, c]) before.set(p, await meter(p));
  const ended = once(server, 'exit');
  server.kill();
  await ended;
  server = undefined;
  for (const p of [guest, c]) {
    await click(p, 'Play');
    await delay(3500);
    await click(p, 'Pause');
    await p.getByTestId('status').filter({ hasText: '已暂停' }).waitFor();
    const after = await meter(p);
    const old = before.get(p);
    console.log('R-S20', p === guest ? 'guest' : 'account', old, after);
    assert(after.tail + after.frozen > old.tail + old.frozen);
  }
  clean(logs);
  const bytes = readFileSync(cwd + '/state.sqlite');
  clean(bytes.toString('latin1'));
  clean(bytes.toString('utf8'));
  assert.equal(leaks, 0);
  console.log('R-S20 stopped API, guest F-B and authorized F-A rendered locally');
  assert.equal(demoReads, 0);
  console.log('R-S03 final request count', requests, 'matches', leaks);
} finally {
  await browser?.close();
  db?.close();
  if (server?.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
  rmSync(cwd, { recursive: true });
  rmSync(dir, { recursive: true });
}
