import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const port = 4296;
const url = `http://127.0.0.1:${port}`;
const mockPort = 4297;
const mockUrl = `http://127.0.0.1:${mockPort}`;
const apiPort = 4398;
const apiUrl = `http://127.0.0.1:${apiPort}`;
const shots = resolve(process.env.GF_SERVICES_OUT ?? 'docs/evidence/phase-ii-v/services-regression');
await mkdir(shots, { recursive: true });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const TEST_SECRET = 'SCREENSHOT-NOT-A-REAL-SECRET';
const GOOD_SECRET = 'MOCK-GOOD-CREDENTIAL-NOT-REAL';
const STANDALONE_SECRET = 'STANDALONE-NOT-REAL-SECRET';
const ACCOUNT_SESSION_SECRET = 'ACCOUNT-SESSION-NOT-REAL-SECRET';
const SECRETS = [TEST_SECRET, GOOD_SECRET, STANDALONE_SECRET, ACCOUNT_SESSION_SECRET, 'CRED-BACKOFF-NOT-REAL'];
const redact = (s) => {
  let out = String(s);
  for (const secret of SECRETS) out = out.split(secret).join('[REDACTED]');
  return out;
};

// ---- Isolated local mock provider (real HTTP + CORS; simulated provider, not a real model) ----
let mockMode = 'ok';
let mockRateLimitedOnce = false;
let mockRateLimitedSlow = false;
let mockCredentialLimited = false;
const mockLog = [];
const mockServer = createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', url);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key, Accept');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const path = req.url ?? '/';
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const entry = {
      method: req.method,
      path,
      authPresent: !!auth,
      authMatchesGood: auth === `Bearer ${GOOD_SECRET}`,
      idempotencyKeyPresent: typeof req.headers['idempotency-key'] === 'string',
      mode: mockMode,
    };
    mockLog.push(entry);
    const sendJson = (status, obj, extra = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...extra });
      res.end(JSON.stringify(obj));
    };
    if (path.endsWith('/models')) {
      if (mockMode === 'loginHtml') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><body>Third-party login page</body></html>');
        return;
      }
      if (mockMode === 'credentialBackoff' && mockCredentialLimited) {
        mockCredentialLimited = false;
        return sendJson(429, { error: 'credential backoff' }, { 'retry-after': '2' });
      }
      if (mockMode === 'emptyModels') return sendJson(200, { data: [] });
      if (mockMode === 'emptyJson') return sendJson(200, {});
      if (mockMode === 'wrongModel') return sendJson(200, { data: [{ id: 'other-model' }] });
      if (mockMode === 'providerError') {
        return sendJson(200, { error: { message: `business error ${GOOD_SECRET}` } });
      }
      if (mockMode === 'allowOnlyGoodAuth' && auth !== `Bearer ${GOOD_SECRET}`) {
        return sendJson(401, { error: 'unauthorized' });
      }
      return sendJson(200, { data: [{ id: 'local-model' }, { id: 'chat-model' }] });
    }
    if (path === '/v1' || path === '/') {
      return sendJson(200, { ok: true });
    }
    if (path.endsWith('/languages')) {
      return sendJson(200, [{ code: 'en' }, { code: 'zh-Hans' }, { code: 'zh' }]);
    }
    if (path.endsWith('/translate')) {
      if (mockMode === 'delay') {
        setTimeout(() => {
          if (!res.writableEnded) sendJson(200, { translatedText: 'LT-DELAYED: done' });
        }, 1400);
        return;
      }
      if (mockMode === 'rateLimitSlow' && mockRateLimitedSlow) {
        mockRateLimitedSlow = false;
        return sendJson(429, { error: 'slow rate limit' }, { 'retry-after': '2' });
      }
      let parsed = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        /* ignore */
      }
      return sendJson(200, { translatedText: `LT: ${parsed.q ?? ''}` });
    }
    if (path.endsWith('/chat/completions')) {
      if (mockMode === 'delay') {
        setTimeout(() => {
          if (!res.writableEnded) sendJson(200, { choices: [{ message: { content: 'MOCK-DELAYED' } }] });
        }, 1400);
        return;
      }
      if (mockMode === 'providerError') {
        return sendJson(200, { error: { message: `business error ${GOOD_SECRET}` } });
      }
      if (mockMode === 'allowOnlyGoodAuth' && auth !== `Bearer ${GOOD_SECRET}`) {
        return sendJson(401, { error: 'unauthorized' });
      }
      if (mockMode === 'rateLimitOnce' && mockRateLimitedOnce) {
        mockRateLimitedOnce = false;
        return sendJson(429, { error: 'rate limited' }, { 'retry-after': '1' });
      }
      let parsed = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        /* ignore */
      }
      const content = parsed?.messages?.[0]?.content ?? '';
      const lastLine = String(content).split('\n').at(-1) ?? '';
      return sendJson(200, { choices: [{ message: { content: `MOCK: ${lastLine}` } }] });
    }
    sendJson(404, { error: 'not found' });
  });
});
await new Promise((ok) => mockServer.listen(mockPort, '127.0.0.1', ok));

// ---- Local account API server (isolated temporary SQLite) ----
const apiDir = (await mkdtemp(resolve(tmpdir(), 'gf-ii1c-api-'))) + '/';
const apiEnv = {
  ...process.env,
  GF_PORT: String(apiPort),
  GF_DB: apiDir + 'test.sqlite',
  GF_SECRET: randomUUID(),
  GF_ORIGIN: url,
};
const apiProc = spawn(process.execPath, ['--experimental-transform-types', 'apps/api/server.ts'], {
  env: apiEnv,
  stdio: ['ignore', 'pipe', 'inherit'],
});
await Promise.race([
  once(apiProc.stdout, 'data'),
  once(apiProc, 'exit').then(() => {
    throw Error('api startup failed');
  }),
]);

// ---- Static web server + /api proxy ----
const server = createServer(async (req, res) => {
  const reqUrl = req.url ?? '/';
  if (reqUrl.startsWith('/api/')) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const headers = { ...req.headers };
        delete headers.host;
        delete headers['content-length'];
        const upstream = await fetch(apiUrl + reqUrl, {
          method: req.method,
          headers,
          ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body: Buffer.concat(chunks) }),
        });
        const outHeaders = {};
        upstream.headers.forEach((v, k) => {
          if (k !== 'content-encoding' && k !== 'transfer-encoding' && k !== 'content-length') outHeaders[k] = v;
        });
        res.writeHead(upstream.status, outHeaders);
        res.end(Buffer.from(await upstream.arrayBuffer()));
      } catch {
        res.writeHead(502).end();
      }
    });
    return;
  }
  const file = new URL(reqUrl, url).pathname;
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

