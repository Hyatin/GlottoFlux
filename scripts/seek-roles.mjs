import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
export async function seekRoles({ p, url, go, click, field }) {
  await p.goto(url + '/?book=F-A#player');
  const axis = p.locator('.axis input');
  await axis.waitFor();
  const total = await axis.getAttribute('max');
  const rules = p.locator('[aria-label="Native visibility"]:visible');
  const frontier = () => p.locator('[data-testid=frontier]').textContent();
  for (const [name, n] of [
    ['always', 1],
    ['never', 0],
    ['first', 0],
    ['tap', 0],
    ['after', 0],
    ['native', 0],
  ]) {
    await go('settings');
    await rules.selectOption(name);
    await go('player');
    assert.equal(await p.locator('.excerpt p').count(), n);
    assert.equal(await frontier(), '0%');
  }
  console.log('PASS six rules on first target, unchanged story');
  for (const [id, role] of [
    [6, '母语全文'],
    [4, '概括'],
    [3, '第 2 遍'],
    [0, '精听'],
  ]) {
    await click('[data-panel=modes]');
    await field('Mode timing').selectOption('now');
    await click('[data-mode="' + id + '"]');
    await wait(400);
    if (id === 0) {
      await click('[data-panel=focus]');
      await p.locator('.drawer input[type=checkbox]').first().check();
      await click('[data-hear]');
      await p.waitForSelector('[data-exit]');
    } else await click('.play');
    await p.waitForFunction((role) => document.querySelector('.now').innerText.includes(role), role, {
      timeout: 30000,
    });
    assert.equal(await axis.getAttribute('max'), total);
    assert.equal(await p.locator('.excerpt p').count(), Number([6, 4].includes(id)));
    const saved = await frontier();
    await axis.press('End');
    let preview = await p.locator('.axis output').evaluate((x) => ({ ...x.dataset }));
    await axis.press('Escape');
    assert.equal(await frontier(), saved);
    await axis.press('End');
    if (id === 4) {
      const alert = p.waitForEvent('dialog');
      await axis.press('Enter');
      const response = await alert;
      console.log('summary end', response.type(), response.message());
      assert.equal(response.type(), 'alert');
      assert.equal(await frontier(), saved);
      await axis.press('Home');
      preview = await p.locator('.axis output').evaluate((x) => ({ ...x.dataset }));
    }
    await axis.press('Enter');
    await p.waitForFunction(
      (old) => document.querySelector('[data-testid=frontier]').textContent !== old,
      saved,
    );
    await field('Pause').waitFor();
    await click('.play');
    await field('Play').waitFor();
    const reached = +(await axis.inputValue());
    console.log('live', role, preview, 'paused at', reached);
    assert(reached >= +preview.snap && reached <= +preview.snap + 1200);
    await axis.press('Home');
    await axis.press('Enter');
    await p.waitForFunction(() => document.querySelector('[data-testid=frontier]').textContent === '0%');
    await field('Play').waitFor();
    assert.equal(+(await axis.inputValue()), 0);
  }
  console.log('PASS roles');
}

export async function savedLayers({ p, go, click, field }) {
  await go('editor');
  await click('aside .link');
  await field('Remove 3').click();
  await field('Remove 2').click();
  await click('[data-grain=chapter]');
  for (let i = 0; i < 3; i++) await click('aside .layers>button');
  const groups = p.locator('aside .twig:has(> .children) > .branchTools > .branchRow');
  const leaf = p.locator('aside .twig:not(:has(> .children)) > .branchTools > .branchRow').first();
  for (const [i, g] of ['paragraph', 'sentence', 'phrase'].entries()) {
    await groups.nth(i).click();
    await field('Layer grain').selectOption(g);
  }
  await p.locator('.branchEdit input[type=number]').first().fill('2');
  await p.locator('.branchEdit summary').first().click();
  await field('Group repeatGapMs').fill('0.5');
  await leaf.click();
  await field('Step display').selectOption('tap');
  await click('[data-audition]');
  await go('player');
  await p.waitForSelector('[data-exit]');
  await p.waitForFunction(() => window.liveStats.frames > 0);
  await click('[data-exit]');
  await field('Play').waitFor();
  assert.equal(await p.locator('[data-testid=frontier]').textContent(), '0%');
  await go('editor');
  await p.getByText('保存为模式', { exact: true }).click();
  await field('Mode name').fill('Layer review');
  await click('[data-save]');
  await click('.drawer > button');
  await field('When').selectOption('now');
  await click('aside .apply');
  await go('player');
  await p.waitForSelector('.excerpt .reveal');
  await p.reload();
  await p.waitForSelector('.excerpt .reveal');
  assert.equal(await p.locator('.excerpt p').count(), 0);
  await click('.excerpt .reveal');
  assert.equal(await p.locator('.excerpt p').count(), 1);
  await go('editor');
  assert.equal(await groups.count(), 3);
  await groups.last().click();
  assert.equal(await field('Group repeatGapMs').inputValue(), '0.5');
  await leaf.click();
  assert.equal(await field('Step display').inputValue(), 'tap');
  await go('modes');
  await p.locator('.drawer [data-mode] strong').filter({ hasText: 'Layer review ✓' }).waitFor();
  console.log('PASS four layers, 500 ms, override, preview, saved mode and reload');
}

