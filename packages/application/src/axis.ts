import type { ChapterReferenceTrack, MediaSelection, Range } from '@glottoflux/contracts';
import {
  matchingRepresentations,
  resolveReferenceTrack,
  selectAssetForRepresentation,
  type TrackBook,
} from '@glottoflux/contracts';
import { floorIndex } from './floor.ts';

export type ReferenceAxis = Readonly<{
  timed: boolean;
  total: number;
  at: number[];
  times: number[];
  locate: (v: number) => number;
  time: (a: number) => number;
  /** The resolved reference track version and binding source, shared with the scheduler. */
  trackVersion?: string;
  bindingSource?: 'explicit' | 'chapter' | 'context';
  binding?: ChapterReferenceTrack;
  reason?: string;
}>;

function semanticFallback(r: Range, reason?: string): ReferenceAxis {
  const at = [r.start],
    times = [0],
    total = r.end - r.start;
  return {
    timed: false,
    total,
    at,
    times,
    locate: (v: number) => Math.max(r.start, Math.min(r.end - 1, r.start + Math.floor(v))),
    time: (a: number) => Math.max(0, Math.min(total, a - r.start)),
    ...(reason ? { reason } : {}),
  };
}

/**
 * Build the chapter reference clock from one explicit reference track.
 * No cross-track duration concatenation and no array-order asset choice is allowed:
 * gaps, ambiguous assets, version mismatches and untrusted cuts degrade to semantic position.
 */
export function referenceAxis(
  book: TrackBook,
  r: Range,
  options: Readonly<{ binding?: ChapterReferenceTrack; media?: MediaSelection }> = {},
): ReferenceAxis {
  const resolved = resolveReferenceTrack(book, r, options.binding);
  if (!resolved.ok) return semanticFallback(r, resolved.error.code);
  const trackVersion = resolved.value.trackVersion;
  const base = {
    trackVersion,
    bindingSource: resolved.value.source as 'explicit' | 'chapter' | 'context',
    ...(resolved.value.binding ? { binding: resolved.value.binding } : {}),
  };
  if (r.contentVersionId !== book.content.id) return { ...semanticFallback(r, 'RANGE_VERSION_MISMATCH'), ...base };
  const reps = matchingRepresentations(book, { role: 'target_full' }, r, trackVersion)
    .filter(
      (x) =>
        x.kind === 'full' &&
        x.role === 'target_full' &&
        x.range.end > r.start &&
        x.range.start < r.end &&
        x.quality === 'reviewed' &&
        x.trackVersion === trackVersion &&
        x.range.contentVersionId === r.contentVersionId &&
        !x.contextRanges.some((z) => z.end > r.end),
    )
    .sort((a, z) => a.range.start - z.range.start || a.id.localeCompare(z.id));
  type Edge = { end: number; duration: number; assetId: string };
  const edges = new Map<number, Edge>();
  let ambiguous = false;
  for (const rep of reps) {
    const selected = selectAssetForRepresentation(book, rep, options.media);
    if (!selected.ok) {
      ambiguous = true;
      continue;
    }
    const asset = selected.value;
    if (!asset) continue;
    if (asset.contentVersionId !== r.contentVersionId || asset.textDigest !== rep.textDigest) continue;
    let last = -1;
    if (
      rep.spans.some((s) => {
        const prev = last;
        last = s.range.start;
        return s.range.start < prev;
      })
    )
      continue;
    let i = 0,
      spanning = -1;
    const cuts = asset.boundaries.filter((x) => {
      if (x.status !== 'trusted') return false;
      while (rep.spans[i] && rep.spans[i]!.range.start < x.ordinal)
        spanning = Math.max(spanning, rep.spans[i++]!.range.end);
      return spanning <= x.ordinal;
    });
    for (let j = 1; j < cuts.length; j++) {
      const a = cuts[j - 1]!,
        z = cuts[j]!;
      if (a.status !== 'trusted' || z.status !== 'trusted') continue;
      if (
        a.ordinal < r.start ||
        z.ordinal > r.end ||
        a.ordinal < rep.range.start ||
        z.ordinal > rep.range.end ||
        z.ordinal <= a.ordinal ||
        z.mediaMs > asset.durationMs ||
        a.mediaMs < 0 ||
        z.mediaMs <= a.mediaMs
      )
        continue;
      const edge: Edge = { end: z.ordinal, duration: z.mediaMs - a.mediaMs, assetId: asset.id + '@' + asset.version };
      const existing = edges.get(a.ordinal);
      if (existing) {
        if (existing.end !== edge.end || existing.duration !== edge.duration || existing.assetId !== edge.assetId)
          ambiguous = true;
        else continue;
      }
      edges.set(a.ordinal, edge);
    }
  }
  if (ambiguous) return { ...semanticFallback(r, 'AMBIGUOUS_MEDIA'), ...base };
  const times = [0],
    at = [r.start];
  let n = r.start,
    total = 0;
  while (n < r.end) {
    const edge = edges.get(n);
    if (!edge || !Number.isSafeInteger(total + edge.duration)) break;
    n = edge.end;
    total += edge.duration;
    times.push(total);
    at.push(n);
  }
  const timed = n === r.end && total > 0;
  if (!timed) return { ...semanticFallback(r, 'INCOMPLETE_MAPPING'), ...base };
  return {
    timed,
    total,
    at,
    times,
    locate: (v: number) => at[Math.min(at.length - 2, floorIndex(times, v))]!,
    time: (a: number) => times[floorIndex(at, a)]!,
    ...base,
  };
}

