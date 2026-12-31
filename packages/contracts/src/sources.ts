/**
 * Phase II multi-source content contracts.
 * Raw sources and derived representations are versioned independently; original audio never
 * requires a transcript, synthetic parameters or fabricated semantic anchors.
 */
import type { Digest, FullRole, Id, Range } from './model.ts';
import type { Result } from './ports.ts';
import { fail, rec, list, id, int, one, hash, lang, opt, unique, parse, range, schemaOne } from './guards.ts';

export type SourceAssetKind =
  | 'text'
  | 'audio'
  | 'subtitle'
  | 'bilingual_text'
  | 'video_track'
  | 'processed_package';
export type LineageKind =
  | 'import'
  | 'asr'
  | 'human_revision'
  | 'translation'
  | 'auxiliary'
  | 'synthesis'
  | 'alignment'
  | 'vad'
  | 'segmentation';
export type SourceInputRef = Readonly<{ assetId: Id; assetVersion: Id; digest?: Digest }>;
export type SourceLineage = Readonly<{
  kind: LineageKind;
  inputs: readonly SourceInputRef[];
  /** Adapter/model/voice identity only; credentials never live here. */
  processorRef: Id;
  paramsVersion: Id;
  scope?: Range;
  language?: string;
}>;
export type SourceMedia = Readonly<{
  timeBaseId: Id;
  durationMs: number;
  codec: Id;
  origin: 'original' | 'derived';
}>;
export type ContentSourceAsset = Readonly<{
  id: Id;
  version: Id;
  bookId: Id;
  kind: SourceAssetKind;
  language?: string;
  digest: Digest;
  provenanceRef: Id;
  rightsRef: Id;
  media?: SourceMedia;
  lineage: SourceLineage;
}>;

export type AlignmentState =
  | 'trusted'
  | 'approximate'
  | 'audio_only'
  | 'text_only'
  | 'ambiguous'
  | 'unalignable'
  | 'user_confirmed';
export type AlignmentPointState = 'trusted' | 'approximate' | 'user_confirmed';
export type AlignmentPoint = Readonly<{
  ordinal: number;
  mediaMs: number;
  state: AlignmentPointState;
  evidenceRef: Id;
}>;
/** Semantic range ↔ media time mapping. Half-open on both sides. */
export type AlignmentRecord = Readonly<{
  id: Id;
  version: Id;
  semanticVersion?: Id;
  timeBaseId: Id;
  sourceAssetId: Id;
  sourceAssetVersion: Id;
  derivedTimeBaseId?: Id;
  state: AlignmentState;
  points: readonly AlignmentPoint[];
  evidenceRef?: Id;
}>;

export type SourceTrack = Readonly<{
  id: Id;
  version: Id;
  language: string;
  role: FullRole;
  origin: 'original' | 'synthesized';
  representationVersion?: Id;
  contentVersionId?: Id;
  sourceAssetId?: Id;
  sourceAssetVersion?: Id;
  timeBaseId?: Id;
}>;

/** Each segment maps a half-open interval on one time base to another (original ↔ derived). */
export type TimeMapSegment = Readonly<{
  from: Readonly<{ startMs: number; endMs: number }>;
  to: Readonly<{ startMs: number; endMs: number }>;
  kind: 'exact' | 'stretch' | 'inserted' | 'removed';
}>;
export type TimeMapping = Readonly<{
  id: Id;
  version: Id;
  semanticVersion?: Id;
  fromTimeBaseId: Id;
  toTimeBaseId: Id;
  segments: readonly TimeMapSegment[];
}>;

/** Version 1 chapter-scoped reference axis binding; explicit target track and semantic version. */
export type ChapterReferenceTrack = Readonly<{
  chapterId: Id;
  contentVersionId: Id;
  trackId: Id;
  trackVersion: Id;
}>;

export type SourceGraph = Readonly<{
  schemaVersion: 1;
  bookId: Id;
  sources: readonly ContentSourceAsset[];
  tracks: readonly SourceTrack[];
  alignments: readonly AlignmentRecord[];
  timeMappings: readonly TimeMapping[];
}>;

function inputRef(x: unknown, p: string): SourceInputRef {
  const o = rec(x, p, ['assetId', 'assetVersion', 'digest']);
  id(o.assetId, p + '.assetId');
  id(o.assetVersion, p + '.assetVersion');
  opt(o, 'digest', hash, p);
  return o as SourceInputRef;
}

