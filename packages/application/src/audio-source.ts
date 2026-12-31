/**
 * Phase II-3 local original-audio source domain (pure; no DOM, network, storage or clock).
 * Original audio assets are immutable; chapters/subtitles reference bounded MediaRanges and
 * never duplicate/re-encode audio per sentence. Future ASR/TTS/translation artifacts are separate.
 */
export type AudioFormat = 'mp3' | 'wav' | 'flac' | 'm4a' | 'aac' | 'ogg' | 'opus' | 'm4b' | 'unknown';
export type AudioStorageKind = 'opfs' | 'idb_blob';

export type AudioAsset = Readonly<{
  id: string;
  bookId: string;
  fileName: string;
  sizeBytes: number;
  mimeType: string;
  format: AudioFormat;
  fingerprint: string;
  durationMs: number | null;
  storage: AudioStorageKind;
  storageKey: string;
  original: true;
  immutable: true;
  language?: string;
  metadata?: Readonly<{ title?: string; artist?: string; album?: string; coverDataUrl?: string; coverMediaType?: string }>;
  embeddedChapters?: readonly Readonly<{ title: string; startMs: number; endMs: number }>[];
  importedAt: number;
}>;

export type MediaRange = Readonly<{ assetId: string; startMs: number; endMs: number }>;
export type AudioChapter = Readonly<{
  id: string;
  index: number;
  title: string;
  language?: string;
  ranges: readonly MediaRange[];
  textChapterIndex?: number;
  subtitleTrackId?: string;
  /** Future trusted semantic anchors; absent when ASR/alignment not done. */
  semanticAnchorRefs?: readonly string[];
}>;

export type AudioTrack = Readonly<{
  id: string;
  language: string;
  kind: 'original' | 'synthesized';
  version: string;
  label: string;
  chapterIds: readonly string[];
  assetIds: readonly string[];
  /** Original audio is immutable; synthesized versions are separate tracks, never overwrite original. */
  original: boolean;
}>;

export type SubtitleCueStatus = 'original' | 'confirmed' | 'inferred';
export type SubtitleCue = Readonly<{
  index: number;
  startMs: number;
  endMs: number;
  text: string;
  status: SubtitleCueStatus;
}>;
export type SubtitleTrack = Readonly<{
  id: string;
  bookId: string;
  chapterIndex?: number;
  assetId?: string;
  language: string;
  format: 'srt' | 'vtt' | 'lrc';
  cues: readonly SubtitleCue[];
  offsetMs: number;
  source: 'original_subtitle' | 'user_corrected' | 'inferred';
  provenance: string;
}>;
export type SubtitleValidation = Readonly<{
  ok: boolean;
  errors: readonly string[];
  warnings: readonly string[];
  overlaps: readonly Readonly<{ a: number; b: number }>[];
  duplicates: readonly number[];
  empty: readonly number[];
  outOfRange: readonly number[];
  trustedSlices: boolean;
}>;

export type AudioBookMeta = Readonly<{
  schemaVersion: 1;
  id: string;
  title: string;
  author: string;
  language: string;
  sourceFormat: 'audio' | 'platform';
  assetIds: readonly string[];
  assetCount: number;
  chapterCount: number;
  chapterTitles: readonly string[];
  assetDurationsMs: Readonly<Record<string, number | null>>;
  totalChapterDurationMs: number;
  distinctAssetDurationMs: number;
  tracks: readonly AudioTrack[];
  subtitleTrackIds: readonly string[];
  linkedTextBookId?: string;
  textLinkedChapterCount?: number;
  capabilities: Readonly<{
    listen: true;
    textRead: boolean;
    subtitles: boolean;
    bilingualText: boolean;
    trustedAlignment: false;
    asrPending: true;
    translationPending: true;
  }>;
  mediaProgress?: Readonly<{ chapterIndex: number; rangeIndex: number; positionMs: number }>;
  sourceIntegrity: 'complete';
  createdAt: number;
  updatedAt: number;
  lastOpenedAt?: number;
  revision: number;
}>;

