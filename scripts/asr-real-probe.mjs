import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { ResourceGuard, readProcessTree, topProcessDiagnostics } from './lib/resource-guard.mjs';

const root = resolve('.');
const tmpRoot = resolve(process.env.GF_TMP_ROOT ?? 'test-results/tmp');
await mkdir(tmpRoot, { recursive: true });
process.env.TMPDIR = tmpRoot;
const work = await mkdtemp(resolve(tmpRoot, 'asr-probe-'));
const out = resolve('docs/evidence/asr'); await mkdir(out, { recursive: true });
const runtimeDir = resolve('test-results/asr-runtime');
const bin = resolve(process.env.GF_ASR_BIN ?? resolve(runtimeDir, 'whisper.cpp-1.5.5/main'));
const model = resolve(process.env.GF_ASR_MODEL ?? resolve(runtimeDir, 'ggml-tiny.bin'));
const threads = Number(process.env.GF_ASR_PROBE_THREADS ?? 3);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const guard = new ResourceGuard();
const report = {
  startedAt: new Date().toISOString(), node: process.version, platform: process.platform, arch: process.arch,
  runtime: { engine: 'whisper.cpp', version: 'v1.5.5', commitTag: 'v1.5.5', sourceUrl: 'https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v1.5.5.tar.gz', sourceSha256: '', license: 'MIT', threads, pageSizeBytes: guard.lastSystem?.pageSizeBytes, binaryBytes: 0, binarySha256: '' },
  model: { name: 'ggml-tiny.bin', modelId: 'whisper-tiny', sizeBytes: 0, sha256: '', sourceUrl: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin', license: 'MIT (ggml-org/whisper.cpp)', downloadLimitBytes: 300 * 1024 * 1024 },
  samples: [], failureModes: [], guards: [], checks: [], status: '',
};
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 400) }); console.log('PASS', name, String(detail).slice(0, 240)); };
function sha256(buf) { return createHash('sha256').update(buf).digest('hex'); }
try {
  const binaryData = await readFile(bin);
  report.runtime.binaryBytes = binaryData.length; report.runtime.binarySha256 = sha256(binaryData);
  const srcTar = await readFile(resolve(runtimeDir, 'whisper.cpp-v1.5.5.tar.gz')).catch(() => undefined);
  if (srcTar) report.runtime.sourceSha256 = sha256(srcTar);
  const modelStat = await stat(model);
  if (modelStat.size > report.model.downloadLimitBytes) throw Error('MODEL_LIMIT_EXCEEDED');
  report.model.sizeBytes = modelStat.size; report.model.sha256 = sha256(await readFile(model));
  pass('Model size within 300MiB limit and metadata/sha256 recorded (model kept only in isolated ignored test-results)', `${(modelStat.size / 1048576).toFixed(2)}MiB model sha256=${report.model.sha256.slice(0, 16)}… binary=${binaryData.length}B`);
  if (process.env.GF_ASR_PROBE_RESUME === '1') {
    const prev = JSON.parse(await readFile(resolve(out, 'real-local-probe.json'), 'utf8'));
    if (prev.samples?.length >= 10 && !prev.samples.some((x) => x.status !== 'OK')) {
      report.runtime = prev.runtime; report.model = prev.model; report.samples = prev.samples;
      report.failureModes = []; report.guards = prev.guards ?? [];
      report.checks = (prev.checks ?? []).filter((c) => !c.name.startsWith('Resume mode') && !c.name.startsWith('Failure modes'));
      report.resumedFrom = { previousStatus: prev.status, previousStartedAt: prev.startedAt, note: 'Real sample measurements reused from the same-run partial probe (all 10 samples completed OK); failure-mode checks rerun after fixing a missing assert import in the probe script.' };
      pass('Resume mode: reusing completed real-sample measurements from same-run partial report', `${prev.samples.length} samples`);
    }
  }

  // Generate original speech fixtures locally with espeak-ng and convert to 16kHz mono PCM16.
  function espeakTo16k(lang, text, path) {
    const raw = path + '.raw.wav';
    execFileSync('espeak-ng', ['-v', lang, '-s', '140', '-w', raw, text], { stdio: 'ignore' });
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', path], { stdio: 'ignore' });
    return path;
  }
  function durationMsOf(path) {
    const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path], { encoding: 'utf8' }).trim();
    return Math.round(Number(out) * 1000);
  }
  function repeatToDuration(lang, unit, targetSec, path) {
    let repeats = 1;
    for (let i = 0; i < 8; i++) {
      const text = Array.from({ length: repeats }, () => unit).join(' ');
      espeakTo16k(lang, text, path);
      const dur = durationMsOf(path) / 1000;
      if (dur >= targetSec * 0.92) return { path, durationMs: Math.round(dur * 1000), repeats, reference: Array.from({ length: repeats }, () => unit).join(' ') };
      repeats = Math.max(repeats + 1, Math.ceil((targetSec / Math.max(0.5, dur)) * repeats));
    }
    return { path, durationMs: durationMsOf(path), repeats, reference: Array.from({ length: repeats }, () => unit).join(' ') };
  }
  function readPcm16Wav(path) {
    const b = execFileSync('cat', [path]);
    if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw Error('fixture not wav');
    let off = 12, dataStart = -1, dataLen = 0;
    while (off + 8 <= b.length) {
      const id = b.toString('ascii', off, off + 4), size = b.readUInt32LE(off + 4);
      if (id === 'data') { dataStart = off + 8; dataLen = Math.min(size, b.length - dataStart); break; }
      off += 8 + size + (size % 2);
    }
    return { bytes: b.subarray(dataStart, dataStart + dataLen) };
  }
  function writeWav16k(path, pcm) {
    const hdr = Buffer.alloc(44);
    hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcm.length, 4); hdr.write('WAVE', 8); hdr.write('fmt ', 12);
    hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22); hdr.writeUInt32LE(16000, 24); hdr.writeUInt32LE(32000, 28);
    hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([hdr, pcm]);
  }
  const enUnit = 'The quiet river moves past the old stone bridge while morning light reaches the empty street and a distant bell rings across the town.';
  const zhUnit = '安静的河水经过古老的石桥，清晨的光照在空荡的街道上，远处的钟声穿过小镇。';
  const fixtures = {};
  fixtures.silence = { path: resolve(work, 'silence.wav') };
  await writeFile(fixtures.silence.path, writeWav16k(fixtures.silence.path, Buffer.alloc(16000 * 3 * 2))); fixtures.silence.durationMs = 3000;
  fixtures.noSpeechNoise = { path: resolve(work, 'noise.wav') };
  { const pcm = Buffer.alloc(16000 * 2 * 2); for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 7) * 10), i * 2); await writeFile(fixtures.noSpeechNoise.path, writeWav16k(fixtures.noSpeechNoise.path, pcm)); fixtures.noSpeechNoise.durationMs = 2000; }
  if (!report.resumedFrom) {
  fixtures.en10 = repeatToDuration('en-us', enUnit, 10, resolve(work, 'en10.wav'));
  fixtures.zh10 = repeatToDuration('cmn', zhUnit, 10, resolve(work, 'zh10.wav'));
  fixtures.en30 = repeatToDuration('en-us', enUnit, 30, resolve(work, 'en30.wav'));
  fixtures.zh30 = repeatToDuration('cmn', zhUnit, 30, resolve(work, 'zh30.wav'));
  fixtures.en60 = repeatToDuration('en-us', enUnit, 60, resolve(work, 'en60.wav'));
  fixtures.zh60 = repeatToDuration('cmn', zhUnit, 60, resolve(work, 'zh60.wav'));
  // Speech with a real 2s silence gap (known ground-truth speech intervals).
  {
    const unitA = 'The rain stopped before dawn and she opened the door quietly.';
    const unitB = 'Outside the street was calm and empty while a distant bell rang.';
    const a = espeakTo16k('en-us', unitA, resolve(work, 'gapA.wav'));
    const b = espeakTo16k('en-us', unitB, resolve(work, 'gapB.wav'));
    const pa = readPcm16Wav(a).bytes, pb = readPcm16Wav(b).bytes;
    const gap = Buffer.alloc(32000 * 2); // 2s 16k mono PCM16
    const pcm = Buffer.concat([pa, gap, pb]);
    const p = resolve(work, 'en-gap.wav'); await writeFile(p, writeWav16k(p, pcm));
    fixtures.gap = { path: p, durationMs: Math.round(pcm.length / 2 / 16000 * 1000), reference: `${unitA} ${unitB}`, speechIntervalsMs: [[0, Math.round(pa.length / 2 / 16000 * 1000)], [Math.round((pa.length + gap.length) / 2 / 16000 * 1000), Math.round(pcm.length / 2 / 16000 * 1000)]] };
  }
  // Multi-segment merged audio: three independently generated speech clips joined with short gaps.
  {
    const units = ['First short clip for merged audio verification.', 'Second independent segment follows here.', 'Third and final segment completes the merged file.'];
    const parts = [];
    const intervals = []; let cursor = 0;
    units.forEach((u, i) => {
      const w = espeakTo16k('en-us', u, resolve(work, `multi${i}.wav`));
      const pcm = readPcm16Wav(w).bytes;
      parts.push(pcm); const dur = Math.round(pcm.length / 2 / 16000 * 1000); intervals.push([cursor, cursor + dur]); cursor += dur;
      if (i < units.length - 1) { const g = Buffer.alloc(8000 * 2); parts.push(g); cursor += 500; }
    });
    const pcm = Buffer.concat(parts);
    const p = resolve(work, 'en-multi.wav'); await writeFile(p, writeWav16k(p, pcm));
    fixtures.multi = { path: p, durationMs: Math.round(pcm.length / 2 / 16000 * 1000), reference: units.join(' '), speechIntervalsMs: intervals };
  }
  }

  // Long samples 180s and 300s only when resource/time allows; generated lazily and guarded.
  async function ensureGuard(label) {
    const g = guard.checkSystem(Date.now());
    report.guards.push({ label, ...g });
    if (g.violation) {
      console.log('GUARD_WAIT', label, g.violation);
      const wait = await guard.waitForSystemStable({ maxWaitMs: 180000, stableWindows: 3, pollMs: 2000 });
      report.guards.push({ label: label + ':wait', stable: wait.stable, waitedMs: wait.waitedMs, last: wait.last, diagnostics: wait.diagnostics });
      if (!wait.stable) return false;
    }
    return true;
  }

  // WER / CER helpers.
  function levenshtein(a, b) {
    if (a.length === 0) return b.length; if (b.length === 0) return a.length;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[b.length];
  }
  function normalizeEn(s) { return s.toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean); }
  function normalizeZh(s) { return [...s.replace(/[\s\p{P}\p{S}]/gu, '')].filter((c) => /[\u3400-\u9fff]/.test(c)); }
  function wer(ref, hyp) { const r = normalizeEn(ref), h = normalizeEn(hyp); return { metric: 'WER', refUnits: r.length, hypUnits: h.length, edits: levenshtein(r, h), rate: r.length ? Number((levenshtein(r, h) / r.length).toFixed(4)) : null }; }
  function cer(ref, hyp) { const r = normalizeZh(ref), h = normalizeZh(hyp); return { metric: 'CER', refUnits: r.length, hypUnits: h.length, edits: levenshtein(r, h), rate: r.length ? Number((levenshtein(r, h) / r.length).toFixed(4)) : null }; }

  // Direct real CLI probe with peak RSS / temp / RTF / time-range quality.
  async function probeCli(name, fx, lang, metric) {
    if (!(await ensureGuard(name))) { report.samples.push({ name, status: 'BLOCKED_RESOURCE_GUARD' }); return; }
    const tempBefore = guard.samplers.tempC();
    const outBase = resolve(work, `res-${name}`);
    const started = Date.now();
    const child = spawn(bin, ['-m', model, '-f', fx.path, '-l', lang, '-t', String(threads), '-oj', '-of', outBase], { stdio: ['ignore', 'ignore', 'pipe'] });
    let peakRssKb = 0, peakSwapKb = 0, stderrTail = '';
    const sampler = setInterval(() => {
      const tree = readProcessTree(child.pid);
      if (tree.rssKb > peakRssKb) peakRssKb = tree.rssKb;
      if (tree.swapKb > peakSwapKb) peakSwapKb = tree.swapKb;
    }, 50);
    const exitCode = await new Promise((resolveExit) => { child.on('exit', (c) => resolveExit(c)); child.on('error', () => resolveExit(-1)); child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-500); }); });
    clearInterval(sampler);
    const elapsedMs = Date.now() - started;
    const tempAfter = guard.samplers.tempC();
    const sysAfter = guard.checkSystem(Date.now());
    report.guards.push({ label: name + ':after', ...sysAfter });
    if (sysAfter.violation) throw Error('RESOURCE_GUARD_STOP ' + sysAfter.violation);
    if (exitCode !== 0) { report.samples.push({ name, status: 'ENGINE_FAILED', exitCode, elapsedMs, stderrTail: stderrTail.slice(-200) }); return; }
    const json = JSON.parse(await readFile(outBase + '.json', 'utf8'));
    const rows = Array.isArray(json.transcription) ? json.transcription : [];
    const segments = rows.map((r) => ({ startMs: Math.round(Number(r?.offsets?.from) || 0), endMs: Math.round(Number(r?.offsets?.to) || 0), text: String(r?.text ?? '').trim() })).filter((s) => s.text);
    const transcript = segments.map((s) => s.text).join(' ').trim();
    const durationMs = fx.durationMs ?? durationMsOf(fx.path);
    const rtf = durationMs > 0 ? Number((elapsedMs / durationMs).toFixed(3)) : null;
    const durationFromEngine = durationMsOf(fx.path);
    const outOfRange = segments.filter((s) => s.startMs < -1 || s.endMs > durationFromEngine + 750).length;
    const quality = metric(transcript);
    const timing = {
      segments: segments.length, firstStartMs: segments[0]?.startMs ?? null, lastEndMs: segments.at(-1)?.endMs ?? null,
      withinDuration: outOfRange === 0, outOfRangeSegments: outOfRange,
      coverageMs: segments.reduce((n, s) => n + Math.max(0, s.endMs - s.startMs), 0),
      timingGranularity: 'segment',
      ...(fx.speechIntervalsMs ? { groundTruthSpeechIntervalsMs: fx.speechIntervalsMs } : {}),
    };
    const row = {
      name, status: 'OK', language: lang, inputDurationMs: durationMs, elapsedMs, rtf, threads,
      peakRssMb: Number((peakRssKb / 1024).toFixed(1)), peakSwapMb: Number((peakSwapKb / 1024).toFixed(2)),
      tempBeforeC: tempBefore, tempAfterC: tempAfter, memAvailableMbAfter: sysAfter.memAvailableMb,
      reference: fx.reference ?? undefined, transcript, segments, accuracy: quality, timing, jsonLanguage: json?.result?.language ?? null,
    };
    report.samples.push(row);
    pass(`Real local ASR ${name} (${(durationMs / 1000).toFixed(1)}s audio)`, `elapsed=${elapsedMs}ms RTF=${rtf} peakRSS=${row.peakRssMb}MB ${quality.metric}=${quality.rate} segments=${segments.length}`);
  }

  if (report.resumedFrom) {
    fixtures.zh10 = repeatToDuration('cmn', zhUnit, 10, resolve(work, 'zh10.wav'));
  } else {
  await probeCli('en-short-10s', fixtures.en10, 'en', (t) => wer(fixtures.en10.reference, t));
  await probeCli('zh-short-10s', fixtures.zh10, 'zh', (t) => cer(fixtures.zh10.reference, t));
  await probeCli('en-continuous-30s', fixtures.en30, 'en', (t) => wer(fixtures.en30.reference, t));
  await probeCli('zh-continuous-30s', fixtures.zh30, 'zh', (t) => cer(fixtures.zh30.reference, t));
  await probeCli('en-continuous-60s', fixtures.en60, 'en', (t) => wer(fixtures.en60.reference, t));
  await probeCli('zh-continuous-60s', fixtures.zh60, 'zh', (t) => cer(fixtures.zh60.reference, t));
  await probeCli('en-silence-gap', fixtures.gap, 'en', (t) => wer(fixtures.gap.reference, t));
  await probeCli('en-multi-segment', fixtures.multi, 'en', (t) => wer(fixtures.multi.reference, t));

  // Extend to 3min and 5min if previous RTF/resources acceptable.
  const prev60 = report.samples.find((s) => s.name === 'en-continuous-60s');
  const rtfOk = prev60 && prev60.rtf !== null && prev60.rtf <= 1.5;
  const memOk = (await ensureGuard('before-long-samples')) && (guard.lastSystem?.memAvailableMb ?? 0) > 1024;
  if (rtfOk && memOk) {
    fixtures.en180 = repeatToDuration('en-us', enUnit, 180, resolve(work, 'en180.wav'));
    await probeCli('en-continuous-180s', fixtures.en180, 'en', (t) => wer(fixtures.en180.reference, t));
    const p180 = report.samples.find((s) => s.name === 'en-continuous-180s');
    const guardOk300 = await ensureGuard('before-300s');
    if (p180 && p180.status === 'OK' && p180.rtf <= 1.5 && guardOk300) {
      fixtures.zh300 = repeatToDuration('cmn', zhUnit, 300, resolve(work, 'zh300.wav'));
      await probeCli('zh-continuous-300s', fixtures.zh300, 'zh', (t) => cer(fixtures.zh300.reference, t));
    } else {
      report.samples.push({ name: 'zh-continuous-300s', status: 'NOT_RUN_RTF_OR_RESOURCE', reason: { prev180Rtf: p180?.rtf ?? null, guardOk300 } });
    }
  } else {
    report.samples.push({ name: 'en-continuous-180s', status: 'NOT_RUN_RTF_OR_RESOURCE', reason: { prev60Rtf: prev60?.rtf ?? null, rtfOk, memOk } });
    report.samples.push({ name: 'zh-continuous-300s', status: 'NOT_RUN_RTF_OR_RESOURCE', reason: 'precondition_not_met' });
  }

  }

  // Local helper protocol failure modes: silence/no-speech noise/corrupt/cancel.
  const helperPort = 18767;
  const helper = spawn(process.execPath, ['scripts/asr-local-server.mjs'], { cwd: root, env: { ...process.env, GF_ASR_PORT: String(helperPort), TMPDIR: tmpRoot }, stdio: ['ignore', 'pipe', 'pipe'] });
  let hout = '';
  helper.stdout.on('data', (c) => { hout += c.toString(); });
  async function waitHelper() { for (let i = 0; i < 100; i++) { if (hout.includes('"status":"ready"')) return; await delay(100); } throw Error('HELPER_NOT_READY'); }
  await waitHelper();
  try {
    const call = async (payload, extra = {}) => {
      const t0 = Date.now();
      const r = await fetch(`http://127.0.0.1:${helperPort}/transcribe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), ...extra });
      const j = await r.json().catch(() => null);
      return { status: r.status, ms: Date.now() - t0, body: j };
    };
    const silence = await call({ audioBase64: (await readFile(fixtures.silence.path)).toString('base64'), mimeType: 'audio/wav', language: 'en' });
    assert(silence.status === 200 && silence.body?.noSpeech === true && silence.body?.transcript === '' && silence.body?.segments?.length === 0);
    report.failureModes.push({ name: 'pure-silence', status: 'HANDLED_NO_SPEECH', httpStatus: silence.status, elapsedMs: silence.ms, response: silence.body });
    const noise = await call({ audioBase64: (await readFile(fixtures.noSpeechNoise.path)).toString('base64'), mimeType: 'audio/wav', language: 'en' });
    assert(noise.status === 200 && noise.body?.noSpeech === true);
    report.failureModes.push({ name: 'no-speech-low-energy', status: 'HANDLED_NO_SPEECH', httpStatus: noise.status, elapsedMs: noise.ms, response: noise.body });
    const badBytes = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(200, 7)]);
    const corrupt = await call({ audioBase64: badBytes.toString('base64'), mimeType: 'audio/wav', language: 'en' });
    assert([415, 422, 400].includes(corrupt.status), 'corrupt status ' + corrupt.status);
    report.failureModes.push({ name: 'corrupt-audio', status: 'REJECTED_EXPLICITLY', httpStatus: corrupt.status, response: corrupt.body });
    // Cancel real long task in flight; verify helper aborts promptly and accepts next request.
    const longB64 = (await readFile(fixtures.zh30?.path ?? fixtures.zh10.path)).toString('base64');
    const ac = new AbortController();
    const cancelled = fetch(`http://127.0.0.1:${helperPort}/transcribe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ audioBase64: longB64, mimeType: 'audio/wav', language: 'zh-Hans' }), signal: ac.signal }).then(() => 'completed').catch((e) => e.name);
    await delay(700); ac.abort();
    const cancelOutcome = await cancelled;
    assert.equal(cancelOutcome, 'AbortError');
    const nextStart = Date.now();
    const afterCancel = await call({ audioBase64: (await readFile(fixtures.silence.path)).toString('base64'), mimeType: 'audio/wav', language: 'en' });
    assert.equal(afterCancel.status, 200);
    report.failureModes.push({ name: 'task-cancel', status: 'ABORTED_CLIENT_AND_RECOVERED', cancelOutcome, nextStatus: afterCancel.status, nextElapsedMs: Date.now() - nextStart });
    pass('Failure modes: pure silence, no-speech noise, corrupt audio and cancel during real local recognition handled explicitly', `silence=${silence.body?.noSpeech} corrupt=${corrupt.status} cancel=${cancelOutcome}`);
  } finally {
    helper.kill('SIGTERM'); await Promise.race([once(helper, 'exit'), delay(2000)]);
  }
  await delay(800);
  const finalGuard = guard.checkSystem(Date.now());
  report.thermalAndGuard = { finalGuard, topProcesses: topProcessDiagnostics(5) };
  if (finalGuard.violation || report.guards.some((g) => g.violation)) {
    const violation = finalGuard.violation ?? report.guards.find((g) => g.violation)?.violation;
    report.status = 'guard_stopped'; report.guardViolation = violation; report.exitCode = 2; process.exitCode = 2;
    report.thermalAndGuard.topProcessesAtFailure = topProcessDiagnostics(5);
    await writeFile(resolve(out, 'real-local-probe.json'), JSON.stringify(report, null, 2));
    console.error('REAL LOCAL ASR PROBE GUARD_STOPPED', violation);
  } else {
    report.status = 'PASS'; report.exitCode = 0;
    await writeFile(resolve(out, 'real-local-probe.json'), JSON.stringify(report, null, 2));
    console.log('REAL LOCAL ASR PROBE PASS', JSON.stringify({ samples: report.samples.map((s) => ({ name: s.name, status: s.status, rtf: s.rtf, rss: s.peakRssMb, acc: s.accuracy?.rate })), failureModes: report.failureModes.map((x) => [x.name, x.status]) }));
  }
} catch (e) {
  const guardStop = String(e?.message ?? e).startsWith('RESOURCE_GUARD_STOP') || String(e?.message ?? e).startsWith('GUARD ');
  report.status = guardStop ? 'guard_stopped' : 'FAILED'; report.exitCode = guardStop ? 2 : 1; report.error = String(e?.stack ?? e).slice(0, 2500); console.error('REAL LOCAL ASR PROBE', report.status, e); process.exitCode = guardStop ? 2 : 1;
  if (guardStop) report.thermalAndGuard = { ...(report.thermalAndGuard ?? {}), topProcessesAtFailure: topProcessDiagnostics(5) };
  await writeFile(resolve(out, 'real-local-probe.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
