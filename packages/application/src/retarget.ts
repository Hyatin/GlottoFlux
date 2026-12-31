/**
 * Track/voice changes keep the compatible semantic book position and clear offsets that
 * cannot be proven valid in the new media. Never copies a media offset across voice changes.
 */
export type MediaPosition = Readonly<{
  contentVersionId: string;
  range: Readonly<{ start: number; end: number }>;
  mediaIdentity: string;
  assetId: string;
  assetVersion: string;
  digest: string;
  sliceStartMs: number;
  sliceEndMs: number;
  confirmedMediaMs: number;
}>;

export type RetargetResult = Readonly<{
  contentVersionId: string;
  range: Readonly<{ start: number; end: number }>;
  confirmedMediaMs: number;
  offsetPreserved: boolean;
  offsetCleared: boolean;
  reason: 'IDENTICAL_MEDIA' | 'MEDIA_CHANGED' | 'SEMANTIC_CHANGED';
}>;

export function retargetAfterTrackChange(
  previous: MediaPosition,
  next: Omit<MediaPosition, 'confirmedMediaMs'>,
): RetargetResult {
  const sameSemantic =
    previous.contentVersionId === next.contentVersionId &&
    previous.range.start === next.range.start &&
    previous.range.end === next.range.end;
  if (!sameSemantic) {
    return {
      contentVersionId: previous.contentVersionId,
      range: { ...previous.range },
      confirmedMediaMs: previous.confirmedMediaMs,
      offsetPreserved: false,
      offsetCleared: false,
      reason: 'SEMANTIC_CHANGED',
    };
  }
  const sameMediaTiming =
    previous.mediaIdentity === next.mediaIdentity &&
    previous.assetId === next.assetId &&
    previous.assetVersion === next.assetVersion &&
    previous.digest === next.digest &&
    previous.sliceStartMs === next.sliceStartMs &&
    previous.sliceEndMs === next.sliceEndMs;
  if (!sameMediaTiming) {
    return {
      contentVersionId: next.contentVersionId,
      range: { ...next.range },
      confirmedMediaMs: next.sliceStartMs,
      offsetPreserved: false,
      offsetCleared: true,
      reason: 'MEDIA_CHANGED',
    };
  }
  const offset = Math.max(
    next.sliceStartMs,
    Math.min(next.sliceEndMs, previous.confirmedMediaMs),
  );
  return {
    contentVersionId: next.contentVersionId,
    range: { ...next.range },
    confirmedMediaMs: offset,
    offsetPreserved: true,
    offsetCleared: false,
    reason: 'IDENTICAL_MEDIA',
  };
}
