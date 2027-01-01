import { getMediaBlob, type AudioAsset } from './audio-store.ts';
import {
  MP3_LIMITS, MP3_DECODER_DELAY_SAMPLES, findNextMp3Sync, parseMp3FrameHeader, parseMp3XingInfo,
  selectMp3SliceRange,
  type Mp3Frame, type Mp3Index, type Mp3XingInfo,
} from '@glottoflux/application';
import { mediaExtractors, type BoundedMediaExtractor, type ExtractedPcmSlice, type MediaExtractionRequest } from './media-extract.ts';

/** Bounded decode limits: compressed non-MP3 files are only decoded whole when short; long MP3 uses frame slicing. */
export const ASR_DECODE_LIMITS = Object.freeze({
  targetSampleRate: 16000,
  maxSliceBytes: 32 * 1024 * 1024,
  maxCompressedDecodeBytes: 16 * 1024 * 1024,
  maxCompressedDecodeMs: 15 * 60 * 1000,
  mp3PreRollMs: 2000,
  mp3MinPreRollFrames: 12,
  mp3MaxSliceBytes: 96 * 1024 * 1024,
  mp3MaxCacheEntries: 4,
  mp3MaxCachedFrames: 300_000,
});

export type AsrChunkWav = Readonly<{
  audioBase64: string;
  mimeType: 'audio/wav';
  durationMs: number;
  sampleRate: 16000;
  channels: 1;
  bytes: number;
  decodeMode: 'wav_pcm_slice' | 'mp3_frame_slice' | 'bounded_compressed_decode';
}>;

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + step)));
  return btoa(bin);
}
function samplesToPcm16(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]!));
    dv.setInt16(i * 2, Math.round(v * 32767), true);
  }
  return out;
}
function pcm16ToWav(pcm: Uint8Array): Uint8Array {
  const sr = ASR_DECODE_LIMITS.targetSampleRate;
  const out = new Uint8Array(44 + pcm.length);
  const dv = new DataView(out.buffer);
  const write = (off: number, s: string) => { for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i); };
  write(0, 'RIFF'); dv.setUint32(4, 36 + pcm.length, true); write(8, 'WAVE'); write(12, 'fmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  write(36, 'data'); dv.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}
function resampleTo16kMono(channels: readonly Float32Array[], sourceRate: number): Float32Array {
  const targetRate = ASR_DECODE_LIMITS.targetSampleRate;
  const inLen = channels[0]?.length ?? 0;
  if (!inLen || !Number.isFinite(sourceRate) || sourceRate <= 0) return new Float32Array(0);
  const mono = new Float32Array(inLen);
  for (const ch of channels) for (let i = 0; i < inLen; i++) mono[i] = (mono[i] ?? 0) + ch[i]! / channels.length;
  if (Math.round(sourceRate) === targetRate) return mono;
  const outLen = Math.max(1, Math.round((inLen * targetRate) / sourceRate));
  const out = new Float32Array(outLen);
  const ratio = sourceRate / targetRate;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.min(inLen - 1, Math.floor(pos));
    const i1 = Math.min(inLen - 1, i0 + 1);
    const f = pos - i0;
    out[i] = mono[i0]! * (1 - f) + mono[i1]! * f;
  }
  return out;
}

