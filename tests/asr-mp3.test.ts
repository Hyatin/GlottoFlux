import { describe, expect, it } from 'vitest';
import {
  MP3_DECODER_DELAY_SAMPLES, MP3_LIMITS, findNextMp3Sync, parseMp3FrameHeader, parseMp3Index,
  parseMp3XingInfo, selectMp3SliceRange,
} from '@glottoflux/application';

const V1_L3_128_44K = [0xff, 0xfb, 0x90, 0x00]; // MPEG1 Layer III, 128kbps, 44100, no padding, stereo
const V1_L3_192_44K = [0xff, 0xfb, 0xb0, 0x00]; // 192kbps
const V1_L3_64_48K = [0xff, 0xfb, 0x54, 0x00]; // 64kbps, 48000 -> frame length 192? 144*64000/48000=192

function frame(header: readonly number[], payload = 0): Uint8Array {
  const parsed = parseMp3FrameHeader(Uint8Array.from(header), 0)!;
  const out = new Uint8Array(parsed.frameLength);
  out.set(header, 0);
  for (let i = 4; i < out.length; i++) out[i] = (payload + i) & 0x7f;
  return out;
}
function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
function id3v2(payloadSize: number): Uint8Array {
  const out = new Uint8Array(10 + payloadSize);
  out.set([0x49, 0x44, 0x33, 4, 0, 0], 0);
  out[6] = (payloadSize >> 21) & 0x7f; out[7] = (payloadSize >> 14) & 0x7f; out[8] = (payloadSize >> 7) & 0x7f; out[9] = payloadSize & 0x7f;
  return out;
}
function makeInfoFrame(delay: number, padding: number): Uint8Array {
  const f = frame(V1_L3_128_44K, 0);
  let off = 36;
  const put = (s: string) => { for (let i = 0; i < s.length; i++) f[off++] = s.charCodeAt(i); };
  put('Info');
  const flags = 15;
  f[off++] = 0; f[off++] = 0; f[off++] = 0; f[off++] = flags;
  const frames = 4; f[off++] = 0; f[off++] = 0; f[off++] = 0; f[off++] = frames; // frame count
  f[off++] = 0; f[off++] = 0; f[off++] = 1; f[off++] = 0; // bytes
  off += 100; // TOC
  f[off++] = 0; f[off++] = 0; f[off++] = 0; f[off++] = 4; // quality
  put('Lavc61.19');
  off += 12;
  f[off++] = (delay >> 4) & 0xff; f[off++] = ((delay & 0xf) << 4) | ((padding >> 8) & 0xf); f[off++] = padding & 0xff;
  return f;
}