export async function transitions({ p, go, click, field, browser, url, password }) {
  const front = () => p.getByTestId('frontier').textContent();
  const greater = (old) =>
    p.waitForFunction(
      (old) => parseFloat(document.querySelector('[data-testid=frontier]').textContent) > parseFloat(old),
      old,
    );
  const axis = p.locator('.axis input');
  await click('.plus');
  await greater('0');
  const checkpoint = await front();
  await click('.minus');
  await p.waitForSelector('[data-exit]');
  await go('lyrics');
  await p.getByText('单句专注', { exact: true }).click();
  await p.locator('[aria-label="Native visibility"]:visible').selectOption('never');
  await go('modes');
  await field('Theme').selectOption('dark');
  await go('player');
  await click('[data-exit]');
  await field('Play').waitFor();
  assert.equal(await front(), checkpoint);
  await field('Previous').click();
  await p.waitForFunction(
    (x) => parseFloat(document.querySelector('[data-testid=frontier]').textContent) < parseFloat(x),
    checkpoint,
  );
  console.log('PASS default forward, temporary back and explicit previous, theme and mode navigation');
  await p.setViewportSize({ width: 390, height: 844 });
  p.removeAllListeners('dialog');
  p.on('dialog', (d) => (d.type() === 'prompt' ? d.accept('1.25') : d.accept()));
  await click('.play');
  await field('Pause').waitFor();
  await field('Step speed').click();
  await p.waitForFunction(() => document.querySelector('.speed').textContent.includes('1.25'));
  await go('lyrics');
  // The actual hidden and frozen tab runs separately through visibility.mjs.
  await p.evaluate(() => document.dispatchEvent(new Event('freeze')));
  await field('Play').waitFor();
  await click('.play');
  await field('Pause').waitFor();
  await click('.play');
  await field('Play').waitFor();
  console.log('PASS mobile speed, focus view, synthetic freeze and manual resume');
  await go('player');
  await axis.press('Home');
  await axis.press('Enter');
  await p.waitForFunction(() => document.querySelector('[data-testid=frontier]').textContent === '0%');
  await p.close();
  const ctx = await browser.newContext();
  const sign = async (action) => {
    const a = await ctx.newPage();
    a.setDefaultTimeout(9000);
    const ready = async () => {
      const take = a.getByText('接管播放', { exact: true });
      await a.locator('.play').or(take).first().waitFor();
      if (await take.isVisible()) {
        a.once('dialog', (d) => d.accept());
        await take.click();
      }
      await a.locator('.play').waitFor();
    };
    await a.goto(url);
    await ready();
    await a.locator('[aria-label=Account]').click();
    await a.locator('[aria-label=Username]').fill('offlinecheck');
    await a.locator('[aria-label=Password]').fill(password);
    await Promise.all([a.waitForEvent('load'), a.locator('[aria-label=' + action + ']').click()]);
    await ready();
    await a.locator('.rail a[href="#settings"]').click();
    return a;
  };
  const a = await sign('register');
  await ctx.setOffline(true);
  await a.locator('.prefs [aria-label="Native visibility"]').selectOption('never');
  await wait(750);
  await a.close();
  await ctx.setOffline(false);
  const b = await sign('login');
  await b.waitForFunction(
    () =>
      document.querySelector('.prefs [aria-label="Native visibility"]').value === 'never' &&
      !JSON.parse(localStorage['glottoflux.v1.' + sessionStorage.getItem('gf-account') + '.study']).dirty,
  );
  await ctx.close();
  console.log('PASS offline study settings, tab close, login and acknowledgement');
}
