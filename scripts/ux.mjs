import { view } from './route.mjs';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
export async function ux(page, click, field, apply, waitFor) {
  const shot = (name) => page.screenshot({ path: 'test-results/' + name + '.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/*.flac', async (route) => {
    await delay(600);
    await route.continue();
  });
  await click('Play');
  await waitFor((s) => s.started);
  await shot('phone-playing');
  await view(page, 'editor');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'plan');
  await page.keyboard.press('Tab');
  assert(await page.evaluate(() => document.activeElement.closest('aside') !== null));
  const times = await page.evaluate(async () => {
    const result = [];
    for (let i = 0; i < 30; i++) {
      const node = document.querySelectorAll('[data-grain]')[i % 7];
      const t = performance.now();
      node.click();
      await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
      if (node.getAttribute('aria-pressed') !== 'true') throw Error('grain');
      result.push(performance.now() - t);
    }
    return result.sort((a, b) => a - b);
  });
  console.log('30 grain edits to second animation frame ms', times[14], times[28], times[29]);
  await page.locator('[data-grain=chapter]').click();
  await field('When').selectOption('next_cycle');
  await apply();
  await waitFor((s) => s.cp.pending);
  await view(page, 'player');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'listen');
  await shot('phone-pending');
  await click('Pause');
  await waitFor((s) => s.cp.status === 'paused');
  await view(page, 'editor');
  await shot('phone-editor');
  for (const width of [320, 360, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.equal(overflow, 0, 'overflow ' + width);
  }
  await page.evaluate(() => scrollTo(0, 0));
  await shot('desktop-pending');
  console.log('keyboard focus and six viewport widths OK');
}