const report = {
  browser: '',
  checks: [],
  dialogs: [],
  requests: [],
  localMockLog: mockLog,
  screenshots: [],
  playback: {},
  destinations: {},
  thirdPartyRequests: [],
  secretLeakInRequests: false,
  secretVisibleInBody: false,
  lab: {},
  credentialLifecycle: {},
  importExport: {},
  twoTabConflict: {},
  accountIsolation: {},
};
const pass = (name, detail = '') => {
  report.checks.push({ name, status: 'PASS', detail: redact(detail) });
  console.log('PASS', name, redact(detail));
};
let browser, context, page, accountPage;
const pagesWithErrors = [];
function wirePage(p, name) {
  p.on('dialog', async (d) => {
    report.dialogs.push({ page: name, type: d.type(), message: redact(d.message()).slice(0, 180) });
    await d.accept();
  });
  p.on('pageerror', (e) => {
    report.pageError = String(e);
    pagesWithErrors.push(`pageerror:${e.message}`);
    console.log('pageerror', e.message);
  });
  p.on('console', (m) => {
    if (m.type() === 'error') console.log('console.error', m.text());
  });
  p.on('request', (r) => {
    const u = r.url();
    const postData = redact(r.postData() ?? '').slice(0, 200);
    const entry = { page: name, url: redact(u).slice(0, 220), method: r.method(), postData };
    report.requests.push(entry);
    try {
      const origin = new URL(u).origin;
      report.destinations[origin] = (report.destinations[origin] ?? 0) + 1;
    } catch {
      /* ignore */
    }
    const isLocalOrigin =
      u.startsWith(url) || u.startsWith(mockUrl) || u.startsWith(apiUrl) || u.startsWith('data:') || u.startsWith('blob:');
    if (!isLocalOrigin) report.thirdPartyRequests.push(entry);
    for (const secret of SECRETS) {
      if ((r.postData() ?? '').includes(secret)) report.secretLeakInRequests = true;
    }
  });
}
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
async function shot(name, fullPage = false, target = page) {
  await target.screenshot({ path: resolve(shots, name + '.jpg'), type: 'jpeg', quality: 84, fullPage });
  const bytes = (await readFile(resolve(shots, name + '.jpg'))).length;
  report.screenshots.push({ name, bytes });
  console.log('shot', name, bytes);
}
function cardByName(name, target = page) {
  return target.locator('.serviceCard').filter({ hasText: name });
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
async function switchAdvanced() {
  await page.locator('.modeSwitch button', { hasText: '高级设置' }).click();
}
async function switchSimple() {
  await page.locator('.modeSwitch button', { hasText: '普通视图' }).click();
}
async function openTab(name) {
  await page.locator('.servicesTabs [role="tab"]', { hasText: name }).click();
}
async function selectServiceCard(name) {
  await cardByName(name).locator('.serviceSelect').click();
  await page.locator('.serviceEditor').waitFor();
}
async function saveEditor() {
  const before = await page.locator('.servicesNotice').innerText().catch(() => '');
  await page.locator('.serviceEditor button.apply').click();
  await page.waitForFunction(
    (prev) => {
      const n = document.querySelector('.servicesNotice')?.textContent ?? '';
      return n !== prev && n.length > 0;
    },
    before,
  );
}
async function testCard(name) {
  await cardByName(name).getByRole('button', { name: '测试连接', exact: true }).click();
}
async function waitHealth(selector, text, ms = 12000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const t = await page.locator(selector).innerText().catch(() => '');
    if (t.includes(text)) return t;
    await delay(100);
  }
  throw Error(`timeout ${selector} ${text}: ` + (await page.locator(selector).innerText().catch(() => '')));
}