export type AudioMediaProgress = Readonly<{
  bookId: string;
  chapterIndex: number;
  rangeIndex: number;
  offsetInRangeMs: number;
  absoluteMediaMs: number;
  playbackRate: number;
  updatedAt: number;
}>;

export type AudioImportCandidate = Readonly<{
  id: string;
  file: File;
  fileName: string;
  sizeBytes: number;
  format: AudioFormat;
  mimeType: string;
  playable: boolean;
  unsupportedReason?: string;
  durationMs: number | null;
  metadata?: AudioAsset['metadata'];
  embeddedChapters?: AudioAsset['embeddedChapters'];
  fingerprint: string;
  duplicateOf?: string;
  error?: string;
}>;

export type AudioImportPreview = Readonly<{
  candidates: readonly AudioImportCandidate[];
  title: string;
  author: string;
  language: string;
  warnings: readonly string[];
}>;

export function naturalCompare(a: string, b: string): number {
  const re = /(\d+|\D+)/g;
  const pa = a.toLowerCase().match(re) ?? [];
  const pb = b.toLowerCase().match(re) ?? [];
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i]!;
    const y = pb[i]!;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const dx = BigInt(x);
      const dy = BigInt(y);
      if (dx !== dy) return dx < dy ? -1 : 1;
      if (x.length !== y.length) return x.length - y.length;
    } else if (x !== y) return x < y ? -1 : 1;
  }
  return pa.length - pb.length || (a < b ? -1 : a > b ? 1 : 0);
}

export function sortAudioFiles<T extends Readonly<{ fileName: string }>>(files: readonly T[]): T[] {
  return [...files].sort((a, b) => naturalCompare(a.fileName, b.fileName));
}

export function detectAudioFormat(fileName: string, mimeType = ''): AudioFormat {
  const ext = fileName.toLowerCase().split('.').pop() ?? '';
  const map: Record<string, AudioFormat> = {
    mp3: 'mp3', wav: 'wav', wave: 'wav', flac: 'flac', m4a: 'm4a', mp4: 'm4a',
    aac: 'aac', ogg: 'ogg', oga: 'ogg', opus: 'opus', m4b: 'm4b',
  };
  if (map[ext]) return map[ext]!;
  const m = mimeType.toLowerCase();
  if (m.includes('mpeg')) return 'mp3';
  if (m.includes('wav')) return 'wav';
  if (m.includes('flac')) return 'flac';
  if (m.includes('mp4') || m.includes('m4a')) return 'm4a';
  if (m.includes('aac')) return 'aac';
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('opus')) return 'opus';
  return 'unknown';
}

export const AUDIO_FORMATS: Readonly<Record<AudioFormat, Readonly<{ extensions: string; mime: string; label: string }>>> = {
  mp3: { extensions: '.mp3', mime: 'audio/mpeg', label: 'MP3' },
  wav: { extensions: '.wav', mime: 'audio/wav', label: 'WAV' },
  flac: { extensions: '.flac', mime: 'audio/flac', label: 'FLAC' },
  m4a: { extensions: '.m4a', mime: 'audio/mp4', label: 'M4A' },
  aac: { extensions: '.aac', mime: 'audio/aac', label: 'AAC' },
  ogg: { extensions: '.ogg', mime: 'audio/ogg', label: 'OGG' },
  opus: { extensions: '.opus', mime: 'audio/opus', label: 'OPUS' },
  m4b: { extensions: '.m4b', mime: 'audio/mp4', label: 'M4B' },
  unknown: { extensions: '', mime: '', label: 'Unknown' },
};

