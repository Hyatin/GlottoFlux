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
  /** Full streaming content identity (bounded memory) when available; used for safe relink/replace. */
  contentSha256?: string;
  supersededBy?: string;
  supersedes?: string;
  storageDiagnostics?: string;
  importedAt: number;
}>;

export type MediaRange = Readonly<{ id?: string; assetId: string; startMs: number; endMs: number }>;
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
  /** Time coordinate: asset media milliseconds (default for parsed subtitle files). */
  coordinate?: 'asset_media_ms';
  assetVersion?: string;
  needsReview?: boolean;
}>;
export type SubtitleValidation = Readonly<{
  ok: boolean;
  parsed: true;
  timeValid: boolean;
  displayable: boolean;
  userConfirmed: boolean;
  /** Time-coherent non-overlapping slices within the referenced media; never semantic trust by itself. */
  trustedSlices: boolean;
  /** Subtitles never establish semantic alignment without a verified pipeline/user workflow. */
  trustedAlignment: false;
  eligibleForSemanticProgress: false;
  requiresReview: boolean;
  errors: readonly string[];
  warnings: readonly string[];
  overlaps: readonly Readonly<{ a: number; b: number }>[];
  overlapCount: number;
  duplicates: readonly number[];
  duplicateCount: number;
  empty: readonly number[];
  emptyCount: number;
  outOfRange: readonly number[];
  outOfRangeCount: number;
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
  structureRevision?: number;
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
  /** Canonical source-of-truth offset inside the current MediaRange (original media ms). */
  offsetInRangeMs: number;
  /** Original asset media time: range.startMs + offsetInRangeMs (never multiplied by rate). */
  absoluteMediaMs: number;
  /** Identity of the asset containing the range (multi-file same timestamps are distinct). */
  assetId?: string;
  assetVersion?: string;
  rangeId?: string;
  rangeStartMs?: number;
  rangeEndMs?: number;
  chapterId?: string;
  trackId?: string;
  structureRevision?: number;
  playbackRate: number;
  updatedAt: number;
  needsReview?: boolean;
  revision?: number;
  writerId?: string;
  writerFence?: number;
  leaseUntil?: number;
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
const SUBTITLE_DIAGNOSTIC_CAP = 200;

export function validateSubtitleTrack(
  track: Pick<SubtitleTrack, 'cues' | 'offsetMs'> & Partial<Pick<SubtitleTrack, 'assetId' | 'assetVersion' | 'coordinate' | 'needsReview'>>,
  options: Readonly<{
    mediaDurationMs?: number | null;
    assetId?: string;
    assetVersion?: string;
    allowedRange?: Readonly<{ startMs: number; endMs: number }> | null;
    userConfirmed?: boolean;
  }> = {},
): SubtitleValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const overlaps: Array<{ a: number; b: number }> = [];
  const duplicates: number[] = [];
  const empty: number[] = [];
  const outOfRange: number[] = [];
  let overlapCount = 0;
  let duplicateCount = 0;
  let emptyCount = 0;
  let outOfRangeCount = 0;
  let requiresReview = track.needsReview === true;
  if (!Number.isFinite(track.offsetMs)) errors.push('NON_FINITE_OFFSET');
  if (track.assetId && options.assetId && track.assetId !== options.assetId) errors.push('ASSET_MISMATCH');
  if (track.assetVersion && options.assetVersion && track.assetVersion !== options.assetVersion) {
    warnings.push('ASSET_VERSION_MISMATCH');
    requiresReview = true;
  }
  if (options.allowedRange) {
    if (!Number.isFinite(options.allowedRange.startMs) || !Number.isFinite(options.allowedRange.endMs) || options.allowedRange.endMs <= options.allowedRange.startMs)
      errors.push('INVALID_ALLOWED_RANGE');
  }
  const cues = track.cues.map((c) => ({ ...c, startMs: c.startMs + (Number.isFinite(track.offsetMs) ? track.offsetMs : 0), endMs: c.endMs + (Number.isFinite(track.offsetMs) ? track.offsetMs : 0) }));
  const seenIndices = new Set<number>();
  const seenTimes = new Set<string>();
  const sorted: Array<{ startMs: number; endMs: number; index: number; valid: boolean }> = [];
  cues.forEach((c, pos) => {
    let valid = true;
    if (!Number.isInteger(c.index) || c.index < 0 || seenIndices.has(c.index)) {
      errors.push(`INVALID_CUE_INDEX:${pos}`);
      valid = false;
    } else seenIndices.add(c.index);
    if (!Number.isFinite(c.startMs) || !Number.isFinite(c.endMs)) {
      errors.push(`NON_FINITE_TIME:${pos}`);
      valid = false;
    } else {
      if (c.startMs < 0 || c.endMs < 0) {
        errors.push(`NEGATIVE_TIME:${pos}`);
        valid = false;
      }
      if (c.endMs < c.startMs) {
        errors.push(`END_BEFORE_START:${pos}`);
        valid = false;
      } else if (c.endMs === c.startMs) {
        errors.push(`NON_POSITIVE_DURATION:${pos}`);
        valid = false;
      }
    }
    if (!c.text.trim()) {
      emptyCount++;
      if (empty.length < SUBTITLE_DIAGNOSTIC_CAP) empty.push(pos);
      valid = false;
    }
    if (Number.isFinite(c.startMs) && Number.isFinite(c.endMs)) {
      if (options.mediaDurationMs != null) {
        if (!Number.isFinite(options.mediaDurationMs) || c.startMs > options.mediaDurationMs || c.endMs > options.mediaDurationMs) {
          outOfRangeCount++;
          if (outOfRange.length < SUBTITLE_DIAGNOSTIC_CAP) outOfRange.push(pos);
          valid = false;
        }
      } else if (!warnings.includes('UNKNOWN_MEDIA_DURATION')) {
        warnings.push('UNKNOWN_MEDIA_DURATION');
      }
      if (options.allowedRange && (c.startMs < options.allowedRange.startMs || c.endMs > options.allowedRange.endMs)) {
        outOfRangeCount++;
        if (outOfRange.length < SUBTITLE_DIAGNOSTIC_CAP) outOfRange.push(pos);
        valid = false;
      }
    }
    const k = `${c.startMs}|${c.endMs}|${c.text}`;
    if (seenTimes.has(k)) {
      duplicateCount++;
      if (duplicates.length < SUBTITLE_DIAGNOSTIC_CAP) duplicates.push(pos);
    } else seenTimes.add(k);
    if (valid) sorted.push({ startMs: c.startMs, endMs: c.endMs, index: pos, valid: true });
  });
  // O(n log n) sweep: active cues with end > current.start all overlap current.
  sorted.sort((a, c) => a.startMs - c.startMs || a.index - c.index);
  type HeapItem = { endMs: number; index: number };
  const heap: HeapItem[] = [];
  const push = (x: HeapItem) => {
    heap.push(x);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p]!.endMs <= heap[i]!.endMs) break;
      [heap[p], heap[i]] = [heap[i]!, heap[p]!];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l]!.endMs < heap[m]!.endMs) m = l;
        if (r < heap.length && heap[r]!.endMs < heap[m]!.endMs) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i]!, heap[m]!];
        i = m;
      }
    }
    return top;
  };
  for (const cur of sorted) {
    while (heap.length && heap[0]!.endMs <= cur.startMs) pop();
    overlapCount += heap.length;
    if (overlaps.length < SUBTITLE_DIAGNOSTIC_CAP) {
      for (const item of heap) {
        if (overlaps.length >= SUBTITLE_DIAGNOSTIC_CAP) break;
        overlaps.push({ a: item.index, b: cur.index });
      }
    }
    push({ endMs: cur.endMs, index: cur.index });
  }
  if (overlapCount) warnings.push(`OVERLAPPING_CUES:${overlapCount}`);
  if (outOfRangeCount) warnings.push(`OUT_OF_MEDIA_RANGE:${outOfRangeCount}`);
  if (duplicateCount) warnings.push(`DUPLICATE_CUES:${duplicateCount}`);
  if (emptyCount) warnings.push(`EMPTY_CUES:${emptyCount}`);
  if (errors.length) warnings.push(`TIMING_ERRORS:${errors.length}`);
  const timeValid = errors.length === 0;
  const displayable = timeValid && outOfRangeCount === 0 && cues.length > 0;
  const userConfirmed = cues.length > 0 ? cues.every((c) => c.status === 'confirmed') || options.userConfirmed === true : false;
  const trustedSlices = timeValid && overlapCount === 0 && duplicateCount === 0 && emptyCount === 0 && outOfRangeCount === 0 && options.mediaDurationMs != null && !requiresReview;
  return {
    ok: timeValid,
    parsed: true,
    timeValid,
    displayable,
    userConfirmed,
    trustedSlices,
    trustedAlignment: false,
    eligibleForSemanticProgress: false,
    requiresReview,
    errors: errors.slice(0, 500),
    warnings,
    overlaps,
    overlapCount,
    duplicates,
    duplicateCount,
    empty,
    emptyCount,
    outOfRange,
    outOfRangeCount,
  };
}