// ---------------------------------------------------------------------------
// WAV PCM slice extractor
// ---------------------------------------------------------------------------
type WavInfo = Readonly<{ audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number; blockAlign: number; dataOffset: number; dataSize: number; totalFrames: number }>;
async function readWavInfo(blob: Blob): Promise<WavInfo | undefined> {
  const maxHeader = Math.min(blob.size, 1024 * 1024);
  const head = new Uint8Array(await blob.slice(0, maxHeader).arrayBuffer());
  if (head.length < 44) return undefined;
  const dv = new DataView(head.buffer);
  const tag = (off: number) => String.fromCharCode(head[off]!, head[off + 1]!, head[off + 2]!, head[off + 3]!);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return undefined;
  let off = 12, audioFormat = 0, channels = 0, sampleRate = 0, bitsPerSample = 0, blockAlign = 0, dataOffset = -1, dataSize = 0;
  while (off + 8 <= head.length) {
    const id = tag(off);
    const size = dv.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 'fmt ' && body + 16 <= head.length) {
      audioFormat = dv.getUint16(body, true); channels = dv.getUint16(body + 2, true);
      sampleRate = dv.getUint32(body + 4, true); blockAlign = dv.getUint16(body + 12, true); bitsPerSample = dv.getUint16(body + 14, true);
    } else if (id === 'data') {
      dataOffset = body;
      dataSize = Math.min(size, blob.size - body);
      break;
    }
    off = body + size + (size % 2);
  }
  if (!audioFormat || !channels || !sampleRate || !bitsPerSample || dataOffset < 0 || dataSize <= 0) return undefined;
  if (!blockAlign) blockAlign = Math.max(1, Math.floor((channels * bitsPerSample) / 8));
  return { audioFormat, channels, sampleRate, bitsPerSample, blockAlign, dataOffset, dataSize, totalFrames: Math.floor(dataSize / blockAlign) };
}
function pcmToMonoFloat(raw: Uint8Array, info: WavInfo): Float32Array {
  const frames = Math.floor(raw.length / info.blockAlign);
  const mono = new Float32Array(frames);
  const bps = info.bitsPerSample / 8;
  const frameBytes = info.blockAlign;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    const base = f * frameBytes;
    for (let c = 0; c < info.channels; c++) {
      const p = base + c * bps;
      let v = 0;
      if (info.audioFormat === 1) {
        if (info.bitsPerSample === 8) v = (raw[p]! - 128) / 128;
        else if (info.bitsPerSample === 16) v = dv.getInt16(p, true) / 32768;
        else if (info.bitsPerSample === 24) {
          const x = raw[p]! | (raw[p + 1]! << 8) | (raw[p + 2]! << 16);
          v = ((x & 0x800000) ? x | ~0xffffff : x) / 8388608;
        } else if (info.bitsPerSample === 32) v = dv.getInt32(p, true) / 2147483648;
      } else if (info.audioFormat === 3 && info.bitsPerSample === 32) v = dv.getFloat32(p, true);
      sum += v;
    }
    mono[f] = sum / info.channels;
  }
  return mono;
}
function makeExtracted(pcmSamples: Float32Array, request: MediaExtractionRequest, method: ExtractedPcmSlice['method'], extra: Partial<ExtractedPcmSlice> = {}): ExtractedPcmSlice {
  const pcm16 = samplesToPcm16(pcmSamples);
  return {
    pcm16, sampleRate: 16000, channels: 1,
    durationMs: Math.max(1, Math.round((pcmSamples.length * 1000) / 16000)),
    sourceStartMs: request.startMs, sourceEndMs: request.endMs,
    method, preRollMsUsed: 0, decodedBytes: pcm16.length,
    ...extra,
  };
}
const wavExtractor: BoundedMediaExtractor = {
  id: 'wav-pcm-slice',
  methods: ['wav_pcm_slice'],
  supports: (_blobSize, request) => /\.?wav(e)?$/i.test((request.fileName ?? '').split('.').pop() ?? '') || (request.format ?? '').toLowerCase().includes('wav'),
  async extract(blob, request) {
    if (request.signal?.aborted) throw Error('CANCELLED');
    if (!Number.isFinite(request.startMs) || !Number.isFinite(request.endMs) || request.startMs < 0 || request.endMs <= request.startMs) throw Error('INVALID_AUDIO_RANGE');
    const wavInfo = await readWavInfo(blob);
    if (!wavInfo) throw Error('UNSUPPORTED_AUDIO_FORMAT');
    if (!((wavInfo.audioFormat === 1 && [8, 16, 24, 32].includes(wavInfo.bitsPerSample)) || (wavInfo.audioFormat === 3 && wavInfo.bitsPerSample === 32))) {
      throw Error('UNSUPPORTED_AUDIO_FORMAT');
    }
    const startFrame = Math.min(wavInfo.totalFrames, Math.max(0, Math.floor((request.startMs * wavInfo.sampleRate) / 1000)));
    const endFrame = Math.min(wavInfo.totalFrames, Math.max(startFrame + 1, Math.ceil((request.endMs * wavInfo.sampleRate) / 1000)));
    const sliceStart = wavInfo.dataOffset + startFrame * wavInfo.blockAlign;
    const sliceBytes = (endFrame - startFrame) * wavInfo.blockAlign;
    if (sliceBytes > ASR_DECODE_LIMITS.maxSliceBytes) throw Error('AUDIO_CHUNK_TOO_LARGE');
    const raw = new Uint8Array(await blob.slice(sliceStart, sliceStart + sliceBytes).arrayBuffer());
    if (request.signal?.aborted) throw Error('CANCELLED');
    const mono = pcmToMonoFloat(raw, wavInfo);
    const resampled = resampleTo16kMono([mono], wavInfo.sampleRate);
    return makeExtracted(resampled, request, 'wav_pcm_slice', { containerDurationMs: Math.round((wavInfo.totalFrames * 1000) / wavInfo.sampleRate) });
  },
};

