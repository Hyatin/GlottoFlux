/**
 * Phase II-1A public direct-access probe (MyMemory + browser built-in capability check).
 * Offline by default: requires GF_DIRECT_PROBE=1 to make any network request.
 * Uses only fixed, original, public sample text; never reads local libraries or credentials.
 */
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';

if (process.env.GF_DIRECT_PROBE !== '1') {
  console.log(
    JSON.stringify({
      status: 'NOT RUN',
      reason: 'Network probe is opt-in; set GF_DIRECT_PROBE=1 to execute the public anonymous sample probe.',
    }),
  );
  process.exit(0);
}

const samples = [
  { id: 'en-zh-short', source: 'en', target: 'zh-CN', text: 'The rain stopped before dawn.' },
  { id: 'zh-en-short', source: 'zh-CN', target: 'en', text: '雨在黎明前停了。' },
  { id: 'ch1-s1', chapter: 'chapter-1', source: 'en', target: 'zh-CN', text: 'A small boat left the quiet harbor.' },
  { id: 'ch1-s2', chapter: 'chapter-1', source: 'en', target: 'zh-CN', text: 'The lanterns glowed on the water.' },
  { id: 'ch2-s1', chapter: 'chapter-2', source: 'en', target: 'zh-CN', text: 'By noon the wind turned west.' },
  { id: 'ch2-s2', chapter: 'chapter-2', source: 'en', target: 'zh-CN', text: 'The crew folded the sails and smiled.' },
];

const server = createServer((req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset="utf-8"><title>GlottoFlux direct probe</title><p>probe</p>');
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const origin = `http://127.0.0.1:${port}`;
let browser;
const report = {
  startedAt: new Date().toISOString(),
  explicitOptIn: true,
  origin,
  targetHost: 'api.mymemory.translated.net',
  credentialsSent: false,
  note: 'Fixed original public samples only; GET places text in the request URL.',
  requests: [],
  nativeBrowser: {},
};
try {
  const executablePath =
    process.env.GF_BROWSER_EXECUTABLE || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  await page.goto(origin + '/');
  report.browserVersion = browser.version();
  report.nativeBrowser = await page.evaluate(async () => {
    const out = {
      translator: typeof window.Translator,
      languageDetector: typeof window.LanguageDetector,
      speechSynthesis: typeof window.speechSynthesis,
      voiceCount:
        typeof window.speechSynthesis === 'object' ? window.speechSynthesis.getVoices().length : null,
      speechRecognition: typeof window.webkitSpeechRecognition,
    };
    if (typeof window.Translator !== 'undefined' && typeof window.Translator.availability === 'function') {
      try {
        out.translatorAvailability = await window.Translator.availability({
          sourceLanguage: 'en',
          targetLanguage: 'zh',
        });
      } catch (e) {
        out.translatorAvailabilityError = String((e && e.message) || e);
      }
    }
    return out;
  });
  for (const s of samples) {
    const started = performance.now();
    const result = await page.evaluate(
      async ({ text, source, target, timeoutMs }) => {
        const url = new URL('https://api.mymemory.translated.net/get');
        url.searchParams.set('q', text);
        url.searchParams.set('langpair', `${source}|${target}`);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const t0 = performance.now();
        try {
          const res = await fetch(url.toString(), {
            method: 'GET',
            mode: 'cors',
            credentials: 'omit',
            headers: { Accept: 'application/json' },
            signal: controller.signal,
          });
          const body = await res.text();
          const headers = {};
          res.headers.forEach((v, k) => {
            headers[k] = v;
          });
          let parsed = null;
          try {
            parsed = JSON.parse(body);
          } catch {
            /* recorded below */
          }
          return {
            status: res.status,
            ok: res.ok,
            type: res.type,
            elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
            headers,
            bodyBytes: new TextEncoder().encode(body).length,
            translation:
              parsed && parsed.responseData && typeof parsed.responseData.translatedText === 'string'
                ? parsed.responseData.translatedText
                : null,
            responseStatus: parsed ? parsed.responseStatus : null,
            quotaFinished: parsed ? parsed.quotaFinished : null,
            bodyPreview: body.slice(0, 200),
          };
        } catch (e) {
          return {
            error: String((e && e.message) || e),
            elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
          };
        } finally {
          clearTimeout(timer);
        }
      },
      { text: s.text, source: s.source, target: s.target, timeoutMs: 20000 },
    );
    report.requests.push({
      ...s,
      chars: [...s.text].length,
      utf8Bytes: new TextEncoder().encode(s.text).length,
      elapsedMs: Math.round((performance.now() - started) * 10) / 10,
      ...result,
    });
  }
  await context.close();
  const done = report.requests.filter((r) => typeof r.translation === 'string' && r.translation.length > 0);
  report.summary = {
    requests: report.requests.length,
    completed: done.length,
    totalChars: report.requests.reduce((n, r) => n + r.chars, 0),
    totalUtf8Bytes: report.requests.reduce((n, r) => n + r.utf8Bytes, 0),
    estimatedCost: '0 (free anonymous quota; 5000 chars/day documented)',
    longFormEstimate: '500000 chars one-way requires at least 100 quota days before retries/context',
  };
  report.status = report.requests.every((r) => r.ok && r.translation) ? 'PASS_SHORT_SAMPLE' : 'PARTIAL';
} catch (e) {
  report.status = 'FAILED';
  report.error = String((e && e.stack) || e);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await new Promise((r) => server.close(r));
}
console.log(JSON.stringify(report, null, 2));
