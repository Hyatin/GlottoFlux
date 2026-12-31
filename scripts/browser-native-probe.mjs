import { chromium } from '@playwright/test';
import { writeFile, mkdir, statfs } from 'node:fs/promises';
import { resolve } from 'node:path';

const outDir = resolve('docs/evidence/if2c');
await mkdir(outDir, { recursive: true });
const executablePath = process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium';
const browser = await chromium.launch({ executablePath, headless: true });
const report = {
  startedAt: new Date().toISOString(),
  browserVersion: browser.version(),
  executablePath,
  env: { DISPLAY: process.env.DISPLAY ?? null, LANG: process.env.LANG ?? null },
  capabilities: {},
  disk: {},
  memory: {},
  resourcePrecheck: {},
  languagePackDownloadAttempted: false,
  translationSample: null,
};
try {
  const fs = await statfs(resolve('.'));
  report.disk = {
    totalBytes: fs.blocks * fs.bsize,
    freeBytes: fs.bavail * fs.bsize,
  };
  report.memory = {
    totalBytes: Number((await import('node:os')).totalmem()),
    freeBytes: Number((await import('node:os')).freemem()),
  };
  // Precheck before any language pack download: require >2 GiB free disk and >512 MiB
  // available memory headroom on the Pi, and never auto-download.
  report.resourcePrecheck = {
    minDiskFreeBytes: 2 * 1024 * 1024 * 1024,
    minMemoryFreeBytes: 512 * 1024 * 1024,
    diskOk: report.disk.freeBytes > 2 * 1024 * 1024 * 1024,
    memoryOk: report.memory.freeBytes > 512 * 1024 * 1024,
  };
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('about:blank');
  const raw = await page.evaluate(async () => {
    const out = {
      hasTranslator: typeof self.Translator !== 'undefined',
      translatorType: typeof self.Translator,
      translatorKeys: typeof self.Translator !== 'undefined' ? Object.getOwnPropertyNames(self.Translator) : [],
      hasSpeechSynthesis: typeof speechSynthesis !== 'undefined',
      hasSpeechSynthesisUtterance: typeof SpeechSynthesisUtterance !== 'undefined',
      hasSpeechRecognition: typeof self.SpeechRecognition !== 'undefined',
      hasWebkitSpeechRecognition: typeof self.webkitSpeechRecognition !== 'undefined',
      deviceMemoryGb: typeof navigator.deviceMemory === 'number' ? navigator.deviceMemory : null,
      language: navigator.language,
      languages: navigator.languages,
      voices: [],
      translatorPairs: {},
      storageEstimate: null,
    };
    if (out.hasSpeechSynthesis) {
      const list = speechSynthesis.getVoices();
      out.voices = list.map((v) => ({ name: v.name, lang: v.lang, localService: v.localService, default: v.default }));
      out.voiceCountImmediate = list.length;
    }
    if (out.hasTranslator && self.Translator.availability) {
      for (const pair of [
        ['en', 'zh'],
        ['zh', 'en'],
        ['en', 'zh-Hans'],
        ['zh-Hans', 'en'],
      ]) {
        try {
          out.translatorPairs[pair.join('->')] = await self.Translator.availability({
            sourceLanguage: pair[0],
            targetLanguage: pair[1],
          });
        } catch (e) {
          out.translatorPairs[pair.join('->')] = 'error:' + String(e?.name ?? e);
        }
      }
    }
    try {
      if (navigator.storage?.estimate) out.storageEstimate = await navigator.storage.estimate();
    } catch (e) {
      out.storageEstimate = { error: String(e) };
    }
    return out;
  });
  // Wait briefly for async voice loading without triggering any network speech.
  await page.waitForTimeout(800);
  const voicesLater = await page.evaluate(() =>
    typeof speechSynthesis !== 'undefined'
      ? speechSynthesis.getVoices().map((v) => ({ name: v.name, lang: v.lang, localService: v.localService, default: v.default }))
      : [],
  );
  raw.voicesLater = voicesLater;
  if (voicesLater.length) raw.voices = voicesLater;
  report.capabilities = raw;
  const pairs = raw.translatorPairs;
  report.capabilities.translatorSummary = {
    detected: raw.hasTranslator,
    availability: pairs,
    offlineLocalPairs: Object.entries(pairs)
      .filter(([, v]) => v === 'available')
      .map(([k]) => k),
    needsDownload: Object.entries(pairs)
      .filter(([, v]) => v === 'downloadable' || v === 'downloading')
      .map(([k]) => k),
    unsupported: !raw.hasTranslator,
  };
  // Do not request language pack download automatically. Only run a real translation sample if
  // an en<->zh pair is already available offline and resource checks pass.
  const offlinePair = Object.entries(pairs).find(([, v]) => v === 'available');
  if (offlinePair && raw.hasTranslator && report.resourcePrecheck.diskOk && report.resourcePrecheck.memoryOk) {
    try {
      report.translationSample = await page.evaluate(async (pairKey) => {
        const [sourceLanguage, targetLanguage] = pairKey.split('->');
        const t = await self.Translator.create({ sourceLanguage, targetLanguage });
        const text = sourceLanguage === 'en' ? 'The rain stopped before dawn.' : '雨在黎明前停了。';
        const translated = await t.translate(text);
        if (typeof t.destroy === 'function') t.destroy();
        return { ok: true, sourceLanguage, targetLanguage, input: text, output: translated };
      }, offlinePair[0]);
    } catch (e) {
      report.translationSample = { ok: false, error: String(e?.name ?? e) };
    }
  } else {
    report.translationSample = {
      ok: false,
      blocked: true,
      reason: raw.hasTranslator
        ? 'language_pack_not_available_offline_no_auto_download'
        : 'browser_translator_api_unavailable',
    };
  }
  report.speechSummary = {
    speechSynthesis: raw.hasSpeechSynthesis,
    voices: raw.voices.length,
    localServiceVoices: raw.voices.filter((v) => v.localService).length,
    remoteServiceVoices: raw.voices.filter((v) => !v.localService).length,
    note: 'SpeechSynthesis voice network behavior is not guaranteed offline even when localService is true; local-only requires explicit platform declaration.',
    speechRecognition: raw.hasSpeechRecognition || raw.hasWebkitSpeechRecognition,
    speechRecognitionLocal: false,
    noteRecognition: 'SpeechRecognition in Chromium typically depends on remote service; no local-processing guarantee.',
  };
  report.endedAt = new Date().toISOString();
  await writeFile(resolve(outDir, 'browser-native-probe.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  await context.close();
} finally {
  await browser.close();
}
