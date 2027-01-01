import { getMediaBlob, type AudioAsset } from './audio-store.ts';

/** Bounded decode limits: compressed files are only decoded when short; long PCM WAV is sliced directly. */
export const ASR_DECODE_LIMITS = Object.freeze({
  targetSampleRate: 16000,
  maxSliceBytes: 32 * 1024 * 1024,
  maxCompressedDecodeBytes: 16 * 1024 * 1024,
  maxCompressedDecodeMs: 15 * 60 * 1000,
});

export type AsrChunkWav = Readonly<{
  audioBase64: string;
  mimeType: 'audio/wav';
  durationMs: number;
  sampleRate: 16000;
  channels: 1;
  bytes: number;
  decodeMode: 'wav_pcm_slice' | 'bounded_compressed_decode';
}>;

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + step)));
  return btoa(bin);
}
function encodeWav16kMono(samples: Float32Array): Uint8Array {
  const sr = ASR_DECODE_LIMITS.targetSampleRate;
  const dataSize = samples.length * 2;
  const out = new Uint8Array(44 + dataSize);
  const dv = new DataView(out.buffer);
  const write = (off: number, s: string) => { for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i); };
  write(0, 'RIFF'); dv.setUint32(4, 36 + dataSize, true); write(8, 'WAVE'); write(12, 'fmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  write(36, 'data'); dv.setUint32(40, dataSize, true);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]!));
    dv.setInt16(44 + i * 2, Math.round(v * 32767), true);
  }
  return out;
}
function resampleTo16kMono(channels: readonly Float32Array[], sourceRate: number): Float32Array {
  const targetRate = ASR_DECODE_LIMITS.targetSampleRate;
  const inLen = channels[0]?.length ?? 0;
  if (!inLen || !Number.isFinite(sourceRate) || sourceRate <= 0) return new Float32Array(0);
  // Bounded downmix to mono without allocating separate channel copies beyond slice.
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

type WavInfo = Readonly<{ audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number; blockAlign: number; dataOffset: number; dataSize: number; totalFrames: number }>;

async function readWavInfo(blob: Blob): Promise<WavInfo | undefined> {
  // Read only header chunks bounded to 1 MiB (handles metadata/list chunks before data).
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
function pcmToMonoFloat(raw: Uint8Array, info: WavInfo, startFrame: number, endFrame: number): Float32Array {
  const frames = Math.max(0, endFrame - startFrame);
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

/** Extract a bounded media slice as 16kHz mono PCM16 WAV ready for local ASR. */
export async function extractAsrChunkWav(owner: string, asset: Pick<AudioAsset, 'id' | 'storage' | 'storageKey' | 'format' | 'durationMs' | 'fileName'>, startMs: number, endMs: number): Promise<AsrChunkWav> {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs <= startMs) throw Error('INVALID_AUDIO_RANGE');
  const blob = await getMediaBlob(owner, asset);
  if (!blob) throw Error('MISSING_AUDIO');
  const wavInfo = await readWavInfo(blob);
  if (wavInfo) {
    if (!((wavInfo.audioFormat === 1 && [8, 16, 24, 32].includes(wavInfo.bitsPerSample)) || (wavInfo.audioFormat === 3 && wavInfo.bitsPerSample === 32)))
      throw Error('UNSUPPORTED_AUDIO_FORMAT');
    const startFrame = Math.min(wavInfo.totalFrames, Math.max(0, Math.floor((startMs * wavInfo.sampleRate) / 1000)));
    const endFrame = Math.min(wavInfo.totalFrames, Math.max(startFrame + 1, Math.ceil((endMs * wavInfo.sampleRate) / 1000)));
    const sliceStart = wavInfo.dataOffset + startFrame * wavInfo.blockAlign;
    const sliceBytes = (endFrame - startFrame) * wavInfo.blockAlign;
    if (sliceBytes > ASR_DECODE_LIMITS.maxSliceBytes) throw Error('AUDIO_CHUNK_TOO_LARGE');
    const raw = new Uint8Array(await blob.slice(sliceStart, sliceStart + sliceBytes).arrayBuffer());
    const mono = pcmToMonoFloat(raw, wavInfo, startFrame, endFrame);
    const resampled = resampleTo16kMono([mono], wavInfo.sampleRate);
    const wavBytes = encodeWav16kMono(resampled);
    const durationMs = Math.max(1, Math.round((resampled.length * 1000) / ASR_DECODE_LIMITS.targetSampleRate));
    return { audioBase64: bytesToBase64(wavBytes), mimeType: 'audio/wav', durationMs, sampleRate: 16000, channels: 1, bytes: wavBytes.length, decodeMode: 'wav_pcm_slice' };
  }
  if (blob.size > ASR_DECODE_LIMITS.maxCompressedDecodeBytes || (asset.durationMs !== null && asset.durationMs > ASR_DECODE_LIMITS.maxCompressedDecodeMs))
    throw Error('AUDIO_DECODE_LIMIT');
  const ab = await blob.arrayBuffer();
  const Offline = (globalThis as unknown as { OfflineAudioContext?: typeof OfflineAudioContext; webkitOfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext
    ?? (globalThis as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  if (!Offline) throw Error('BROWSER_AUDIO_DECODE_UNAVAILABLE');
  const ctx = new Offline(1, 1, ASR_DECODE_LIMITS.targetSampleRate);
  const decoded = await ctx.decodeAudioData(ab);
  const sr = decoded.sampleRate;
  const startFrame = Math.min(decoded.length, Math.max(0, Math.floor((startMs * sr) / 1000)));
  const endFrame = Math.min(decoded.length, Math.max(startFrame + 1, Math.ceil((endMs * sr) / 1000)));
  const channels: Float32Array[] = [];
  for (let c = 0; c < decoded.numberOfChannels; c++) channels.push(decoded.getChannelData(c).slice(startFrame, endFrame));
  const mono = resampleTo16kMono(channels, sr);
  const wavBytes = encodeWav16kMono(mono);
  const durationMs = Math.max(1, Math.round((mono.length * 1000) / ASR_DECODE_LIMITS.targetSampleRate));
  return { audioBase64: bytesToBase64(wavBytes), mimeType: 'audio/wav', durationMs, sampleRate: 16000, channels: 1, bytes: wavBytes.length, decodeMode: 'bounded_compressed_decode' };
}