function lineage(x: unknown, p: string): SourceLineage {
  const o = rec(x, p, ['kind', 'inputs', 'processorRef', 'paramsVersion', 'scope', 'language']);
  const kind = one(
    o.kind,
    ['import', 'asr', 'human_revision', 'translation', 'auxiliary', 'synthesis', 'alignment', 'vad', 'segmentation'],
    p + '.kind',
  );
  const inputs = list(o.inputs, p + '.inputs', 64).map((v, i) => inputRef(v, p + '.inputs.' + i));
  if (kind === 'import' && inputs.length) fail('ORIGINAL_HAS_LINEAGE_INPUTS', p + '.inputs');
  if (kind !== 'import' && !inputs.length) fail('DERIVED_WITHOUT_INPUT', p + '.inputs');
  unique(inputs.map((v) => v.assetId + '@' + v.assetVersion), p + '.inputs');
  id(o.processorRef, p + '.processorRef');
  id(o.paramsVersion, p + '.paramsVersion');
  if (Object.hasOwn(o, 'scope')) range(o.scope, p + '.scope');
  opt(o, 'language', lang, p);
  return o as unknown as SourceLineage;
}

export function validateSourceLineage(x: unknown): Result<SourceLineage> {
  return parse(x, (v) => {
    lineage(v, 'lineage');
  });
}

function sourceAsset(x: unknown, p: string): ContentSourceAsset {
  const o = rec(x, p, ['id', 'version', 'bookId', 'kind', 'language', 'digest', 'provenanceRef', 'rightsRef', 'media', 'lineage']);
  id(o.id, p + '.id');
  id(o.version, p + '.version');
  id(o.bookId, p + '.bookId');
  const kind = one(
    o.kind,
    ['text', 'audio', 'subtitle', 'bilingual_text', 'video_track', 'processed_package'],
    p + '.kind',
  );
  opt(o, 'language', lang, p);
  hash(o.digest, p + '.digest');
  id(o.provenanceRef, p + '.provenanceRef');
  id(o.rightsRef, p + '.rightsRef');
  const lin = lineage(o.lineage, p + '.lineage');
  const isMedia = kind === 'audio' || kind === 'video_track';
  if (isMedia !== Object.hasOwn(o, 'media'))
    fail(isMedia ? 'MEDIA_SOURCE_REQUIRES_MEDIA' : 'NON_MEDIA_SOURCE_HAS_MEDIA', p + '.media');
  if (Object.hasOwn(o, 'media')) {
    const m = rec(o.media, p + '.media', ['timeBaseId', 'durationMs', 'codec', 'origin']);
    id(m.timeBaseId, p + '.media.timeBaseId');
    int(m.durationMs, p + '.media.durationMs', 1);
    id(m.codec, p + '.media.codec');
    const origin = one(m.origin, ['original', 'derived'], p + '.media.origin');
    if (lin.kind === 'import' && origin !== 'original') fail('ORIGIN_LINEAGE_MISMATCH', p + '.media.origin');
    if (lin.kind !== 'import' && origin !== 'derived') fail('ORIGIN_LINEAGE_MISMATCH', p + '.media.origin');
  }
  return o as unknown as ContentSourceAsset;
}

function alignmentPoint(x: unknown, p: string, duration?: number): AlignmentPoint {
  const o = rec(x, p, ['ordinal', 'mediaMs', 'state', 'evidenceRef']);
  int(o.ordinal, p + '.ordinal');
  const mediaMs = int(o.mediaMs, p + '.mediaMs');
  if (duration !== undefined && mediaMs > duration) fail('ALIGNMENT_OUT_OF_BOUNDS', p + '.mediaMs');
  one(o.state, ['trusted', 'approximate', 'user_confirmed'], p + '.state');
  id(o.evidenceRef, p + '.evidenceRef');
  return o as unknown as AlignmentPoint;
}

