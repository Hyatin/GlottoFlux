import { view } from './route.mjs';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { idbProbe } from './io-probe.mjs';

// Fresh browser profile and account. Server confirmation means an accepted reply committed in IDB.
export async function critical({ page, login, ready, click, btn, read, until, apply, rpc }) {
  let p = await page();
  const ctx = p.context();
  await ctx.addInitScript(idbProbe);
  const sign = async (action = 'login') => login(p, action, 'timingtest');
  await sign('register');
  const time = async (label) => {
    await p.waitForFunction(() => {
      const m = window.idbMeter;
      return m.confirmed >= m.trigger && m.trigger >= m.local && m.local > 0;
    });
    const { local, trigger, confirmed } = await p.evaluate(() => window.idbMeter);
    assert(!(await read(p)).count);
    console.log(label, JSON.stringify({ local, trigger, confirmed }));
  };
  await apply(p, 'chapter');
  await time('policy');
  await click(p, 'Play');
  await until(p, (r) => r.cp.storyCursor > 0);
  await click(p, 'Pause');
  await until(p, (r) => r.cp.status === 'paused');
  await time('pause');
  const cursor = (await read(p)).cp.storyCursor;
  const q = await page();
  await login(q, 'login', 'timingtest');
  assert.equal((await read(q)).cp.storyCursor, cursor);
  await q.close();
  await view(p, 'player');
  await btn(p, 'Chapter').selectOption('1');
  await until(p, (r) => r.cp.storyCursor === 7);
  await time('chapter');
  await apply(p, 'phrase');
  await p.reload();
  await ready(p);
  await until(p, (r) => !r.count && r.cp.activePolicy.grain.kind === 'phrase');
  // Force the critical uploads to fail before navigation to measure local fallback.
  const deny = (route) => route.abort();
  const pattern = '**/api/push';
  const resume = async (last) => {
    await p.close();
    p = await page(ctx);
    await sign();
    const r = await until(p, (x) => !x.count);
    assert.equal(last.storyCursor, r.cp.storyCursor);
    assert.equal(last.focus?.confirmedMediaMs, r.cp.focus?.confirmedMediaMs);
    assert.equal(r.cp.status, 'paused');
    console.log('reopened after unconfirmed close', r.cp.storyCursor, 'confirmed offset error 0ms');
  };
  await p.route(pattern, deny);
  await click(p, 'Play');
  await delay(1450);
  await click(p, 'Pause');
  await resume((await until(p, (r) => r.count && r.cp.status === 'paused')).cp);
  await p.route(pattern, deny);
  await view(p, 'player');
  await btn(p, 'Chapter').selectOption('0');
  await resume((await until(p, (r) => r.count && r.cp.storyCursor === 0)).cp);
  await p.route(pattern, async (route) => {
    await delay(4000);
    await route.abort().catch(() => {});
  });
  await apply(p, 'paragraph');
  await click(p, 'Play');
  await delay(2900);
  await click(p, 'Pause');
  const offline = await until(p, (r) => r.count && r.cp.status === 'paused');
  assert(offline.cp.storyCursor > 0 || offline.cp.focus?.confirmedMediaMs > 0);
  await click(p, 'Account');
  await Promise.all([p.waitForEvent('load'), click(p, 'Logout')]);
  await ready(p);
  await p.unroute(pattern);
  await sign();
  await until(p, (r) => !r.count && r.cp.storyCursor === offline.cp.storyCursor);
  assert.equal((await rpc(p, 'pull', { b: 'F-A' })).data.stamp.cursor, offline.cp.storyCursor);
  console.log('delayed push, playback, pending logout and sign-in retry');
  await view(p, 'editor');
  await click(p, 'Remove 3');
  await click(p, 'Remove 2');
  await p.locator('aside details summary').first().click();
  await btn(p, 'target').fill('2.5');
  await btn(p, 'When').selectOption('now');
  await p.locator('aside .apply').click();
  await until(p, (r) => r.cp.activePolicy.steps.length === 1);
  await view(p, 'player');
  await btn(p, 'Chapter').selectOption('1');
  await until(p, (r) => r.cp.storyCursor === 7);
  await p.locator('.moreNav summary').click();
  await click(p, 'Next unit');
  await until(p, (r) => r.cp.storyCursor === 10 && !r.count);
  await click(p, 'Play');
  await until(p, (r) => r.cp.status === 'finished' && r.cp.storyCursor === 13);
  await time('finished');
  assert.equal((await rpc(p, 'pull', { b: 'F-A' })).data.stamp.cursor, 13);

  await click(p, 'Account');
  await Promise.all([p.waitForEvent('load'), click(p, 'Delete')]);
  await p.close();
}