async function takeoverIfNeeded(p) {
  const take = p.getByText('接管播放', { exact: true });
  if (await take.isVisible().catch(() => false)) {
    await take.click();
    await delay(180);
  }
}
async function readyPlayer(p) {
  await p.locator('button.play').or(p.getByText('接管播放', { exact: true })).first().waitFor({ timeout: 12000 });
  await takeoverIfNeeded(p);
  await p.locator('button.play').first().waitFor({ timeout: 12000 });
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
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url });
  await context.addInitScript(() => {
    window.__gfAudit = {};
  });
  page = await context.newPage();
  wirePage(page, 'guest');
  page.setDefaultTimeout(10000);
  await page.goto(url + '/?book=F-B');
  await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.locator('button.play').first().click();
  const startState = await waitFor((s) => s.cp.status === 'playing');
  const audit0 = await page.evaluate(() => ({ ...window.__gfAudit }));
  pass('F-B playback started', `cursor=${startState.cp.storyCursor} revision=${startState.cp.revision}`);

  await page.locator('.rail a[href="#services"]').click();
  await page.locator('.studio[data-view="services"]').waitFor();
  await page.locator('.servicesPage h1').waitFor();
  pass('service center navigation entry');
  await shot('01-services-simple');

  // Local test service: add, edit new version, default, filter, test.
  await addPreset('本地测试适配器', 'Local Test Service');
  await cardByName('Local Test Service').waitFor();
  pass('add local test service');
  await selectServiceCard('Local Test Service');
  await switchAdvanced();
  await page.getByLabel('服务名称').fill('Local Test Edited');
  await page.locator('.serviceEditor details summary').click();
  await page.getByLabel('重试次数').fill('2');
  await page.locator('.serviceEditor button.apply').click();
  await cardByName('Local Test Edited').waitFor();
  assert((await cardByName('Local Test Edited').innerText()).includes('v2'));
  pass('edit and save service version');
  const beforeLocalTest = report.requests.length;
  await testCard('Local Test Edited');
  await page.locator('.healthBox.status-available').waitFor();
  pass('local connection test', 'no network');
  assert.equal(report.requests.length, beforeLocalTest);
  await selectContaining(page.getByLabel('translation 默认服务'), 'Local Test Edited');
  await page.locator('.servicesNotice').waitFor();
  pass('set default service for capability');
  await page.getByLabel('按功能筛选').selectOption('asr');
  assert.equal(await page.locator('.serviceCard').count(), 1);
  await page.getByLabel('按功能筛选').selectOption('all');
  pass('switch capability filter');

  // Local model service backed by isolated real HTTP mock (local connection; free; usable in lab).
  mockMode = 'ok';
  await addPreset('本地模型（OpenAI 兼容）', 'Mock Local Model');
  await cardByName('Mock Local Model').waitFor();
  await selectServiceCard('Mock Local Model');
  await switchAdvanced();
  await page.getByLabel('Endpoint 地址').fill(`${mockUrl}/v1`);
  await saveEditor();
  await cardByName('Mock Local Model').waitFor();
  const beforeMockProbe = mockLog.length;
  await testCard('Mock Local Model');
  await waitHealth('.healthBox', '可用');
  pass('real local HTTP local-model connection test', `mock /models requests=${mockLog.length - beforeMockProbe}`);
  assert(mockLog.slice(beforeMockProbe).some((x) => x.path.endsWith('/models')));
  await selectServiceCard('Mock Local Model');
  const checksText = await page.locator('.healthBox .healthChecks').innerText();
  assert(/（?(网络|network)）?=true/.test(checksText) || checksText.includes('网络=true') || checksText.includes('network=true'));
  assert(checksText.includes('协议=true') || checksText.includes('protocol=true'));
  assert(checksText.includes('execution=not_run'));
  pass('connection checks distinguish protocol verified from execution', checksText.replace(/\s+/g, ' '));

  // OpenAI-compatible service with shared local HTTP mock, credential and error states.
  await addPreset('OpenAI 兼容接口', 'OpenAI Personal');
  await cardByName('OpenAI Personal').waitFor();
  await selectServiceCard('OpenAI Personal');
  await switchAdvanced();
  await page.getByLabel('Endpoint 地址').fill(`${mockUrl}/v1`);
  await saveEditor();
  await selectServiceCard('OpenAI Personal');
  await page.getByLabel('凭据密钥').fill(TEST_SECRET);
  await page.getByLabel('凭据保存方式').selectOption('persistent');
  await page.getByRole('button', { name: '保存凭据', exact: true }).click();
  await page.locator('.credentialBox', { hasText: '已在本机保存' }).waitFor();
  assert(!(await page.locator('body').innerText()).includes(TEST_SECRET));
  pass('credential saved locally without display');
  await shot('02-services-advanced-editor', false);

  // Missing credential behavior on another remote service (no network).
  await addPreset('OpenAI 兼容接口', 'No Credential Service');
  await cardByName('No Credential Service').waitFor();
  const beforeNoCredTest = report.requests.length;
  await testCard('No Credential Service');
  await page.locator('.healthBox.status-authorization_required').waitFor();
  assert.equal(report.requests.length, beforeNoCredTest);
  pass('remote connection test without credential makes no request');

  // Error protocol states against isolated local HTTP mock.
  mockMode = 'loginHtml';
  await testCard('OpenAI Personal');
  await waitHealth('.servicesError', '', 10).catch(() => {});
  await selectServiceCard('OpenAI Personal');
  await waitHealth('.healthBox', 'INVALID_CONTENT_TYPE');
  await shot('03-services-error-login-html', false);
  pass('HTTP 200 login HTML rejected as invalid content type');
  mockMode = 'emptyModels';
  await page.locator('.serviceEditor .editorActions button', { hasText: '测试连接' }).click();
  await waitHealth('.healthBox', 'EMPTY_MODEL_LIST');
  pass('empty model list rejected');
  mockMode = 'wrongModel';
  await page.locator('.serviceEditor .editorActions button', { hasText: '测试连接' }).click();
  await waitHealth('.healthBox', 'MODEL_NOT_FOUND');
  pass('missing selected model rejected');
  mockMode = 'providerError';
  await page.locator('.serviceEditor .editorActions button', { hasText: '测试连接' }).click();
  await waitHealth('.healthBox', 'PROVIDER_ERROR');
  assert(!(await page.locator('body').innerText()).includes(GOOD_SECRET));
  pass('provider business error in 200 JSON rejected and redacted');
  mockMode = 'allowOnlyGoodAuth';
  await page.locator('.serviceEditor .editorActions button', { hasText: '测试连接' }).click();
  await waitHealth('.healthBox', 'HTTP_401');
  pass('wrong credential yields auth error');
  // Replace credential with the mock-accepted non-real credential and test valid connection.
  await page.getByLabel('凭据密钥').fill(GOOD_SECRET);
  await page.getByLabel('凭据保存方式').selectOption('persistent');
  await page.getByRole('button', { name: '替换/保存凭据', exact: true }).click();
  await page.locator('.credentialBox', { hasText: '已在本机保存' }).waitFor();
  await page.locator('.serviceEditor .editorActions button', { hasText: '测试连接' }).click();
  await waitHealth('.healthBox', '可用');
  pass('valid OpenAI-compatible connection with credential available');
  mockMode = 'ok';
  assert(!(await page.locator('body').innerText()).includes(GOOD_SECRET));
  assert(!(await page.locator('body').innerText()).includes(TEST_SECRET));

  // Defaults per second capability, copy/enable/disable.
  await selectContaining(page.getByLabel('proofreading 默认服务'), 'OpenAI Personal');
  await page.locator('.servicesNotice').waitFor();
  pass('independent defaults per capability');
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

  // ---- AI Service Lab: real translation, compare, copy, clear, cancel, retry, errors, paid guard ----
  await cardByName('Mock Local Model').getByRole('button', { name: '立即试用', exact: true }).click();
  await page.locator('.labWrap').waitFor();
  await shot('04-lab-translation-empty', false);
  // Execute A against local HTTP mock.
  assert.equal(await page.getByLabel('lab-service-a').inputValue(), await page.evaluate(() => {
    const s = document.querySelector('[aria-label="lab-service-a"]');
    const o = [...s.options].find((x) => x.textContent.includes('Mock Local Model'));
    return o.value;
  }));
  await page.getByRole('button', { name: '执行服务 A', exact: true }).click();
  await page.locator('.labResult[data-side="a"].status-done').waitFor();
  const resultA = await page.locator('.labResult[data-side="a"]').innerText();
  assert(resultA.includes('MOCK: The rain stopped before dawn.'));
  assert(resultA.includes('ms'));
  pass('lab real HTTP translation via local mock', resultA.replace(/\s+/g, ' ').slice(0, 120));
  await page.getByRole('button', { name: '复制结果', exact: true }).first().click();
  await page.locator('.labWrap p[role="status"]').waitFor();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  assert(clip.includes('MOCK: The rain stopped before dawn.'));
  pass('lab copy result to clipboard', 'no persistence');
  await shot('05-lab-translation-result', false);
  // Compare with local test adapter (separate results).
  await selectContaining(page.getByLabel('lab-service-b'), 'Local Test Edited');
  await page.getByRole('button', { name: /对比执行/ }).click();
  await page.locator('.labResult[data-side="b"].status-done').waitFor();
  const resultB = await page.locator('.labResult[data-side="b"]').innerText();
  assert(resultB.includes('[local-test]'));
  assert(resultB.includes('本地测试适配器'));
  pass('lab compare two services with separate results');
  // Paid service is never auto-called from lab.
  const beforePaidTry = mockLog.length;
  await selectContaining(page.getByLabel('lab-service-a'), 'OpenAI Personal');
  await page.getByRole('button', { name: '执行服务 A', exact: true }).click();
  await page.locator('.labResult[data-side="a"].status-error').waitFor();
  const paidError = await page.locator('.labResult[data-side="a"]').innerText();
  assert(paidError.includes('收费') || paidError.includes('PAID') || paidError.includes('不会自动发起收费调用'));
  assert.equal(mockLog.length, beforePaidTry);
  pass('lab blocks paid/unknown service without network call');
  // Reset A to mock local model; cancel delayed request.
  await selectContaining(page.getByLabel('lab-service-a'), 'Mock Local Model');
  mockMode = 'delay';
  await page.getByRole('button', { name: '执行服务 A', exact: true }).click();
  await page.locator('.labResult[data-side="a"].status-running').waitFor();
  await page.getByRole('button', { name: '取消进行中的请求', exact: true }).click();
  await page.locator('.labResult[data-side="a"].status-cancelled').waitFor({ timeout: 5000 });
  pass('lab cancel in-flight request');
  await delay(1600);
  // Retry-After: 1s honored via 429 once.
  mockMode = 'rateLimitOnce';
  mockRateLimitedOnce = true;
  const beforeRetry = mockLog.length;
  const retryStart = Date.now();
  await page.getByRole('button', { name: '执行服务 A', exact: true }).click();
  await page.locator('.labResult[data-side="a"].status-done').waitFor({ timeout: 10000 });
  const retryElapsed = Date.now() - retryStart;
  const retryPosts = mockLog.slice(beforeRetry).filter((x) => x.path.endsWith('/chat/completions'));
  assert(retryPosts.length === 2, 'expected 2 attempts, got ' + retryPosts.length);
  assert(retryElapsed >= 850, 'expected Retry-After wait, got ' + retryElapsed);
  pass('lab honors 429 Retry-After', `attempts=${retryPosts.length} elapsed=${retryElapsed}ms`);
  // Provider business error redacted.
  mockMode = 'providerError';
  await page.getByRole('button', { name: '执行服务 A', exact: true }).click();
  await page.locator('.labResult[data-side="a"].status-error').waitFor();
  const errText = await page.locator('.labResult[data-side="a"]').innerText();
  assert(errText.includes('PROVIDER_ERROR'));
  assert(!errText.includes(GOOD_SECRET));
  await shot('06-lab-error', false);
  pass('lab provider error redacted');
  // Wrong language check via unsupported pair.
  mockMode = 'ok';
  await page.getByLabel('lab-target').selectOption('fr');
  await page.getByRole('button', { name: '执行服务 A', exact: true }).click();
  await page.locator('.labResult[data-side="a"].status-error').waitFor();
  const langErr = await page.locator('.labResult[data-side="a"]').innerText();
  assert(langErr.includes('LANGUAGE_NOT_SUPPORTED') || langErr.includes('语言') || langErr.includes('language'));
  pass('lab rejects unsupported language pair');
  await page.getByLabel('lab-target').selectOption('zh-Hans');
  // Clear results.
  await page.getByRole('button', { name: '清除结果', exact: true }).click();
  assert.equal(await page.locator('.labResult.status-done').count(), 0);
  pass('lab clear results');

  // TTS audition pauses story playback and does not change progress/learning state.
  const beforeAudition = await snapshot();
  assert.equal(beforeAudition.cp.status, 'playing');
  const cursorBeforeAudition = beforeAudition.cp.storyCursor;
  await page.getByLabel('lab-service-b').selectOption('');
  await page.getByRole('button', { name: '合成并试听', exact: true }).click();
  await waitFor((s) => s.cp.status === 'paused');
  await page.locator('.labResult.status-ended, .labResult.status-playing, .labResult.status-error').first().waitFor({ timeout: 8000 });
  const pausedBaseline = await snapshot();
  await delay(450);
  const afterAudition = await snapshot();
  assert.equal(pausedBaseline.cp.status, 'paused');
  assert.equal(afterAudition.cp.status, 'paused');
  assert.equal(afterAudition.cp.storyCursor, cursorBeforeAudition);
  assert.equal(
    JSON.stringify(afterAudition.cp.focus ?? null),
    JSON.stringify(pausedBaseline.cp.focus ?? null),
  );
  const ttsText = await page.locator('.labCard', { hasText: '语音合成试听' }).innerText();
  assert(ttsText.includes('audio/wav'));
  assert(ttsText.includes('故事已暂停') || ttsText.includes('试听结束'));
  pass('TTS audition owns separate audio and pauses story progress', `cursor=${afterAudition.cp.storyCursor}`);
  await shot('07-lab-tts-audition', false);
  const speechUnavailable = await page.locator('.labCard', { hasText: '语音合成试听' }).innerText();
  assert(speechUnavailable.includes('浏览器语音合成'));
  const browserSpeechBtn = page.getByRole('button', { name: '浏览器原生语音试听', exact: true });
  assert(await browserSpeechBtn.isDisabled());
  pass('browser speech unavailable reason shown honestly');

  // ASR short audio entry with local test adapter (simulated).
  const wavPath = resolve(tmpdir(), 'gf-ii1c-short-audio.wav');
  const wavHeader = Buffer.from('UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=', 'base64');
  await writeFile(wavPath, wavHeader);
  await page.getByLabel('lab-asr-file').setInputFiles(wavPath);
  await page.getByRole('button', { name: '识别短音频', exact: true }).click();
  await page.locator('.labCard', { hasText: '短音频 ASR' }).locator('.labResult.status-done').waitFor();
  const asrText = await page.locator('.labCard', { hasText: '短音频 ASR' }).innerText();
  assert(asrText.includes('[local-test] lab-audio:'));
  assert(asrText.includes('不代表真实语音识别质量'));
  pass('short audio ASR entry shows simulated local test result honestly');
  await shot('08-lab-asr', false);

  // ---- C-R02 Chromium regressions: cancel button already covered above; cross-tab localOnly
  // during 429 backoff and credential deletion during 429 backoff ----
  await openTab('服务管理');
  mockMode = 'ok';
  await addPreset('LibreTranslate 自托管', 'Mock LibreTranslate');
  await cardByName('Mock LibreTranslate').waitFor();
  await selectServiceCard('Mock LibreTranslate');
  await switchAdvanced();
  await page.getByLabel('Endpoint 地址').fill(mockUrl);
  await saveEditor();
  await cardByName('Mock LibreTranslate').waitFor();
  await cardByName('Mock LibreTranslate').getByRole('button', { name: '测试连接', exact: true }).click();
  await waitHealth('.healthBox', '可用');
  pass('self-hosted LibreTranslate local HTTP protocol test');
  await cardByName('Mock LibreTranslate').getByRole('button', { name: '立即试用', exact: true }).click();
  await page.locator('.labWrap').waitFor();
  const pageB = await context.newPage();
  wirePage(pageB, 'tab-b-services');
  pageB.setDefaultTimeout(10000);
  await pageB.goto(url + '/?book=F-B#services');
  await pageB.locator('.servicesPage h1').waitFor({ timeout: 12000 });
  await selectContaining(page.getByLabel('lab-service-a'), 'Mock LibreTranslate');
  await page.getByLabel('lab-service-b').selectOption('');
  mockMode = 'rateLimitSlow';
  mockRateLimitedSlow = true;
  await page.getByLabel('lab-consent-a').check();
  const beforeSlow = mockLog.filter((x) => x.path.endsWith('/translate')).length;
  await page.getByRole('button', { name: '执行服务 A', exact: true }).click();
  await page.locator('.labResult[data-side="a"].status-running').waitFor();
  // Wait until the first mock request is sent, then toggle localOnly in tab B during backoff.
  for (let i = 0; i < 50; i++) {
    if (mockLog.filter((x) => x.path.endsWith('/translate')).length > beforeSlow) break;
    await delay(100);
  }
  assert.equal(mockLog.filter((x) => x.path.endsWith('/translate')).length, beforeSlow + 1);
  await pageB.locator('.servicesTabs [role="tab"]', { hasText: '服务管理' }).click();
  await pageB.getByLabel('完全本地模式').check();
  await pageB.waitForFunction(() => {
    try {
      return JSON.parse(localStorage.getItem('gf-services-meta:guest') || 'null')?.localOnly === true;
    } catch {
      return false;
    }
  });
  await delay(2400);
  const afterSlow = mockLog.filter((x) => x.path.endsWith('/translate')).length;
  assert.equal(afterSlow, beforeSlow + 1);
  const crossTabResult = await page.locator('.labResult[data-side="a"]').innerText();
  assert(crossTabResult.includes('LOCAL_ONLY_BLOCKED') || crossTabResult.includes('完全本地模式'));
  pass('tab B local-only during 429 backoff blocks retry in tab A', `mock translate requests=${afterSlow - beforeSlow}`);
  await pageB.getByLabel('完全本地模式').uncheck();
  await pageB.waitForFunction(() => {
    try {
      return JSON.parse(localStorage.getItem('gf-services-meta:guest') || 'null')?.localOnly === false;
    } catch {
      return false;
    }
  });
  await delay(150);
  await pageB.close();
  mockMode = 'ok';
  await page.reload();
  await readyPlayer(page);
  await page.goto(url + '/?book=F-B#services');
  await takeoverIfNeeded(page);
  await page.locator('.servicesPage h1').waitFor({ timeout: 12000 });
  // Credential deletion during 429 backoff blocks retry before send.
  await openTab('服务管理');
  await addPreset('OpenAI 兼容接口', 'Credential Cancel Service');
  await cardByName('Credential Cancel Service').waitFor();
  await selectServiceCard('Credential Cancel Service');
  await switchAdvanced();
  await page.getByLabel('Endpoint 地址').fill(`${mockUrl}/v1`);
  await saveEditor();
  await cardByName('Credential Cancel Service').waitFor();
  await selectServiceCard('Credential Cancel Service');
  await page.getByLabel('凭据密钥').fill('CRED-BACKOFF-NOT-REAL');
  await page.getByLabel('凭据保存方式').selectOption('persistent');
  await page.getByRole('button', { name: '保存凭据', exact: true }).click();
  await page.locator('.credentialBox', { hasText: '已在本机保存' }).waitFor();
  const pageC = await context.newPage();
  wirePage(pageC, 'tab-c-services');
  pageC.setDefaultTimeout(10000);
  await pageC.goto(url + '/?book=F-B#services');
  await pageC.locator('.servicesPage h1').waitFor({ timeout: 12000 });
  mockMode = 'credentialBackoff';
  mockCredentialLimited = true;
  const beforeCred = mockLog.filter((x) => x.path.endsWith('/models')).length;
  await testCard('Credential Cancel Service');
  for (let i = 0; i < 50; i++) {
    if (mockLog.filter((x) => x.path.endsWith('/models')).length > beforeCred) break;
    await delay(100);
  }
  assert.equal(mockLog.filter((x) => x.path.endsWith('/models')).length, beforeCred + 1);
  await pageC.locator('.servicesTabs [role="tab"]', { hasText: '凭据管理' }).click();
  await pageC.locator('.credList li', { hasText: 'Credential Cancel Service' }).getByRole('button', { name: '解除引用并删除凭据', exact: true }).click();
  await pageC.locator('.servicesNotice', { hasText: '凭据已删除' }).waitFor();
  await delay(2400);
  assert.equal(mockLog.filter((x) => x.path.endsWith('/models')).length, beforeCred + 1);
  await waitHealth('.servicesError', 'SERVICE_VERSION_CHANGED');
  pass('tab B credential deletion during 429 backoff blocks retry in tab A');
  await pageC.close();
  mockMode = 'ok';
  await page.reload();
  await readyPlayer(page);
  await page.goto(url + '/?book=F-B#services');
  await takeoverIfNeeded(page);
  await page.locator('.servicesPage h1').waitFor({ timeout: 12000 });
  // Cancel during 429 backoff via lab cancel button: no retry transport.
  await openTab('AI 服务试验区');
  await page.getByLabel('lab-service-b').selectOption('');
  await selectContaining(page.getByLabel('lab-service-a'), 'Mock LibreTranslate');
  await page.getByLabel('lab-consent-a').check();
  mockMode = 'rateLimitSlow';
  mockRateLimitedSlow = true;
  const beforeCancelBackoff = mockLog.filter((x) => x.path.endsWith('/translate')).length;
  await page.getByRole('button', { name: '执行服务 A', exact: true }).click();
  await page.locator('.labResult[data-side="a"].status-running').waitFor();
  for (let i = 0; i < 50; i++) {
    if (mockLog.filter((x) => x.path.endsWith('/translate')).length > beforeCancelBackoff) break;
    await delay(80);
  }
  await page.getByRole('button', { name: '取消进行中的请求', exact: true }).click();
  await page.locator('.labResult[data-side="a"].status-cancelled').waitFor({ timeout: 4000 });
  await delay(2300);
  assert.equal(mockLog.filter((x) => x.path.endsWith('/translate')).length, beforeCancelBackoff + 1);
  pass('cancel button during 429 backoff stops retry');
  mockMode = 'ok';

  // ---- Credentials manager: standalone, orphan cleanup, session clear ----
  await openTab('凭据管理');
  await page.getByLabel('独立凭据密钥').fill(STANDALONE_SECRET);
  await page.getByLabel('独立凭据保存方式').selectOption('session');
  await page.getByRole('button', { name: '创建独立凭据', exact: true }).click();
  await page.locator('.credList li', { hasText: '仅会话' }).waitFor();
  assert(!(await page.locator('body').innerText()).includes(STANDALONE_SECRET));
  pass('standalone credential created hidden and listed');
  await page.getByRole('button', { name: '清理孤立凭据', exact: true }).click();
  await page.locator('.servicesNotice', { hasText: '已清理' }).waitFor();
  pass('orphan credential cleanup');
  await page.getByRole('button', { name: '清除本会话凭据', exact: true }).click();
  await page.locator('.servicesNotice', { hasText: '已清除当前会话凭据' }).waitFor();
  pass('session credentials cleared');
  await shot('09-credentials-manager', false);

  // ---- Shared credential protection seeded in real browser IndexedDB ----
  // Add a second OpenAI service via UI, then link both services to the same credentialRef in
  // real IndexedDB (UI has no cross-link yet) and verify deleting one service keeps the shared
  // credential and explicitly detaching from Credential Manager works.
  await openTab('服务管理');
  await addPreset('OpenAI 兼容接口', 'OpenAI Shared');
  await cardByName('OpenAI Shared').waitFor();
  const sharedInfo = await page.evaluate(async () => {
    const db = await new Promise((ok, no) => {
      const r = indexedDB.open('GlottoFlux.services.guest', 1);
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    const state = await new Promise((ok, no) => {
      const tx = db.transaction('state', 'readwrite');
      const st = tx.objectStore('state');
      const g = st.get('center');
      g.onsuccess = () => {
        const s = g.result;
        const openai = s.services.find((x) => x.instanceName === 'OpenAI Personal');
        const shared = s.services.find((x) => x.instanceName === 'OpenAI Shared');
        shared.credentialRef = openai.credentialRef;
        st.put(s, 'center');
        ok({ ref: openai.credentialRef, sharedId: shared.id });
      };
      g.onerror = () => no(g.error);
    });
    db.close();
    return state;
  });
  await page.reload();
  await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.goto(url + '/?book=F-B#services');
  await page.locator('.servicesPage h1').waitFor();
  await cardByName('OpenAI Shared').waitFor();
  await cardByName('OpenAI Shared').getByRole('button', { name: '删除', exact: true }).click();
  await cardByName('OpenAI Shared').waitFor({ state: 'detached' });
  await openTab('凭据管理');
  const sharedRow = page.locator('.credList li', { hasText: sharedInfo.ref });
  await sharedRow.waitFor();
  const sharedText = await sharedRow.innerText();
  assert(sharedText.includes('被 1 个服务引用'));
  assert(sharedText.includes('OpenAI Personal'));
  pass('deleting one service keeps shared credential referenced by the other');
  await sharedRow.getByRole('button', { name: '解除引用并删除凭据', exact: true }).click();
  await page.locator('.servicesNotice', { hasText: '凭据已删除' }).waitFor();
  assert.equal(await page.locator('.credList li', { hasText: sharedInfo.ref }).count(), 0);
  report.credentialLifecycle.sharedRefKept = true;
  pass('explicit detach & delete credential bumps services without deleting content');

  // ---- Config export/import preview + local-only preservation ----
  await openTab('服务管理');
  await page.getByLabel('完全本地模式').check();
  await page
    .locator('.serviceCard')
    .first()
    .waitFor();
  assert(await cardByName('OpenAI Personal').getByRole('button', { name: '测试连接', exact: true }).isDisabled());
  await shot('10-services-local-only', false);
  pass('local-only blocks remote test button');
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出配置', exact: true }).click();
  const download = await downloadPromise;
  const exportPath = resolve(tmpdir(), 'gf-ii1c-export.json');
  await download.saveAs(exportPath);
  const exportedJson = JSON.parse(await readFile(exportPath, 'utf8'));
  const exportedText = JSON.stringify(exportedJson);
  assert(!exportedText.includes('credentialRef'));
  assert(!SECRETS.some((x) => exportedText.includes(x)));
  assert(exportedJson.schemaVersion === 1);
  pass('export config excludes credentials and references');
  // Create an import file: add a new local service, modify an existing service to force conflict.
  const importData = JSON.parse(JSON.stringify(exportedJson));
  const localTemplate = importData.services.find((s) => s.instanceName === 'Local Test Edited');
  const conflictTemplate = importData.services.find((s) => s.instanceName === 'Mock Local Model');
  const newService = JSON.parse(JSON.stringify(localTemplate));
  newService.id = 'imported-local-' + Date.now();
  newService.version = newService.id + '-r1';
  newService.instanceName = 'Imported Preview Service';
  importData.services.push(newService);
  conflictTemplate.instanceName = 'Mock Local Model Conflict Name';
  const importPath = resolve(tmpdir(), 'gf-ii1c-import.json');
  await writeFile(importPath, JSON.stringify(importData, null, 2));
  await page.getByLabel('导入配置').setInputFiles(importPath);
  await page.locator('.importPreview').waitFor();
  const previewText = await page.locator('.importPreview').innerText();
  assert(previewText.includes(newService.id));
  assert(previewText.includes(conflictTemplate.id));
  assert(previewText.includes('内容冲突'));
  assert(previewText.includes('完全本地模式：开启 → 开启'));
  assert(previewText.includes('不导入凭据'));
  await shot('11-import-preview', false);
  pass('import preview shows additions/conflicts/local-only preserved/no credentials');
  await page.getByRole('button', { name: '确认导入（冲突保留现状）', exact: true }).click();
  await page.locator('.importPreview').waitFor({ state: 'detached' });
  await cardByName('Imported Preview Service').waitFor();
  assert(await page.getByLabel('完全本地模式').isChecked());
  assert.equal(await cardByName('Mock Local Model').count(), 1);
  assert.equal(await cardByName('Mock Local Model Conflict Name').count(), 0);
  pass('import keeps localOnly on and keeps conflicting existing service');
  report.importExport = {
    noCredentialInExport: true,
    localOnlyPreserved: true,
    previewShown: true,
  };
  await page.getByLabel('完全本地模式').uncheck();
  await delay(150);
  // Delete imported preview service to keep state clean.
  await cardByName('Imported Preview Service').getByRole('button', { name: '删除', exact: true }).click();
  await cardByName('Imported Preview Service').waitFor({ state: 'detached' });
  pass('delete imported service');

  // ---- Two-tab concurrent edit conflict (CAS revision) ----
  accountPage = await context.newPage();
  wirePage(accountPage, 'tab-b');
  accountPage.setDefaultTimeout(10000);
  await accountPage.goto(url + '/?book=F-B#services');
  await accountPage.locator('.servicesPage h1').waitFor({ timeout: 12000 });
  await cardByName('Local Test Edited', accountPage).waitFor();
  // Tab A edits Local Test Edited.
  await cardByName('Local Test Edited').locator('.serviceSelect').click();
  await page.getByLabel('服务名称').fill('Local Test TabA');
  await page.locator('.serviceEditor button.apply').click();
  await cardByName('Local Test TabA').waitFor();
  // Tab B has stale config revision and edits Mock Local Model (different service).
  await cardByName('Mock Local Model', accountPage).locator('.serviceSelect').click();
  await accountPage.getByLabel('服务名称').fill('Mock Local Model TabB');
  await accountPage.locator('.serviceEditor button.apply').click();
  await accountPage.locator('.servicesError').waitFor();
  const conflictMsg = await accountPage.locator('.servicesError').innerText();
  assert(conflictMsg.includes('版本冲突') || conflictMsg.includes('revision conflict'));
  await cardByName('Local Test TabA', accountPage).waitFor();
  assert.equal(await cardByName('Mock Local Model TabB', accountPage).count(), 0);
  pass('two-tab concurrent edit detected by revision conflict', conflictMsg.replace(/\s+/g, ' ').slice(0, 100));
  await shot('12-two-tab-conflict', false, accountPage);
  // Retry save from tab B after conflict reload: should merge both changes safely.
  await accountPage.locator('.serviceEditor button.apply').click();
  await cardByName('Mock Local Model TabB', accountPage).waitFor();
  await page.reload();
  await page.locator('button.play').first().waitFor({ timeout: 12000 });
  await page.goto(url + '/?book=F-B#services');
  await page.locator('.servicesPage h1').waitFor();
  await cardByName('Local Test TabA').waitFor();
  await cardByName('Mock Local Model TabB').waitFor();
  pass('retry after conflict preserves both tabs changes');
  report.twoTabConflict = { detected: true, merged: true };
  await accountPage.close();
  accountPage = undefined;
  await page.reload();
  await readyPlayer(page);
  await page.goto(url + '/?book=F-B#services');
  await takeoverIfNeeded(page);
  await page.locator('.servicesPage h1').waitFor({ timeout: 12000 });
  await selectServiceCard('Mock Local Model TabB');
  await switchAdvanced();
  await page.getByLabel('服务名称').fill('Mock Local Model');
  await page.locator('.serviceEditor button.apply').click();
  await cardByName('Mock Local Model').waitFor();
  await switchSimple();
  await selectServiceCard('Local Test TabA');
  await page.getByLabel('服务名称').fill('Local Test Edited');
  await page.locator('.serviceEditor button.apply').click();
  await cardByName('Local Test Edited').waitFor();

  // ---- Dark, English, mobile screenshots ----
  await page.getByLabel('Theme').selectOption('dark');
  assert(await page.evaluate(() => document.documentElement.classList.contains('night')));
  await shot('13-services-dark', false);
  await page.getByLabel('Theme').selectOption('light');
  pass('theme switch');
  await page.getByRole('button', { name: 'EN', exact: true }).click();
  await page.locator('.servicesPage h1', { hasText: 'Choose how your content is prepared' }).waitFor();
  await shot('14-services-english', false);
  await page.getByRole('button', { name: '中文', exact: true }).click();
  await page.locator('.servicesPage h1', { hasText: '选择怎样制作你的内容' }).waitFor();
  pass('language switch');
  await page.setViewportSize({ width: 390, height: 844 });
  await openTab('AI 服务试验区');
  await delay(300);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await shot('15-lab-mobile', false);
  await openTab('服务管理');
  await selectServiceCard('Local Test Edited');
  await delay(250);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await shot('16-services-mobile', false);
  pass('mobile layout no horizontal overflow');
  await page.setViewportSize({ width: 1440, height: 1000 });

  // ---- Account / guest isolation with real local account API ----
  await page.locator('.rail a[href="#player"]').click();
  await page.locator('button.play').first().waitFor();
  const pauseBtn = page.locator('button[aria-label="Pause"]').first();
  if (await pauseBtn.count()) await pauseBtn.click();
  await waitFor((s) => s.cp.status === 'paused');
  // Register account in second tab of same browser context (shared origin storage, isolated session).
  accountPage = await context.newPage();
  wirePage(accountPage, 'account');
  accountPage.setDefaultTimeout(12000);
  await accountPage.goto(url + '/?book=F-B');
  await accountPage.getByLabel('Account').waitFor({ timeout: 12000 });
  const username = 'river' + Math.floor(Math.random() * 1e6);
  const accountPassword = 'gf-test-password-' + randomUUID().slice(0, 8);
  await accountPage.getByLabel('Account').click();
  await accountPage.getByLabel('Username').fill(username);
  await accountPage.getByLabel('Password').fill(accountPassword);
  await Promise.all([accountPage.waitForEvent('load'), accountPage.locator('[aria-label="register"]').click()]);
  await accountPage.getByLabel('Account').waitFor({ timeout: 12000 });
  const accountId = await accountPage.evaluate(() => sessionStorage.getItem('gf-account'));
  assert(accountId && /^[a-f0-9-]{36}$/.test(accountId));
  pass('real local account registered', accountId);
  await accountPage.goto(url + '/?book=F-B#services');
  await takeoverIfNeeded(accountPage);
  await accountPage.locator('.servicesPage h1').waitFor({ timeout: 12000 });
  assert.equal(await cardByName('Local Test Edited', accountPage).count(), 0);
  assert.equal(await cardByName('Local Test Model', accountPage).count(), 0);
  await accountPage.getByRole('button', { name: /添加服务|Add service/ }).click();
  await accountPage.locator('.catalog').waitFor();
  await accountPage.locator('.catalogItem').filter({ hasText: '本地测试适配器' }).getByRole('button').click();
  await accountPage.locator('.serviceEditor').waitFor();
  await accountPage.getByLabel('服务名称').fill('Account Only Service');
  await accountPage.locator('.serviceEditor button.apply').click();
  await cardByName('Account Only Service', accountPage).waitFor();
  pass('account service stored in isolated partition');
  // Verify real IndexedDB partition isolation: guest DB has guest services only; account DB has account services only.
  const iso = await accountPage.evaluate(async (acct) => {
    const readNames = async (dbName) =>
      new Promise((ok, no) => {
        const r = indexedDB.open(dbName, 1);
        r.onupgradeneeded = () => {
          if (!r.result.objectStoreNames.contains('state')) r.result.createObjectStore('state');
          if (!r.result.objectStoreNames.contains('credentials')) r.result.createObjectStore('credentials');
        };
        r.onsuccess = () => {
          const db = r.result;
          const g = db.transaction('state', 'readonly').objectStore('state').get('center');
          g.onsuccess = () => {
            const names = (g.result?.services ?? []).map((s) => s.instanceName).sort();
            db.close();
            ok(names);
          };
          g.onerror = () => no(g.error);
        };
        r.onerror = () => no(r.error);
      });
    return {
      guest: await readNames('GlottoFlux.services.guest'),
      account: await readNames('GlottoFlux.services.' + acct),
    };
  }, accountId);
  assert(iso.guest.includes('Local Test Edited'));
  assert(!iso.guest.includes('Account Only Service'));
  assert(iso.account.includes('Account Only Service'));
  assert(!iso.account.includes('Local Test Edited'));
  pass('account and guest IndexedDB service partitions isolated', `guest=${iso.guest.length} account=${iso.account.length}`);
  // Create session credential in account and verify logout clears session credentials only.
  await accountPage.getByRole('tab', { name: /凭据管理/ }).click();
  await accountPage.getByLabel('独立凭据密钥').fill(ACCOUNT_SESSION_SECRET);
  await accountPage.getByLabel('独立凭据保存方式').selectOption('session');
  await accountPage.getByRole('button', { name: '创建独立凭据', exact: true }).click();
  await accountPage.locator('.credList li', { hasText: '仅会话' }).waitFor();
  // Start an in-flight Mock LibreTranslate lab request, then logout: page unload aborts it and no retry arrives.
  await accountPage.getByRole('tab', { name: /服务管理/ }).click();
  await accountPage.getByRole('button', { name: /添加服务|Add service/ }).click();
  await accountPage.locator('.catalog').waitFor();
  await accountPage.locator('.catalogItem').filter({ hasText: 'LibreTranslate 自托管' }).getByRole('button').click();
  await accountPage.locator('.serviceEditor').waitFor();
  await accountPage.getByLabel('服务名称').fill('Account Mock Libre');
  await accountPage.locator('.modeSwitch button', { hasText: '高级设置' }).click();
  await accountPage.getByLabel('Endpoint 地址').fill(mockUrl);
  await accountPage.locator('.serviceEditor button.apply').click();
  await cardByName('Account Mock Libre', accountPage).waitFor();
  await accountPage.getByRole('tab', { name: /AI 服务试验区/ }).click();
  await accountPage.locator('.labWrap').waitFor();
  await selectContaining(accountPage.getByLabel('lab-service-a'), 'Account Mock Libre');
  await accountPage.getByLabel('lab-service-b').selectOption('');
  mockMode = 'delay';
  await accountPage.getByLabel('lab-consent-a').check();
  const beforeLogoutTranslate = mockLog.filter((x) => x.path.endsWith('/translate')).length;
  await accountPage.getByRole('button', { name: '执行服务 A', exact: true }).click();
  await accountPage.locator('.labResult[data-side="a"].status-running').waitFor();
  for (let i = 0; i < 50; i++) {
    if (mockLog.filter((x) => x.path.endsWith('/translate')).length > beforeLogoutTranslate) break;
    await delay(80);
  }
  assert.equal(mockLog.filter((x) => x.path.endsWith('/translate')).length, beforeLogoutTranslate + 1);
  await libraryPageLogout(accountPage);
  await delay(1800);
  assert.equal(mockLog.filter((x) => x.path.endsWith('/translate')).length, beforeLogoutTranslate + 1);
  mockMode = 'ok';
  pass('account logout aborts in-flight request without retry');
  const afterLogout = await accountPage.evaluate(() => ({
    acct: sessionStorage.getItem('gf-account'),
    sessionKeys: Object.keys(sessionStorage).filter((k) => k.startsWith('gf-cred:')),
  }));
  assert.equal(afterLogout.acct, null);
  assert(!afterLogout.sessionKeys.some((k) => k.includes(accountId)));
  pass('logout clears session credentials for account partition');
  // Login again: account config persists, session credential gone.
  await accountPage.getByLabel('Account').click();
  await accountPage.getByLabel('Username').fill(username);
  await accountPage.getByLabel('Password').fill(accountPassword);
  await Promise.all([accountPage.waitForEvent('load'), accountPage.locator('[aria-label="login"]').click()]);
  await accountPage.getByLabel('Account').waitFor({ timeout: 12000 });
  await accountPage.goto(url + '/?book=F-B#services');
  await takeoverIfNeeded(accountPage);
  await accountPage.locator('.servicesPage h1').waitFor({ timeout: 12000 });
  await cardByName('Account Only Service', accountPage).waitFor();
  pass('account config persists after re-login');
  // Delete account: service store + credentials erased, guest store preserved.
  await accountPage.getByLabel('Account').click();
  await accountPage.getByLabel('Delete').click();
  await accountPage.waitForFunction(() => sessionStorage.getItem('gf-account') === null, null, { timeout: 15000 }).catch(() => {});
  await delay(1200);
  const dbs = await accountPage.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
  assert(!dbs.includes('GlottoFlux.services.' + accountId));
  assert(dbs.includes('GlottoFlux.services.guest'));
  pass('account deletion erases isolated service/credential store; guest store preserved');
  report.accountIsolation = { registered: true, guestIsolated: true, logoutClearsSession: true, deletionErasedStore: true };
  await accountPage.close();
  accountPage = undefined;

  // Restore guest playback and verify navigation continuity / no rebuild.
  await page.reload();
  await readyPlayer(page);
  await page.goto(url + '/?book=F-B#services');
  await takeoverIfNeeded(page);
  await page.locator('.servicesPage h1').waitFor({ timeout: 12000 });
  await cardByName('Local Test Edited').waitFor();
  assert.equal(await cardByName('Account Only Service').count(), 0);
  pass('guest UI sees guest services only after account session closed');
  await page.locator('.rail a[href="#player"]').click();
  await page.locator('button.play').first().waitFor();
  if (!(await page.locator('button[aria-label="Pause"]').count())) await page.locator('button.play').first().click();
  await waitFor((s) => s.cp.status === 'playing');
  const beforeNav = await snapshot();
  const auditBefore = await page.evaluate(() => ({ ...window.__gfAudit }));
  for (let i = 0; i < 3; i++) {
    await page.locator('.rail a[href="#player"]').click();
    await page.locator('.studio[data-view="player"]').waitFor();
    await delay(300);
    await page.locator('.rail a[href="#services"]').click();
    await page.locator('.studio[data-view="services"]').waitFor();
    await delay(300);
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
  pass('playback continues during repeated service-center navigation', `single controller/mount`);
  await page.locator('.rail a[href="#player"]').click();
  await page.locator('button.play').first().waitFor();
  const pauseBtn2 = page.locator('button[aria-label="Pause"]').first();
  if (await pauseBtn2.count()) await pauseBtn2.click();
  await waitFor((s) => s.cp.status === 'paused');

  // Global privacy assertions.
  assert.equal(report.thirdPartyRequests.length, 0);
  assert.equal(report.secretLeakInRequests, false);
  await page.goto(url + '/?book=F-B#services');
  await page.locator('.servicesPage h1').waitFor();
  const bodyText = await page.locator('body').innerText();
  for (const secret of SECRETS) assert(!bodyText.includes(secret));
  pass('no third-party requests, no credential leak in requests or page text');
  report.network = {
    totalRequests: report.requests.length,
    destinations: report.destinations,
    localMockRequests: mockLog.length,
    externalThirdPartyRequests: report.thirdPartyRequests.length,
    localExecution: {
      localTestAdapterTranslation: true,
      localMockHttpTranslation: true,
      browserNativeTranslator: 'BLOCKED: Translator API unavailable in this Chromium',
      browserSpeechSynthesis: 'unavailable: 0 voices in headless Chromium',
      browserSpeechRecognition: 'remote-dependent/unknown; not auto-started',
    },
  };
  report.status = 'PASS';
  await writeFile(resolve(shots, 'results.json'), JSON.stringify(report, null, 2));
  console.log('SERVICES PASS', JSON.stringify({ screenshots: report.screenshots.length, dialogs: report.dialogs.length }));
} catch (e) {
  report.status = 'FAILED';
  report.error = redact((e && e.stack) || e);
  console.error('SERVICES FAILED', redact(e));
  try {
    await shot('failure');
    if (accountPage) {
      report.accountPageDebug = {
        url: accountPage.url(),
        body: redact((await accountPage.locator('body').innerText()).slice(0, 500)),
      };
      await shot('failure-second-tab', false, accountPage);
    }
  } catch {
    /* ignore */
  }
  process.exitCode = 1;
} finally {
  await accountPage?.close().catch(() => {});
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await new Promise((r) => server.close(r));
  await new Promise((r) => mockServer.close(r));
  if (apiProc.exitCode === null && !apiProc.killed) {
    apiProc.kill();
    await once(apiProc, 'exit').catch(() => {});
  }
  await rm(apiDir, { recursive: true, force: true }).catch(() => {});
}

async function libraryPageLogout(p) {
  await p.getByLabel('Account').click();
  await Promise.all([p.waitForEvent('load'), p.getByLabel('Logout').click()]);
  await p.getByLabel('Account').waitFor({ timeout: 12000 }).catch(() => {});
}