/** Browser canPlayType probe result; unsupported formats must stay visibly unsupported. */
export function formatPlayability(
  format: AudioFormat,
  canPlayType: (mime: string) => string,
): Readonly<{ playable: boolean; reason?: string }> {
  if (format === 'unknown') return { playable: false, reason: 'UNKNOWN_AUDIO_FORMAT' };
  const result = canPlayType(AUDIO_FORMATS[format].mime);
  if (!result) return { playable: false, reason: `UNSUPPORTED_FORMAT:${format}` };
  return { playable: true };
}

// ---------------------------------------------------------------------------
// Minimal ID3v2 metadata/cover parser (bounded input slice; no network)
// ---------------------------------------------------------------------------
function syncSafe(b: Uint8Array, o: number): number {
  return ((b[o]! & 0x7f) << 21) | ((b[o + 1]! & 0x7f) << 14) | ((b[o + 2]! & 0x7f) << 7) | (b[o + 3]! & 0x7f);
}
function decodeId3Text(bytes: Uint8Array): string {
  if (!bytes.length) return '';
  const enc = bytes[0];
  const body = bytes.subarray(1);
  if (enc === 0 || enc === 3) {
    const label = enc === 3 ? 'utf-8' : 'latin1';
    let end = body.length;
    for (let i = 0; i < body.length - 1; i++) if (body[i] === 0 && body[i + 1] !== 0 && enc === 0 && body[i + 1]! < 0x20) { end = i; break; }
    return new TextDecoder(label).decode(body.subarray(0, end)).replace(/\u0000.*$/s, '').trim();
  }
  const label = enc === 1 ? 'utf-16' : 'utf-16be';
  let end = body.length;
  for (let i = 0; i + 1 < body.length; i += 2)
    if (body[i] === 0 && body[i + 1] === 0) {
      end = i;
      break;
    }
  return new TextDecoder(label).decode(body.subarray(0, end)).replace(/\u0000.*$/s, '').trim();
}
function bytesToDataUrl(bytes: Uint8Array, mime: string): string | undefined {
  if (bytes.length > 512 * 1024) return undefined;
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  try {
    return `data:${mime};base64,${btoa(s)}`;
  } catch {
    return undefined;
  }
}

export type Id3Metadata = Readonly<{
  title?: string;
  artist?: string;
  album?: string;
  coverDataUrl?: string;
  coverMediaType?: string;
}>;

