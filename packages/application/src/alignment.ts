import type { AlignmentRecord, AlignmentPoint, Id, Range, Result } from '@glottoflux/contracts';

export type SemanticMediaResolution =
  | Readonly<{ kind: 'exact'; startMs: number; endMs: number }>
  | Readonly<{ kind: 'hint'; startMs?: number; endMs?: number; reason: string }>
  | Readonly<{ kind: 'unmapped'; reason: string }>;

function pointAt(points: readonly AlignmentPoint[], ordinal: number): AlignmentPoint | undefined {
  return points.find((p) => p.ordinal === ordinal);
}
function exact(p: AlignmentPoint | undefined): p is AlignmentPoint {
  return p !== undefined && (p.state === 'trusted' || p.state === 'user_confirmed');
}

/**
 * Resolve a semantic half-open range to media time without guessing.
 * Only trusted or explicitly user-confirmed boundaries produce an exact result; approximate
 * positions are hints only; audio-only/text-only/ambiguous/unalignable never infer progress.
 */
export function resolveSemanticMedia(alignment: AlignmentRecord, range: Range): SemanticMediaResolution {
  if (alignment.state === 'audio_only') return { kind: 'unmapped', reason: 'AUDIO_ONLY' };
  if (alignment.state === 'text_only') return { kind: 'unmapped', reason: 'TEXT_ONLY' };
  if (alignment.state === 'unalignable') return { kind: 'unmapped', reason: 'UNALIGNABLE' };
  if (alignment.state === 'ambiguous') return { kind: 'unmapped', reason: 'AMBIGUOUS' };
  const start = pointAt(alignment.points, range.start);
  const end = pointAt(alignment.points, range.end);
  if (
    (alignment.state === 'trusted' || alignment.state === 'user_confirmed') &&
    exact(start) &&
    exact(end) &&
    end.mediaMs > start.mediaMs
  )
    return { kind: 'exact', startMs: start.mediaMs, endMs: end.mediaMs };
  const hasHint =
    (start && (start.state === 'trusted' || start.state === 'user_confirmed' || start.state === 'approximate')) ||
    (end && (end.state === 'trusted' || end.state === 'user_confirmed' || end.state === 'approximate'));
  if (alignment.state === 'approximate' || hasHint)
    return {
      kind: 'hint',
      ...(start ? { startMs: start.mediaMs } : {}),
      ...(end ? { endMs: end.mediaMs } : {}),
      reason: 'APPROXIMATE_OR_MISSING_TRUSTED_BOUNDARY',
    };
  return { kind: 'unmapped', reason: 'NO_TRUSTED_BOUNDARIES' };
}

/** Media-only resume bookmark for unaligned audio; deliberately carries no semantic progress. */
export type MediaBookmark = Readonly<{
  bookId: Id;
  trackId?: Id;
  trackVersion?: Id;
  timeBaseId: Id;
  mediaMs: number;
}>;

export function createMediaBookmark(input: Readonly<{
  bookId: Id;
  timeBaseId: Id;
  mediaMs: number;
  durationMs: number;
  trackId?: Id;
  trackVersion?: Id;
}>): Result<MediaBookmark> {
  if (
    typeof input.bookId !== 'string' ||
    !input.bookId ||
    typeof input.timeBaseId !== 'string' ||
    !input.timeBaseId
  )
    return { ok: false, error: { code: 'INVALID_ID' } };
  if (
    !Number.isSafeInteger(input.mediaMs) ||
    !Number.isSafeInteger(input.durationMs) ||
    input.durationMs <= 0 ||
    input.mediaMs < 0 ||
    input.mediaMs > input.durationMs
  )
    return { ok: false, error: { code: 'MEDIA_POSITION_OUT_OF_BOUNDS' } };
  return {
    ok: true,
    value: {
      bookId: input.bookId,
      timeBaseId: input.timeBaseId,
      mediaMs: input.mediaMs,
      ...(input.trackId ? { trackId: input.trackId } : {}),
      ...(input.trackVersion ? { trackVersion: input.trackVersion } : {}),
    },
  };
}