// ---------------------------------------------------------------------------
// MP3 bounded frame-index scanner + slice extractor
// ---------------------------------------------------------------------------
type Mp3CacheEntry = Readonly<{ key: string; index: Mp3Index }>;
const mp3IndexCache: Mp3CacheEntry[] = [];
const mp3CacheStats = { hits: 0, misses: 0, scans: 0, evictions: 0 };
function mp3CacheKey(request: MediaExtractionRequest, blobSize: number): string {
  return [request.assetId, request.assetVersion ?? '', request.format ?? '', request.fileName ?? '', blobSize].join('|');
}
function cacheGet(key: string): Mp3Index | undefined {
  const idx = mp3IndexCache.findIndex((e) => e.key === key);
  if (idx < 0) { mp3CacheStats.misses++; return undefined; }
  const [entry] = mp3IndexCache.splice(idx, 1);
  mp3IndexCache.push(entry!);
  mp3CacheStats.hits++;
  return entry!.index;
}
function cachePut(key: string, index: Mp3Index): void {
  const existing = mp3IndexCache.findIndex((e) => e.key === key);
  if (existing >= 0) mp3IndexCache.splice(existing, 1);
  mp3IndexCache.push({ key, index });
  const totalFrames = () => mp3IndexCache.reduce((n, e) => n + e.index.frames.length, 0);
  while (mp3IndexCache.length > ASR_DECODE_LIMITS.mp3MaxCacheEntries || (mp3IndexCache.length > 1 && totalFrames() > ASR_DECODE_LIMITS.mp3MaxCachedFrames)) {
    mp3IndexCache.shift(); mp3CacheStats.evictions++;
  }
}
export function getMp3IndexCacheStats(): Readonly<{ hits: number; misses: number; scans: number; evictions: number; entries: number; frames: number }> {
  return { ...mp3CacheStats, entries: mp3IndexCache.length, frames: mp3IndexCache.reduce((n, e) => n + e.index.frames.length, 0) };
}
export function clearMp3IndexCache(): void {
  mp3IndexCache.length = 0;
  mp3CacheStats.hits = 0; mp3CacheStats.misses = 0; mp3CacheStats.scans = 0; mp3CacheStats.evictions = 0;
}

