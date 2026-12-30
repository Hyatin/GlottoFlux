import { view } from './route.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
const dir = await mkdtemp('/tmp/gf-choice-');
const origin = 'http://127.0.0.1:4396',
  password = randomUUID();
const server = spawn(process.execPath, ['--experimental-transform-types', 'apps/api/server.ts'], {
  env: { ...process.env, GF_DB: dir + '/testing.sqlite', GF_PORT: '4396' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let browser;
const button = (p, k) => p.locator('[aria-label="' + k + '"]');
async function session(action) {
  const p = await browser.newPage();
  p.setDefaultTimeout(12000);
  await p.goto(origin);
  await button(p, 'Account').click();
  await button(p, 'Username').fill('reader');
  await button(p, 'Password').fill(password);
  await Promise.all([p.waitForEvent('load'), button(p, action).click()]);
  await button(p, 'Play').waitFor();
  return p;
}
async function synced(p) {
  const res = await p.waitForResponse((r) => r.url().endsWith('/push') && r.ok());
  await res.finished();
}
async function state(p) {
  return p.evaluate(async () => {
    const name = 'GlottoFlux.sessions.' + sessionStorage.getItem('gf-account');
    const all = (await indexedDB.databases())
      .filter((x) => x.name === name || x.name.startsWith(name + '.'))
      .sort((a, b) => a.name.length - b.name.length);
    return Promise.all(
      all.map(async (entry) => {
        const db = await new Promise((ok) => {
          const r = indexedDB.open(entry.name);
          r.onsuccess = () => ok(r.result);
        });
        const get = (store) =>
          new Promise((ok) => {
            const r = db.transaction(store).objectStore(store).getAll();
            r.onsuccess = () => ok(r.result);
          });
        const cp = (await get('sessions'))[0]?.cp;
        const pending = (await get('outbox')).length;
        const archive = (await get('meta')).find((x) => x?.state?.cp);
        db.close();
        return { pending, cp, archive };
      }),
    );
  });
}
try {
  await Promise.race([
    once(server.stdout, 'data'),
    once(server, 'exit').then(() => {
      throw Error('server');
    }),
  ]);
  browser = await chromium.launch({ executablePath: '/usr/bin/chromium' });
  const a = await session('register');
  const input = '.autoplay input:not([aria-label])';
  await view(a, 'settings');
  await Promise.all([synced(a), a.locator(input).click()]);
  await button(a, 'Play').click();
  await delay(1550);
  let credited = 0;
  await a.route('**/api/push', async (route) => {
    if (!credited) {
      const response = await route.fetch();
      assert(response.ok());
      credited = (await response.json()).data.counters[0];
      assert(credited > 0);
    }
    await route.abort();
  });
  await button(a, 'Pause').click();
  await a.waitForFunction(() =>
    document.querySelector('[aria-label="Account"]').innerText.includes('待重试'),
  );
  assert(credited > 0);
  const b = await session('login');
  await b.waitForFunction(() =>
    document.querySelector('[aria-label="Account"]').innerText.includes('已同步'),
  );
  await view(b, 'settings');
  await Promise.all([synced(b), b.locator(input).click()]);
  await button(a, 'Play').click();
  await delay(1350);
  await button(a, 'Pause').click();
  await button(a, 'Play').waitFor();
  await a.unroute('**/api/push');
  await view(a, 'editor');
  await a.locator('[data-grain=chapter]').click();
  await button(a, 'When').selectOption('now');
  await a.locator('aside .apply').click();
  const archive = button(a, 'Archive branch');
  await archive.waitFor();
  const before = await state(a);
  assert(before[0].pending > 0 && before[0].cp.activePolicy.grain.kind === 'chapter');
  a.once('dialog', (d) => d.dismiss());
  await archive.click();
  assert.deepEqual(await state(a), before);
  a.once('dialog', (d) => d.accept());
  await Promise.all([a.waitForEvent('load'), archive.click()]);
  await button(a, 'Play').waitFor();
  await a.waitForFunction(() =>
    document.querySelector('[aria-label="Account"]').innerText.includes('已同步'),
  );
  const [active] = await state(a);
  const old = {
    cp: active.archive.state.cp,
    pending: Number(active.archive.h.dirty),
  };
  assert(old.pending >= before[0].pending && old.cp.activePolicy.grain.kind === 'chapter');
  assert.equal(active.cp.activePolicy.grain.kind, 'sentence');
  assert.equal(active.cp.status, 'paused');
  assert.equal(active.cp.journeyId, old.cp.journeyId);
  assert.notEqual(active.cp.runId, old.cp.runId);
  console.log('D-R03 cancel retained branch; confirm sealed prior queue and restored server paused');
  await button(a, 'Account').click();
  const [file] = await Promise.all([a.waitForEvent('download'), button(a, 'Export').click()]);
  const payload = JSON.parse(await readFile(await file.path(), 'utf8'));
  assert(payload.stamps.length === 1 && !payload.operations && !payload.journeys);
  assert.equal(JSON.parse(payload.stamps[0].data).active.grain.kind, 'sentence');
  assert(!JSON.stringify(payload).includes(password));
  const tail = active.archive.h.counters[0];
  assert(tail > 0);
  assert.equal(active.archive.h.sending.delta[0], credited);
  const final = JSON.parse(payload.stamps[0].counters)[0];
  assert.equal(final, credited + tail);
  console.log('R1-13 lost ACK, competing stamp and new listening', { credited, tail, final });
  console.log('D-R04 browser export excludes sealed chapter branch and password');
  a.once('dialog', (d) => d.accept());
  await Promise.all([a.waitForEvent('load'), button(a, 'Delete').click()]);
  assert(
    !(await a.evaluate(async () =>
      (await indexedDB.databases()).some((x) => x.name.startsWith('GlottoFlux.sessions.')),
    )),
  );
  console.log('D-R05 account deletion removed both active and archived stores on requesting browser');
} finally {
  await browser?.close();
  if (server.exitCode === null) {
    server.kill();
    await once(server, 'exit');
  }
  await rm(dir, { recursive: true, force: true });
}
