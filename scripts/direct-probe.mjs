/**
 * Phase II-1A public direct-access probe (MyMemory + browser built-in capability check).
 * Offline by default: requires GF_DIRECT_PROBE=1 to make any network request.
 * Uses only fixed, original, public sample text; never reads local libraries or credentials.
 * Technical connectivity and automated/needs-review quality checks are recorded separately;
 * no accuracy percentage is claimed.
 */
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';

const SCRIPT_PATTERNS = {
  han: /\p{Script=Han}/u,
  kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/u,
  hangul: /\p{Script=Hangul}/u,
  latin: /\p{Script=Latin}/u,
  cyrillic: /\p{Script=Cyrillic}/u,
  arabic: /\p{Script=Arabic}/u,
  devanagari: /\p{Script=Devanagari}/u,
  greek: /\p{Script=Greek}/u,
  hebrew: /\p{Script=Hebrew}/u,
  thai: /\p{Script=Thai}/u,
};
const LATIN_LANGUAGES = [
  'en', 'fr', 'de', 'es', 'pt', 'it', 'nl', 'sv', 'da', 'no', 'nb', 'nn', 'fi', 'pl', 'cs', 'tr',
  'vi', 'id', 'ms', 'tl', 'sw', 'hu', 'ro', 'ca', 'et', 'lv', 'lt', 'sl', 'sk', 'hr', 'is', 'mt',
];
const ERROR_TEXT =
  /^(?:error|exception|internal server error|bad gateway|service unavailable|too many requests|quota (?:exceeded|exhausted|finished)|invalid (?:request|language|key|api)|not supported|mymemory warning)\b/i;
const ZERO_WIDTH = /[\u200b-\u200d\ufeff]/g;
const normalizeText = (s) => s.normalize('NFKC').replace(/\s+/g, ' ').trim();
const visible = (s) => typeof s === 'string' && s.replace(ZERO_WIDTH, '').trim().length > 0;
const charLength = (s) => [...s].length;

function targetScripts(language) {
  const primary = String(language ?? '').toLowerCase().split(/[-_]/)[0];
  if (primary === 'zh') return ['han'];
  if (primary === 'ja') return ['han', 'kana'];
  if (primary === 'ko') return ['hangul'];
  if (['ru', 'uk', 'bg', 'sr'].includes(primary)) return ['cyrillic'];
  if (['ar', 'fa', 'ur'].includes(primary)) return ['arabic'];
  if (['hi', 'mr', 'ne'].includes(primary)) return ['devanagari'];
  if (primary === 'el') return ['greek'];
  if (['he', 'yi'].includes(primary)) return ['hebrew'];
  if (primary === 'th') return ['thai'];
  if (LATIN_LANGUAGES.includes(primary)) return ['latin'];
  return null;
}

/**
 * Classify one response. `technicalOk` separates transport/response-shape acceptance from
 * translation quality; automated checks only flag obvious/uncertain cases for human review.
 */
export function assessSample(input) {
  const flags = [];
  const fail = (code) => ({ technicalOk: false, assessment: 'failed', flags: [code] });
  if (input.error) return fail('TRANSPORT_ERROR');
  if (input.status !== 200) return fail('HTTP_STATUS');
  if (input.responseStatus === null || input.responseStatus === undefined)
    return fail('MISSING_RESPONSE_STATUS');
  if (Number(input.responseStatus) !== 200) return fail('SERVICE_ERROR');
  if (input.quotaFinished === true) return fail('QUOTA_EXHAUSTED');
  if (typeof input.responseDetails === 'string' && input.responseDetails.trim())
    return fail('PROVIDER_ERROR');
  if (input.exceptionCode !== null && input.exceptionCode !== undefined && input.exceptionCode !== 0)
    return fail('PROVIDER_ERROR');
  if (!visible(input.translation)) return fail('EMPTY_TRANSLATION');
  const translated = input.translation;
  if (translated.length > Math.max(1000, charLength(input.sourceText) * 20))
    return fail('ABNORMAL_TRANSLATION_LENGTH');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(translated))
    return fail('INVALID_TRANSLATION_CHARS');
  const trimmed = translated.trim();
  if (/^<!doctype\s+html|^<html\b|<\/html>/i.test(trimmed) || (ERROR_TEXT.test(trimmed) && trimmed.length <= 300))
    return fail('ERROR_TEXT_RESPONSE');
  const scripts = targetScripts(input.target);
  if (scripts === null) flags.push('LANGUAGE_UNCERTAIN');
  else {
    const matched = scripts.some((name) => SCRIPT_PATTERNS[name]?.test(translated));
    if (!matched) {
      if (/\p{L}/u.test(translated))
        return { technicalOk: true, assessment: 'failed', flags: ['TARGET_LANGUAGE_MISMATCH'] };
      flags.push('LANGUAGE_UNCERTAIN');
    }
  }
  if (
    input.source !== input.target &&
    charLength(normalizeText(input.sourceText)) >= 6 &&
    normalizeText(input.sourceText).toLowerCase() === normalizeText(translated).toLowerCase()
  )
    flags.push('UNCHANGED_SOURCE');
  if (outputSeenDuplicate) flags.push('REPEATED_OUTPUT');
  return {
    technicalOk: true,
    assessment: flags.length ? 'needs_review' : 'auto_checked',
    flags,
  };
}
let outputSeenDuplicate = false;