export function shiftSubtitleTrack(track: SubtitleTrack, deltaMs: number): SubtitleTrack {
  return {
    ...track,
    offsetMs: track.offsetMs + (Number.isFinite(deltaMs) ? deltaMs : 0),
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

/** Bounded page of subtitle cues for windowed UI/list without rendering the whole track. */
export function subtitleCuePage(
  cues: readonly SubtitleCue[],
  offset: number,
  limit = 40,
): { items: readonly (Readonly<{ cue: SubtitleCue; index: number }>)[]; offset: number; limit: number; total: number; hasPrev: boolean; hasNext: boolean } {
  const lim = Math.max(1, Math.min(100, Math.floor(limit)));
  const total = cues.length;
  const maxOff = Math.max(0, Math.ceil(total / lim) - 1) * lim;
  const off = Math.max(0, Math.min(maxOff, Math.floor(offset / lim) * lim));
  return {
    items: cues.slice(off, off + lim).map((cue, i) => ({ cue, index: off + i })),
    offset: off,
    limit: lim,
    total,
    hasPrev: off > 0,
    hasNext: off + lim < total,
  };
}

export function subtitleCueSearch(
  cues: readonly SubtitleCue[],
  query: string,
  offset = 0,
  limit = 40,
): { items: readonly (Readonly<{ cue: SubtitleCue; index: number }>)[]; offset: number; limit: number; total: number; hasMore: boolean } {
  const lim = Math.max(1, Math.min(100, Math.floor(limit)));
  const off = Math.max(0, Math.floor(offset));
  const q = query.trim().toLowerCase();
  const items: Array<{ cue: SubtitleCue; index: number }> = [];
  let total = 0;
  if (q) {
    for (let i = 0; i < cues.length; i++) {
      if (!cues[i]!.text.toLowerCase().includes(q)) continue;
      if (total >= off && items.length < lim) items.push({ cue: cues[i]!, index: i });
      total++;
    }
  }
  return { items, offset: off, limit: lim, total, hasMore: off + lim < total };
}

export type SubtitleCueIndex = Readonly<{
  count: number;
  size: number;
  queryIndex: (mediaMs: number, offsetMs?: number) => number;
}>;

/** Segment-tree interval index over cue.endMs for O(log n) current-cue lookup. */
export function buildSubtitleCueIndex(cues: readonly SubtitleCue[]): SubtitleCueIndex {
  const n = cues.length;
  const sorted = cues.map((c, i) => ({ c, i })).sort((a, b) => a.c.startMs - b.c.startMs || a.c.endMs - b.c.endMs);
  let size = 1;
  while (size < n) size <<= 1;
  const tree = new Float64Array(size * 2);
  tree.fill(-Infinity);
  for (let i = 0; i < n; i++) tree[size + i] = sorted[i]!.c.endMs;
  for (let i = size - 1; i >= 1; i--) tree[i] = Math.max(tree[i * 2]!, tree[i * 2 + 1]!);
  const starts = sorted.map((x) => x.c.startMs);
  // upper bound: rightmost index with start <= t
  const upper = (t: number) => {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid]! <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  };
  const queryIndex = (mediaMs: number, offsetMs = 0): number => {
    if (!n) return -1;
    const t = mediaMs - (Number.isFinite(offsetMs) ? offsetMs : 0);
    const end = upper(t);
    if (end < 0) return -1;
    // find rightmost leaf in [0,end] with endMs >= t
    const visit = (node: number, l: number, r: number): number => {
      if (l > end || tree[node]! < t) return -1;
      if (l === r) return l < n ? sorted[l]!.i : -1;
      const mid = (l + r) >> 1;
      const right = visit(node * 2 + 1, mid + 1, r);
      if (right !== -1) return right;
      return visit(node * 2, l, mid);
    };
    return visit(1, 0, size - 1);
  };
  return {
    count: n,
    size,
    queryIndex,
  };
}

export function subtitleCueAtIndex(index: SubtitleCueIndex, cues: readonly SubtitleCue[], mediaMs: number, offsetMs = 0): SubtitleCue | undefined {
  const i = index.queryIndex(mediaMs, offsetMs);
  return i >= 0 ? cues[i] : undefined;
}

export function subtitleCueIndexForTime(cues: readonly SubtitleCue[], mediaMs: number, offsetMs = 0): number {
  return buildSubtitleCueIndex(cues).queryIndex(mediaMs, offsetMs);
}

export function activeCueAt(cues: readonly SubtitleCue[], mediaMs: number, offsetMs = 0): SubtitleCue | undefined {
  const t = mediaMs - offsetMs;
  // Backwards scan from latest start <= t (small lists/tests); UI uses buildSubtitleCueIndex.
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
          ranges: [{ id: `range-${chapters.length + 1}-0`, assetId: asset.id, startMs: Math.max(0, c.startMs), endMs: c.endMs }],
        });
      }
    } else {
      const d = asset.durationMs ?? 0;
      chapters.push({
        id: `ach-${chapters.length + 1}`,
        index: chapters.length,
        title: asset.fileName.replace(/\.[^.]+$/, '').slice(0, 160),
        ...(asset.language ? { language: asset.language } : {}),
        ranges: [{ id: `range-${chapters.length + 1}-0`, assetId: asset.id, startMs: 0, endMs: Math.max(0, d) }],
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
  const left: AudioChapter = { ...c, ranges: [...c.ranges.slice(0, rangeIndex), { ...r, id: `${r.id ?? c.id + '-r' + rangeIndex}-a`, endMs: splitMs }, ...c.ranges.slice(rangeIndex + 1)] };
  const right: AudioChapter = {
    ...c,
    id: `${c.id}-b`,
    title: `${c.title} (2)`,
    ranges: [{ ...r, id: `${r.id ?? c.id + '-r' + rangeIndex}-b`, startMs: splitMs }, ...c.ranges.slice(rangeIndex + 1)],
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
): Readonly<{ rangeIndex: number; offsetInRangeMs: number; absoluteMediaMs: number; assetId: string; chapterId: string; playbackRate: number }> {
  const ri = Math.max(0, Math.min(Math.max(0, chapter.ranges.length - 1), Math.floor(rangeIndex)));
  const range = chapter.ranges[ri];
  if (!range) return { rangeIndex: 0, offsetInRangeMs: 0, absoluteMediaMs: 0, assetId: '', chapterId: chapter.id, playbackRate: 1 };
  const off = Math.max(0, Math.min(Math.max(0, range.endMs - range.startMs), Number.isFinite(offsetInRangeMs) ? offsetInRangeMs : 0));
  const rate = Number.isFinite(playbackRate) ? Math.max(0.25, Math.min(4, playbackRate)) : 1;
  return {
    rangeIndex: ri,
    offsetInRangeMs: off,
    // Original media position is range.start + original offset; playbackRate never scales media time.
    absoluteMediaMs: range.startMs + off,
    assetId: range.assetId,
    chapterId: chapter.id,
    playbackRate: rate,
  };
}

/** Recover trusted canonical progress from offset; ignore untrusted legacy absolute/rate calculations. */
export function normalizeMediaProgress(
  progress: Partial<AudioMediaProgress> | undefined,
  chapter: AudioChapter,
): Readonly<{ rangeIndex: number; offsetInRangeMs: number; absoluteMediaMs: number; assetId: string; chapterId: string; playbackRate: number; needsReview: boolean }> {
  const ri = typeof progress?.rangeIndex === 'number' ? progress.rangeIndex : 0;
  const off = typeof progress?.offsetInRangeMs === 'number' ? progress.offsetInRangeMs : 0;
  const rate = typeof progress?.playbackRate === 'number' ? progress.playbackRate : 1;
  const clamped = clampMediaProgress(chapter, ri, off, rate);
  const needsReview =
    progress?.needsReview === true ||
    (typeof progress?.absoluteMediaMs === 'number' && Math.abs(progress.absoluteMediaMs - clamped.absoluteMediaMs) > 1);
  return { ...clamped, needsReview };
}

export type RestoredMediaProgress = Readonly<{
  chapterIndex: number;
  rangeIndex: number;
  assetId?: string;
  rangeId?: string;
  chapterId?: string;
  rangeStartMs: number;
  rangeEndMs: number;
  offsetInRangeMs: number;
  absoluteMediaMs: number;
  playbackRate: number;
  needsReview: boolean;
  unresolved?: boolean;
  ambiguous?: boolean;
  versionMismatch?: boolean;
  legacyAbsoluteMismatch?: boolean;
  /** Original trusted media time when no exact unique new range could be verified. */
  preservedAbsoluteMediaMs?: number;
}>;

export type RestoreMediaProgressOptions = Readonly<{
  assetVersions?: Readonly<Record<string, string | undefined>>;
}>;

type RangeHit = Readonly<{
  chapter: AudioChapter;
  chapterIndex: number;
  rangeIndex: number;
  range: MediaRange;
}>;

/**
 * Restore saved media progress by stable identity and verified original media time.
 * Priority: trusted asset identity/version -> valid stable range identity -> original media time
 * on the same asset -> new range containing that time -> explicit review when not unique.
 * Old chapter/range indexes are hints only and never override a verified original media time.
 * All range containment uses half-open [start, end) intervals; the terminal asset end maps to
 * the unique last range end offset without inventing a new position.
 */
export function restoreMediaProgress(
  progress: Partial<AudioMediaProgress> | undefined,
  chapters: readonly AudioChapter[],
  options?: RestoreMediaProgressOptions,
): RestoredMediaProgress {
  const rate = typeof progress?.playbackRate === 'number' && Number.isFinite(progress.playbackRate) ? Math.max(0.25, Math.min(4, progress.playbackRate)) : 1;
  const offsetInput = typeof progress?.offsetInRangeMs === 'number' && Number.isFinite(progress.offsetInRangeMs) ? Math.max(0, progress.offsetInRangeMs) : 0;
  const oldStart = typeof progress?.rangeStartMs === 'number' && Number.isFinite(progress.rangeStartMs) ? progress.rangeStartMs : undefined;
  const oldEnd = typeof progress?.rangeEndMs === 'number' && Number.isFinite(progress.rangeEndMs) ? progress.rangeEndMs : undefined;
  const absInput = typeof progress?.absoluteMediaMs === 'number' && Number.isFinite(progress.absoluteMediaMs) ? Math.max(0, progress.absoluteMediaMs) : undefined;
  const oldBounds = oldStart !== undefined && oldEnd !== undefined && oldEnd > oldStart ? { start: oldStart, end: oldEnd } : undefined;
  let boundsClamped = false;
  let trustedTime: number | undefined;
  let legacyAbsoluteMismatch = false;
  if (oldBounds) {
    const len = oldBounds.end - oldBounds.start;
    const clampedOffset = Math.max(0, Math.min(len, offsetInput));
    boundsClamped = Math.abs(clampedOffset - offsetInput) > 1e-6;
    trustedTime = oldBounds.start + clampedOffset;
    if (absInput !== undefined && Math.abs(absInput - trustedTime) > 1) legacyAbsoluteMismatch = true;
  } else if (absInput !== undefined) {
    // Legacy records without range bounds still carry a canonical absolute media position.
    trustedTime = absInput;
  }
  const priorReview = progress?.needsReview === true;
  const currentVersion = progress?.assetId !== undefined ? options?.assetVersions?.[progress.assetId] : undefined;
  const versionMismatch = Boolean(progress?.assetVersion && currentVersion !== undefined && progress.assetVersion !== currentVersion);
  const baseReview = priorReview || boundsClamped || legacyAbsoluteMismatch || versionMismatch;
  const flags = {
    ...(legacyAbsoluteMismatch ? { legacyAbsoluteMismatch: true } : {}),
    ...(versionMismatch ? { versionMismatch: true } : {}),
  };
  if (!chapters.length) {
    return { chapterIndex: 0, rangeIndex: 0, rangeStartMs: 0, rangeEndMs: 0, offsetInRangeMs: 0, absoluteMediaMs: 0, playbackRate: rate, needsReview: true, unresolved: true, ...flags };
  }
  const allHits: RangeHit[] = [];
  for (let ci = 0; ci < chapters.length; ci++) {
    const c = chapters[ci]!;
    for (let ri = 0; ri < c.ranges.length; ri++) allHits.push({ chapter: c, chapterIndex: ci, rangeIndex: ri, range: c.ranges[ri]! });
  }
  if (!allHits.length) {
    const ci = Math.max(0, Math.min(chapters.length - 1, progress?.chapterIndex ?? 0));
    const chapterId = chapters[ci]?.id;
    return { chapterIndex: ci, rangeIndex: 0, ...(chapterId ? { chapterId } : {}), rangeStartMs: 0, rangeEndMs: 0, offsetInRangeMs: 0, absoluteMediaMs: 0, playbackRate: rate, needsReview: true, unresolved: true, ...flags };
  }
  const lenOf = (r: MediaRange) => Math.max(0, r.endMs - r.startMs);
  const make = (
    hit: RangeHit,
    offset: number,
    extra: { needsReview?: boolean; unresolved?: boolean; ambiguous?: boolean; keepAssetId?: boolean } = {},
  ): RestoredMediaProgress => {
    const len = lenOf(hit.range);
    const off = Math.max(0, Math.min(len, Number.isFinite(offset) ? offset : 0));
    const needsReview = extra.needsReview ?? false;
    return {
      chapterIndex: hit.chapterIndex,
      rangeIndex: hit.rangeIndex,
      assetId: hit.range.assetId,
      ...(hit.range.id ? { rangeId: hit.range.id } : {}),
      chapterId: hit.chapter.id,
      rangeStartMs: hit.range.startMs,
      rangeEndMs: hit.range.endMs,
      offsetInRangeMs: off,
      absoluteMediaMs: hit.range.startMs + off,
      playbackRate: rate,
      needsReview,
      ...(extra.unresolved ? { unresolved: true } : {}),
      ...(extra.ambiguous ? { ambiguous: true } : {}),
      ...(needsReview && trustedTime !== undefined ? { preservedAbsoluteMediaMs: trustedTime } : {}),
      ...flags,
    };
  };
  const hintHit = (pool: readonly RangeHit[]): RangeHit => {
    const ci = Math.max(0, Math.min(chapters.length - 1, progress?.chapterIndex ?? 0));
    const riRaw = typeof progress?.rangeIndex === 'number' && Number.isFinite(progress.rangeIndex) ? Math.max(0, Math.floor(progress.rangeIndex)) : 0;
    const chapter = chapters[ci]!;
    const ri = Math.max(0, Math.min(Math.max(0, chapter.ranges.length - 1), riRaw));
    return (
      pool.find((h) => h.chapterIndex === ci && h.rangeIndex === ri) ??
      pool.find((h) => h.chapterIndex === ci) ??
      pool.find((h) => progress?.chapterId !== undefined && h.chapter.id === progress.chapterId) ??
      pool[0]!
    );
  };
  const unresolvedHint = (pool: readonly RangeHit[] | undefined): RestoredMediaProgress => {
    const chosen = pool && pool.length ? hintHit(pool) : hintHit(allHits);
    const len = lenOf(chosen.range);
    return {
      chapterIndex: chosen.chapterIndex,
      rangeIndex: chosen.rangeIndex,
      ...(chosen.range.id ? { rangeId: chosen.range.id } : {}),
      chapterId: chosen.chapter.id,
      rangeStartMs: chosen.range.startMs,
      rangeEndMs: chosen.range.endMs,
      offsetInRangeMs: 0,
      absoluteMediaMs: chosen.range.startMs,
      playbackRate: rate,
      needsReview: true,
      unresolved: true,
      ...flags,
      ...(trustedTime !== undefined ? { preservedAbsoluteMediaMs: trustedTime } : {}),
      ...(len === 0 ? {} : {}),
    };
  };
  const oldBoundsMatch = (r: MediaRange) => oldBounds !== undefined && r.startMs === oldBounds.start && r.endMs === oldBounds.end;
  const chooseAmong = (
    pool: readonly RangeHit[],
    opts: { useTimeOffset: boolean; allowBoundsTie?: boolean },
  ): RestoredMediaProgress => {
    // Stable range id within the same trusted asset pool is the strongest range identity.
    const idMatches = progress?.rangeId ? pool.filter((h) => h.range.id === progress.rangeId) : [];
    const boundsMatches = opts.allowBoundsTie === false ? [] : pool.filter((h) => oldBoundsMatch(h.range));
    let selected: RangeHit | undefined;
    let review = false;
    let ambiguous = false;
    if (idMatches.length === 1) {
      if (boundsMatches.length === 1 && boundsMatches[0] !== idMatches[0]) {
        selected = idMatches[0]!;
        review = true;
        ambiguous = true;
      } else selected = idMatches[0]!;
    } else if (idMatches.length > 1) {
      selected = hintHit(idMatches);
      review = true;
      ambiguous = true;
    } else if (boundsMatches.length === 1) {
      selected = boundsMatches[0]!;
    } else if (boundsMatches.length > 1) {
      selected = hintHit(boundsMatches);
      review = true;
      ambiguous = true;
    } else if (pool.length === 1) {
      selected = pool[0]!;
    } else {
      selected = hintHit(pool);
      review = true;
      ambiguous = true;
    }
    const picked = selected!;
    const offset = opts.useTimeOffset && trustedTime !== undefined ? trustedTime - picked.range.startMs : offsetInput;
    const clamped = Math.max(0, Math.min(lenOf(picked.range), offset));
    if (Math.abs(clamped - offset) > 1e-6) review = true;
    return make(picked, clamped, { needsReview: baseReview || review, ...(ambiguous ? { ambiguous: true } : {}) });
  };
  const assetId = progress?.assetId;
  const selectAssetByTime = (assetHits: readonly RangeHit[]): RestoredMediaProgress => {
    const t = trustedTime!;
    // Half-open containment [start, end): a boundary belongs to the range starting at that time.
    const containing = assetHits.filter((h) => h.range.startMs <= t && t < h.range.endMs);
    if (containing.length) return chooseAmong(containing, { useTimeOffset: true, allowBoundsTie: true });
    // Terminal end/boundary without a range starting at t. Only exact end positions qualify.
    const ending = assetHits.filter((h) => h.range.endMs === t && lenOf(h.range) > 0);
    if (ending.length) {
      const chosen = chooseAmong(ending, { useTimeOffset: true, allowBoundsTie: true });
      const gapAfter = assetHits.some((h) => h.range.startMs > t);
      return { ...chosen, needsReview: chosen.needsReview || gapAfter };
    }
    // Time falls in a gap or beyond every new range: retain old marker and require review.
    let best: RangeHit | undefined;
    let bestDist = Number.POSITIVE_INFINITY;
    let tie = false;
    for (const h of assetHits) {
      const dist = t < h.range.startMs ? h.range.startMs - t : t > h.range.endMs ? t - h.range.endMs : 0;
      if (dist < bestDist) { bestDist = dist; best = h; tie = false; }
      else if (dist === bestDist) tie = true;
    }
    const selected = best!;
    const clamped = Math.max(0, Math.min(lenOf(selected.range), t - selected.range.startMs));
    return make(selected, clamped, { needsReview: true, unresolved: true, ...(tie ? { ambiguous: true } : {}) });
  };
  if (assetId !== undefined) {
    const assetHits = allHits.filter((h) => h.range.assetId === assetId);
    if (!assetHits.length) return unresolvedHint(undefined);
    if (trustedTime !== undefined) return selectAssetByTime(assetHits);
    // No trusted media time: valid range identity is next; indexes are only a review-flagged hint.
    const idMatches = progress?.rangeId ? assetHits.filter((h) => h.range.id === progress.rangeId) : [];
    if (idMatches.length === 1) {
      const off = Math.max(0, Math.min(lenOf(idMatches[0]!.range), offsetInput));
      return make(idMatches[0]!, off, { needsReview: baseReview || Math.abs(off - offsetInput) > 1e-6 });
    }
    if (idMatches.length > 1) {
      const chosen = hintHit(idMatches);
      const off = Math.max(0, Math.min(lenOf(chosen.range), offsetInput));
      return make(chosen, off, { needsReview: true, ambiguous: true });
    }
    // No usable range id: only an unambiguous single range (or explicit review) is safe.
    const chosen = hintHit(assetHits);
    const off = Math.max(0, Math.min(lenOf(chosen.range), offsetInput));
    return make(chosen, off, { needsReview: baseReview || assetHits.length > 1 || Math.abs(off - offsetInput) > 1e-6, ...(assetHits.length > 1 ? { ambiguous: true } : {}) });
  }
  // Legacy progress without assetId: a globally unique range id can still anchor the range,
  // otherwise old bounds/time are verified within the hinted chapter and flagged for review.
  if (progress?.rangeId) {
    const idHits = allHits.filter((h) => h.range.id === progress.rangeId);
    if (idHits.length === 1) {
      const hit = idHits[0]!;
      if (trustedTime !== undefined) {
        const within = trustedTime >= hit.range.startMs && trustedTime <= hit.range.endMs;
        if (within) {
          const off = Math.max(0, Math.min(lenOf(hit.range), trustedTime - hit.range.startMs));
          return make(hit, off, { needsReview: baseReview || Math.abs(off - (trustedTime - hit.range.startMs)) > 1e-6 });
        }
      } else {
        const off = Math.max(0, Math.min(lenOf(hit.range), offsetInput));
        return make(hit, off, { needsReview: baseReview || Math.abs(off - offsetInput) > 1e-6 });
      }
    } else if (idHits.length > 1) {
      const chosen = hintHit(idHits);
      const off = trustedTime !== undefined ? Math.max(0, Math.min(lenOf(chosen.range), trustedTime - chosen.range.startMs)) : Math.max(0, Math.min(lenOf(chosen.range), offsetInput));
      return make(chosen, off, { needsReview: true, ambiguous: true, ...(trustedTime !== undefined ? {} : {}) });
    }
  }
  const hintChapterIndex = Math.max(0, Math.min(chapters.length - 1, progress?.chapterIndex ?? 0));
  const hintChapter = chapters[hintChapterIndex]!;
  const hintedRanges = allHits.filter((h) => h.chapterIndex === hintChapterIndex);
  const pool = hintedRanges.length ? hintedRanges : allHits;
  if (trustedTime !== undefined) {
    const t = trustedTime;
    const containing = pool.filter((h) => h.range.startMs <= t && t < h.range.endMs);
    if (containing.length === 1) {
      const hit = containing[0]!;
      const off = t - hit.range.startMs;
      const hintMatched = (progress?.chapterIndex === undefined || progress.chapterIndex === hit.chapterIndex) && (progress?.rangeIndex === undefined || progress.rangeIndex === hit.rangeIndex);
      return make(hit, off, { needsReview: baseReview || !oldBoundsMatch(hit.range) || !hintMatched });
    }
    if (containing.length > 1) {
      const chosen = hintHit(containing);
      const off = t - chosen.range.startMs;
      return make(chosen, off, { needsReview: true, ambiguous: true });
    }
    const ending = pool.filter((h) => h.range.endMs === t && lenOf(h.range) > 0);
    if (ending.length === 1) {
      const hit = ending[0]!;
      const hintMatched = (progress?.chapterIndex === undefined || progress.chapterIndex === hit.chapterIndex) && (progress?.rangeIndex === undefined || progress.rangeIndex === hit.rangeIndex);
      return make(hit, lenOf(hit.range), { needsReview: baseReview || !oldBoundsMatch(hit.range) || !hintMatched });
    }
    const chosen = hintHit(pool);
    const off = Math.max(0, Math.min(lenOf(chosen.range), t - chosen.range.startMs));
    return make(chosen, off, { needsReview: true, unresolved: true });
  }
  const hintedRiRaw = typeof progress?.rangeIndex === 'number' && Number.isFinite(progress.rangeIndex) ? Math.max(0, Math.floor(progress.rangeIndex)) : 0;
  const indexClamped = progress?.chapterIndex !== undefined && progress.chapterIndex !== hintChapterIndex || (typeof progress?.rangeIndex === 'number' && progress.rangeIndex !== Math.min(Math.max(0, hintChapter.ranges.length - 1), hintedRiRaw));
  const chosen = hintHit(pool);
  const off = Math.max(0, Math.min(lenOf(chosen.range), offsetInput));
  return make(chosen, off, { needsReview: baseReview || indexClamped || pool.length > 1 || Math.abs(off - offsetInput) > 1e-6, ...(pool.length > 1 ? { ambiguous: true } : {}) });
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

/** Bounded-memory streaming SHA-256 (used for full audio content identity). */
export class Sha256Stream {
  #h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  #buf = new Uint8Array(64);
  #bufLen = 0;
  #total = 0;
  #w = new Uint32Array(64);
  static readonly K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  #rotr(x: number, n: number) {
    return (x >>> n) | (x << (32 - n));
  }
  #block(b: Uint8Array, off: number) {
    const w = this.#w;
    for (let i = 0; i < 16; i++)
      w[i] = ((b[off + i * 4]! << 24) | (b[off + i * 4 + 1]! << 16) | (b[off + i * 4 + 2]! << 8) | b[off + i * 4 + 3]!) >>> 0;
    for (let i = 16; i < 64; i++) {
      const s0 = this.#rotr(w[i - 15]!, 7) ^ this.#rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = this.#rotr(w[i - 2]!, 17) ^ this.#rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b0, c, d, e, f, g, h] = this.#h;
    for (let i = 0; i < 64; i++) {
      const S1 = this.#rotr(e!, 6) ^ this.#rotr(e!, 11) ^ this.#rotr(e!, 25);
      const ch = (e! & f!) ^ (~e! & g!);
      const t1 = (h! + S1 + ch + Sha256Stream.K[i]! + w[i]!) >>> 0;
      const S0 = this.#rotr(a!, 2) ^ this.#rotr(a!, 13) ^ this.#rotr(a!, 22);
      const maj = (a! & b0!) ^ (a! & c!) ^ (b0! & c!);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d! + t1) >>> 0; d = c; c = b0; b0 = a; a = (t1 + t2) >>> 0;
    }
    this.#h[0] = (this.#h[0]! + a!) >>> 0;
    this.#h[1] = (this.#h[1]! + b0!) >>> 0;
    this.#h[2] = (this.#h[2]! + c!) >>> 0;
    this.#h[3] = (this.#h[3]! + d!) >>> 0;
    this.#h[4] = (this.#h[4]! + e!) >>> 0;
    this.#h[5] = (this.#h[5]! + f!) >>> 0;
    this.#h[6] = (this.#h[6]! + g!) >>> 0;
    this.#h[7] = (this.#h[7]! + h!) >>> 0;
  }
  update(bytes: Uint8Array): void {
    this.#total += bytes.length;
    let off = 0;
    if (this.#bufLen) {
      const need = Math.min(64 - this.#bufLen, bytes.length);
      this.#buf.set(bytes.subarray(0, need), this.#bufLen);
      this.#bufLen += need;
      off += need;
      if (this.#bufLen === 64) {
        this.#block(this.#buf, 0);
        this.#bufLen = 0;
      }
    }
    while (off + 64 <= bytes.length) {
      this.#block(bytes, off);
      off += 64;
    }
    if (off < bytes.length) {
      this.#buf.set(bytes.subarray(off), 0);
      this.#bufLen = bytes.length - off;
    }
  }
  hex(): string {
    const bitLen = this.#total * 8;
    this.#buf[this.#bufLen++] = 0x80;
    if (this.#bufLen > 56) {
      while (this.#bufLen < 64) this.#buf[this.#bufLen++] = 0;
      this.#block(this.#buf, 0);
      this.#bufLen = 0;
    }
    while (this.#bufLen < 56) this.#buf[this.#bufLen++] = 0;
    const hi = Math.floor(bitLen / 0x100000000);
    const lo = bitLen >>> 0;
    this.#buf[56] = (hi >>> 24) & 255;
    this.#buf[57] = (hi >>> 16) & 255;
    this.#buf[58] = (hi >>> 8) & 255;
    this.#buf[59] = hi & 255;
    this.#buf[60] = (lo >>> 24) & 255;
    this.#buf[61] = (lo >>> 16) & 255;
    this.#buf[62] = (lo >>> 8) & 255;
    this.#buf[63] = lo & 255;
    this.#block(this.#buf, 0);
    return Array.from(this.#h, (x) => x.toString(16).padStart(8, '0')).join('');
  }
}

export async function sha256TextStream(text: string): Promise<string> {
  const h = new Sha256Stream();
  h.update(new TextEncoder().encode(text));
  return h.hex();
}

export type AudioReplacementClassification =
  | 'relink_same_asset'
  | 'relink_user_asserted'
  | 'replace_compatible_asset'
  | 'replace_new_recording'
  | 'replace_incompatible_content'
  | 'delete_source_asset';
export type AudioIdentityEvidence =
  | 'verified_same_content'
  | 'user_asserted_same_content'
  | 'different_content'
  | 'unknown_identity';

export function classifyAudioReplacement(input: Readonly<{
  oldDurationMs: number | null;
  newDurationMs: number | null;
  maxRangeEndMs: number;
  oldContentSha256?: string;
  newContentSha256?: string;
  oldFormat?: AudioFormat;
  newFormat?: AudioFormat;
  oldLanguage?: string;
  newLanguage?: string;
  oldMetadata?: AudioAsset['metadata'];
  newMetadata?: AudioAsset['metadata'];
  userConfirmedSameFile?: boolean;
  oldMediaMissing?: boolean;
}>): Readonly<{ mode: AudioReplacementClassification; requiresConfirm: boolean; reason: string; identityEvidence: AudioIdentityEvidence }> {
  const newHashKnown = Boolean(input.newContentSha256);
  const oldHashKnown = Boolean(input.oldContentSha256);
  let identityEvidence: AudioIdentityEvidence;
  if (newHashKnown && oldHashKnown) {
    identityEvidence = input.oldContentSha256 === input.newContentSha256 ? 'verified_same_content' : 'different_content';
  } else if (input.userConfirmedSameFile === true) {
    identityEvidence = 'user_asserted_same_content';
  } else {
    identityEvidence = 'unknown_identity';
  }
  if (input.newDurationMs === null || !Number.isFinite(input.newDurationMs) || input.newDurationMs <= 0)
    return { mode: 'replace_incompatible_content', requiresConfirm: true, reason: 'INVALID_DURATION', identityEvidence };
  if (identityEvidence === 'verified_same_content')
    return { mode: 'relink_same_asset', requiresConfirm: false, reason: 'FULL_CONTENT_IDENTITY_MATCH', identityEvidence };
  if (identityEvidence === 'different_content') {
    const oldDur = input.oldDurationMs;
    if (oldDur === null || oldDur <= 0)
      return { mode: 'replace_incompatible_content', requiresConfirm: true, reason: 'OLD_DURATION_UNKNOWN', identityEvidence };
    const tol = Math.max(2000, oldDur * 0.02);
    if (input.maxRangeEndMs > input.newDurationMs || Math.abs(input.newDurationMs - oldDur) > tol)
      return { mode: 'replace_incompatible_content', requiresConfirm: true, reason: 'DURATION_OR_RANGE_INCOMPATIBLE', identityEvidence };
    const metadataChanged =
      input.oldMetadata?.artist !== input.newMetadata?.artist ||
      input.oldMetadata?.title !== input.newMetadata?.title ||
      input.oldFormat !== input.newFormat ||
      input.oldLanguage !== input.newLanguage;
    return metadataChanged
      ? { mode: 'replace_new_recording', requiresConfirm: false, reason: 'DIFFERENT_CONTENT_COMPATIBLE_NEW_IDENTITY', identityEvidence }
      : { mode: 'replace_compatible_asset', requiresConfirm: false, reason: 'DIFFERENT_CONTENT_COMPATIBLE', identityEvidence };
  }
  if (identityEvidence === 'user_asserted_same_content' && input.oldMediaMissing === true)
    return { mode: 'relink_user_asserted', requiresConfirm: false, reason: 'USER_ASSERTED_SAME_FILE_OLD_SOURCE_MISSING', identityEvidence };
  const oldDur = input.oldDurationMs;
  if (oldDur === null || oldDur <= 0)
    return { mode: 'replace_incompatible_content', requiresConfirm: true, reason: 'OLD_DURATION_UNKNOWN', identityEvidence };
  const tol = Math.max(2000, oldDur * 0.02);
  if (input.maxRangeEndMs > input.newDurationMs || Math.abs(input.newDurationMs - oldDur) > tol)
    return { mode: 'replace_incompatible_content', requiresConfirm: true, reason: 'DURATION_OR_RANGE_INCOMPATIBLE', identityEvidence };
  return {
    mode: 'replace_new_recording',
    requiresConfirm: false,
    reason: identityEvidence === 'user_asserted_same_content' ? 'USER_ASSERTED_NOT_VERIFIED_KEEP_OLD_NEW_VERSION' : 'UNKNOWN_IDENTITY_KEEP_OLD_NEW_VERSION',
    identityEvidence,
  };
}
