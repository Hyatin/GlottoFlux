import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
const mode = process.argv[2] ?? 'smoke';
const port =
  mode === 'ux'
    ? 4298
    : mode === 'soak'
      ? 4297
      : mode === 'ten'
        ? 4295
        : mode === 'long'
          ? 4291
          : mode === 'gold'
            ? 4293
            : mode === 'preserve'
              ? 4294
              : 4292;
const url = 'http://127.0.0.1:' + port;
const server = createServer(async (req, res) => {
  const file = new URL(req.url, url).pathname;
  const path = file === '/' ? '/index.html' : file;
  if (!/^\/[a-zA-Z0-9_/-]+\.(html|js|css|json|svg|flac)$/.test(path)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(resolve('apps/web/dist' + path));
    res.setHeader(
      'content-type',
      {
        svg: 'image/svg+xml',
        js: 'text/javascript',
        html: 'text/html',
        css: 'text/css',
        json: 'application/json',
        flac: 'audio/flac',
      }[path.split('.').at(-1)],
    );
    res.end(data);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium' });
try {
  const p = await browser.newPage();
  if (mode === 'audit') await (await import('./host-audit.mjs')).audit(browser, p, url);
  else if (mode === 'tour') await (await import('./tour.mjs')).tour(p, url);
  else {
    p.setDefaultTimeout(4500);
    p.on('pageerror', (e) => {
      console.error(e);
      process.exitCode = 1;
    });
    const shot = async (name) => {
      await p.waitForTimeout(300);
      await p.screenshot({ path: 'docs/evidence/if/' + name + '.jpg', quality: 85 });
    };
    const go = async (k) => {
      await p.evaluate((k) => {
        location.hash = k;
      }, k);
      await p.waitForSelector('[data-view=' + k + ']');
      await p.waitForTimeout(100);
    };
    const click = (sel) => p.locator(sel).first().click();
    await p.goto(url);
    await p.waitForSelector('.play');
    console.log(
      'load',
      await p.evaluate(() =>
        performance
          .getEntriesByType('resource')
          .map((e) => e.transferSize)
          .reduce((a, b) => a + b, performance.getEntriesByType('navigation')[0].transferSize),
      ),
    );
    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ]) {
      await p.setViewportSize({ width, height });
      const key = width === 390 ? 'm-' : 'd-';
      for (const k of ['home', 'player', 'library', 'settings', 'wide', 'lyrics', 'modes', 'editor']) {
        if (k === 'player') await p.locator('.rail a[href="#player"]').click();
        await go(k);
        await p.evaluate(() => scrollTo(0, 0));
        await shot(key + k);
        if (k === 'library') {
          await p.getByRole('searchbox').fill('无匹配书籍');
          await shot(key + 'empty');
          await p.getByRole('searchbox').fill('');
          await p.locator('.shelf .private-shelf').scrollIntoViewIfNeeded();
          await shot(key + 'import');
        }
        if (k === 'settings') {
          await click('[aria-label=Account]');
          await shot(key + 'account');
          await p.keyboard.press('Escape');
        }
        if (k === 'lyrics') {
          await click('.readerTools button');
          await shot(key + 'reading');
        }
        if (k === 'editor') {
          await click('aside .link');
          await click('[data-grain=chapter]');
          for (let d = 0; d < 3; d++) await click('aside .layers>button');
          for (const [i, g] of ['paragraph', 'sentence', 'phrase'].entries()) {
            await p.locator('aside .twig:has(> .children) > .branchTools > .branchRow').nth(i).click();
            await p.locator('aside [aria-label="Layer grain"]').selectOption(g);
          }
          await p.locator('aside .layers').evaluate((el) => el.scrollIntoView({ block: 'start' }));
          await shot(key + 'tree');
          await p.locator('.sample').evaluate((el) => el.scrollIntoView({ block: 'center' }));
          await shot(key + 'preview');

          await click('aside .link');
        }
      }
      await go('player');
      for (const kind of ['focus', 'sleep', 'quick']) {
        await click('[data-panel=' + kind + ']');
        await shot(key + kind);
        await click('.drawer>button');
      }
      await p.evaluate(() => scrollTo(0, 0));
      await p.locator('[aria-label=Theme]').selectOption('dark');
      await shot(key + 'dark');
      await click('.tools button');
      await shot(key + 'english-dark');
      await p.locator('[aria-label=Theme]').selectOption('light');
      await shot(key + 'english');
      await click('.tools button');
    }
    await p.setViewportSize({ width: 1440, height: 900 });
    await go('player');
    await p.context().setOffline(true);
    await p.locator('.offline').waitFor();
    await shot('d-offline');
    await p.context().setOffline(false);
    await p.route('**/*.flac', (r) => r.fulfill({ status: 404 }));
    await click('.play');
    await p.locator('[role=alert]').first().waitFor();
    await shot('d-missing');
    await p.unroute('**/*.flac');
    await p.reload();
    await p.waitForSelector('.play');
    if (process.env.GF_MATRIX) {
      let fails = 0,
        total = 0;
      for (const lang of ['zh', 'en']) {
        if (lang === 'en') await click('.tools button');
        for (const theme of ['light', 'dark']) {
          await p.locator('[aria-label=Theme]').selectOption(theme);
          for (const view of ['home', 'player', 'library', 'wide', 'lyrics', 'settings', 'editor', 'modes']) {
            await go(view);
            for (const [width, height] of [
              [320, 568],
              [360, 800],
              [390, 844],
              [412, 915],
              [768, 1024],
              [1024, 768],
              [1366, 768],
              [1440, 900],
              [1920, 1080],
            ]) {
              await p.setViewportSize({ width, height });
              const over = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
              total++;
              if (over) {
                console.log('overflow', lang, theme, view, width, over);
                fails++;
              }
            }
          }
        }
      }
      console.log('matrix', total, fails);
      if (fails) process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
  server.close();
}