/** Bounded chunked header scan: reads Blob sequentially in small buffers, never decodes PCM or loads whole file into memory. */
async function scanMp3Index(blob: Blob): Promise<Mp3Index> {
  const size = blob.size;
  if (size < 4) throw Error('CORRUPT_MP3');
  const u8 = (b: ArrayBuffer) => new Uint8Array(b);
  let pos = 0;
  let id3v2Bytes = 0;
  // Skip leading ID3v2 tags using only 10-byte headers.
  for (let guard = 0; guard < 16; guard++) {
    if (pos + 10 > size) break;
    const h = u8(await blob.slice(pos, pos + 10).arrayBuffer());
    if (!(h[0] === 0x49 && h[1] === 0x44 && h[2] === 0x33)) break;
    const tagSize = ((h[6]! & 0x7f) << 21) | ((h[7]! & 0x7f) << 14) | ((h[8]! & 0x7f) << 7) | (h[9]! & 0x7f);
    const total = 10 + tagSize;
    if (tagSize <= 0 || pos + total > size) throw Error('CORRUPT_MP3');
    id3v2Bytes += total;
    pos += total;
  }
  let end = size;
  let id3v1 = false, ape = false;
  if (end - 128 >= pos) {
    const tail = u8(await blob.slice(end - 128, end).arrayBuffer());
    if (tail[0] === 0x54 && tail[1] === 0x41 && tail[2] === 0x47) { id3v1 = true; end -= 128; }
  }
  if (end - 32 >= pos) {
    const tail = u8(await blob.slice(end - 32, end).arrayBuffer());
    if (tail[0] === 0x41 && tail[1] === 0x50 && tail[2] === 0x45 && tail[3] === 0x54 && tail[4] === 0x41 && tail[5] === 0x47) { ape = true; end -= 32; }
  }
  if (end - pos < 4) throw Error('CORRUPT_MP3');
  const CHUNK = 256 * 1024;
  let bufStart = pos, bufEnd = pos;
  let buf = new Uint8Array(0);
  async function fill(at: number): Promise<void> {
    const len = Math.min(CHUNK, end - at);
    if (len <= 0) { buf = new Uint8Array(0); bufStart = at; bufEnd = at; return; }
    buf = new Uint8Array(await blob.slice(at, at + len).arrayBuffer());
    bufStart = at; bufEnd = at + len;
  }
  async function ensure(pos0: number): Promise<void> {
    if (pos0 >= bufStart && pos0 + 4 <= bufEnd) return;
    await fill(pos0);
  }
  const frames: Mp3Frame[] = [];
  let cumulativeSamples = 0;
  let firstSampleRate = 0;
  let firstChannels: 1 | 2 = 2;
  let firstSpf = 1152;
  let corruptBytesSkipped = 0;
  let xingInfo: Mp3XingInfo | undefined;
  let hasXingOrInfo = false;
  let isVbr = false;
  let baselineBitrate: number | undefined;
  let firstFrameChecked = false;
  // Find first sync.
  {
    let found = -1;
    while (pos < end) {
      await ensure(pos);
      if (bufEnd <= pos) break;
      // Search within current buffer (4-byte sync may cross boundary only negligibly; refill with overlap if needed).
      const rel = pos - bufStart;
      const candidate = findNextMp3Sync(buf, rel, buf.length);
      if (candidate >= 0) { found = bufStart + candidate; break; }
      const nextPos = Math.max(pos + 1, bufEnd - 3);
      if (nextPos <= pos) break;
      pos = nextPos;
    }
    if (found < 0) throw Error('CORRUPT_MP3');
    if (found > id3v2Bytes) corruptBytesSkipped += found - (pos === 0 ? 0 : pos); // legal leading gap after ID3 counts as skipped junk
    pos = found;
  }
  while (pos + 4 <= end) {
    await ensure(pos);
    const rel = pos - bufStart;
    if (rel < 0 || rel + 4 > buf.length) {
      await fill(pos);
    }
    const header = parseMp3FrameHeader(buf, pos - bufStart);
    if (!header || pos + header.frameLength > end) {
      // Corrupt/junk bytes: bounded scan to next valid frame header.
      let next = -1;
      while (next < 0 && pos + 4 <= end) {
        await ensure(pos);
        const r = pos - bufStart;
        const candidate = findNextMp3Sync(buf, r + 1, buf.length);
        if (candidate >= 0) { const abs = bufStart + candidate; if (abs + 4 <= end) { next = abs; break; } }
        if (bufEnd >= end) break;
        pos = Math.max(pos + 1, bufEnd - 3);
      }
      if (next < 0) { corruptBytesSkipped += Math.max(0, end - pos); break; }
      corruptBytesSkipped += next - pos;
      pos = next;
      continue;
    }
    if (frames.length > MP3_LIMITS.maxFrames) throw Error('MP3_TOO_MANY_FRAMES');
    let isInfoFrame = false;
    if (!firstFrameChecked) {
      firstFrameChecked = true;
      const firstBytes = new Uint8Array(await blob.slice(pos, pos + header.frameLength).arrayBuffer());
      const info = parseMp3XingInfo(firstBytes);
      if (info) { isInfoFrame = true; hasXingOrInfo = true; xingInfo = info; }
    }
    const startMs = (cumulativeSamples * 1000) / header.sampleRate;
    const endMs = ((cumulativeSamples + header.samplesPerFrame) * 1000) / header.sampleRate;
    if (!isInfoFrame) {
      if (firstSampleRate === 0) { firstSampleRate = header.sampleRate; firstChannels = header.channels; firstSpf = header.samplesPerFrame; }
      if (baselineBitrate === undefined) baselineBitrate = header.bitrateKbps;
      else if (header.bitrateKbps !== baselineBitrate) isVbr = true;
      if (header.sampleRate !== firstSampleRate) throw Error('MP3_INCONSISTENT_SAMPLE_RATE');
    }
    frames.push({
      index: frames.length, byteStart: pos, byteEnd: pos + header.frameLength,
      sampleRate: header.sampleRate, channels: header.channels, samplesPerFrame: header.samplesPerFrame,
      startMs, endMs, isInfoFrame,
    });
    cumulativeSamples += header.samplesPerFrame;
    pos += header.frameLength;
  }
  const audioFrames = frames.filter((f) => !f.isInfoFrame);
  if (!audioFrames.length || firstSampleRate === 0) throw Error('CORRUPT_MP3');
  const encoderDelaySamples = xingInfo?.encoderDelaySamples ?? 0;
  const encoderPaddingSamples = xingInfo?.encoderPaddingSamples ?? 0;
  const totalRaw = audioFrames.length * firstSpf;
  const playable = hasXingOrInfo ? Math.max(0, totalRaw - encoderDelaySamples - encoderPaddingSamples) : totalRaw;
  return {
    frames, audioFrames, format: 'mp3', sampleRate: firstSampleRate, channels: firstChannels,
    samplesPerFrame: firstSpf, durationMs: (playable * 1000) / firstSampleRate,
    hasXingOrInfo, ...(xingInfo ? { xingInfo } : {}),
    encoderDelaySamples, encoderPaddingSamples,
    timelineShiftSourceSamples: hasXingOrInfo ? firstSpf + encoderDelaySamples + MP3_DECODER_DELAY_SAMPLES : 0,
    audioStartByte: audioFrames[0]!.byteStart, audioEndByte: audioFrames[audioFrames.length - 1]!.byteEnd,
    corruptBytesSkipped, isVbr, tags: { id3v2Bytes, id3v1, ape },
  };
}
async function getMp3Index(blob: Blob, request: MediaExtractionRequest): Promise<Readonly<{ index: Mp3Index; cacheHit: boolean }>> {
  const key = mp3CacheKey(request, blob.size);
  const cached = cacheGet(key);
  if (cached) return { index: cached, cacheHit: true };
  mp3CacheStats.scans++;
  const index = await scanMp3Index(blob);
  cachePut(key, index);
  return { index, cacheHit: false };
}
function getOfflineAudioContextCtor(): typeof OfflineAudioContext | undefined {
  return (globalThis as unknown as { OfflineAudioContext?: typeof OfflineAudioContext; webkitOfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext
    ?? (globalThis as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
}
async function decodeBoundedCompressed(blob: Blob, request: MediaExtractionRequest, maxFullDecode = false): Promise<ExtractedPcmSlice> {
  if (request.signal?.aborted) throw Error('CANCELLED');
  if (!maxFullDecode && (blob.size > ASR_DECODE_LIMITS.maxCompressedDecodeBytes)) throw Error('AUDIO_DECODE_LIMIT');
  const Offline = getOfflineAudioContextCtor();
  if (!Offline) throw Error('BROWSER_AUDIO_DECODE_UNAVAILABLE');
  const ab = await blob.arrayBuffer();
  if (request.signal?.aborted) throw Error('CANCELLED');
  const ctx = new Offline(1, 1, ASR_DECODE_LIMITS.targetSampleRate);
  const decoded = await ctx.decodeAudioData(ab);
  if (request.signal?.aborted) throw Error('CANCELLED');
  const sr = decoded.sampleRate;
  const startFrame = Math.min(decoded.length, Math.max(0, Math.floor((request.startMs * sr) / 1000)));
  const endFrame = Math.min(decoded.length, Math.max(startFrame + 1, Math.ceil((request.endMs * sr) / 1000)));
  const channels: Float32Array[] = [];
  for (let c = 0; c < decoded.numberOfChannels; c++) channels.push(decoded.getChannelData(c).slice(startFrame, endFrame));
  const mono = resampleTo16kMono(channels, sr);
  return makeExtracted(mono, request, 'bounded_compressed_decode', {
    decodedBytes: ab.byteLength, containerDurationMs: Math.round((decoded.length * 1000) / sr), preRollMsUsed: 0,
  });
}
const mp3Extractor: BoundedMediaExtractor = {
  id: 'mp3-frame-slice',
  methods: ['mp3_frame_slice'],
  supports: (_blobSize, request) => /\.?mp3$/i.test((request.fileName ?? '').split('.').pop() ?? '') || (request.format ?? '').toLowerCase().includes('mpeg') || (request.format ?? '').toLowerCase() === 'mp3',
  async extract(blob, request) {
    if (request.signal?.aborted) throw Error('CANCELLED');
    if (!Number.isFinite(request.startMs) || !Number.isFinite(request.endMs) || request.startMs < 0 || request.endMs <= request.startMs) throw Error('INVALID_AUDIO_RANGE');
    const { index, cacheHit } = await getMp3Index(blob, request);
    if (request.signal?.aborted) throw Error('CANCELLED');
    if (request.endMs > index.durationMs + 250 && !index.hasXingOrInfo) {
      // allow slight rounding; explicit invalid range beyond decoded duration
    }
    const sel = selectMp3SliceRange(index, request.startMs, Math.min(request.endMs, Math.max(request.endMs, index.durationMs)), {
      preRollMs: ASR_DECODE_LIMITS.mp3PreRollMs,
      minPreRollFrames: ASR_DECODE_LIMITS.mp3MinPreRollFrames,
      targetSampleRate: ASR_DECODE_LIMITS.targetSampleRate,
    });
    const sliceBytes = sel.sliceEndByte - sel.sliceStartByte;
    if (sliceBytes <= 0 || sliceBytes > ASR_DECODE_LIMITS.mp3MaxSliceBytes) throw Error('AUDIO_CHUNK_TOO_LARGE');
    const sliceAb = await blob.slice(sel.sliceStartByte, sel.sliceEndByte).arrayBuffer();
    if (request.signal?.aborted) throw Error('CANCELLED');
    const Offline = getOfflineAudioContextCtor();
    if (!Offline) throw Error('BROWSER_AUDIO_DECODE_UNAVAILABLE');
    const ctx = new Offline(1, 1, ASR_DECODE_LIMITS.targetSampleRate);
    let decoded: AudioBuffer;
    try {
      decoded = await ctx.decodeAudioData(sliceAb);
    } catch {
      throw Error('MP3_DECODE_FAILED');
    }
    if (request.signal?.aborted) throw Error('CANCELLED');
    const sr = decoded.sampleRate;
    const channels: Float32Array[] = [];
    for (let c = 0; c < decoded.numberOfChannels; c++) channels.push(decoded.getChannelData(c));
    // Downmix to mono then slice at decoded rate using exact timeline shift mapping.
    const monoFull = new Float32Array(decoded.length);
    for (const ch of channels) for (let i = 0; i < decoded.length; i++) monoFull[i] = (monoFull[i] ?? 0) + ch[i]! / channels.length;
    const firstFrame = index.frames[sel.firstFrameIndex]!;
    const shiftDecoded = index.timelineShiftSourceSamples * sr / index.sampleRate;
    const startSample = Math.max(0, Math.round((request.startMs - firstFrame.startMs) * sr / 1000 + shiftDecoded));
    const expectedOutSamples = Math.max(1, Math.round(((request.endMs - request.startMs) * ASR_DECODE_LIMITS.targetSampleRate) / 1000));
    const endSample = Math.min(Math.max(startSample + 1, Math.round((request.endMs - firstFrame.startMs) * sr / 1000 + shiftDecoded)), monoFull.length);
    const picked = monoFull.subarray(startSample, endSample);
    const padded = picked.length > 0 ? picked : new Float32Array(0);
    const resampled = resampleTo16kMono([padded], sr);
    // Align exact requested length (bounded by file end) to avoid off-by-one duration drift.
    let finalSamples = resampled;
    if (finalSamples.length < expectedOutSamples) {
      const z = new Float32Array(expectedOutSamples); z.set(finalSamples); finalSamples = z;
    } else if (finalSamples.length > expectedOutSamples) {
      finalSamples = finalSamples.slice(0, expectedOutSamples);
    }
    return makeExtracted(finalSamples, request, 'mp3_frame_slice', {
      preRollMsUsed: sel.preRollMsUsed, decodedBytes: sliceBytes,
      framesDecoded: sel.framesDecoded, cacheHit,
      containerDurationMs: Math.round(index.durationMs),
    });
  },
};
const compressedFallbackExtractor: BoundedMediaExtractor = {
  id: 'bounded-compressed-fallback',
  methods: ['bounded_compressed_decode'],
  supports: () => true,
  async extract(blob, request) {
    if (blob.size > ASR_DECODE_LIMITS.maxCompressedDecodeBytes) throw Error('AUDIO_DECODE_LIMIT');
    return decodeBoundedCompressed(blob, request);
  },
};
// Register in priority order: WAV direct slice, MP3 frame slice, then bounded whole-file compressed fallback.
mediaExtractors.setExtractors([wavExtractor, mp3Extractor, compressedFallbackExtractor]);

/** Public replaceable hook for tests/plugins to swap extraction implementations. */
export function registerBoundedMediaExtractor(extractor: BoundedMediaExtractor): void { mediaExtractors.register(extractor); }
export function resetBoundedMediaExtractors(): void { mediaExtractors.setExtractors([wavExtractor, mp3Extractor, compressedFallbackExtractor]); }

/** Extract a bounded slice directly from a Blob (used by browser acceptance/performance tests). */
export async function extractAsrSliceFromBlob(blob: Blob, request: MediaExtractionRequest): Promise<ExtractedPcmSlice> {
  return mediaExtractors.extract(blob, request);
}

/** Extract a bounded media slice as 16kHz mono PCM16 WAV ready for local ASR. */
export async function extractAsrChunkWav(
  owner: string,
  asset: Pick<AudioAsset, 'id' | 'storage' | 'storageKey' | 'format' | 'durationMs' | 'fileName' | 'contentSha256'>,
  startMs: number,
  endMs: number,
  opts: Readonly<{ signal?: AbortSignal }> = {},
): Promise<AsrChunkWav> {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs <= startMs) throw Error('INVALID_AUDIO_RANGE');
  if (opts.signal?.aborted) throw Error('CANCELLED');
  const blob = await getMediaBlob(owner, asset);
  if (!blob) throw Error('MISSING_AUDIO');
  const version = asset.contentSha256 ?? asset.storageKey;
  const request: MediaExtractionRequest = {
    assetId: asset.id, ...(version ? { assetVersion: version } : {}),
    format: asset.format, fileName: asset.fileName, startMs, endMs,
    ...(opts.signal ? { signal: opts.signal } : {}),
  };
  const formatLower = (asset.format ?? '').toLowerCase();
  const fileNameLower = (asset.fileName ?? '').toLowerCase();
  const isMp3 = formatLower.includes('mpeg') || formatLower === 'mp3' || fileNameLower.endsWith('.mp3');
  let slice: ExtractedPcmSlice;
  if (isMp3) {
    slice = await mediaExtractors.extract(blob, request);
    if (!['mp3_frame_slice', 'bounded_compressed_decode'].includes(slice.method)) throw Error('UNSUPPORTED_AUDIO_FORMAT');
    if (slice.method === 'bounded_compressed_decode') {
      if (blob.size > ASR_DECODE_LIMITS.maxCompressedDecodeBytes || (asset.durationMs !== null && asset.durationMs > ASR_DECODE_LIMITS.maxCompressedDecodeMs)) throw Error('AUDIO_DECODE_LIMIT');
    }
  } else {
    slice = await mediaExtractors.extract(blob, request);
  }
  const wavBytes = pcm16ToWav(slice.pcm16);
  return {
    audioBase64: bytesToBase64(wavBytes), mimeType: 'audio/wav', durationMs: slice.durationMs,
    sampleRate: 16000, channels: 1, bytes: wavBytes.length, decodeMode: slice.method,
  };
}
