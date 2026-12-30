import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { view } from './route.mjs';
export async function interaction({ p, browser, url, password, shot, requests }) {
  const axis = p.locator('.axis input'),
    click = (k) => p.locator(k).first().click(),
    go = (k) => view(p, k);
  const field = (k, a = p) => a.locator('[aria-label="' + k + '"]');
  const rule = () => p.locator('[aria-label="Native visibility"]:visible');
  const frontier = () => p.locator('[data-testid=frontier]').textContent();
  const metric = () =>
    p.evaluate(() => [window.liveStats.puts, window.liveStats.frames, window.liveStats.worklets]);
  await shot('d-player');
  assert(+(await axis.getAttribute('max')) > 100000);
  await click('[aria-label=Immersive]');
  await shot('d-wide');
  await click('[aria-label=Immersive]');
  await wait(300);
  const box = await axis.boundingBox();
  const stats = await metric(),
    net = requests();
  const drag = async (f) => {
    await p.mouse.move(box.x + 10, box.y + box.height / 2);
    await p.mouse.down();
    await p.mouse.move(box.x + box.width * f, box.y + box.height / 2, { steps: 20 });
  };
  await drag(0.47);
  await shot('learn-seek');
  assert.equal(await frontier(), '0%');
  await p.keyboard.press('Escape');
  await p.mouse.up();
  assert.deepEqual(await metric(), stats);
  assert.equal(requests(), net);
  console.log('FR03–08 initial', await axis.getAttribute('max'), 'cancel puts frames nodes requests delta 0');
  await drag(0.47);
  const desired = Number(await axis.inputValue());
  const preview = () => p.locator('.axis output').evaluate((el) => ({ ...el.dataset }));
  const predicted = await preview();
  assert.equal(+predicted.request, desired);
  await p.mouse.up();
  await p.waitForFunction(() => document.querySelector('[data-testid=frontier]').textContent !== '0%');
  await field('Play').waitFor();
  const actual = Number(await axis.inputValue());
  assert(actual > 0 && actual <= desired);
  assert.equal(actual, +predicted.snap);
  console.log('mouse', predicted, actual - desired);
  console.log('seek requested / snapped ms', desired, actual, 'cursor', await frontier());
  const saved = await frontier();
  await click('.minus');
  await p.waitForSelector('[data-exit]');
  await wait(500);
  await go('lyrics');
  await p.getByText('单句专注', { exact: true }).click();
  await rule().selectOption('tap');
  await go('modes');
  await go('player');
  await click('[data-exit]');
  await field('Play').waitFor();
  assert.equal(await frontier(), saved);
  await go('lyrics');
  assert.equal(await p.locator('.pageText .current small').count(), 0);
  await shot('learn-hidden');
  await click('.readerTools .reveal');
  assert.equal(await p.locator('.pageText .current small').count(), 1);
  await shot('learn-reveal');
  await p.getByText('下一句', { exact: true }).first().click();
  await wait(450);
  assert.notEqual(await frontier(), saved);
  assert.equal(await p.locator('.pageText .current small').count(), 0);
  await shot('d-focus');
  await go('settings');
  await p.locator('.prefSheet input[type=checkbox]').nth(1).check();
  await field('plus').fill('15');
  await field('forward').selectOption('paragraph');
  await shot('learn-prefs');
  await p.reload();
  await field('forward').waitFor();
  assert.equal(await field('forward').inputValue(), 'paragraph');
  await go('player');
  await axis.press('Home');
  assert(await p.locator('.axis output b').count());
  assert.equal(await p.locator('.axis output small').count(), 2);
  await shot('learn-text');
  await axis.press('Escape');
  await click('.plus');
  await wait(450);
  await axis.focus();
  await p.keyboard.press('Home');
  await p.keyboard.press('Enter');
  await p.waitForFunction(() => document.querySelector('[data-testid=frontier]').textContent === '0%');
  await field('Play').waitFor();
  await click('.play');
  await field('Pause').waitFor();
  await axis.focus();
  await p.keyboard.press('End');
  await p.keyboard.press('Enter');
  await wait(500);
  assert.notEqual(await frontier(), '0%');
  await field('Pause').waitFor();
  await click('.play');
  await field('Play').waitFor();
  console.log('PASS Bounded seek, replay, focus, reveal reset, keyboard and resume intent');
  await go('editor');
  await click('aside .link');
  await click('[data-grain=chapter]');
  const tree = p.locator('aside .layers');
  for (let i = 0; i < 3; i++) await click('aside .layers>button');
  const groups = tree.locator('.twig:has(> .children) > .branchTools > .branchRow');
  const leaf = tree.locator('.twig:not(:has(> .children)) > .branchTools > .branchRow').first();
  for (const [i, grain] of ['paragraph', 'sentence', 'phrase'].entries()) {
    await groups.nth(i).click();
    await field('Layer grain').selectOption(grain);
  }
  await groups.last().click();
  const center = () => tree.evaluate((e) => e.scrollIntoView({ block: 'start' }));
  await center();
  await shot('d-tree');
  await tree.getByText('折叠全部').click();
  assert(!(await leaf.isVisible()));
  await tree.getByText('展开全部').click();
  assert(await leaf.isVisible());
  await groups.first().click();
  await tree.locator('.branchEdit input[type=number]').first().fill('2');
  await tree
    .getByText(/组内间隔/)
    .first()
    .click();
  await field('Group repeatGapMs').fill('0.5');
  await center();
  await shot('learn-gap');
  await leaf.click();
  await field('Step display').selectOption('tap');
  await leaf.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await shot('learn-step');
  await go('library');
  await go('editor');
  await groups.first().click();
  assert.equal(await field('Group repeatGapMs').inputValue(), '0.5');
  await groups.first().click();
  for (const [width, height] of [
    [320, 568],
    [360, 800],
    [390, 844],
    [412, 915],
    [430, 932],
    [568, 320],
    [800, 360],
    [915, 412],
    [844, 390],
    [768, 1024],
    [1366, 768],
    [1440, 900],
    [1920, 1080],
  ]) {
    await p.setViewportSize({ width, height });
    for (const route of ['editor', 'player', 'library', 'lyrics', 'settings']) {
      await go(route);
      await wait(100);
      const size = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert(size <= 1, route + ' overflow ' + width + ' ' + size);
      if (route === 'player') {
        const b = await p.locator('.play').boundingBox();
        assert(b.y + b.height <= height && b.width >= 55, width + ' play ' + JSON.stringify(b));
      }
      if (route === 'player') {
        assert.equal(await p.locator('.dock:visible').count(), 1);
        await p.locator('.play').click({ trial: true });
        await p.locator('button.skip.plus').click({ trial: true });
        await click('[aria-label="Sleep timer"]:visible,[aria-label="Timer"]:visible');
        await click('.drawer[data-open=sleep] > button');
        await p.locator('.drawer').waitFor({ state: 'hidden' });
      }
      if (route === 'library') {
        await click('.song a');
        await p.locator('[data-view=player]').waitFor();
        await go('library');
      }
      if (width === 320 && route === 'player') await shot('m-short');
      if (width === 844 && route === 'player') await shot('d-landscape');
      if (width === 390) {
        if (route === 'editor') await center();
        await shot('m-' + (route === 'editor' ? 'tree' : route));
      }
    }
  }
  console.log('PASS responsive 13 sizes 5 views and draft collapse');
  await p.setViewportSize({ width: 390, height: 844 });
  await go('player');
  await p.evaluate(() => scrollTo(0, 0));
  const rect = await axis.boundingBox();
  const touch = await p.context().newCDPSession(p);
  const send = (type, f) =>
    touch.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: f ? [{ x: rect.x + rect.width * f, y: rect.y + rect.height / 2 }] : [],
    });
  await send('touchStart', 0.2);
  await send('touchMove', 0.57);
  await shot('m-drag');
  const predictedTouch = await preview();
  await send('touchEnd', 0);
  await wait(500);
  assert.notEqual(await frontier(), '0%');
  assert.equal(+(await axis.inputValue()), +predictedTouch.snap);
  console.log('touch', predictedTouch);
  await field('Theme').selectOption('dark');
  await shot('m-dark');
  await click('.tools button');
  await shot('m-english');
  await p.setViewportSize({ width: 1440, height: 900 });
  await shot('d-english');
  await field('Theme').selectOption('light');
  await shot('d-light');
  await field('Theme').selectOption('dark');
  await click('.tools button');
  await shot('d-dark');
  await field('Theme').selectOption('light');
  console.log('PASS touch and themes');
  async function auth(a, action) {
    await a.goto(url);
    await a.waitForSelector('.play');
    await field('Account', a).click();
    await field('Username', a).fill('tester');
    await field('Password', a).fill(password);
    await Promise.all([a.waitForEvent('load'), field(action, a).click()]);
    await a.waitForSelector('.play');
    await view(a, 'settings');
  }
  await auth(p, 'register');
  assert.equal(await rule().inputValue(), 'always');
  const synced = p.waitForResponse((r) => r.url().endsWith('/setting') && r.ok());
  await rule().selectOption('native');
  await synced;
  await go('lyrics');
  await p.getByText('A+', { exact: true }).click();
  await p.context().setOffline(true);
  await rule().selectOption('first');
  await wait(800);
  await p.context().setOffline(false);
  await p.waitForFunction(
    () =>
      JSON.parse(localStorage['glottoflux.v1.' + sessionStorage.getItem('gf-account') + '.study']).dirty ===
      false,
  );
  const q = await browser.newPage();
  await auth(q, 'login');
  await q.waitForFunction(
    () => document.querySelector('.prefs [aria-label="Native visibility"]').value === 'first',
  );
  await view(q, 'lyrics');
  assert.notEqual(
    await p.locator('.pageText').evaluate((e) => e.style.fontSize),
    await q.locator('.pageText').evaluate((e) => e.style.fontSize),
  );
  await q.close();
  console.log('PASS isolated preference CAS reconnect and device-local reader size');
  await go('settings');
  await rule().selectOption('native');
  await go('player');
  await click('[data-panel=modes]');
  await field('Mode timing').selectOption('now');
  await click('[data-mode="2"]');
  await wait(500);
  await click('.play');
  for (const [i, visible] of [
    [0, false],
    [1, false],
    [2, true],
    [3, false],
  ]) {
    await p.waitForFunction(
      (i) => {
        const line = document.querySelector('.now').innerText;
        return i === 0
          ? line.includes('第 1 遍')
          : i === 1
            ? line.includes('第 2 遍')
            : i === 2
              ? line.includes('母语全文')
              : line.includes('目标语全文') && !line.includes('遍');
      },
      i,
      { timeout: 20000 },
    );
    assert.equal(await p.locator('.excerpt p').count(), Number(visible));
    if (i === 2) await shot('learn-native');
  }
  await click('.play');
  const before = await frontier();
  await go('settings');
  await p.getByText('恢复显示规则', { exact: true }).click();
  assert.equal(await frontier(), before);
  console.log('PASS dynamic four passes and reset', before);
}