export function parseId3v2(bytes: Uint8Array): Id3Metadata {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return {};
  const version = bytes[3];
  if (version !== 3 && version !== 4) return {};
  const flags = bytes[5]!;
  const size = syncSafe(bytes, 6);
  const end = Math.min(bytes.length, 10 + size);
  let pos = 10;
  if (flags & 0x40) {
    if (pos + 4 > end) return {};
    const extSize = version === 4 ? syncSafe(bytes, pos) : ((bytes[pos]! << 24) | (bytes[pos + 1]! << 16) | (bytes[pos + 2]! << 8) | bytes[pos + 3]!);
    pos += extSize;
  }
  const out: { title?: string; artist?: string; album?: string; coverDataUrl?: string; coverMediaType?: string } = {};
  let frames = 0;
  while (pos + 10 <= end && frames++ < 128) {
    const id = String.fromCharCode(bytes[pos]!, bytes[pos + 1]!, bytes[pos + 2]!, bytes[pos + 3]!);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const frameSize =
      version === 4
        ? syncSafe(bytes, pos + 4)
        : ((bytes[pos + 4]! << 24) | (bytes[pos + 5]! << 16) | (bytes[pos + 6]! << 8) | bytes[pos + 7]!) >>> 0;
    const fStart = pos + 10;
    const fEnd = Math.min(end, fStart + frameSize);
    if (frameSize <= 0 || fEnd <= fStart) break;
    const data = bytes.subarray(fStart, fEnd);
    if (id === 'TIT2') out.title = decodeId3Text(data);
    else if (id === 'TPE1') out.artist = decodeId3Text(data);
    else if (id === 'TALB') out.album = decodeId3Text(data);
    else if (id === 'APIC') {
      try {
        const enc = data[0];
        let p = 1;
        let mimeEnd = p;
        while (mimeEnd < data.length && data[mimeEnd] !== 0) mimeEnd++;
        const mime = new TextDecoder('latin1').decode(data.subarray(p, mimeEnd)) || 'image/jpeg';
        p = mimeEnd + 1;
        if (p >= data.length) throw Error('short');
        p++; // picture type
        if (enc === 1 || enc === 2) {
          while (p + 1 < data.length && !(data[p] === 0 && data[p + 1] === 0)) p += 2;
          p += 2;
        } else {
          while (p < data.length && data[p] !== 0) p++;
          p++;
        }
        const image = data.subarray(p);
        const url = bytesToDataUrl(image, mime);
        if (url) {
          out.coverDataUrl = url;
          out.coverMediaType = mime;
        }
      } catch {
        /* ignore malformed cover */
      }
    }
    pos = fEnd;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Subtitles: SRT / WebVTT / LRC with validation and display vs trusted-slice split
// ---------------------------------------------------------------------------
function parseTimeToken(s: string): number | undefined {
  const t = s.trim().replace(',', '.');
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(t);
  if (m) {
    const h = Number(m[1] ?? 0);
    const min = Number(m[2]);
    const sec = Number(m[3]);
    const ms = Number((m[4] ?? '0').padEnd(3, '0').slice(0, 3));
    return ((h * 60 + min) * 60 + sec) * 1000 + ms;
  }
  const secOnly = /^(\d+(?:\.\d+)?)$/.exec(t);
  if (secOnly) return Math.round(Number(secOnly[1]) * 1000);
  return undefined;
}

function normalizeCues(cues: Array<{ startMs: number; endMs: number; text: string }>, status: SubtitleCueStatus): SubtitleCue[] {
  return cues.map((c, i) => ({ index: i, startMs: c.startMs, endMs: c.endMs, text: c.text, status }));
}

export function parseSrt(content: string): { ok: true; cues: SubtitleCue[] } | { ok: false; error: string } {
  const blocks = content.replace(/\r\n?/g, '\n').split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  if (!blocks.length) return { ok: false, error: 'EMPTY_SUBTITLE' };
  const out: Array<{ startMs: number; endMs: number; text: string }> = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    let i = 0;
    if (/^\d+$/.test(lines[0]!.trim())) i = 1;
    const timing = lines[i]?.match(/^(.+?)\s*-->\s*(\S+)/);
    if (!timing) return { ok: false, error: 'SRT_FORMAT_ERROR' };
    const start = parseTimeToken(timing[1]!);
    const end = parseTimeToken(timing[2]!);
    if (start === undefined || end === undefined) return { ok: false, error: 'SRT_TIME_ERROR' };
    const text = lines.slice(i + 1).join('\n').trim();
    out.push({ startMs: start, endMs: end, text });
  }
  return { ok: true, cues: normalizeCues(out, 'original') };
}

export function parseVtt(content: string): { ok: true; cues: SubtitleCue[] } | { ok: false; error: string } {
  const norm = content.replace(/\r\n?/g, '\n');
  if (!/^WEBVTT\b/.test(norm.trim())) return { ok: false, error: 'VTT_HEADER_MISSING' };
  const blocks = norm.split(/\n\s*\n/).slice(1);
  const out: Array<{ startMs: number; endMs: number; text: string }> = [];
  for (const block of blocks) {
    const lines = block.trim().split('\n');
    if (!lines.length) continue;
    let i = 0;
    if (!lines[0]!.includes('-->') && lines.length > 1) i = 1;
    const timing = lines[i]?.match(/^(.+?)\s*-->\s*(\S+)/);
    if (!timing) continue;
    const start = parseTimeToken(timing[1]!);
    const end = parseTimeToken(timing[2]!);
    if (start === undefined || end === undefined) return { ok: false, error: 'VTT_TIME_ERROR' };
    const text = lines.slice(i + 1).join('\n').replace(/<[^>]*>/g, '').trim();
    out.push({ startMs: start, endMs: end, text });
  }
  if (!out.length) return { ok: false, error: 'EMPTY_SUBTITLE' };
  return { ok: true, cues: normalizeCues(out, 'original') };
}

export function parseLrc(content: string): { ok: true; cues: SubtitleCue[] } | { ok: false; error: string } {
  const out: Array<{ startMs: number; endMs: number; text: string }> = [];
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  for (const line of lines) {
    const tags = [...line.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    if (!tags.length) continue;
    const text = line.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of tags) {
      const startMs = (Number(m[1]) * 60 + Number(m[2])) * 1000 + Number((m[3] ?? '0').padEnd(3, '0').slice(0, 3));
      out.push({ startMs, endMs: startMs, text });
    }
  }
  if (!out.length) return { ok: false, error: 'EMPTY_SUBTITLE' };
  out.sort((a, b) => a.startMs - b.startMs);
  const cues = out.map((c, i) => ({ ...c, endMs: i + 1 < out.length ? out[i + 1]!.startMs : c.startMs + 4000 }));
  return { ok: true, cues: normalizeCues(cues, 'original') };
}

export function parseSubtitle(content: string, format?: 'srt' | 'vtt' | 'lrc'): {
  ok: true;
  format: 'srt' | 'vtt' | 'lrc';
  cues: SubtitleCue[];
} | { ok: false; error: string } {
  const head = content.replace(/\r\n?/g, '\n').trimStart();
  const fmt = format ?? (/^WEBVTT\b/.test(head) ? 'vtt' : /-->/m.test(head) ? 'srt' : /\[\d+:\d+/.test(head) ? 'lrc' : undefined);
  if (!fmt) return { ok: false, error: 'UNKNOWN_SUBTITLE_FORMAT' };
  if (fmt === 'vtt') {
    const r = parseVtt(content);
    return r.ok ? { ok: true, format: 'vtt', cues: r.cues } : r;
  }
  if (fmt === 'lrc') {
    const r = parseLrc(content);
    return r.ok ? { ok: true, format: 'lrc', cues: r.cues } : r;
  }
  const r = parseSrt(content);
  return r.ok ? { ok: true, format: 'srt', cues: r.cues } : r;
}

/** Validate subtitle cues; overlaps are display-allowed but disable trusted slicing. */
export function validateSubtitleTrack(
  track: Pick<SubtitleTrack, 'cues' | 'offsetMs'>,
  options: Readonly<{ mediaDurationMs?: number | null }> = {},
): SubtitleValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const overlaps: Array<{ a: number; b: number }> = [];
  const duplicates: number[] = [];
  const empty: number[] = [];
  const outOfRange: number[] = [];
  const cues = track.cues.map((c) => ({ ...c, startMs: c.startMs + track.offsetMs, endMs: c.endMs + track.offsetMs }));
  const seenTimes = new Map<string, number>();
  cues.forEach((c, i) => {
    if (c.startMs < 0 || c.endMs < 0) errors.push(`NEGATIVE_TIME:${i}`);
    if (c.endMs < c.startMs) errors.push(`END_BEFORE_START:${i}`);
    if (!c.text.trim()) empty.push(i);
    if (options.mediaDurationMs != null && (c.startMs > options.mediaDurationMs || c.endMs > options.mediaDurationMs)) outOfRange.push(i);
    const k = `${c.startMs}|${c.endMs}|${c.text}`;
    if (seenTimes.has(k)) duplicates.push(i);
    else seenTimes.set(k, i);
  });
  for (let i = 0; i < cues.length; i++) {
    for (let j = i + 1; j < cues.length; j++) {
      const a = cues[i]!;
      const b = cues[j]!;
      if (a.startMs < b.endMs && b.startMs < a.endMs) overlaps.push({ a: i, b: j });
    }
  }
  if (overlaps.length) warnings.push(`OVERLAPPING_CUES:${overlaps.length}`);
  if (outOfRange.length) warnings.push(`OUT_OF_MEDIA_RANGE:${outOfRange.length}`);
  if (duplicates.length) warnings.push(`DUPLICATE_CUES:${duplicates.length}`);
  if (empty.length) warnings.push(`EMPTY_CUES:${empty.length}`);
  if (errors.length) warnings.push(`TIMING_ERRORS:${errors.length}`);
  const trustedSlices = errors.length === 0 && overlaps.length === 0 && outOfRange.length === 0 && empty.length === 0 && duplicates.length === 0;
  return { ok: errors.length === 0, errors, warnings, overlaps, duplicates, empty, outOfRange, trustedSlices };
}

export function shiftSubtitleTrack(track: SubtitleTrack, deltaMs: number): SubtitleTrack {
  return {
    ...track,
    offsetMs: track.offsetMs + deltaMs,
    source: 'user_corrected',
  };
}

export function confirmSubtitleCues(cues: readonly SubtitleCue[]): SubtitleCue[] {
  return cues.map((c) => ({ ...c, status: 'confirmed' }));
}

export function correctSubtitleCue(
  track: SubtitleTrack,
  index: number,
  patch: Readonly<{ startMs?: number; endMs?: number; text?: string }>,
): SubtitleTrack {
  return {
    ...track,
    source: 'user_corrected',
    cues: track.cues.map((c, i) =>
      i === index
        ? {
            ...c,
            ...(patch.startMs !== undefined ? { startMs: patch.startMs } : {}),
            ...(patch.endMs !== undefined ? { endMs: patch.endMs } : {}),
            ...(patch.text !== undefined ? { text: patch.text } : {}),
            status: 'confirmed' as const,
          }
        : c,
    ),
  };
}

export function activeCueAt(cues: readonly SubtitleCue[], mediaMs: number, offsetMs = 0): SubtitleCue | undefined {
  const t = mediaMs - offsetMs;
  // Prefer the latest-starting cue when overlaps exist (display only; slicing trust is separate).
  let best: SubtitleCue | undefined;
  for (const c of cues) if (c.startMs <= t && t <= c.endMs && (!best || c.startMs >= best.startMs)) best = c;
  return best;
}

// ---------------------------------------------------------------------------
// Chapters, ranges and migrations
// ---------------------------------------------------------------------------
export function buildAudioBookStructure(
  assets: readonly Readonly<{ id: string; fileName: string; durationMs: number | null; language?: string; embeddedChapters?: AudioAsset['embeddedChapters'] }>[],
  options: Readonly<{ language?: string; title?: string }> = {},
): { chapters: AudioChapter[]; tracks: AudioTrack[]; totalChapterDurationMs: number; distinctAssetDurationMs: number } {
  const chapters: AudioChapter[] = [];
  for (const asset of assets) {
    if (asset.embeddedChapters && asset.embeddedChapters.length) {
      for (const c of asset.embeddedChapters) {
        if (c.endMs <= c.startMs) continue;
        chapters.push({
          id: `ach-${chapters.length + 1}`,
          index: chapters.length,
          title: c.title || `${asset.fileName} ${chapters.length + 1}`,
          ...(asset.language ? { language: asset.language } : {}),
          ranges: [{ assetId: asset.id, startMs: Math.max(0, c.startMs), endMs: c.endMs }],
        });
      }
    } else {
      const d = asset.durationMs ?? 0;
      chapters.push({
        id: `ach-${chapters.length + 1}`,
        index: chapters.length,
        title: asset.fileName.replace(/\.[^.]+$/, '').slice(0, 160),
        ...(asset.language ? { language: asset.language } : {}),
        ranges: [{ assetId: asset.id, startMs: 0, endMs: Math.max(0, d) }],
      });
    }
  }
  chapters.forEach((c, i) => { (c as { index: number }).index = i; });
  const language = options.language ?? 'und';
  const tracks: AudioTrack[] = [
    {
      id: 'track-original',
      language,
      kind: 'original',
      version: '1',
      label: 'Original audio',
      chapterIds: chapters.map((c) => c.id),
      assetIds: [...new Set(chapters.flatMap((c) => c.ranges.map((r) => r.assetId)))],
      original: true,
    },
  ];
  const totalChapterDurationMs = chapters.reduce((n, c) => n + c.ranges.reduce((m, r) => m + Math.max(0, r.endMs - r.startMs), 0), 0);
  const distinctAssetDurationMs = assets.reduce((n, a) => n + (a.durationMs ?? 0), 0);
  return { chapters, tracks, totalChapterDurationMs, distinctAssetDurationMs };
}

export function mergeAudioChapters(chapters: readonly AudioChapter[], index: number): AudioChapter[] {
  if (index < 0 || index + 1 >= chapters.length) return [...chapters];
  const a = chapters[index]!;
  const b = chapters[index + 1]!;
  const merged: AudioChapter = {
    ...a,
    title: a.title,
    ranges: [...a.ranges, ...b.ranges],
  };
  const out = chapters.map((c, i) => (i === index ? merged : c));
  out.splice(index + 1, 1);
  return out.map((c, i) => ({ ...c, index: i }));
}

export function splitAudioChapter(chapters: readonly AudioChapter[], index: number, rangeIndex: number, splitMs: number): AudioChapter[] {
  const c = chapters[index];
  if (!c) return [...chapters];
  const r = c.ranges[rangeIndex];
  if (!r || splitMs <= r.startMs || splitMs >= r.endMs) return [...chapters];
  const left: AudioChapter = { ...c, ranges: [...c.ranges.slice(0, rangeIndex), { ...r, endMs: splitMs }, ...c.ranges.slice(rangeIndex + 1)] };
  const right: AudioChapter = {
    ...c,
    id: `${c.id}-b`,
    title: `${c.title} (2)`,
    ranges: [{ ...r, startMs: splitMs }, ...c.ranges.slice(rangeIndex + 1)],
  };
  const out = chapters.map((x, i) => (i === index ? left : x));
  out.splice(index + 1, 0, right);
  return out.map((x, i) => ({ ...x, index: i, id: x.id.startsWith('ach-') ? `ach-${i + 1}` : x.id }));
}

export function validateMediaRanges(chapters: readonly AudioChapter[], assets: readonly Pick<AudioAsset, 'id' | 'durationMs'>[]): string[] {
  const errors: string[] = [];
  const map = new Map(assets.map((a) => [a.id, a]));
  for (const c of chapters) {
    if (!c.ranges.length) errors.push(`EMPTY_RANGES:${c.id}`);
    for (const r of c.ranges) {
      const a = map.get(r.assetId);
      if (!a) errors.push(`MISSING_ASSET:${r.assetId}`);
      else if (a.durationMs != null && (r.startMs < 0 || r.endMs > a.durationMs || r.endMs <= r.startMs))
        errors.push(`RANGE_OUT_OF_BOUNDS:${c.id}`);
    }
  }
  return errors;
}

/** Replace a source with a compatible one while preserving chapter ranges and progress. */
export function replaceAudioAssetReference(
  assets: readonly AudioAsset[],
  books: readonly AudioBookMeta[],
  assetId: string,
  nextStorage: Readonly<{ fileName: string; sizeBytes: number; mimeType: string; format: AudioFormat; fingerprint: string; storage: AudioStorageKind; storageKey: string }>,
): { assets: AudioAsset[]; books: AudioBookMeta[]; warnings: string[] } {
  const warnings: string[] = [];
  const nextAssets = assets.map((a) =>
    a.id === assetId
      ? {
          ...a,
          fileName: nextStorage.fileName,
          sizeBytes: nextStorage.sizeBytes,
          mimeType: nextStorage.mimeType,
          format: nextStorage.format,
          fingerprint: nextStorage.fingerprint,
          storage: nextStorage.storage,
          storageKey: nextStorage.storageKey,
          immutable: true as const,
          original: true as const,
        }
      : a,
  );
  const nextBooks = books.map((b) => (b.assetIds.includes(assetId) ? { ...b, updatedAt: b.updatedAt, revision: b.revision + 1 } : b));
  warnings.push('media_position_preserved_pending_user_review');
  return { assets: nextAssets, books: nextBooks, warnings };
}

/**
 * Future media→semantic migration: only trusted aligned anchors allow semantic progress.
 * Without ASR/trusted alignment, media position stays independent and never becomes fake learning progress.
 */
export function planSemanticMigration(input: Readonly<{
  mediaPosition: AudioMediaProgress;
  book: Readonly<{ linkedTextBookId?: string; capabilities: Readonly<{ trustedAlignment: boolean }> }>;
  trustedAnchors?: readonly Readonly<{ mediaMs: number; semanticOrdinal: number }>[];
}>): Readonly<{ mode: 'media_only_untrusted' | 'semantic_trusted'; semanticOrdinal?: number; reason: string }> {
  if (!input.book.linkedTextBookId || !input.book.capabilities.trustedAlignment || !input.trustedAnchors?.length)
    return { mode: 'media_only_untrusted', reason: 'NO_TRUSTED_ALIGNMENT' };
  let best: { mediaMs: number; semanticOrdinal: number } | undefined;
  for (const a of input.trustedAnchors)
    if (a.mediaMs <= input.mediaPosition.absoluteMediaMs && (!best || a.mediaMs > best.mediaMs)) best = a;
  if (!best) return { mode: 'media_only_untrusted', reason: 'NO_ANCHOR_BEFORE_POSITION' };
  return { mode: 'semantic_trusted', semanticOrdinal: best.semanticOrdinal, reason: 'TRUSTED_ANCHOR' };
}

/** Pure sleep-timer expiry check (UI schedules wall-clock timers). */
export function sleepTimerExpired(startedAtMs: number, minutes: number, nowMs: number): boolean {
  if (!Number.isFinite(minutes) || minutes <= 0) return false;
  return nowMs - startedAtMs >= minutes * 60_000;
}

export function sleepTimerRemainingMs(startedAtMs: number, minutes: number, nowMs: number): number {
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  return Math.max(0, startedAtMs + minutes * 60_000 - nowMs);
}

/** Media progress relative to a chapter's ranges / current range index. */
export function clampMediaProgress(
  chapter: AudioChapter,
  rangeIndex: number,
  offsetInRangeMs: number,
  playbackRate = 1,
): Readonly<{ rangeIndex: number; offsetInRangeMs: number; absoluteMediaMs: number }> {
  const ri = Math.max(0, Math.min(Math.max(0, chapter.ranges.length - 1), Math.floor(rangeIndex)));
  const range = chapter.ranges[ri];
  if (!range) return { rangeIndex: 0, offsetInRangeMs: 0, absoluteMediaMs: 0 };
  const off = Math.max(0, Math.min(Math.max(0, range.endMs - range.startMs), offsetInRangeMs));
  const rate = Number.isFinite(playbackRate) ? Math.max(0.25, Math.min(4, playbackRate)) : 1;
  return { rangeIndex: ri, offsetInRangeMs: off, absoluteMediaMs: range.startMs + off * rate };
}

export const AUDIO_CAPABILITY_MATRIX = Object.freeze({
  originalAudioImmutable: true,
  sentenceAudioDuplication: false,
  byteRangesPreferred: true,
  defaultReencode: false,
  uploadOriginalWithoutConsent: false,
  maxLegacyGfluxLimitForAudioLibrary: false,
  storageAdapters: ['opfs', 'idb_blob'],
  originalAndSynthesizedCoexist: true,
});
