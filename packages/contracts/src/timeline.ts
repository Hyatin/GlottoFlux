/**
 * Shared pure track selection helpers used by both the scheduler and the UI reference axis,
 * so playback slice choice and the displayed chapter reference clock cannot diverge.
 */
import type {
  ContentManifest,
  Id,
  MediaAsset,
  Range,
  Representation,
  Selector,
  Structure,
} from './model.ts';
import type { ChapterReferenceTrack } from './sources.ts';
import type { Result } from './ports.ts';

export type TrackBook = Pick<
  ContentManifest,
  'context' | 'content' | 'tracks' | 'referenceTracks' | 'structures' | 'representations' | 'assets'
>;

export type TrackResolution = Readonly<{
  trackVersion: Id;
  source: 'selector' | 'explicit' | 'chapter' | 'context';
  binding?: ChapterReferenceTrack;
}>;

export function chapterAt(structures: readonly Structure[], ordinal: number): Structure | undefined {
  return structures.find(
    (s) => s.kind === 'chapter' && s.range.start <= ordinal && ordinal < s.range.end,
  );
}

export function chapterBindingFor(
  book: Pick<ContentManifest, 'referenceTracks' | 'structures'>,
  range: Range,
  explicit?: ChapterReferenceTrack,
): Result<{ binding?: ChapterReferenceTrack; chapter?: Structure }> {
  if (explicit) {
    if (explicit.contentVersionId !== range.contentVersionId)
      return { ok: false, error: { code: 'REFERENCE_TRACK_VERSION_MISMATCH' } };
    const chapter = chapterAt(book.structures, range.start);
    if (!chapter || chapter.id !== explicit.chapterId)
      return { ok: false, error: { code: 'REFERENCE_TRACK_CHAPTER_MISMATCH' } };
    return { ok: true, value: { binding: explicit, chapter } };
  }
  const chapter = chapterAt(book.structures, range.start);
  const binding = chapter
    ? book.referenceTracks?.find((b) => b.chapterId === chapter.id)
    : undefined;
  if (binding && binding.contentVersionId !== range.contentVersionId)
    return { ok: false, error: { code: 'REFERENCE_TRACK_VERSION_MISMATCH' } };
  return { ok: true, value: { ...(binding ? { binding } : {}), ...(chapter ? { chapter } : {}) } };
}

function trackExists(
  book: Pick<ContentManifest, 'tracks'>,
  trackVersion: Id,
  role: 'target_full' | 'native_full',
): boolean {
  return book.tracks.some((t) => t.version === trackVersion && t.role === role);
}

/**
 * Resolve the track version for a selector without ever choosing by array order.
 * Multiple tracks of the same role require an explicit selector or chapter binding.
 */
export function resolveSelectorTrack(
  book: TrackBook,
  selector: Selector,
  range: Range,
): Result<TrackResolution> {
  if (selector.role === 'native_support') {
    return { ok: false, error: { code: 'TRACK_NOT_REQUIRED' } };
  }
  const role = selector.role;
  if (selector.trackVersion !== undefined) {
    if (!trackExists(book, selector.trackVersion, role))
      return { ok: false, error: { code: 'UNKNOWN_TRACK', path: 'selector.trackVersion' } };
    return { ok: true, value: { trackVersion: selector.trackVersion, source: 'selector' } };
  }
  const candidates = book.tracks.filter((t) => t.role === role);
  if (role === 'target_full') {
    const chapter = chapterBindingFor(book, range);
    if (!chapter.ok) return chapter;
    if (chapter.value.binding) {
      const b = chapter.value.binding;
      if (!book.tracks.some((t) => t.id === b.trackId && t.version === b.trackVersion && t.role === 'target_full'))
        return { ok: false, error: { code: 'REFERENCE_TRACK_NOT_TARGET' } };
      return { ok: true, value: { trackVersion: b.trackVersion, source: 'chapter', binding: b } };
    }
    if (candidates.length > 1)
      return { ok: false, error: { code: 'AMBIGUOUS_REFERENCE_TRACK', path: 'referenceTracks' } };
  } else if (candidates.length > 1) {
    return { ok: false, error: { code: 'AMBIGUOUS_TRACK', path: 'selector.trackVersion' } };
  }
  const fallback = role === 'target_full' ? book.context.targetTrackVersion : book.context.nativeTrackVersion;
  if (!trackExists(book, fallback, role))
    return { ok: false, error: { code: 'MISSING_TRACK' } };
  return { ok: true, value: { trackVersion: fallback, source: 'context' } };
}