function selfTest() {
  const base = {
    status: 200,
    responseStatus: 200,
    quotaFinished: false,
    responseDetails: '',
    exceptionCode: null,
    source: 'en',
    target: 'zh-CN',
    sourceText: 'The rain stopped before dawn.',
  };
  const cases = {
    ok: { ...base, translation: '雨在黎明前停了。' },
    missingStatus: { ...base, responseStatus: null, translation: '雨在黎明前停了。' },
    empty: { ...base, translation: ' \u200b ' },
    wrongLanguage: { ...base, translation: 'The rain stopped before dawn.' },
    uncertain: { ...base, translation: '12345' },
    duplicate: { ...base, translation: '雨在黎明前停了。' },
  };
  const out = {};
  outputSeenDuplicate = false;
  out.ok = assessSample(cases.ok);
  out.missingStatus = assessSample(cases.missingStatus);
  out.empty = assessSample(cases.empty);
  out.wrongLanguage = assessSample(cases.wrongLanguage);
  out.uncertain = assessSample(cases.uncertain);
  outputSeenDuplicate = true;
  out.duplicate = assessSample(cases.duplicate);
  outputSeenDuplicate = false;
  const passed =
    out.ok.assessment === 'auto_checked' &&
    out.missingStatus.assessment === 'failed' &&
    out.empty.assessment === 'failed' &&
    out.wrongLanguage.flags.includes('TARGET_LANGUAGE_MISMATCH') &&
    out.uncertain.assessment === 'needs_review' &&
    out.duplicate.flags.includes('REPEATED_OUTPUT');
  console.log(JSON.stringify({ status: passed ? 'SELF TEST PASS' : 'SELF TEST FAIL', cases: out }, null, 2));
  process.exit(passed ? 0 : 1);
}

if (process.argv.includes('--self-test')) selfTest();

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
            responseDetails: parsed ? parsed.responseDetails : null,
            exceptionCode: parsed ? parsed.exception_code : null,
            match: parsed && parsed.responseData ? parsed.responseData.match : null,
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
  const seenTranslations = new Map();
  for (const r of report.requests) {
    const sourceKey = normalizeText(r.text);
    const outKey = visible(r.translation) ? normalizeText(r.translation) : '';
    outputSeenDuplicate = !!outKey && seenTranslations.has(outKey) && seenTranslations.get(outKey) !== sourceKey;
    r.assessment = assessSample({
      ...r,
      sourceText: r.text,
      source: r.source,
      target: r.target,
    });
    if (outKey) seenTranslations.set(outKey, sourceKey);
    delete r.bodyPreview;
  }
  outputSeenDuplicate = false;
  const technicalOk = report.requests.filter((r) => r.assessment.technicalOk);
  const qualityAuto = report.requests.filter((r) => r.assessment.assessment === 'auto_checked');
  const needsReview = report.requests.filter((r) => r.assessment.assessment === 'needs_review');
  const qualityFailed = report.requests.filter((r) => r.assessment.assessment === 'failed');
  report.summary = {
    requests: report.requests.length,
    technicalPassed: technicalOk.length,
    qualityAutoChecked: qualityAuto.length,
    qualityNeedsReview: needsReview.length,
    qualityFailed: qualityFailed.length,
    humanReview: 'NOT RUN',
    accuracyClaimed: false,
    totalChars: report.requests.reduce((n, r) => n + r.chars, 0),
    totalUtf8Bytes: report.requests.reduce((n, r) => n + r.utf8Bytes, 0),
    estimatedCost: '0 (free anonymous quota; 5000 chars/day documented)',
    longFormEstimate: '500000 chars one-way requires at least 100 quota days before retries/context',
    note: 'Technical connectivity and automated checks are not a translation-accuracy claim.',
  };
  report.status =
    technicalOk.length !== report.requests.length || qualityFailed.length > 0
      ? 'PARTIAL'
      : needsReview.length > 0
        ? 'PASS_TECHNICAL_NEEDS_REVIEW_SHORT_SAMPLE'
        : 'PASS_TECHNICAL_AUTO_CHECKED_SHORT_SAMPLE';
} catch (e) {
  report.status = 'FAILED';
  report.error = String((e && e.stack) || e);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await new Promise((r) => server.close(r));
}
console.log(JSON.stringify(report, null, 2));
