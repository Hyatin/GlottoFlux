/**
 * Pure MP3 (MPEG Audio Layer III) frame header/index helpers for bounded frame-slice extraction.
 * Does not decode audio and does not read whole-file PCM; range math is in original media ms.
 * Layer III only (MP3); other MPEG layers are rejected explicitly.
 */

export type Mp3FrameHeader = Readonly<{
  version: 'mpeg1' | 'mpeg2' | 'mpeg2.5';
  layer: 3;
  bitrateKbps: number;
  sampleRate: number;
  channels: 1 | 2;
  samplesPerFrame: number;
  frameLength: number;
  hasCrc: boolean;
  padding: boolean;
}>;

const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0] as const;
const BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0] as const;
const SAMPLE_RATES = {
  mpeg1: [44100, 48000, 32000] as const,
  mpeg2: [22050, 24000, 16000] as const,
  'mpeg2.5': [11025, 12000, 8000] as const,
};

/** Decoder priming delay constant observed for Chromium/FFmpeg raw MP3 frame slice decoding. */
export const MP3_DECODER_DELAY_SAMPLES = 529;

export function parseMp3FrameHeader(bytes: Uint8Array, offset: number): Mp3FrameHeader | undefined {
  if (offset < 0 || offset + 4 > bytes.length) return undefined;
  const b0 = bytes[offset]!, b1 = bytes[offset + 1]!, b2 = bytes[offset + 2]!, b3 = bytes[offset + 3]!;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return undefined;
  const versionBits = (b1 >> 3) & 3;
  if (versionBits === 1) return undefined; // reserved
  const layerBits = (b1 >> 1) & 3;
  if (layerBits !== 1) return undefined; // Layer III only (MP3)
  const version: Mp3FrameHeader['version'] = versionBits === 3 ? 'mpeg1' : versionBits === 2 ? 'mpeg2' : 'mpeg2.5';
  const hasCrc = ((b1 >> 0) & 1) === 0;
  const bitrateIdx = (b2 >> 4) & 15;
  const sampleRateIdx = (b2 >> 2) & 3;
  if (bitrateIdx === 0 || bitrateIdx === 15 || sampleRateIdx === 3) return undefined; // free/bad bitrate, reserved rate
  const padding = ((b2 >> 1) & 1) === 1;
  const channelMode = (b3 >> 6) & 3;
  const channels: 1 | 2 = channelMode === 3 ? 1 : 2;
  const bitrateKbps = version === 'mpeg1' ? BITRATES_V1_L3[bitrateIdx]! : BITRATES_V2_L3[bitrateIdx]!;
  if (!bitrateKbps) return undefined;
  const sampleRate = SAMPLE_RATES[version][sampleRateIdx]!;
  const samplesPerFrame = version === 'mpeg1' ? 1152 : 576;
  const frameLength = Math.floor(((version === 'mpeg1' ? 144 : 72) * bitrateKbps * 1000) / sampleRate) + (padding ? 1 : 0);
  if (frameLength < 32) return undefined;
  return { version, layer: 3, bitrateKbps, sampleRate, channels, samplesPerFrame, frameLength, hasCrc, padding };
}

export type Mp3XingInfo = Readonly<{
  kind: 'Xing' | 'Info';
  encoderDelaySamples: number;
  encoderPaddingSamples: number;
  encoder?: string;
  frameCount?: number;
  byteCount?: number;
}>;

