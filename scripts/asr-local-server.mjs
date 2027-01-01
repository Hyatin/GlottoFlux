#!/usr/bin/env node
/**
 * Project-local ASR helper for real local recognition experiments ONLY.
 * Users run this loopback service explicitly; it is not started by the web app and holds
 * no persistent state. Audio bytes are written to a short-lived temp file for whisper.cpp
 * and immediately removed; transcripts are never logged or stored here.
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';

const port = Number(process.env.GF_ASR_PORT ?? 18765);
const host = process.env.GF_ASR_HOST ?? '127.0.0.1';
const bin = resolve(process.env.GF_ASR_BIN ?? 'test-results/asr-runtime/whisper.cpp-1.5.5/main');
const model = resolve(process.env.GF_ASR_MODEL ?? 'test-results/asr-runtime/ggml-tiny.bin');
const modelId = process.env.GF_ASR_MODEL_ID ?? 'whisper-tiny';
const threads = Number(process.env.GF_ASR_THREADS ?? 2);
const maxAudioBytes = Number(process.env.GF_ASR_MAX_AUDIO_BYTES ?? 32 * 1024 * 1024);
const timeoutMs = Number(process.env.GF_ASR_TIMEOUT_MS ?? 120000);
const version = process.env.GF_ASR_ENGINE_VERSION ?? 'whisper.cpp-v1.5.5';
const work = await mkdtemp(resolve(tmpdir(), 'gf-asr-helper-'));
let active = 0;

function corsHeaders(req) {
  const origin = typeof req.headers?.origin === 'string' ? req.headers.origin : '';
  const allowed = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin) ? origin : 'null';
  return {
    'access-control-allow-origin': allowed,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'Content-Type, Accept',
    'access-control-max-age': '60',
    vary: 'Origin',
  };
}
function json(res, status, data, req) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(req ? corsHeaders(req) : {}) });
  res.end(JSON.stringify(data));
}
function readBody(req, limit = 48 * 1024 * 1024) {
  return new Promise((ok, bad) => {
    const chunks = []; let total = 0;
    req.on('data', (c) => { total += c.length; if (total > limit) { bad(Error('BODY_TOO_LARGE')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => ok(Buffer.concat(chunks)));
    req.on('error', () => bad(Error('BODY_READ_ERROR')));
  });
}
function pcmRmsCheck(bytes) {
  // Read PCM16 mono samples from a WAV buffer (bounded check) to recognize pure silence.
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') return null;
  let off = 12, dataStart = -1, dataLen = 0, bits = 16, channels = 1;
  while (off + 8 <= bytes.length) {
    const id = bytes.toString('ascii', off, off + 4);
    const size = bytes.readUInt32LE(off + 4);
    if (id === 'fmt ') { channels = bytes.readUInt16LE(off + 10); bits = bytes.readUInt16LE(off + 22); }
    if (id === 'data') { dataStart = off + 8; dataLen = Math.min(size, bytes.length - dataStart); break; }
    off += 8 + size + (size % 2);
  }
  if (dataStart < 0 || bits !== 16) return null;
  const step = Math.max(2, Math.floor((dataLen / 2) / 200000) * 2); // bounded sample count
  let sum = 0, n = 0, peak = 0;
  for (let i = dataStart; i + 1 < dataStart + dataLen; i += step) {
    const v = bytes.readInt16LE(i) / 32768;
    sum += v * v; if (Math.abs(v) > peak) peak = Math.abs(v); n++;
  }
  const rms = n ? Math.sqrt(sum / n) : 0;
  return { rms, peak, channels, durationMs: Math.round((dataLen / 2 / channels) / 16000 * 1000) };
}
function runWhisper(file, language, outBase, signal) {
  return new Promise((resolvePromise) => {
    if (signal.aborted) return resolvePromise({ ok: false, code: 'CANCELLED' });
    const args = ['-m', model, '-f', file, '-l', language || 'auto', '-t', String(threads), '-oj', '-of', outBase];
    const started = Date.now();
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let settled = false;
    const finish = (r) => { if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener('abort', onAbort); resolvePromise(r); };
    const onAbort = () => { try { child.kill('SIGKILL'); } catch {} finish({ ok: false, code: 'CANCELLED' }); };
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish({ ok: false, code: 'ASR_TIMEOUT' }); }, timeoutMs);
    child.stderr.on('data', () => {});
    child.on('error', () => finish({ ok: false, code: 'ENGINE_START_FAILED' }));
    child.on('exit', (code) => {
      if (code !== 0) return finish({ ok: false, code: 'ASR_ENGINE_FAILED' });
      finish({ ok: true, processingMs: Date.now() - started });
    });
  });
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${host}:${port}`);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    if (!existsSync(bin) || !existsSync(model)) return json(res, 503, { ok: false, error: { code: 'LOCAL_ASR_NOT_INSTALLED' } }, req);
    return json(res, 200, {
      ok: true, engine: 'whisper.cpp', engineVersion: version, capabilities: ['asr'], models: [modelId],
      languages: ['en', 'zh', 'zh-Hans'], modelName: modelId, localOnly: true, license: 'MIT (whisper.cpp); model: MIT (ggml-org/whisper.cpp tiny)',
    }, req);
  }
  if (req.method === 'POST' && url.pathname === '/transcribe') {
    if (active >= 1) return json(res, 429, { ok: false, error: { code: 'RATE_LIMITED' } }, req);
    active++;
    const jobDir = await mkdtemp(resolve(work, 'job-'));
    const abort = new AbortController();
    const onResponseClose = () => { if (!res.writableEnded) abort.abort(); };
    res.on('close', onResponseClose);
    try {
      let body;
      try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return json(res, 400, { ok: false, error: { code: 'INVALID_JSON' } }, req); }
      if (!body || typeof body.audioBase64 !== 'string' || !body.audioBase64) return json(res, 400, { ok: false, error: { code: 'INVALID_AUDIO_INPUT' } }, req);
      const bytes = Buffer.from(body.audioBase64, 'base64');
      if (!bytes.length || bytes.length > maxAudioBytes) return json(res, 413, { ok: false, error: { code: 'AUDIO_TOO_LARGE' } }, req);
      const mime = typeof body.mimeType === 'string' ? body.mimeType : 'audio/wav';
      if (!/wav|wave|pcm/i.test(mime) && bytes.toString('ascii', 8, 12) !== 'WAVE') {
        return json(res, 415, { ok: false, error: { code: 'UNSUPPORTED_AUDIO_FORMAT' } }, req);
      }
      const energy = pcmRmsCheck(bytes);
      if (!energy) return json(res, 422, { ok: false, error: { code: 'INVALID_AUDIO_INPUT' } }, req);
      const rawLang = typeof body.language === 'string' && body.language.trim() ? body.language.trim() : 'auto';
      const lang = rawLang === 'auto' ? 'auto' : rawLang.split(/[-_]/)[0].toLowerCase();
      const input = resolve(jobDir, 'input.wav');
      const outBase = resolve(jobDir, 'result');
      await writeFile(input, bytes);
      if (energy && energy.rms < 0.0005) {
        // Pure silence / no speech: do not fabricate text; report honest noSpeech with real energy evidence.
        return json(res, 200, { ok: true, engine: 'whisper.cpp', engineVersion: version, modelName: modelId, language: lang, transcript: '', segments: [], noSpeech: true, silent: true, energyRms: Number(energy.rms.toFixed(6)), durationMs: energy.durationMs, processingMs: 0 }, req);
      }
      const run = await runWhisper(input, lang, outBase, abort.signal);
      if (!run.ok) return json(res, res.writableEnded ? 499 : run.code === 'ASR_TIMEOUT' ? 504 : 422, { ok: false, error: { code: run.code } }, req);
      let parsed;
      try { parsed = JSON.parse(await readFile(outBase + '.json', 'utf8')); } catch { return json(res, 500, { ok: false, error: { code: 'ENGINE_RESULT_INVALID' } }, req); }
      const rows = Array.isArray(parsed.transcription) ? parsed.transcription : [];
      const segments = [];
      for (const row of rows) {
        const text = typeof row?.text === 'string' ? row.text.trim() : '';
        if (!text) continue;
        if (/^\[(BLANK_AUDIO|MUSIC|SILENCE).*\]$/i.test(text)) continue;
        const from = Number(row?.offsets?.from);
        const to = Number(row?.offsets?.to);
        if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) continue;
        segments.push({ startMs: Math.round(from), endMs: Math.round(to), text });
      }
      const transcript = segments.map((s) => s.text).join(' ').trim();
      const durationMs = energy?.durationMs;
      return json(res, 200, {
        ok: true, engine: 'whisper.cpp', engineVersion: version, modelName: modelId, language: typeof parsed?.result?.language === 'string' ? parsed.result.language : lang,
        transcript, segments, noSpeech: !transcript, ...(durationMs !== undefined ? { durationMs } : {}), processingMs: run.processingMs, threads,
      }, req);
    } catch {
      return json(res, 500, { ok: false, error: { code: 'LOCAL_ASR_ERROR' } }, req);
    } finally {
      res.off('close', onResponseClose);
      active = Math.max(0, active - 1);
      await rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  return json(res, 404, { ok: false, error: { code: 'NOT_FOUND' } }, req);
});
await new Promise((ok) => server.listen(port, host, ok));
console.log(JSON.stringify({ status: 'ready', host, port, engine: 'whisper.cpp', version, model: modelId, localOnly: true }));
const shutdown = async () => { server.close(); await rm(work, { recursive: true, force: true }).catch(() => {}); process.exit(0); };
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