/**
 * Resolve the chapter reference axis track; when the manifest has multiple target tracks a
 * chapter binding is mandatory (never array order).
 */
export function resolveReferenceTrack(
  book: TrackBook,
  range: Range,
  explicit?: ChapterReferenceTrack,
): Result<TrackResolution> {
  const chapter = chapterBindingFor(book, range, explicit);
  if (!chapter.ok) return chapter;
  if (chapter.value.binding) {
    const b = chapter.value.binding;
    if (!book.tracks.some((t) => t.id === b.trackId && t.version === b.trackVersion && t.role === 'target_full'))
      return { ok: false, error: { code: 'REFERENCE_TRACK_NOT_TARGET' } };
    return {
      ok: true,
      value: {
        trackVersion: b.trackVersion,
        source: explicit ? 'explicit' : 'chapter',
        binding: b,
      },
    };
  }
  const targetTracks = book.tracks.filter((t) => t.role === 'target_full');
  if (targetTracks.length > 1)
    return { ok: false, error: { code: 'AMBIGUOUS_REFERENCE_TRACK', path: 'referenceTracks' } };
  if (!trackExists(book, book.context.targetTrackVersion, 'target_full'))
    return { ok: false, error: { code: 'MISSING_TRACK' } };
  return { ok: true, value: { trackVersion: book.context.targetTrackVersion, source: 'context' } };
}

export function matchingRepresentations(
  book: Pick<ContentManifest, 'representations' | 'content'>,
  selector: Selector,
  range: Range,
  trackVersion?: Id,
): Representation[] {
  return book.representations.filter((r) => {
    if (r.role !== selector.role) return false;
    const kind = selector.role === 'native_support' ? selector.supportKind : 'full';
    if (r.kind !== kind) return false;
    if (r.range.contentVersionId !== range.contentVersionId) return false;
    if (selector.representationVersion && selector.representationVersion !== r.version) return false;
    if (r.role !== 'native_support' && trackVersion !== undefined && r.trackVersion !== trackVersion)
      return false;
    return true;
  });
}

/**
 * Select at most one media asset for a representation. Multiple compatible assets are only
 * accepted with an explicit media selection; otherwise the result is ambiguous rather than
 * relying on array order.
 */
export function selectAssetForRepresentation(
  book: Pick<ContentManifest, 'assets'>,
  rep: Representation,
  media?: Readonly<{ assetId: Id; assetVersion: Id }>,
): Result<MediaAsset | null> {
  const compatible = book.assets.filter(
    (a) =>
      a.representationId === rep.id &&
      a.representationVersion === rep.version &&
      a.contentVersionId === rep.range.contentVersionId &&
      a.textDigest === rep.textDigest &&
      Number.isSafeInteger(a.durationMs) &&
      a.durationMs > 0,
  );
  const candidates = media
    ? compatible.filter((a) => a.id === media.assetId && a.version === media.assetVersion)
    : compatible;
  if (media && candidates.length !== 1)
    return { ok: false, error: { code: 'SELECTED_MEDIA_MISSING' } };
  if (candidates.length > 1)
    return { ok: false, error: { code: 'AMBIGUOUS_MEDIA', path: rep.id } };
  return { ok: true, value: candidates[0] ?? null };
}