describe('II-4B.0/4B.1 pure MP3 frame parser and bounded slice selection', () => {
  it('parses MPEG1 Layer III frame headers and rejects non-MP3 layers/rates', () => {
    const h = parseMp3FrameHeader(Uint8Array.from(V1_L3_128_44K), 0)!;
    expect(h).toMatchObject({ version: 'mpeg1', layer: 3, bitrateKbps: 128, sampleRate: 44100, channels: 2, samplesPerFrame: 1152 });
    expect(h.frameLength).toBe(417);
    expect(parseMp3FrameHeader(Uint8Array.from(V1_L3_64_48K), 0)).toMatchObject({ bitrateKbps: 64, sampleRate: 48000, frameLength: 192 });
    const layer2 = Uint8Array.from([0xff, 0xfd, 0x90, 0x00]);
    expect(parseMp3FrameHeader(layer2, 0)).toBeUndefined();
    expect(parseMp3FrameHeader(Uint8Array.from([0, 0, 0, 0]), 0)).toBeUndefined();
  });

  it('builds CBR/VBR frame index, skips ID3v2/ID3v1, and computes real duration', () => {
    const frames = [frame(V1_L3_128_44K), frame(V1_L3_192_44K), frame(V1_L3_128_44K), frame(V1_L3_192_44K)];
    const tagTail = new Uint8Array(128); tagTail.set([0x54, 0x41, 0x47], 0); // ID3v1
    const bytes = concat([id3v2(32), ...frames, tagTail]);
    const index = parseMp3Index(bytes);
    expect(index.frames).toHaveLength(4);
    expect(index.tags).toMatchObject({ id3v2Bytes: 42, id3v1: true, ape: false });
    expect(index.isVbr).toBe(true);
    expect(index.hasXingOrInfo).toBe(false);
    expect(index.durationMs).toBeCloseTo((4 * 1152 * 1000) / 44100, 3);
    expect(index.timelineShiftSourceSamples).toBe(0);
    expect(index.audioStartByte).toBe(42);
  });

  it('detects Xing/Info metadata frame, LAME delay/padding and timeline shift', () => {
    const infoFrame = makeInfoFrame(576, 1440);
    const info = parseMp3XingInfo(infoFrame)!;
    expect(info).toMatchObject({ kind: 'Info', encoder: 'Lavc61.19', encoderDelaySamples: 576, encoderPaddingSamples: 1440 });
    const bytes = concat([id3v2(11), infoFrame, frame(V1_L3_128_44K), frame(V1_L3_128_44K), frame(V1_L3_128_44K)]);
    const index = parseMp3Index(bytes);
    expect(index.hasXingOrInfo).toBe(true);
    expect(index.frames).toHaveLength(4);
    expect(index.audioFrames).toHaveLength(3);
    expect(index.encoderDelaySamples).toBe(576);
    expect(index.encoderPaddingSamples).toBe(1440);
    expect(index.timelineShiftSourceSamples).toBe(1152 + 576 + MP3_DECODER_DELAY_SAMPLES);
    expect(index.durationMs).toBeCloseTo(((3 * 1152 - 576 - 1440) * 1000) / 44100, 3);
  });

  it('selects bounded middle/tail ranges with pre-roll and non-zero start without whole-file decoding', () => {
    const audio = Array.from({ length: 80 }, (_, i) => frame(V1_L3_128_44K, i));
    const bytes = concat(audio);
    const index = parseMp3Index(bytes);
    const mid = selectMp3SliceRange(index, 1000, 2000, { preRollMs: 500, minPreRollFrames: 12 });
    expect(mid.firstFrameIndex).toBeGreaterThan(0);
    expect(mid.lastFrameIndex).toBeGreaterThan(mid.firstFrameIndex);
    expect(mid.framesDecoded).toBe(mid.lastFrameIndex - mid.firstFrameIndex + 1);
    expect(mid.sliceEndByte - mid.sliceStartByte).toBeLessThan(bytes.length);
    expect(mid.decodedStartSample).toBeGreaterThan(0);
    expect(mid.decodedEndSample - mid.decodedStartSample).toBeCloseTo(16000, -1);
    const tail = selectMp3SliceRange(index, index.durationMs - 500, index.durationMs);
    expect(tail.lastFrameIndex).toBe(index.audioFrames.at(-1)!.index);
    expect(tail.sliceEndByte).toBe(index.audioEndByte);
    expect(() => selectMp3SliceRange(index, 2000, 1000)).toThrow('INVALID_AUDIO_RANGE');
  });

  it('skips bounded junk/corrupt bytes and rejects files without valid MP3 frames', () => {
    const junk = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
    const bytes = concat([junk, frame(V1_L3_128_44K), junk, frame(V1_L3_192_44K)]);
    expect(findNextMp3Sync(bytes, 0)).toBe(7);
    const index = parseMp3Index(bytes);
    expect(index.audioFrames).toHaveLength(2);
    expect(index.corruptBytesSkipped).toBe(14);
    expect(() => parseMp3Index(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toThrow('CORRUPT_MP3');
    expect(MP3_LIMITS.maxFrames).toBeGreaterThanOrEqual(100_000);
  });
});