/** Detect a Xing/Info metadata header frame and optional LAME delay/padding tag inside it. */
export function parseMp3XingInfo(frameBytes: Uint8Array): Mp3XingInfo | undefined {
  if (frameBytes.length < 8) return undefined;
  // Xing/Info tag sits after frame header + side info; a bounded scan of the first frame payload is sufficient.
  const limit = Math.min(frameBytes.length, 4 + 64 + 180);
  let text = '';
  for (let i = 4; i < limit; i++) text += String.fromCharCode(frameBytes[i]!);
  const xIdx = text.indexOf('Xing');
  const iIdx = text.indexOf('Info');
  const kind = xIdx >= 0 ? 'Xing' : iIdx >= 0 ? 'Info' : undefined;
  if (!kind) return undefined;
  const rel = kind === 'Xing' ? xIdx : iIdx;
  const base = 4 + rel;
  if (base + 8 > frameBytes.length) return undefined;
  const flags = ((frameBytes[base + 4]! << 24) | (frameBytes[base + 5]! << 16) | (frameBytes[base + 6]! << 8) | frameBytes[base + 7]!) >>> 0;
  let off = base + 8;
  let frameCount: number | undefined;
  let byteCount: number | undefined;
  if (flags & 1) { if (off + 4 > frameBytes.length) return { kind, encoderDelaySamples: 0, encoderPaddingSamples: 0 }; frameCount = ((frameBytes[off]! << 24) | (frameBytes[off + 1]! << 16) | (frameBytes[off + 2]! << 8) | frameBytes[off + 3]!) >>> 0; off += 4; }
  if (flags & 2) { if (off + 4 > frameBytes.length) return { kind, encoderDelaySamples: 0, encoderPaddingSamples: 0, ...(frameCount !== undefined ? { frameCount } : {}) }; byteCount = ((frameBytes[off]! << 24) | (frameBytes[off + 1]! << 16) | (frameBytes[off + 2]! << 8) | frameBytes[off + 3]!) >>> 0; off += 4; }
  if (flags & 4) off += 100;
  if (flags & 8) off += 4;
  if (off + 9 > frameBytes.length) return { kind, encoderDelaySamples: 0, encoderPaddingSamples: 0, ...(frameCount !== undefined ? { frameCount } : {}), ...(byteCount !== undefined ? { byteCount } : {}) };
  let encoder = '';
  for (let i = 0; i < 9; i++) encoder += String.fromCharCode(frameBytes[off + i]!);
  let encoderDelaySamples = 0, encoderPaddingSamples = 0;
  const encStart = off;
  const isLameTag = encoder.startsWith('LAME') || encoder.startsWith('Lavc') || encoder.startsWith('Lavf');
  if (isLameTag && encStart + 24 <= frameBytes.length) {
    const d0 = frameBytes[encStart + 21]!, d1 = frameBytes[encStart + 22]!, d2 = frameBytes[encStart + 23]!;
    encoderDelaySamples = (d0 << 4) | (d1 >> 4);
    encoderPaddingSamples = ((d1 & 15) << 8) | d2;
  }
  return {
    kind, encoderDelaySamples, encoderPaddingSamples, encoder: encoder.replace(/\0/g, '').trim(),
    ...(frameCount !== undefined ? { frameCount } : {}), ...(byteCount !== undefined ? { byteCount } : {}),
  };
}

export type Mp3Frame = Readonly<{
  index: number;
  byteStart: number;
  byteEnd: number;
  sampleRate: number;
  channels: 1 | 2;
  samplesPerFrame: number;
  startMs: number;
  endMs: number;
  isInfoFrame: boolean;
}>;

export type Mp3Index = Readonly<{
  frames: readonly Mp3Frame[];
  audioFrames: readonly Mp3Frame[];
  format: 'mp3';
  sampleRate: number;
  channels: 1 | 2;
  samplesPerFrame: number;
  durationMs: number;
  hasXingOrInfo: boolean;
  xingInfo?: Mp3XingInfo;
  encoderDelaySamples: number;
  encoderPaddingSamples: number;
  /** Source-sample shift between raw frame timeline and browser gapless decoded timeline (when Xing/Info gapless trim applies). */
  timelineShiftSourceSamples: number;
  audioStartByte: number;
  audioEndByte: number;
  corruptBytesSkipped: number;
  isVbr: boolean;
  tags: Readonly<{ id3v2Bytes: number; id3v1: boolean; ape: boolean }>;
}>;

export const MP3_LIMITS = Object.freeze({
  maxFrames: 2_000_000,
  maxPreRollMs: 15_000,
});

export function findNextMp3Sync(bytes: Uint8Array, from: number, end = bytes.length): number {
  for (let i = Math.max(0, from); i + 4 <= end; i++) {
    if (bytes[i] === 0xff && (bytes[i + 1]! & 0xe0) === 0xe0) {
      if (parseMp3FrameHeader(bytes, i)) return i;
    }
  }
  return -1;
}

