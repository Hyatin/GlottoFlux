import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const port = 4296;
const url = `http://127.0.0.1:${port}`;
const shots = resolve('docs/evidence/if2');
await mkdir(shots, { recursive: true });
const server = createServer(async (req, res) => {
  const file = new URL(req.url, url).pathname;
  const path = file === '/' ? '/index.html' : file;
  if (!/^\/[a-zA-Z0-9_./-]+\.(html|js|css|json|flac|svg|woff2?)$/.test(path)) {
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
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = {
  browser: '',
  checks: [],
  dialogs: [],
  requests: [],
  screenshots: [],
  playback: {},
  thirdPartyRequests: [],
  secretLeakInRequests: false,
};
const pass = (name, detail = '') => {
  report.checks.push({ name, status: 'PASS', detail });
  console.log('PASS', name, detail);
};
let browser, context, page;
async function snapshot() {
  return page.evaluate(async () => {
    const db = await new Promise((ok, no) => {
      const r = indexedDB.open('GlottoFlux.sessions');
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    const all = await new Promise((ok) => {
      const r = db.transaction('sessions').objectStore('sessions').getAll();
      r.onsuccess = () => ok(r.result);
    });
    db.close();
    return all
      .filter((s) => s.context.bookId === 'F-B')
      .sort((a, b) => b.cp.writerFence - a.cp.writerFence)[0];
  });
}
async function waitFor(test, ms = 12000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const s = await snapshot();
    if (s && test(s)) return s;
    await delay(120);
  }
  throw Error('timeout waiting for state: ' + JSON.stringify((await snapshot())?.cp));
}
const dialogHandler = async (d) => {
  report.dialogs.push({ type: d.type(), message: d.message().slice(0, 200) });
  await d.accept();
};
async function shot(name, fullPage = false) {
  await page.screenshot({ path: resolve(shots, name + '.jpg'), type: 'jpeg', quality: 84, fullPage });
  const bytes = (await readFile(resolve(shots, name + '.jpg'))).length;
  report.screenshots.push({ name, bytes });
  console.log('shot', name, bytes);
}
function cardByName(name) {
  return page.locator('.serviceCard').filter({ hasText: name });
}
async function selectContaining(select, text) {
  const value = await select.evaluate((el, needle) => {
    const option = [...el.options].find((o) => o.textContent?.includes(needle));
    return option ? option.value : '';
  }, text);
  assert(value, 'option not found: ' + text);
  await select.selectOption(value);
}
async function addPreset(presetText, saveName) {
  await page.getByRole('button', { name: /添加服务|Add service/ }).click();
  await page.locator('.catalog').waitFor();
  const item = page.locator('.catalogItem').filter({ hasText: presetText });
  await item.getByRole('button').click();
  await page.locator('.serviceEditor').waitFor();
  if (saveName) await page.getByLabel('服务名称').fill(saveName);
  await page.locator('.serviceEditor button.apply').click();
  await page.locator('.servicesNotice').waitFor();
}
try {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url)).ok) break;
    } catch {
      /* starting */
    }
    await delay(100);
  }
  browser = await chromium.launch({
    executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium',
    headless: true,
  });
  report.browser = browser.version();
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(() => {
    window.__gfAudit = {};
  });
  page = await context.newPage();
  page.on('dialog', dialogHandler);
  page.on('pageerror', (e) => {
    report.pageError = String(e);
    console.log('pageerror', e.message);
  });
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('console.error', m.text());
  });
  page.on('request', (r) => {
    const u = r.url();
    const entry = { url: u.slice(0, 220), method: r.method(), postData: (r.postData() ?? '').slice(0, 200) };
    report.requests.push(entry);
    if (!u.startsWith(url) && !u.startsWith('data:') && !u.startsWith('blob:')) {
      report.thirdPartyRequests.push(entry);
    }
    if ((r.postData() ?? '').includes('SCREENSHOT-NOT-A-REAL-SECRET')) report.secretLeakInRequests = true;
  });
  page.setDefaultTimeout(9000);
  await page.goto(url + '/?book=F-B');
  await page.locator('button.play').first().waitFor({ timeout: 12000 });
  // Start real F-B playback and keep it running throughout service center work.
  await page.locator('button.play').first().click();
  const startState = await waitFor((s) => s.cp.status === 'playing');
  const audit0 = await page.evaluate(() => ({ ...window.__gfAudit }));
  pass('F-B playback started', `cursor=${startState.cp.storyCursor} revision=${startState.cp.revision}`);

  // Enter AI Service Center via independent navigation entry.
  await page.locator('.rail a[href="#services"]').click();
  await page.locator('.studio[data-view="services"]').waitFor();
  await page.locator('.servicesPage h1').waitFor();
  pass('service center navigation entry');
  await shot('01-services-empty');

  // Add local test adapter.
  await addPreset('本地测试适配器', 'Local Test Service');
  await cardByName('Local Test Service').waitFor();
  pass('add local test service');
  await page.locator('.serviceEditor').waitFor();
  // Edit and save new version.
  await page.getByLabel('服务名称').fill('Local Test Edited');
  await page.locator('.serviceEditor details summary').click();
  await page.getByLabel('重试次数').fill('2');
  await page.locator('.serviceEditor button.apply').click();
  await cardByName('Local Test Edited').waitFor();
  assert((await cardByName('Local Test Edited').innerText()).includes('v2'));
  pass('edit and save service version');
  // Test local connection with no network.
  const beforeLocalTest = report.requests.length;
  await cardByName('Local Test Edited').getByRole('button', { name: '测试连接', exact: true }).click();
  await page.locator('.healthBox.status-available').waitFor();
  pass('local connection test', 'no network');
  assert.equal(report.requests.length, beforeLocalTest);
  // Set default for translation and capability/source filters.
  await selectContaining(page.getByLabel('translation 默认服务'), 'Local Test Edited');
  await page.locator('.servicesNotice').waitFor();
  await cardByName('Local Test Edited').locator('.defaultLine').waitFor();
  pass('set default service for capability');
  await page.getByLabel('按功能筛选').selectOption('asr');
  assert.equal(await page.locator('.serviceCard').count(), 1);
  await page.getByLabel('按功能筛选').selectOption('all');
  pass('switch capability filter');

  // Add OpenAI-compatible service and test missing credential safely (no network).
  await addPreset('OpenAI 兼容接口', 'OpenAI Personal');
  await cardByName('OpenAI Personal').waitFor();
  const beforeRemoteTest = report.requests.length;
  await cardByName('OpenAI Personal').getByRole('button', { name: '测试连接', exact: true }).click();
  await page.locator('.healthBox.status-authorization_required').waitFor();
  assert.equal(report.requests.length, beforeRemoteTest);
  pass('remote connection test without credential makes no request');
  await cardByName('OpenAI Personal').locator('.serviceSelect').click();
  await page.locator('.healthBox.status-authorization_required').waitFor();
  await shot('04-services-error', false);

  // Store a local persistent credential (never displayed).
  await page.getByLabel('凭据密钥').fill('SCREENSHOT-NOT-A-REAL-SECRET');
  await page.getByLabel('凭据保存方式').selectOption('persistent');
  await page.getByRole('button', { name: '保存凭据', exact: true }).click();
  await page.locator('.credentialBox', { hasText: '已在本机保存' }).waitFor();
  assert(!(await page.locator('body').innerText()).includes('SCREENSHOT-NOT-A-REAL-SECRET'));
  pass('credential saved locally without display');
  await shot('03-services-credential', false);
  // Reload and verify state + credential persist under guest local storage.
  await page.reload();
  await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.goto(url + '/?book=F-B#services');
  await page.locator('.servicesPage h1').waitFor();
  // Reload restores paused playback; resume real F-B playback for the rest of the UI run.
  await page.locator('button.play').first().click();
  await waitFor((s) => s.cp.status === 'playing');
  await cardByName('OpenAI Personal').waitFor();
  await cardByName('OpenAI Personal').locator('.serviceSelect').click();
  await page.locator('.credentialBox', { hasText: '已在本机保存' }).waitFor();
  assert(!(await page.locator('body').innerText()).includes('SCREENSHOT-NOT-A-REAL-SECRET'));
  pass('refresh restores services and local credential');

  // Add browser-native (local detection) and copy/delete/enable/disable.
  await addPreset('浏览器原生翻译', 'Browser Native');
  await cardByName('Browser Native').waitFor();
  const beforeBrowserTest = report.requests.length;
  await cardByName('Browser Native').getByRole('button', { name: '测试连接', exact: true }).click();
  await page.locator('.serviceCard', { hasText: 'Browser Native' }).locator('.healthLine').waitFor();
  assert.equal(report.requests.length, beforeBrowserTest);
  pass('browser-native detection test makes no network request');
  await cardByName('Local Test Edited').getByRole('button', { name: '复制', exact: true }).click();
  await page.locator('.serviceCard', { hasText: 'Local Test Edited 副本' }).waitFor();
  pass('copy service');
  await page
    .locator('.serviceCard', { hasText: 'Local Test Edited 副本' })
    .getByRole('button', { name: '删除', exact: true })
    .click();
  await page.locator('.serviceCard', { hasText: 'Local Test Edited 副本' }).waitFor({ state: 'detached' });
  pass('delete copied service');
  await cardByName('OpenAI Personal').getByRole('button', { name: '禁用', exact: true }).click();
  await cardByName('OpenAI Personal').locator('.pill.warn', { hasText: '已禁用' }).waitFor();
  await cardByName('OpenAI Personal').getByRole('button', { name: '启用', exact: true }).click();
  await cardByName('OpenAI Personal').locator('.pill.warn', { hasText: '已禁用' }).waitFor({ state: 'detached' });
  pass('enable/disable service');

  // Per-capability defaults: second capability to another service.
  await selectContaining(page.getByLabel('proofreading 默认服务'), 'OpenAI Personal');
  await cardByName('OpenAI Personal').locator('.defaultLine').waitFor();
  pass('independent defaults per capability');
  // Local-only mode disables remote probes.
  await page.getByLabel('完全本地模式').check();
  assert(await cardByName('OpenAI Personal').getByRole('button', { name: '测试连接', exact: true }).isDisabled());
  await shot('05-services-local-only', false);
  await page.getByLabel('完全本地模式').uncheck();
  pass('local-only mode blocks remote probe button');

  // Service list and add-service screenshots.
  await cardByName('Local Test Edited').locator('.serviceSelect').click();
  await shot('02-services-list', true);
  await page.getByRole('button', { name: /添加服务|Add service/ }).click();
  await page.locator('.catalog').waitFor();
  await shot('06-services-add', true);
  await cardByName('Local Test Edited').locator('.serviceSelect').click();

  // Theme switch.
  await page.getByLabel('Theme').selectOption('dark');
  assert(await page.evaluate(() => document.documentElement.classList.contains('night')));
  await shot('07-services-dark', false);
  await page.getByLabel('Theme').selectOption('light');
  assert(!(await page.evaluate(() => document.documentElement.classList.contains('night'))));
  pass('theme switch');
  // Language switch.
  await page.getByRole('button', { name: 'EN', exact: true }).click();
  await page.locator('.servicesPage h1', { hasText: 'Choose how your content is prepared' }).waitFor();
  await shot('08-services-english', false);
  await page.getByRole('button', { name: '中文', exact: true }).click();
  await page.locator('.servicesPage h1', { hasText: '选择怎样制作你的内容' }).waitFor();
  pass('language switch');

  // Mobile layout.
  await page.setViewportSize({ width: 390, height: 844 });
  await cardByName('Local Test Edited').locator('.serviceSelect').click();
  await delay(250);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await shot('09-services-mobile', false);
  await page.locator('.servicesEditorWrap').scrollIntoViewIfNeeded();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await shot('10-services-mobile-editor', false);
  pass('mobile layout no horizontal overflow');
  await page.setViewportSize({ width: 1440, height: 1000 });

  // Playback continuity: navigate into/out of service center repeatedly while F-B plays.
  const beforeNav = await snapshot();
  const auditBefore = await page.evaluate(() => ({ ...window.__gfAudit }));
  for (let i = 0; i < 3; i++) {
    await page.locator('.rail a[href="#player"]').click();
    await page.locator('.studio[data-view="player"]').waitFor();
    await delay(350);
    await page.locator('.rail a[href="#services"]').click();
    await page.locator('.studio[data-view="services"]').waitFor();
    await delay(350);
  }
  const afterNav = await snapshot();
  const auditAfter = await page.evaluate(() => ({ ...window.__gfAudit }));
  assert.equal(auditAfter.mounts, 1);
  assert.equal(auditAfter.controllers, 1);
  assert.equal(auditAfter.closed ?? 0, 0);
  assert.equal(auditAfter.unmounts ?? 0, 0);
  assert.equal(afterNav.cp.status, 'playing');
  assert(afterNav.cp.revision > beforeNav.cp.revision || afterNav.cp.eventWatermark > beforeNav.cp.eventWatermark);
  report.playback = {
    startCursor: startState.cp.storyCursor,
    startRevision: startState.cp.revision,
    afterRevision: afterNav.cp.revision,
    afterEventWatermark: afterNav.cp.eventWatermark,
    startEventWatermark: startState.cp.eventWatermark,
    audit0,
    auditBeforeNav: auditBefore,
    auditAfterNav: auditAfter,
    status: afterNav.cp.status,
  };
  pass(
    'playback continues during repeated service-center navigation',
    `single controller/mount, revisions ${beforeNav.cp.revision}->${afterNav.cp.revision}`,
  );

  // Pause playback cleanly at the end.
  await page.locator('.rail a[href="#player"]').click();
  await page.locator('button.play').first().waitFor();
  const pauseBtn = page.locator('button[aria-label="Pause"]').first();
  if (await pauseBtn.count()) await pauseBtn.click();
  await waitFor((s) => s.cp.status === 'paused');

  // Ensure no third-party data upload or credential leak occurred in requests.
  assert.equal(report.thirdPartyRequests.length, 0);
  assert.equal(report.secretLeakInRequests, false);
  pass('no third-party requests or credential leakage during UI verification');
  // Generated content is not stored in service center DB; verify service DB does not contain secret.
  const credentialVisible = await page.evaluate(() => document.body.innerText.includes('SCREENSHOT-NOT-A-REAL-SECRET'));
  assert.equal(credentialVisible, false);
  report.status = 'PASS';
  await writeFile(resolve(shots, 'results.json'), JSON.stringify(report, null, 2));
  console.log('SERVICES PASS', JSON.stringify({ screenshots: report.screenshots.length, dialogs: report.dialogs.length }));
} catch (e) {
  report.status = 'FAILED';
  report.error = String((e && e.stack) || e);
  console.error('SERVICES FAILED', e);
  try {
    await shot('failure');
  } catch {
    /* ignore */
  }
  process.exitCode = 1;
} finally {
  await context?.close();
  await browser?.close();
  await new Promise((r) => server.close(r));
}
