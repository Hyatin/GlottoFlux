/**
 * Phase II-4-R recognition quality probe using the existing isolated local whisper.cpp runtime
 * (no model download). Reports raw English WER / Chinese CER, normalization rules, optional
 * traditional->simplified-folded CER (limited table), digit-filtered metrics, durations, RTF,
 * timestamp overshoot and timing trust state. Fixtures are locally generated original synthetic
 * speech; real human reading accuracy is NOT RUN / not claimed.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ResourceGuard, readProcessTree, topProcessDiagnostics } from './lib/resource-guard.mjs';
import { foldTraditionalChar } from '../packages/application/src/alignment-assist.ts';

const tmpRoot = resolve(process.env.GF_TMP_ROOT ?? 'test-results/tmp');
await mkdir(tmpRoot, { recursive: true });
process.env.TMPDIR = tmpRoot;
const work = await mkdtemp(resolve(tmpRoot, 'asr-quality-'));
const out = resolve('docs/evidence/asr/phase-ii-4r'); await mkdir(out, { recursive: true });
const guard = new ResourceGuard();
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const report = {
  startedAt: new Date().toISOString(), node: process.version, runtime: 'whisper.cpp v1.5.5 / ggml-tiny.bin (existing isolated test-results runtime, no new model download)',
  corpusType: 'locally generated original synthetic speech via espeak-ng; not real human recordings',
  normalization: {
    english: 'lowercase; APOSTROPHE_KEPT; punctuation/symbols -> spaces; whitespace collapsed; WER=Levenshtein(words)/reference words',
    chinese: 'unicode punctuation/symbols/whitespace removed; CJK characters only for CER; CER=Levenshtein(chars)/reference chars',
    optionalSimplifiedFold: 'limited project traditional->simplified table (documented partial; not full OpenCC); raw metric and folded metric reported separately',
    digitFilterVariant: 'optional second pass removing digits [0-9]+ from both reference/hypothesis reported separately',
  },
  realHumanSamples: 'NOT RUN (no licensed human reading fixtures available in this environment)',
  samples: [], checks: [], status: '',
};
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 500) }); console.log('PASS', name, String(detail).slice(0, 240)); };
function speech(lang, text, path) {
  execFileSync('espeak-ng', ['-v', lang, '-s', '140', '-w', path, text], { stdio: 'ignore' });
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', path, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', path.replace(/\.wav$/, '.16k.wav')], { stdio: 'ignore' });
  return path.replace(/\.wav$/, '.16k.wav');
}
function pcm16FromWav(path) {
  const b = execFileSync('cat', [path]);
  let off = 12, ds = -1, dl = 0;
  while (off + 8 <= b.length) { const id = b.toString('ascii', off, off + 4), size = b.readUInt32LE(off + 4); if (id === 'data') { ds = off + 8; dl = Math.min(size, b.length - ds); break; } off += 8 + size + (size % 2); }
  return { pcm: b.subarray(ds, ds + dl), header: b.subarray(0, ds) };
}
function writeWav16k(path, pcm) {
  const hdr = Buffer.alloc(44); hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcm.length, 4); hdr.write('WAVE', 8); hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22); hdr.writeUInt32LE(16000, 24); hdr.writeUInt32LE(32000, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(pcm.length, 40); return Buffer.concat([hdr, pcm]);
}
function levenshtein(a, b) {
  if (!a.length) return b.length; if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) { const cur = [i]; for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
  return prev[b.length];
}
const nEn = (s, filterDigits = false) => { let t = s.toLowerCase().replace(/[^a-z0-9'\s]/g, ' '); if (filterDigits) t = t.replace(/\d+/g, ' '); return t.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean); };
const nZh = (s, opts = {}) => { let t = s.replace(/[\s\p{P}\p{S}]/gu, ''); if (opts.filterDigits) t = t.replace(/[0-9]+/g, ''); if (opts.foldT2S) t = [...t].map(foldTraditionalChar).join(''); return [...t].filter((c) => /[\u3400-\u9fff]/.test(c)); };
function metric(refUnits, hypUnits) { const d = levenshtein(refUnits, hypUnits); return { refUnits: refUnits.length, hypUnits: hypUnits.length, edits: d, rate: refUnits.length ? Number((d / refUnits.length).toFixed(4)) : null }; }
async function callHelper(port, wavB64, lang, timeoutMs = 120000) {
  const t0 = Date.now();
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/transcribe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ audioBase64: wavB64, mimeType: 'audio/wav', language: lang }), signal: ac.signal });
    const j = await r.json();
    return { status: r.status, elapsedMs: Date.now() - t0, body: j };
  } finally { clearTimeout(timer); }
}
let helper;
try {
  const g0 = guard.checkSystem(Date.now());
  report.guards = [{ label: 'start', ...g0 }];
  if (g0.violation) throw Error('RESOURCE_GUARD_STOP ' + g0.violation);
  const helperPort = 18768;
  helper = spawn(process.execPath, ['scripts/asr-local-server.mjs'], { env: { ...process.env, GF_ASR_PORT: String(helperPort), TMPDIR: tmpRoot }, stdio: ['ignore', 'pipe', 'pipe'] });
  let hout = ''; helper.stdout.on('data', (c) => { hout += c.toString(); }); helper.stderr.on('data', () => {});
  for (let i = 0; i < 100; i++) { if (hout.includes('"status":"ready"')) break; try { if ((await fetch(`http://127.0.0.1:${helperPort}/health`)).ok) break; } catch {} await delay(100); }
  if (!hout.includes('"status":"ready"')) throw Error('HELPER_NOT_READY');
  const enTexts = {
    'en-novel-continuous': 'The old lighthouse stood above the harbor. Every evening the keeper climbed the stone stairs, trimmed the lamp, and watched the fishing boats return through the cold gray mist.',
    'en-dialogue-names': 'Where are you going? asked Mary. To the station, replied Tom. The last train leaves at nine.',
    'en-numbers': 'There are 12 apples, 35 oranges, and 1200 grains of rice in the basket.',
    'en-repeated-dialogue': 'No. No. No. Yes. Yes. Thank you. Thank you.',
    'en-mixed-names-places': 'Zhang Wei visited Beijing, Shanghai, and Guangzhou before flying to London with Maria.',
  };
  const zhTexts = {
    'zh-novel-continuous': '清晨的薄雾慢慢散开，河边的柳树轻轻摇动。老人推开木门，沿着石板路走向集市，远处传来清晰的钟声。',
    'zh-dialogue-repeated': '你好吗？我很好。谢谢你。谢谢你。我们明天见。',
  };
  const fixtures = [];
  for (const [name, text] of Object.entries(enTexts)) {
    const p = speech('en-us', text, resolve(work, `${name}.wav`));
    fixtures.push({ name, lang: 'en', metric: 'WER', refText: text, wav: p });
  }
  for (const [name, text] of Object.entries(zhTexts)) {
    const p = speech('cmn', text, resolve(work, `${name}.wav`));
    fixtures.push({ name, lang: 'zh', metric: 'CER', refText: text, wav: p });
  }
  // Mixed Chinese/English synthetic sentence (single voice approximation; honest limitation).
  {
    const text = '我们在 Paris 见到了 Alice，她说 hello 然后走进 hotel。';
    const p = speech('cmn', text, resolve(work, 'zh-en-mixed.wav'));
    fixtures.push({ name: 'zh-en-mixed', lang: 'zh', metric: 'CER', refText: text, wav: p, note: 'espeak cmn voice reading mixed Latin tokens; synthetic approximation only' });
  }
  // Multi-segment merged audio (two short clips separated by 700ms silence).
  {
    const a = speech('en-us', 'First short sentence for merged audio.', resolve(work, 'multi-a.wav'));
    const b = speech('en-us', 'Second independent sentence follows here.', resolve(work, 'multi-b.wav'));
    const pa = pcm16FromWav(a).pcm, pb = pcm16FromWav(b).pcm, gap = Buffer.alloc(Math.round(16000 * 0.7) * 2);
    const p = resolve(work, 'en-multi-source.wav'); await writeFile(p, writeWav16k(p, Buffer.concat([pa, gap, pb])));
    fixtures.push({ name: 'en-multi-source', lang: 'en', metric: 'WER', refText: 'First short sentence for merged audio. Second independent sentence follows here.', wav: p, speechIntervalsNote: 'two clips joined with 700ms silence' });
  }
  // Pure silence + low-energy noise.
  {
    const p = resolve(work, 'silence3s.wav'); await writeFile(p, writeWav16k(p, Buffer.alloc(16000 * 3 * 2)));
    fixtures.push({ name: 'silence-3s', lang: 'en', metric: 'NO_SPEECH', refText: '', wav: p });
  }
  {
    const pcm = Buffer.alloc(16000 * 2 * 2); for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 7) * 10), i * 2);
    const p = resolve(work, 'noise2s.wav'); await writeFile(p, writeWav16k(p, pcm));
    fixtures.push({ name: 'noise-low-energy-2s', lang: 'en', metric: 'NO_SPEECH', refText: '', wav: p });
  }
  for (const fx of fixtures) {
    const g = guard.checkSystem(Date.now());
    report.guards.push({ label: fx.name, ...g });
    if (g.violation) throw Error('RESOURCE_GUARD_STOP ' + g.violation);
    const wavBuf = await readFile(fx.wav);
    const durMs = Math.round((pcm16FromWav(fx.wav).pcm.length / 2 / 16000) * 1000);
    // Estimate peak RSS by sampling helper+whisper child process tree during request.
    let peakRssKb = 0; const sampler = setInterval(() => { const t = readProcessTree(helper.pid); if (t.rssKb > peakRssKb) peakRssKb = t.rssKb; }, 80);
    const res = await callHelper(helperPort, wavBuf.toString('base64'), fx.lang === 'zh' ? 'zh-Hans' : 'en');
    clearInterval(sampler);
    if (res.status !== 200 || !res.body?.ok) throw Error('HELPER_FAILED ' + fx.name + ' ' + JSON.stringify(res.body));
    const trans = res.body.transcript ?? '';
    const segments = res.body.segments ?? [];
    const timing = {
      timingTrust: 'asr_inferred', trustedAlignment: false, timingGranularity: 'segment',
      outOfRangeSegments: segments.filter((s) => s.startMs < 0 || s.endMs > durMs).length,
      maxOvershootMs: Math.max(0, ...segments.map((s) => s.endMs - durMs)),
      firstStartMs: segments[0]?.startMs ?? null, lastEndMs: segments.at(-1)?.endMs ?? null,
    };
    let accuracy;
    if (fx.metric === 'WER') {
      const raw = metric(nEn(fx.refText), nEn(trans));
      const digitsFiltered = metric(nEn(fx.refText, true), nEn(trans, true));
      accuracy = { metric: 'WER', raw, digitsFiltered, rawRate: raw.rate, digitsFilteredRate: digitsFiltered.rate };
    } else if (fx.metric === 'CER') {
      const raw = metric(nZh(fx.refText), nZh(trans));
      const simplifiedFold = metric(nZh(fx.refText, { foldT2S: true }), nZh(trans, { foldT2S: true }));
      const digitsFiltered = metric(nZh(fx.refText, { filterDigits: true }), nZh(trans, { filterDigits: true }));
      const simplifiedFoldDigitsFiltered = metric(nZh(fx.refText, { foldT2S: true, filterDigits: true }), nZh(trans, { foldT2S: true, filterDigits: true }));
      accuracy = { metric: 'CER', raw, simplifiedFold, digitsFiltered, simplifiedFoldDigitsFiltered, rawRate: raw.rate, simplifiedFoldRate: simplifiedFold.rate };
    } else {
      accuracy = { metric: 'NO_SPEECH', noSpeech: res.body.noSpeech === true, transcriptEmpty: trans === '', energyRms: res.body.energyRms ?? null };
    }
    const row = {
      name: fx.name, language: fx.lang, metric: fx.metric, inputDurationMs: durMs, inputBytes: wavBuf.length,
      elapsedMs: res.elapsedMs, processingMs: res.body.processingMs ?? null, rtf: durMs > 0 ? Number((res.elapsedMs / durMs).toFixed(3)) : null,
      peakRssMb: peakRssKb ? Number((peakRssKb / 1024).toFixed(1)) : null,
      reference: fx.refText, transcript: trans, segments, accuracy, timing,
      ...(fx.note ? { note: fx.note } : {}),
    };
    report.samples.push(row);
    const accDetail = fx.metric === 'WER' ? `WER=${accuracy.rawRate} digitsFiltered=${accuracy.digitsFilteredRate}` : fx.metric === 'CER' ? `CER=${accuracy.rawRate} simplifiedFold=${accuracy.simplifiedFoldRate}` : `noSpeech=${accuracy.noSpeech}`;
    pass(`quality ${fx.name} (${durMs}ms synthetic)`, `elapsed=${row.elapsedMs}ms RTF=${row.rtf} peakRSS=${row.peakRssMb}MB ${accDetail} overshoot=${timing.maxOvershootMs}ms outOfRange=${timing.outOfRangeSegments}`);
  }
  await delay(800);
  const gEnd = guard.checkSystem(Date.now());
  report.guards.push({ label: 'final', ...gEnd });
  report.thermalAndGuard = { finalGuard: gEnd, topProcesses: topProcessDiagnostics(5) };
  if (gEnd.violation || report.guards.some((x) => x.violation)) {
    throw Error('RESOURCE_GUARD_STOP ' + (gEnd.violation ?? report.guards.find((x) => x.violation)?.violation));
  }
  report.status = 'PASS';
  await writeFile(resolve(out, 'quality-probe.json'), JSON.stringify(report, null, 2));
  console.log('ASR QUALITY PROBE PASS', JSON.stringify({ samples: report.samples.length, realHumanSamples: report.realHumanSamples }));
} catch (e) {
  const guardStop = String(e?.message ?? e).startsWith('RESOURCE_GUARD_STOP');
  report.status = guardStop ? 'guard_stopped' : 'FAILED'; report.exitCode = guardStop ? 2 : 1; report.error = String(e?.stack ?? e).slice(0, 2000);
  process.exitCode = report.exitCode;
  console.error('ASR QUALITY PROBE', report.status, e);
  await writeFile(resolve(out, 'quality-probe.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  try { helper?.kill('SIGTERM'); } catch {}
  if (helper) await Promise.race([once(helper, 'exit'), delay(2000)]).catch(() => {});
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