function alignmentRecord(
  x: unknown,
  p: string,
  sourceById: ReadonlyMap<string, ContentSourceAsset>,
  timeBases: ReadonlyMap<string, SourceMedia>,
): AlignmentRecord {
  const o = rec(x, p, [
    'id', 'version', 'semanticVersion', 'timeBaseId', 'sourceAssetId', 'sourceAssetVersion',
    'derivedTimeBaseId', 'state', 'points', 'evidenceRef',
  ]);
  id(o.id, p + '.id');
  id(o.version, p + '.version');
  opt(o, 'semanticVersion', id, p);
  const timeBaseId = id(o.timeBaseId, p + '.timeBaseId');
  const sourceAssetId = id(o.sourceAssetId, p + '.sourceAssetId');
  const sourceAssetVersion = id(o.sourceAssetVersion, p + '.sourceAssetVersion');
  const source = sourceById.get(sourceAssetId + '@' + sourceAssetVersion);
  if (!source) fail('UNKNOWN_ALIGNMENT_SOURCE', p + '.sourceAssetId');
  if (!source.media) fail('ALIGNMENT_SOURCE_NOT_MEDIA', p + '.sourceAssetId');
  if (source.media.timeBaseId !== timeBaseId) fail('TIME_BASE_MISMATCH', p + '.timeBaseId');
  opt(o, 'derivedTimeBaseId', (v, q) => {
    const d = id(v, q);
    if (!timeBases.has(d)) fail('UNKNOWN_TIME_BASE', q);
    return d;
  }, p);
  opt(o, 'evidenceRef', id, p);
  const state = one(
    o.state,
    ['trusted', 'approximate', 'audio_only', 'text_only', 'ambiguous', 'unalignable', 'user_confirmed'],
    p + '.state',
  );
  const points = list(o.points, p + '.points', 100_000).map((v, i) =>
    alignmentPoint(v, p + '.points.' + i, source.media!.durationMs),
  );
  if (state === 'audio_only' && points.length) fail('FABRICATED_SEMANTIC_ANCHOR', p + '.points');
  if (!['trusted', 'approximate', 'user_confirmed'].includes(state) && points.length)
    fail('INVALID_ALIGNMENT_POINTS', p + '.points');
  if (['trusted', 'approximate', 'user_confirmed'].includes(state) && !points.length && state !== 'approximate')
    fail('MISSING_ALIGNMENT_POINTS', p + '.points');
  let lastOrdinal = -1,
    lastMs = -1;
  for (const pt of points) {
    if (pt.ordinal <= lastOrdinal) fail('NONMONOTONIC_ALIGNMENT_ORDINAL', p + '.points');
    if (pt.mediaMs <= lastMs) fail('NONMONOTONIC_ALIGNMENT_MEDIA', p + '.points');
    lastOrdinal = pt.ordinal;
    lastMs = pt.mediaMs;
  }
  return o as unknown as AlignmentRecord;
}

function sourceTrack(
  x: unknown,
  p: string,
  sourceById: ReadonlyMap<string, ContentSourceAsset>,
  timeBases: ReadonlyMap<string, SourceMedia>,
): SourceTrack {
  const o = rec(x, p, [
    'id', 'version', 'language', 'role', 'origin', 'representationVersion', 'contentVersionId',
    'sourceAssetId', 'sourceAssetVersion', 'timeBaseId',
  ]);
  id(o.id, p + '.id');
  id(o.version, p + '.version');
  lang(o.language, p + '.language');
  one(o.role, ['target_full', 'native_full'], p + '.role');
  one(o.origin, ['original', 'synthesized'], p + '.origin');
  opt(o, 'representationVersion', id, p);
  opt(o, 'contentVersionId', id, p);
  const hasId = Object.hasOwn(o, 'sourceAssetId'),
    hasVersion = Object.hasOwn(o, 'sourceAssetVersion');
  if (hasId !== hasVersion) fail('INCOMPLETE_SOURCE_REF', p);
  if (hasId) {
    const assetId = id(o.sourceAssetId, p + '.sourceAssetId'),
      assetVersion = id(o.sourceAssetVersion, p + '.sourceAssetVersion');
    const source = sourceById.get(assetId + '@' + assetVersion);
    if (!source) fail('UNKNOWN_TRACK_SOURCE', p + '.sourceAssetId');
    if (!source.media) fail('TRACK_SOURCE_NOT_MEDIA', p + '.sourceAssetId');
  }
  if (Object.hasOwn(o, 'timeBaseId')) {
    const tb = id(o.timeBaseId, p + '.timeBaseId');
    if (!timeBases.has(tb)) fail('UNKNOWN_TIME_BASE', p + '.timeBaseId');
  }
  return o as unknown as SourceTrack;
}

function tsInterval(x: unknown, p: string, duration?: number): { startMs: number; endMs: number } {
  const o = rec(x, p, ['startMs', 'endMs']);
  const startMs = int(o.startMs, p + '.startMs'),
    endMs = int(o.endMs, p + '.endMs');
  if (startMs > endMs) fail('REVERSED_MEDIA_INTERVAL', p);
  if (duration !== undefined && endMs > duration) fail('MEDIA_INTERVAL_OUT_OF_BOUNDS', p + '.endMs');
  return { startMs, endMs };
}