/** Parse a complete MP3 byte buffer into a frame index (pure reference scanner; browser uses bounded Blob scanner). */
export function parseMp3Index(bytes: Uint8Array): Mp3Index {
  let pos = 0;
  let id3v2Bytes = 0;
  while (pos + 10 <= bytes.length && bytes[pos] === 0x49 && bytes[pos + 1] === 0x44 && bytes[pos + 2] === 0x33) {
    const size = ((bytes[pos + 6]! & 0x7f) << 21) | ((bytes[pos + 7]! & 0x7f) << 14) | ((bytes[pos + 8]! & 0x7f) << 7) | (bytes[pos + 9]! & 0x7f);
    const total = 10 + size;
    id3v2Bytes += total;
    pos += total;
    if (size <= 0 || pos > bytes.length) break;
  }
  let end = bytes.length;
  let id3v1 = false;
  if (end - 128 >= pos && bytes[end - 128] === 0x54 && bytes[end - 127] === 0x41 && bytes[end - 126] === 0x47) {
    id3v1 = true; end -= 128;
  }
  let ape = false;
  if (end - 32 >= pos && bytes[end - 32] === 0x41 && bytes[end - 31] === 0x50 && bytes[end - 30] === 0x45 && bytes[end - 29] === 0x54 && bytes[end - 28] === 0x41 && bytes[end - 27] === 0x47) {
    ape = true; end -= 32;
  }
  const frames: Mp3Frame[] = [];
  let cumulativeSamples = 0;
  let firstAudioSampleRate = 0;
  let firstAudioChannels: 1 | 2 = 2;
  let firstAudioSpf = 1152;
  let corruptBytesSkipped = 0;
  let xingInfo: Mp3XingInfo | undefined;
  let hasXingOrInfo = false;
  let isVbr = false;
  let baselineBitrate: number | undefined;
  const scan = findNextMp3Sync(bytes, pos, end);
  if (scan < 0) throw Error('CORRUPT_MP3');
  if (scan > pos) corruptBytesSkipped += scan - pos;
  pos = scan;
  while (pos + 4 <= end) {
    const header = parseMp3FrameHeader(bytes, pos);
    if (!header || pos + header.frameLength > end) {
      const next = findNextMp3Sync(bytes, pos + 1, end);
      if (next < 0) {
        corruptBytesSkipped += Math.max(0, end - pos);
        break;
      }
      corruptBytesSkipped += next - pos;
      pos = next;
      continue;
    }
    if (frames.length > MP3_LIMITS.maxFrames) throw Error('MP3_TOO_MANY_FRAMES');
    let isInfoFrame = false;
    if (frames.length === 0) {
      const firstBytes = bytes.subarray(pos, pos + header.frameLength);
      const info = parseMp3XingInfo(firstBytes);
      if (info) {
        isInfoFrame = true; hasXingOrInfo = true; xingInfo = info;
      }
    }
    const startMs = (cumulativeSamples * 1000) / header.sampleRate;
    const endMs = ((cumulativeSamples + header.samplesPerFrame) * 1000) / header.sampleRate;
    if (!isInfoFrame) {
      if (firstAudioSampleRate === 0) {
        firstAudioSampleRate = header.sampleRate; firstAudioChannels = header.channels; firstAudioSpf = header.samplesPerFrame;
      }
      if (baselineBitrate === undefined) baselineBitrate = header.bitrateKbps;
      else if (header.bitrateKbps !== baselineBitrate) isVbr = true;
      if (header.sampleRate !== firstAudioSampleRate) throw Error('MP3_INCONSISTENT_SAMPLE_RATE');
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
  if (!audioFrames.length || firstAudioSampleRate === 0) throw Error('CORRUPT_MP3');
  const encoderDelaySamples = xingInfo?.encoderDelaySamples ?? 0;
  const encoderPaddingSamples = xingInfo?.encoderPaddingSamples ?? 0;
  const totalAudioRawSamples = audioFrames.length * firstAudioSpf;
  const playableSamples = hasXingOrInfo
    ? Math.max(0, totalAudioRawSamples - encoderDelaySamples - encoderPaddingSamples)
    : totalAudioRawSamples;
  const durationMs = (playableSamples * 1000) / firstAudioSampleRate;
  const timelineShiftSourceSamples = hasXingOrInfo ? firstAudioSpf + encoderDelaySamples + MP3_DECODER_DELAY_SAMPLES : 0;
  return {
    frames, audioFrames, format: 'mp3', sampleRate: firstAudioSampleRate, channels: firstAudioChannels,
    samplesPerFrame: firstAudioSpf, durationMs, hasXingOrInfo, ...(xingInfo ? { xingInfo } : {}),
    encoderDelaySamples, encoderPaddingSamples, timelineShiftSourceSamples,
    audioStartByte: audioFrames[0]!.byteStart, audioEndByte: audioFrames[audioFrames.length - 1]!.byteEnd,
    corruptBytesSkipped, isVbr, tags: { id3v2Bytes, id3v1, ape },
  };
}

export type Mp3SliceRange = Readonly<{
  firstFrameIndex: number;
  lastFrameIndex: number;
  sliceStartByte: number;
  sliceEndByte: number;
  /** Offset in decoded 16k samples for requested start (includes decoder priming alignment). */
  decodedStartSample: number;
  decodedEndSample: number;
  preRollMsUsed: number;
  timelineShiftMs: number;
  framesDecoded: number;
}>;

/** Select bounded frame bytes for [startMs, endMs] with pre-roll decoding context. */
export function selectMp3SliceRange(index: Mp3Index, startMs: number, endMs: number, opts: Readonly<{ preRollMs?: number; minPreRollFrames?: number; targetSampleRate?: number }> = {}): Mp3SliceRange {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs <= startMs) throw Error('INVALID_AUDIO_RANGE');
  if (!index.audioFrames.length) throw Error('CORRUPT_MP3');
  const sampleRate = index.sampleRate;
  const targetRate = opts.targetSampleRate ?? 16000;
  const shiftMs = (index.timelineShiftSourceSamples * 1000) / sampleRate;
  const preRollMs = Math.max(0, Math.min(MP3_LIMITS.maxPreRollMs, opts.preRollMs ?? 2000));
  const audioFrames = index.audioFrames;
  // Media timeline of sliced decoded content is frame.startMs - shiftMs .. frame.endMs - shiftMs.
  let targetStartIdx = audioFrames.findIndex((f) => f.endMs - shiftMs > startMs);
  if (targetStartIdx < 0) targetStartIdx = audioFrames.length - 1;
  let targetEndIdx = audioFrames.findIndex((f) => f.endMs - shiftMs >= endMs);
  if (targetEndIdx < 0) targetEndIdx = audioFrames.length - 1;
  const frameMs = audioFrames[targetStartIdx]!.samplesPerFrame * 1000 / sampleRate;
  const preRollFrames = Math.max(opts.minPreRollFrames ?? 12, Math.ceil(preRollMs / Math.max(1, frameMs)));
  const firstAudioIdx = Math.max(0, targetStartIdx - preRollFrames);
  const lastAudioIdx = Math.min(audioFrames.length - 1, Math.max(targetEndIdx, targetStartIdx));
  const firstFrame = audioFrames[firstAudioIdx]!;
  const lastFrame = audioFrames[lastAudioIdx]!;
  const shiftSamples16k = index.timelineShiftSourceSamples * targetRate / sampleRate;
  const startSample = Math.round((startMs - firstFrame.startMs) * targetRate / 1000 + shiftSamples16k);
  const endSample = Math.round((endMs - firstFrame.startMs) * targetRate / 1000 + shiftSamples16k);
  const sliceBytes = lastFrame.byteEnd - firstFrame.byteStart;
  const maxSliceBytes = 96 * 1024 * 1024;
  if (sliceBytes > maxSliceBytes) throw Error('AUDIO_CHUNK_TOO_LARGE');
  const preRollMsUsed = Math.max(0, startMs - (firstFrame.startMs - shiftMs));
  return {
    firstFrameIndex: firstFrame.index, lastFrameIndex: lastFrame.index,
    sliceStartByte: firstFrame.byteStart, sliceEndByte: lastFrame.byteEnd,
    decodedStartSample: Math.max(0, startSample), decodedEndSample: Math.max(0, endSample),
    preRollMsUsed: Number(preRollMsUsed.toFixed(1)), timelineShiftMs: Number(shiftMs.toFixed(2)),
    framesDecoded: lastAudioIdx - firstAudioIdx + 1,
  };
}
