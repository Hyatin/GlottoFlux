/**
 * Phase II-4B.0/4B.1 real browser bounded compressed-media extraction acceptance.
 * Uses locally generated original MP3 fixtures (ffmpeg libmp3lame, no copyrighted content)
 * and verifies frame-slice extraction against independent ffmpeg reference decodes.
 */
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { startViteHarness } from './lib/vite-harness.mjs';
import { ResourceGuard, DEFAULT_SYSTEM_LIMITS } from './lib/resource-guard.mjs';
import { GuardStopError, evaluatePerfGuard, startIndependentGuardMonitor, guardFailureReport } from './lib/perf-guard.mjs';

const root = resolve('.');
const tmpRoot = resolve(process.env.GF_TMP_ROOT ?? 'test-results/tmp');
await mkdir(tmpRoot, { recursive: true });
process.env.TMPDIR = tmpRoot;
const fixturesDir = resolve(root, 'test-results/asr-extract-fixtures');
await mkdir(fixturesDir, { recursive: true });
const work = await mkdtemp(resolve(tmpRoot, 'asr-extract-'));
const out = resolve('docs/evidence/asr/phase-ii-4r'); await mkdir(out, { recursive: true });
const report = { startedAt: new Date().toISOString(), exitCode: null, fixtures: [], checks: [], extractions: [], status: '', resourceGuard: { limits: DEFAULT_SYSTEM_LIMITS, checks: [], violations: [] } };
const guard = new ResourceGuard();
const guardChecks = [];
let independentGuard;
const pass = (name, detail = '') => { report.checks.push({ name, status: 'PASS', detail: String(detail).slice(0, 500) }); console.log('PASS', name, String(detail).slice(0, 260)); };
function guardCheckpoint(label, withDirect = true) {
  const mv = independentGuard?.violation() ?? null;
  if (mv) {
    report.resourceGuard.checks.push({ label, violation: mv, source: 'independent-worker' });
    guardChecks.push({ phase: label, violation: mv });
    throw new GuardStopError(mv, label);
  }
  if (withDirect) {
    const chk = guard.checkSystem(Date.now());
    report.resourceGuard.checks.push({ label, violation: chk.violation, memAvailableMb: chk.memAvailableMb, tempC: chk.tempC, diskFreeMb: chk.diskFreeMb, swapActivityPagesPer2s: chk.swapActivityPagesPer2s, swapActivityWindowMs: chk.swapActivityWindowMs, pageSizeBytes: chk.pageSizeBytes });
    guardChecks.push({ phase: label, violation: chk.violation });
    if (chk.violation) throw new GuardStopError(chk.violation, label);
  } else {
    guardChecks.push({ phase: label, violation: null });
  }
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

function makeNoiseMp3(path, seconds, extra = []) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
    `anoisesrc=color=pink:sample_rate=44100:duration=${seconds}:amplitude=0.3`, '-ac', '1', '-c:a', 'libmp3lame', ...extra, path], { stdio: 'ignore' });
  return path;
}
function refPcm(path, startMs, durationMs = 1000) {
  const buf = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-ss', String(startMs / 1000), '-t', String(durationMs / 1000), '-i', path, '-ar', '16000', '-ac', '1', '-f', 's16le', '-']);
  const arr = [];
  for (let i = 0; i + 1 < buf.length; i += 2) arr.push(buf.readInt16LE(i));
  return arr;
}
function corrBestLag(extracted, ref, maxLag = 400) {
  const n = Math.min(extracted.length, ref.length);
  if (n < 2000) return { corr: 0, lag: 0, meanAbsErr: 1e9 };
  let best = { corr: -2, lag: 0, meanAbsErr: 1e9 };
  const step = Math.max(1, Math.floor(n / 8000));
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let dot = 0, e1 = 0, e2 = 0, err = 0, cnt = 0;
    for (let i = 400; i < n - 400; i += step) {
      const x = extracted[i] ?? 0, y = ref[i + lag] ?? 0;
      dot += x * y; e1 += x * x; e2 += y * y; err += Math.abs(x - y); cnt++;
    }
    const c = dot / Math.max(1, Math.sqrt(e1 * e2));
    if (c > best.corr) best = { corr: Number(c.toFixed(4)), lag, meanAbsErr: Number((err / Math.max(1, cnt)).toFixed(1)) };
  }
  return best;
}
const fixtureServer = createServer(async (req, res) => {
  try {
    const name = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname.slice(1));
    if (!/^[a-zA-Z0-9_.-]+$/.test(name)) return res.writeHead(404).end();
    const data = await readFile(resolve(name === 'corrupt.mp3' ? work : fixturesDir, name));
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(data.length), 'access-control-allow-origin': '*' });
    res.end(data);
  } catch { res.writeHead(404).end(); }
});
await new Promise((ok) => fixtureServer.listen(4392, '127.0.0.1', ok));
const vite = await startViteHarness({ port: 4391 });
const browser = await chromium.launch({ executablePath: process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium', headless: true });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto(vite.url + '/');
try {
  independentGuard = await startIndependentGuardMonitor({ intervalMs: 500 });
  guardCheckpoint('start');
  // Generate original local MP3 fixtures: real 3min, >15min, 30min, 60min (>16MiB), VBR, short different content, corrupt.
  const specs = [
    { name: 'short3m.mp3', seconds: 185, args: ['-b:a', '96k'], kind: '3min' },
    { name: 'long16m.mp3', seconds: 1000, args: ['-b:a', '48k'], kind: 'gt15min' },
    { name: 'long30m.mp3', seconds: 1810, args: ['-b:a', '48k'], kind: '30min' },
    { name: 'long60m.mp3', seconds: 3610, args: ['-b:a', '48k'], kind: '60min_gt16MiB' },
    { name: 'vbr30s.mp3', seconds: 35, args: ['-q:a', '4'], kind: 'vbr' },
    { name: 'other20s.mp3', seconds: 25, args: ['-b:a', '64k'], kind: 'replacement' },
  ];
  for (const sp of specs) {
    const target = resolve(fixturesDir, sp.name);
    let existing = null;
    try { existing = await stat(target); } catch { /* generate */ }
    const t0 = Date.now();
    if (!existing || existing.size < 1000) makeNoiseMp3(target, sp.seconds, sp.args);
    const st = await stat(target);
    const reused = Boolean(existing && existing.size >= 1000);
    report.fixtures.push({ name: sp.name, kind: sp.kind, seconds: sp.seconds, bytes: st.size, generatedMs: Date.now() - t0, reused });
    console.log('FIXTURE', sp.name, st.size, 'bytes', Date.now() - t0, 'ms', reused ? 'reused' : 'generated');
    guardCheckpoint(`after-fixture-${sp.name}`, false);
  }
  guardCheckpoint('after-fixtures', true);
  const corruptPath = resolve(work, 'corrupt.mp3');
  { const b = Buffer.alloc(4096, 7); b.write('ID3', 0); await writeFile(corruptPath, b); }
  const f60 = await stat(resolve(fixturesDir, 'long60m.mp3'));
  assert(f60.size > 16 * 1024 * 1024, '60min fixture must exceed 16MiB: ' + f60.size);
  pass('real long MP3 fixtures generated locally (3min, >15min, 30min, 60min >16MiB, VBR, replacement, corrupt)', JSON.stringify(report.fixtures.map((f) => [f.name, f.bytes])));

  // Interface is replaceable via registry hook.
  const registryCheck = await page.evaluate(async () => {
    const m = await import('/src/asr-audio.ts');
    const me = await import('/src/media-extract.ts');
    const before = me.mediaExtractors.list().map((e) => e.id);
    m.registerBoundedMediaExtractor({
      id: 'test-custom-extractor', methods: ['wav_pcm_slice'],
      supports: (_size, req) => req.format === 'x-test',
      extract: async () => ({ pcm16: new Uint8Array(320), sampleRate: 16000, channels: 1, durationMs: 10, sourceStartMs: 0, sourceEndMs: 10, method: 'wav_pcm_slice', preRollMsUsed: 0, decodedBytes: 320 }),
    });
    const blob = new Blob([new Uint8Array(8)]);
    const out = await m.extractAsrSliceFromBlob(blob, { assetId: 'x', format: 'x-test', startMs: 0, endMs: 10 });
    m.resetBoundedMediaExtractors();
    const after = me.mediaExtractors.list().map((e) => e.id);
    return { before, after, out };
  });
  assert.deepEqual(registryCheck.before, ['wav-pcm-slice', 'mp3-frame-slice', 'bounded-compressed-fallback']);
  assert.deepEqual(registryCheck.after, registryCheck.before);
  assert(registryCheck.out && registryCheck.out.method === 'wav_pcm_slice');
  pass('replaceable bounded media extractor interface registry works (custom extractor registered/reset)', registryCheck.before.join(','));

  async function extract(name, opts) {
    return page.evaluate(async ({ name, opts }) => {
      const m = await import('/src/asr-audio.ts');
      const blob = await fetch('http://127.0.0.1:4392/' + name).then((r) => r.blob());
      const t0 = performance.now();
      try {
        const s = await m.extractAsrSliceFromBlob(blob, { assetId: opts.assetId ?? 'aud-1', assetVersion: opts.assetVersion ?? 'v1', format: 'mp3', fileName: name, startMs: opts.startMs, endMs: opts.endMs, ...(opts.preRollMs !== undefined ? { preRollMs: opts.preRollMs } : {}) });
        const elapsedMs = Number((performance.now() - t0).toFixed(1));
        const totalSamples = s.pcm16.byteLength / 2;
        const take = (startSec) => {
          const a = Math.max(0, Math.min(totalSamples - 16000, Math.round(startSec * 16000)));
          const bytes = s.pcm16.subarray(a * 2, (a + 16000) * 2);
          let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + 0x8000)));
          return btoa(bin);
        };
        return {
          ok: true, elapsedMs, durationMs: s.durationMs, method: s.method, preRollMsUsed: s.preRollMsUsed,
          decodedBytes: s.decodedBytes, framesDecoded: s.framesDecoded, cacheHit: s.cacheHit, containerDurationMs: s.containerDurationMs,
          pcm16Bytes: s.pcm16.byteLength,
          samples: { start: take(0), mid: take(15), end: take(29) },
          cache: m.getMp3IndexCacheStats(),
        };
      } catch (e) {
        return { ok: false, error: String(e instanceof Error ? e.message : e), elapsedMs: Number((performance.now() - t0).toFixed(1)) };
      }
    }, { name, opts });
  }
  function decodeChunkB64(b64) {
    const buf = Buffer.from(b64, 'base64'); const arr = []; for (let i = 0; i + 1 < buf.length; i += 2) arr.push(buf.readInt16LE(i)); return arr;
  }
  // Clear cache before deterministic sequence.
  await page.evaluate(async () => { const m = await import('/src/asr-audio.ts'); m.clearMp3IndexCache(); });

  // Extract middle and tail 30s from each real long fixture and compare 1s samples with independent ffmpeg decode.
  const longCases = [
    { name: 'short3m.mp3', expectedSec: 185 },
    { name: 'long16m.mp3', expectedSec: 1000 },
    { name: 'long30m.mp3', expectedSec: 1810 },
    { name: 'long60m.mp3', expectedSec: 3610 },
  ];
  for (const lc of longCases) {
    const path = resolve(fixturesDir, lc.name);
    for (const pos of [{ label: 'middle', startMs: Math.round((lc.expectedSec * 1000) / 2), endMs: Math.round((lc.expectedSec * 1000) / 2) + 30_000 }, { label: 'tail', startMs: lc.expectedSec * 1000 - 30_500, endMs: lc.expectedSec * 1000 - 500 }]) {
      const r = await extract(lc.name, { assetId: lc.name, assetVersion: 'v1', startMs: pos.startMs, endMs: pos.endMs });
      assert(r.ok, JSON.stringify(r));
      assert.equal(r.method, 'mp3_frame_slice');
      assert(Math.abs(r.durationMs - 30_000) <= 30, `duration ${r.durationMs}`);
      assert(Math.abs((r.containerDurationMs ?? 0) - lc.expectedSec * 1000) < 250, `container ${r.containerDurationMs} expected ${lc.expectedSec * 1000}`);
      assert(r.decodedBytes < 3 * 1024 * 1024, `slice decode bytes should be bounded: ${r.decodedBytes}`);
      const comparisons = [];
      for (const off of [0, 15, 29]) {
        const sMs = pos.startMs + off * 1000;
        const ref = refPcm(path, sMs, 1000);
        const got = decodeChunkB64(r.samples[off === 0 ? 'start' : off === 15 ? 'mid' : 'end']);
        const cmp = corrBestLag(got, ref, 400);
        comparisons.push({ second: off, ...cmp });
      }
      assert(comparisons.every((c) => c.corr >= 0.85), JSON.stringify({ lc: lc.name, pos, comparisons }));
      const row = { fixture: lc.name, kind: lc.kind ?? lc.name, position: pos.label, startMs: pos.startMs, endMs: pos.endMs, elapsedMs: r.elapsedMs, durationMs: r.durationMs, containerDurationMs: r.containerDurationMs, decodedBytes: r.decodedBytes, framesDecoded: r.framesDecoded, preRollMsUsed: r.preRollMsUsed, cacheHit: r.cacheHit, pcm16Bytes: r.pcm16Bytes, comparisons };
      report.extractions.push(row);
      guardCheckpoint(`after-extract-${lc.name}-${pos.label}`, false);
      pass(`real ${lc.name} ${pos.label} 30s extraction bounded + independent reference match`, `elapsed=${r.elapsedMs}ms decoded=${r.decodedBytes}B frames=${r.framesDecoded} cacheHit=${r.cacheHit} corr=${comparisons.map((c) => c.corr).join('/')} lag=${comparisons.map((c) => c.lag).join('/')}`);
    }
  }

  // VBR + non-zero start extraction.
  const vbr = await extract('vbr30s.mp3', { assetId: 'vbr', assetVersion: 'v1', startMs: 7000, endMs: 17000 });
  assert(vbr.ok && vbr.method === 'mp3_frame_slice');
  assert(Math.abs(vbr.durationMs - 10_000) <= 30);
  const vbrRef = refPcm(resolve(fixturesDir, 'vbr30s.mp3'), 7000, 1000);
  const vbrCmp = corrBestLag(decodeChunkB64(vbr.samples.start), vbrRef, 400);
  assert(vbrCmp.corr >= 0.8, JSON.stringify(vbrCmp));
  pass('VBR MP3 non-zero start extraction verified against reference decode', `duration=${vbr.durationMs}ms corr=${vbrCmp.corr} lag=${vbrCmp.lag}`);

  // 100 consecutive windows on 30min MP3: cached index, bounded per-window decode, no full rescan.
  await page.evaluate(async () => { const m = await import('/src/asr-audio.ts'); m.clearMp3IndexCache(); });
  const seqStart = Date.now();
  const seqFirst = await extract('long30m.mp3', { assetId: 'seq30m', assetVersion: 'v1', startMs: 100_000, endMs: 102_000 });
  assert(seqFirst.ok && seqFirst.cacheHit === false);
  let seqOk = 1, seqDecodedTotal = 0;
  for (let i = 1; i < 100; i++) {
    const startMs = 100_000 + i * 2_000;
    const r = await extract('long30m.mp3', { assetId: 'seq30m', assetVersion: 'v1', startMs, endMs: startMs + 2_000 });
    assert(r.ok, `window ${i}: ${JSON.stringify(r)}`);
    assert(r.cacheHit === true, 'expected cached MP3 index for subsequent windows');
    assert(Math.abs(r.durationMs - 2_000) <= 30);
    seqOk++; seqDecodedTotal += r.decodedBytes;
  }
  const seqMs = Date.now() - seqStart;
  const seqStats = await page.evaluate(async () => { const m = await import('/src/asr-audio.ts'); return m.getMp3IndexCacheStats(); });
  assert.equal(seqStats.scans, 1, 'only one frame-index scan for 100 windows');
  assert(seqStats.hits >= 99, JSON.stringify(seqStats));
  pass('100 consecutive 30min MP3 windows extracted with cached index (no full rescan per window)', `ok=${seqOk} totalMs=${seqMs} avgMs=${(seqMs / 100).toFixed(1)} decodedTotal=${seqDecodedTotal}B stats=${JSON.stringify(seqStats)}`);
  report.consecutive100 = { windows: seqOk, totalMs: seqMs, cacheStats: seqStats, totalDecodedBytes: seqDecodedTotal };

  // Cancel & resume: pre-aborted and in-flight abort; next window succeeds.
  const cancelCheck = await page.evaluate(async () => {
    const m = await import('/src/asr-audio.ts');
    const blob = await fetch('http://127.0.0.1:4392/long60m.mp3').then((r) => r.blob());
    const ac = new AbortController(); ac.abort();
    let preAbort = '';
    try { await m.extractAsrSliceFromBlob(blob, { assetId: 'cancel', assetVersion: 'v1', format: 'mp3', fileName: 'long60m.mp3', startMs: 50_000, endMs: 80_000, signal: ac.signal }); preAbort = 'completed'; } catch (e) { preAbort = String(e instanceof Error ? e.message : e); }
    const ac2 = new AbortController();
    const p = m.extractAsrSliceFromBlob(blob, { assetId: 'cancel', assetVersion: 'v1', format: 'mp3', fileName: 'long60m.mp3', startMs: 50_000, endMs: 80_000, signal: ac2.signal }).then((s) => ({ ok: true, durationMs: s.durationMs })).catch((e) => ({ ok: false, error: String(e instanceof Error ? e.message : e) }));
    setTimeout(() => ac2.abort(), 1);
    const inflight = await p;
    const next = await m.extractAsrSliceFromBlob(blob, { assetId: 'cancel', assetVersion: 'v1', format: 'mp3', fileName: 'long60m.mp3', startMs: 120_000, endMs: 122_000 });
    return { preAbort, inflight, next: { ok: true, durationMs: next.durationMs } };
  });
  assert.equal(cancelCheck.preAbort, 'CANCELLED');
  assert(cancelCheck.inflight.ok === false && cancelCheck.inflight.error === 'CANCELLED', JSON.stringify(cancelCheck.inflight));
  assert(cancelCheck.next.ok === true);
  pass('extraction cancellation (pre-aborted/in-flight abort) stops and next window resumes successfully', JSON.stringify(cancelCheck));

  // Corrupt MP3 rejected explicitly; replacement invalidation via assetVersion/storage identity.
  const corrupt = await extract('corrupt.mp3', { assetId: 'corrupt', assetVersion: 'v1', startMs: 0, endMs: 1000 });
  assert(corrupt.ok === false && /CORRUPT_MP3|MP3_DECODE_FAILED/.test(corrupt.error), JSON.stringify(corrupt));
  const firstVer = await extract('short3m.mp3', { assetId: 'replace-asset', assetVersion: 'v1', startMs: 1000, endMs: 3000 });
  const secondVer = await extract('other20s.mp3', { assetId: 'replace-asset', assetVersion: 'v2', startMs: 1000, endMs: 3000 });
  assert(firstVer.ok && secondVer.ok && secondVer.cacheHit === false);
  assert(firstVer.containerDurationMs > 100_000 && secondVer.containerDurationMs < 40_000);
  const againV2 = await extract('other20s.mp3', { assetId: 'replace-asset', assetVersion: 'v2', startMs: 4000, endMs: 6000 });
  assert(againV2.ok && againV2.cacheHit === true);
  pass('corrupt MP3 rejected explicitly; asset replacement invalidates frame-index cache', `corrupt=${corrupt.error} v1Dur=${firstVer.containerDurationMs} v2Dur=${secondVer.containerDurationMs} v2Hit=${againV2.cacheHit}`);
  report.cancelResume = cancelCheck;
  report.replacement = { v1ContainerMs: firstVer.containerDurationMs, v2ContainerMs: secondVer.containerDurationMs, v2CacheHit: againV2.cacheHit };
  report.corrupt = corrupt;
  await sleepMs(800);
  guardCheckpoint('final', true);
  const guardOutcome = evaluatePerfGuard(guardChecks);
  report.resourceGuard.violations = guardOutcome.violations;
  report.exitCode = guardOutcome.exitCode;
  if (guardOutcome.exitCode !== 0) throw new GuardStopError(guardOutcome.violations[0].violation, guardOutcome.violations[0].phase);
  report.status = 'PASS';
  await writeFile(resolve(out, 'extraction-results.json'), JSON.stringify(report, null, 2));
  console.log('ASR EXTRACTION ACCEPT PASS', JSON.stringify({ fixtures: report.fixtures.length, extractions: report.extractions.length, checks: report.checks.length }));
} catch (e) {
  const guardStop = e instanceof GuardStopError;
  report.status = guardStop ? 'guard_stopped' : 'FAILED'; report.exitCode = guardStop ? 2 : 1;
  report.error = String(e?.stack ?? e).slice(0, 2500);
  if (guardStop) { report.resourceGuard.violations = evaluatePerfGuard(guardChecks).violations; report.resourceGuard.failure = guardFailureReport(e.phase, e.violation); }
  console.error('ASR EXTRACTION ACCEPT', report.status, e);
  process.exitCode = report.exitCode;
  await writeFile(resolve(out, 'extraction-results.json'), JSON.stringify(report, null, 2)).catch(() => {});
} finally {
  await independentGuard?.stop().catch(() => {});
  await browser.close().catch(() => {});
  await vite.stop().catch(() => {});
  try { fixtureServer.closeAllConnections?.(); } catch {}
  await new Promise((r) => fixtureServer.close(r));
  await rm(work, { recursive: true, force: true }).catch(() => {});
}