function timeMapping(
  x: unknown,
  p: string,
  timeBases: ReadonlyMap<string, SourceMedia>,
): TimeMapping {
  const o = rec(x, p, ['id', 'version', 'semanticVersion', 'fromTimeBaseId', 'toTimeBaseId', 'segments']);
  id(o.id, p + '.id');
  id(o.version, p + '.version');
  opt(o, 'semanticVersion', id, p);
  const from = id(o.fromTimeBaseId, p + '.fromTimeBaseId'),
    to = id(o.toTimeBaseId, p + '.toTimeBaseId');
  const fd = timeBases.get(from)?.durationMs,
    td = timeBases.get(to)?.durationMs;
  if (!timeBases.has(from)) fail('UNKNOWN_TIME_BASE', p + '.fromTimeBaseId');
  if (!timeBases.has(to)) fail('UNKNOWN_TIME_BASE', p + '.toTimeBaseId');
  if (from === to) fail('SAME_TIME_BASE', p);
  let lastFrom = -1,
    lastTo = -1;
  const segments = list(o.segments, p + '.segments', 100_000).map((v, i) => {
    const q = p + '.segments.' + i;
    const s = rec(v, q, ['from', 'to', 'kind']);
    const kind = one(s.kind, ['exact', 'stretch', 'inserted', 'removed'], q + '.kind');
    const f = tsInterval(s.from, q + '.from', fd),
      t = tsInterval(s.to, q + '.to', td);
    if (kind === 'exact' && f.endMs - f.startMs !== t.endMs - t.startMs)
      fail('EXACT_MAPPING_DURATION_MISMATCH', q);
    if (kind === 'stretch' && (f.endMs === f.startMs || t.endMs === t.startMs))
      fail('EMPTY_STRETCH_MAPPING', q);
    if (kind === 'inserted' && t.endMs === t.startMs) fail('EMPTY_INSERTED_MAPPING', q);
    if (kind === 'removed' && f.endMs === f.startMs) fail('EMPTY_REMOVED_MAPPING', q);
    if (f.startMs < lastFrom) fail('OVERLAPPING_TIME_MAP', q + '.from');
    if (t.startMs < lastTo) fail('OVERLAPPING_TIME_MAP', q + '.to');
    lastFrom = f.endMs;
    lastTo = t.endMs;
    return { from: f, to: t, kind } as unknown as TimeMapSegment;
  });
  return { ...(o as unknown as TimeMapping), segments };
}

export function validateSourceGraph(x: unknown): Result<SourceGraph> {
  return parse(x, (v) => {
    const p = 'sourceGraph',
      o = rec(v, p, ['schemaVersion', 'bookId', 'sources', 'tracks', 'alignments', 'timeMappings']);
    schemaOne(o.schemaVersion, p + '.schemaVersion');
    id(o.bookId, p + '.bookId');
    const sources = list(o.sources, p + '.sources', 100_000).map((s, i) => sourceAsset(s, p + '.sources.' + i));
    if (!sources.length) fail('EMPTY_SOURCE_GRAPH', p + '.sources');
    unique(sources.map((s) => s.id + '@' + s.version), p + '.sources');
    const sourceById = new Map(sources.map((s) => [s.id + '@' + s.version, s]));
    const timeBases = new Map<string, SourceMedia>();
    for (const s of sources) {
      if (!s.media) continue;
      if (timeBases.has(s.media.timeBaseId)) fail('DUPLICATE_TIME_BASE', p + '.sources');
      timeBases.set(s.media.timeBaseId, s.media);
    }
    for (const s of sources) {
      if (s.lineage.kind === 'import') continue;
      for (const input of s.lineage.inputs) {
        const ref = sourceById.get(input.assetId + '@' + input.assetVersion);
        if (!ref) fail('UNKNOWN_LINEAGE_INPUT', p + '.sources.' + s.id);
        if (input.digest !== undefined && input.digest !== ref.digest)
          fail('LINEAGE_DIGEST_MISMATCH', p + '.sources.' + s.id);
        if (ref.id === s.id && ref.version === s.version) fail('LINEAGE_SELF_REFERENCE', p + '.sources.' + s.id);
      }
    }
    const visiting = new Set<string>(),
      visited = new Set<string>();
    const byId = new Map(sources.map((s) => [s.id + '@' + s.version, s]));
    const visit = (key: string) => {
      if (visited.has(key)) return;
      if (visiting.has(key)) fail('LINEAGE_CYCLE', p + '.sources');
      visiting.add(key);
      const s = byId.get(key)!;
      for (const i of s.lineage.inputs) visit(i.assetId + '@' + i.assetVersion);
      visiting.delete(key);
      visited.add(key);
    };
    for (const k of byId.keys()) visit(k);
    const tracks = list(o.tracks, p + '.tracks', 10_000).map((t, i) =>
      sourceTrack(t, p + '.tracks.' + i, sourceById, timeBases),
    );
    unique(tracks.map((t) => t.id + '@' + t.version), p + '.tracks');
    const alignments = list(o.alignments, p + '.alignments', 100_000).map((a, i) =>
      alignmentRecord(a, p + '.alignments.' + i, sourceById, timeBases),
    );
    unique(alignments.map((a) => a.id + '@' + a.version), p + '.alignments');
    const timeMappings = list(o.timeMappings, p + '.timeMappings', 100_000).map((m, i) =>
      timeMapping(m, p + '.timeMappings.' + i, timeBases),
    );
    unique(timeMappings.map((m) => m.id + '@' + m.version), p + '.timeMappings');
  });
}
