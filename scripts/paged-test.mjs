import { view } from './route.mjs';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
export async function pages(page, url, ready, click, grain, apply, field) {
  for (const size of [10000, 100000]) {
    const requests = [];
    const watch = (r) => {
      if (r.url().includes('/F-C/')) requests.push(r.url().split('/').pop());
    };
    page.on('request', watch);
    const start = performance.now();
    await page.goto(url + '/?fc=' + size);
    await ready();
    const cold = performance.now() - start;
    const frontier = page.getByTestId('frontier');
    const story = async () => await frontier.innerText();
    const seek = async (k) => {
      const t = performance.now();
      await field('Go to chapter').fill(String(k));
      await field('Go to chapter').press('Enter');
      await page.waitForFunction(
        ([k, size]) =>
          document.querySelector('[data-testid=frontier]').textContent ===
          Math.floor(((k - 1) * 16 * 100000) / size) / 1000 + '%',
        [k, size],
        { timeout: 5000 },
      );
      return performance.now() - t;
    };
    const middle = Math.floor(size / 32);
    const warm = await seek(middle);
    assert(requests.length <= 5);
    await click('Play');
    await page.waitForFunction(
      (start) => parseFloat(document.querySelector('[data-testid=frontier]').textContent) > start,
      ((middle - 1) * 16 * 100) / size,
      { timeout: 15000 },
    );
    await view(page, 'editor');
    await field('When').selectOption('now');
    await grain('chapter');
    await apply();
    await delay(400);
    const heard = await story();
    assert(parseFloat(heard) > ((middle - 1) * 16 * 100) / size);
    await grain('sentence');
    await apply();
    await delay(400);
    await click('Pause');
    await ready();
    assert(parseFloat(await story()) >= parseFloat(heard));
    await view(page, 'lyrics');
    assert((await page.locator('.pageText button:not(.pageTurn)').count()) <= 21);
    await view(page, 'player');
    const end = await seek(size / 16);
    await click('Play');
    await delay(800);
    await click('Pause');
    const before = await story();
    await page.reload();
    await ready();
    assert.equal(await story(), before);
    const data = await page.evaluate(async () => ({
      heap: performance.memory.usedJSHeapSize,
      storage: (await navigator.storage.estimate()).usage,
      flac: performance.getEntriesByType('resource').filter((x) => x.name.endsWith('flac')).length,
    }));
    assert.equal(data.flac, 0);
    console.log({ size, cold, midSeek: warm, lastSeek: end, heard, before, requests, ...data });
    page.off('request', watch);
  }
}
