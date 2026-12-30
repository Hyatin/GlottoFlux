import { view as route } from './route.mjs';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

export async function practical({ page, field, click, ready, snapshot, waitFor, pure, apply, grain, set }) {
  const drawer = page.locator('.drawer');
  const tab = async (key) => {
    const el = page.locator('[data-panel="' + key + '"]');
    if ((await el.getAttribute('aria-pressed')) !== 'true') await el.click();
  };
  const shot = async (name) => page.screenshot({ path: 'test-results/if-' + name + '.jpg', quality: 80 });
  await tab('modes');
  await page.locator('[data-edit="6"]').click();
  const editor = page.locator('aside');
  const layer = editor.locator('.layers');
  await route(page, 'editor');
  const row = layer.locator('.twig:has(>details[open]:not(.branchTools))').first();
  await layer.getByText('将以上步骤分组').click();
  assert.equal(await layer.locator('.twig:has(>details[open]:not(.branchTools))').count(), 2);
  await layer.locator('.branchTools .branchRow').first().click();
  await layer.getByText('解组').first().click();
  if (!(await row.locator('input').count())) await layer.locator('.branchRow').first().click();
  const count = row.locator('input').first();
  await count.fill('101');
  assert(await editor.locator('.apply').isDisabled());
  await count.fill('2');
  await row
    .getByText(/组内间隔/)
    .first()
    .click();
  await row.locator('input').nth(1).fill('0.375');
  await editor.locator(':scope > details summary').nth(1).click();
  await field('Primary').selectOption({ index: 2 });
  assert(!(await editor.locator('.apply').isDisabled()));
  assert(!(await snapshot()).cp.activePolicy.hierarchy);
  await route(page, 'player');
  for (const lang of ['zh', 'en']) {
    if (lang === 'en') await page.getByText('EN', { exact: true }).click();
    for (const dark of [false, true]) {
      if (dark) await field('Theme').selectOption('dark');
      await tab('quick');
      for (const width of [320, 360, 390, 412, 768, 1024, 1366, 1920]) {
        await page.setViewportSize({ width, height: 880 });
        assert(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          'layout ' + lang + ' ' + dark + ' ' + width,
        );
        if (width === 390 && lang === 'en' && dark) {
          await drawer.locator('.advanced>summary').click();
          await drawer.locator('.layers').scrollIntoViewIfNeeded();
          await shot('mobile-editor');
        }
      }
      if (dark && lang === 'en') {
        await page.setViewportSize({ width: 1366, height: 960 });
        await page.evaluate(() => scrollTo(0, 0));
        assert(
          await page.evaluate(
            () => getComputedStyle(document.querySelector('.now')).color === 'rgb(169, 187, 212)',
          ),
        );
        await shot('english-dark');
      }
      await drawer.locator(':scope>button').first().click();
      if (dark) await field('Theme').selectOption('light');
    }
  }
  await page.getByText('中文', { exact: true }).click();
  await route(page, 'editor');
  await field('When').selectOption('now');
  await apply();
  const { cp } = await waitFor((s) => s.cp.activePolicy.hierarchy);
  assert.equal(cp.activePolicy.advancement.stepId, cp.activePolicy.steps[1].id);
  assert.equal(cp.activePolicy.hierarchy.layers[0].repeatGapMs, 375);
  assert.equal(cp.activePolicy.hierarchy.layers[0].cycles, 2);
  console.log(
    'E26 E27 32 layout combinations, invalid draft blocked, layer add/remove, explicit primary, cycles and gap',
  );
  await route(page, 'player');
  await page.reload();
  await ready();
  const begin = async () => {
    await tab('focus');
    await field('Focus range').selectOption('phrase');
    await drawer.locator('input[type=checkbox]').last().check();
    await page.locator('[data-hear]').click();
    await page.locator('[data-exit]').waitFor();
  };
  await click('Play');
  await waitFor((s) => s.started);
  await begin();
  const suspended = await snapshot();
  assert.equal(suspended.cp.status, 'paused');
  await page.locator('[data-exit]').waitFor({ state: 'hidden', timeout: 12000 });
  await waitFor((s) => s.cp.status === 'playing' && s.started);
  await click('Pause');
  await ready();
  const main = await snapshot();
  await begin();
  await page.context().setOffline(true);
  await wait(550);
  assert.equal((await snapshot()).cp.storyCursor, main.cp.storyCursor);
  await page.context().setOffline(false);
  await page.reload();
  await ready();
  assert.deepEqual((await snapshot()).cp.cycle, main.cp.cycle);
  assert.equal((await snapshot()).cp.status, 'paused');
  let hits = 0;
  await page.route('**/*.flac', (r) => {
    hits++;
    return r.fulfill({ status: 404 });
  });
  await tab('focus');
  await field('Focus role').selectOption('1');
  await page.locator('[data-hear]').click();
  await page.locator('[role=alert]').first().waitFor({ timeout: 6000 });
  assert(hits > 0);
  await ready();
  assert.deepEqual((await snapshot()).cp.cycle, main.cp.cycle);
  await page.unroute('**/*.flac');
  console.log('E16 E20 E28 resume intent, offline focus, reload, failed native audio retained main');
  await page.reload();
  await ready();
  await route(page, 'editor');
  await layer.locator('.branchTools .branchRow').first().click();
  await layer.getByText('解组').click();
  await field('Step 1').selectOption('target_full');
  await page.locator('aside > details summary').nth(1).click();
  await field('Primary').selectOption({ index: 0 });
  await page.locator('aside > details summary').nth(1).click();
  await pure();
  await grain('sentence');
  await apply();
  await waitFor((s) => !s.cp.activePolicy.hierarchy);
  await route(page, 'player');
  const view = page.locator('.experience .ribbon').first();
  // First F-A sentence ends at 4372 ms in the original FLAC. The first
  // group has no gap or repetition; display precision is whole seconds.
  await page.waitForFunction(() =>
    document.querySelector('.experience .ribbon')?.textContent.includes('0:01'),
  );
  await view.locator('summary').click();
  const estimate = (await view.innerText()).match(/\d+:\d+/g);
  assert.equal(estimate.length, 3);
  assert.deepEqual(estimate.slice(-2), ['0:01', '0:01']);
  console.log('E25 theory step, group and chapter', estimate.join(' / '));
  const alarm = async (label) => {
    await tab('sleep');
    await drawer.getByText(label, { exact: true }).click();
  };
  for (const [label, edge] of [
    ['句末', 2],
    ['组末', 3],
    ['章末', 7],
  ]) {
    await alarm(label);
    const begin = performance.now();
    await click('Play');
    const s = await waitFor((s) => s.cp.storyCursor >= edge && s.cp.status === 'paused', 20000);
    assert.equal(s.cp.storyCursor, edge);
    console.log('E40', label, edge, 'play to paused ms', Math.round(performance.now() - begin));
  }
  const seconds = async () => {
    await tab('sleep');
    await set('Sleep minutes', 0.02);
    await drawer.getByText(/0\.02 min/).click();
  };
  await seconds();
  await alarm('取消定时');
  await click('Play');
  await wait(1800);
  await field('Pause').waitFor();
  await click('Pause');
  await ready();
  await seconds();
  await wait(1600);
  assert.equal((await page.locator('[data-panel=sleep]').innerText()).trim(), '定时');
  await seconds();
  const session = await page.context().newCDPSession(page);
  await session.send('Page.setWebLifecycleState', { state: 'frozen' });
  await wait(1800);
  await session.send('Page.setWebLifecycleState', { state: 'active' });
  await page.getByText('定时', { exact: true }).waitFor();
  await seconds();
  await page.reload();
  await ready();
  assert.equal(await page.locator('[data-panel=sleep]').innerText(), '定时');
  await wait(1500);
  assert.equal((await snapshot()).cp.status, 'paused');
  console.log('E40 cancelled, paused expiry, CDP freeze/thaw, reload without autoplay');
}
