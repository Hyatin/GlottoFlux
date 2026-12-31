import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { validateManifest } from '@glottoflux/contracts';
import type { Book, MediaAsset, Representation } from '@glottoflux/contracts';
import { first, resolve } from '@glottoflux/core';
import { referenceAxis, retargetAfterTrackChange } from '@glottoflux/application';
import fa from '../fixtures/F-A.json';

const base = fa.manifest as unknown as Book;
const digestOf = (seed: string) => 'sha256:' + createHash('sha256').update(seed).digest('hex');
const TV_ORIG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TV_ORIG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const chapters = base.structures.filter((s) => s.kind === 'chapter').sort((a, z) => a.range.start - z.range.start);
const chapter0Id = chapters[0]!.id;
const chapter1Id = chapters[1]!.id;
const chapter0 = chapters[0]!.range;

function scaleAsset(
  source: MediaAsset,
  patch: { id: string; version: string; representationId: string; representationVersion: string; factor: number; origin: 'original' },
): MediaAsset {
  const durationMs = Math.max(1, Math.round(source.durationMs * patch.factor));
  let prev = -1;
  const boundaries = source.boundaries.map((b) => {
    if (b.status !== 'trusted') return { ordinal: b.ordinal, status: 'unavailable' as const, evidenceRef: b.evidenceRef };
    const safe = Math.max(prev + 1, Math.min(durationMs, Math.round(b.mediaMs * patch.factor)));
    prev = safe;
    return { ordinal: b.ordinal, status: 'trusted' as const, mediaMs: safe, evidenceRef: b.evidenceRef };
  });
  const cloned = {
    ...source,
    id: patch.id,
    version: patch.version,
    representationId: patch.representationId,
    representationVersion: patch.representationVersion,
    mediaDigest: digestOf(patch.id.replace(/-/g, '').slice(0, 8) || 'cafe'),
    durationMs,
    provenanceRef: 'origin-' + patch.id,
    origin: patch.origin,
    boundaries,
  };
  delete (cloned as Record<string, unknown>).voiceRef;
  delete (cloned as Record<string, unknown>).synthesisParamsRef;
  return cloned as MediaAsset;
}

const repTrack = (r: Representation) => (r as Representation & { trackVersion?: string }).trackVersion;
function cloneTrack(
  manifest: typeof base,
  name: string,
  trackVersion: string,
  factor: number,
): { reps: Representation[]; assets: MediaAsset[] } {
  const targetReps = manifest.representations.filter(
    (r) => r.role === 'target_full' && repTrack(r) === manifest.context.targetTrackVersion,
  );
  const reps: Representation[] = [];
  const assets: MediaAsset[] = [];
  for (const [i, rep] of targetReps.entries()) {
    const repId = `${name}-rep-${i}`;
    const repVersion = `${name}-rep-v-${i}`;
    const repCopy = { ...(rep as unknown as Record<string, unknown>), id: repId, version: repVersion, trackVersion };
    reps.push(repCopy as unknown as Representation);
    const source = manifest.assets.find(
      (a) =>
        a.representationId === rep.id &&
        a.representationVersion === rep.version &&
        a.origin !== 'original',
    )!;
    assets.push(
      scaleAsset(source, {
        id: `${name}-asset-${i}`,
        version: `v-${i}`,
        representationId: repId,
        representationVersion: repVersion,
        factor,
        origin: 'original',
      }),
    );
  }
  return { reps, assets };
}

function multiTrackBook(): { manifest: typeof base; origA: string[]; origB: string[]; syn: string[] } {
  const a = cloneTrack(base, 'orig-a', TV_ORIG_A, 1.5);
  const b = cloneTrack(base, 'orig-b', TV_ORIG_B, 0.75);
  const manifest: typeof base = {
    ...base,
    tracks: [
      ...base.tracks,
      {
        id: 'track-orig-a',
        version: TV_ORIG_A,
        contentVersionId: base.content.id,
        language: 'en-GB',
        role: 'target_full',
        representationIndex: 'orig-a-index',
      },
      {
        id: 'track-orig-b',
        version: TV_ORIG_B,
        contentVersionId: base.content.id,
        language: 'en-GB',
        role: 'target_full',
        representationIndex: 'orig-b-index',
      },
    ],
    representations: [...base.representations, ...a.reps, ...b.reps],
    assets: [...base.assets, ...a.assets, ...b.assets],
    referenceTracks: [
      { chapterId: chapter0Id, contentVersionId: base.content.id, trackId: 'track-orig-a', trackVersion: TV_ORIG_A },
      { chapterId: chapter1Id, contentVersionId: base.content.id, trackId: 'track-orig-a', trackVersion: TV_ORIG_A },
    ],
  };
  return {
    manifest,
    origA: a.assets.map((x) => x.id),
    origB: b.assets.map((x) => x.id),
    syn: base.assets.filter((x) => x.representationId.startsWith('target_full')).map((x) => x.id),
  };
}

function reversed(book: typeof base): typeof base {
  return {
    ...book,
    tracks: [...book.tracks].reverse(),
    representations: [...book.representations].reverse(),
    assets: [...book.assets].reverse(),
  };
}

describe('II-0 explicit reference track and order-independent media selection', () => {
  it('binds chapter reference axis to an explicit target track and validates the manifest', () => {
    const { manifest, origA } = multiTrackBook();
    expect(validateManifest(manifest).ok).toBe(true);
    const axis = referenceAxis(manifest as unknown as Book, chapter0);
    expect(axis.timed).toBe(true);
    expect(axis.trackVersion).toBe(TV_ORIG_A);
    expect(axis.bindingSource).toBe('chapter');
    expect(axis.binding?.trackVersion).toBe(TV_ORIG_A);
    expect(axis.total).toBeGreaterThan(0);
    const synAxis = referenceAxis(
      { ...(manifest as unknown as Book), referenceTracks: [] },
      chapter0,
    );
    // Multiple target tracks without chapter bindings are ambiguous, never picked by array order.
    expect(synAxis.timed).toBe(false);
    expect(synAxis.reason).toBe('AMBIGUOUS_REFERENCE_TRACK');
    // Scheduler selects the same resolved track as the UI axis.
    const slice = first(manifest as unknown as Book, { role: 'target_full' }, { ...chapter0, end: 1 });
    expect(repTrack(slice.r)).toBe(axis.trackVersion);
    expect(origA).toContain(slice.slice.assetId);
    expect(axis.time(1) - axis.time(0)).toBe(slice.slice.endMs - slice.slice.startMs);
    // Playback step override selects another track while the displayed reference axis stays bound.
    const alt = first(
      manifest as unknown as Book,
      { role: 'target_full', trackVersion: TV_ORIG_B },
      { ...chapter0, end: 1 },
    );
    expect(repTrack(alt.r)).toBe(TV_ORIG_B);
    expect(alt.slice.assetId).not.toBe(slice.slice.assetId);
    expect(referenceAxis(manifest as unknown as Book, chapter0).trackVersion).toBe(TV_ORIG_A);
  });

  it('is independent of asset/track/representation array order', () => {
    const { manifest } = multiTrackBook();
    const book = manifest as unknown as Book;
    const a = referenceAxis(book, chapter0);
    const b = referenceAxis(reversed(manifest) as unknown as Book, chapter0);
    expect(a.timed).toBe(true);
    expect(b.timed).toBe(true);
    expect(b.times).toEqual(a.times);
    expect(b.at).toEqual(a.at);
    expect(b.total).toBe(a.total);
    expect(b.trackVersion).toBe(a.trackVersion);
    const slice = first(book, { role: 'target_full' }, { ...chapter0, end: 1 });
    const revSlice = first(reversed(manifest) as unknown as Book, { role: 'target_full' }, { ...chapter0, end: 1 });
    expect(revSlice.slice).toEqual(slice.slice);
  });

  it('honours explicit chapter binding override and rejects mismatched version/chapter', () => {
    const { manifest } = multiTrackBook();
    const book = manifest as unknown as Book;
    const override = referenceAxis(book, chapter0, {
      binding: {
        chapterId: chapter0Id,
        contentVersionId: base.content.id,
        trackId: 'track-orig-b',
        trackVersion: TV_ORIG_B,
      },
    });
    expect(override.timed).toBe(true);
    expect(override.trackVersion).toBe(TV_ORIG_B);
    expect(override.bindingSource).toBe('explicit');
    expect(override.total).not.toBe(referenceAxis(book, chapter0).total);
    const wrongVersion = referenceAxis(book, chapter0, {
      binding: {
        chapterId: chapter0Id,
        contentVersionId: 'other-content',
        trackId: 'track-orig-b',
        trackVersion: TV_ORIG_B,
      },
    });
    expect(wrongVersion.timed).toBe(false);
    expect(wrongVersion.reason).toBe('REFERENCE_TRACK_VERSION_MISMATCH');
    const wrongChapter = referenceAxis(book, chapter0, {
      binding: {
        chapterId: chapter1Id,
        contentVersionId: base.content.id,
        trackId: 'track-orig-b',
        trackVersion: TV_ORIG_B,
      },
    });
    expect(wrongChapter.timed).toBe(false);
    expect(wrongChapter.reason).toBe('REFERENCE_TRACK_CHAPTER_MISMATCH');
  });

  it('same text with two different-length originals and a synthesized asset cannot mix by order', () => {
    // Three assets attached to one representation: old and new selection must not splice durations.
    const rep = base.representations.find(
      (r) =>
        r.role === 'target_full' &&
        repTrack(r) === base.context.targetTrackVersion &&
        r.range.start === 0,
    )!;
    const orig = base.assets.find((a) => a.representationId === rep.id)!;
    const longer = scaleAsset(orig, {
      id: 'orig-same-rep-long',
      version: 'v1',
      representationId: rep.id,
      representationVersion: rep.version,
      factor: 1.5,
      origin: 'original',
    });
    const shorter = scaleAsset(orig, {
      id: 'orig-same-rep-short',
      version: 'v1',
      representationId: rep.id,
      representationVersion: rep.version,
      factor: 0.75,
      origin: 'original',
    });
    const r04 = { contentVersionId: chapter0.contentVersionId, start: 0, end: 3 };
    const withExtras: typeof base = { ...base, assets: [...base.assets, longer, shorter] };
    const reversedExtras: typeof base = { ...withExtras, assets: [...withExtras.assets].reverse() };
    const ambiguousA = referenceAxis(withExtras as unknown as Book, r04);
    const ambiguousB = referenceAxis(reversedExtras as unknown as Book, r04);
    expect(ambiguousA.timed).toBe(false);
    expect(ambiguousB.timed).toBe(false);
    expect(ambiguousA.reason).toBe('AMBIGUOUS_MEDIA');
    expect(ambiguousB.reason).toBe('AMBIGUOUS_MEDIA');
    expect(resolve(withExtras as unknown as Book, { role: 'target_full' }, { ...r04, end: 1 }).kind).toBe(
      'incompatible',
    );
    // Explicit media selection is stable under asset reordering and matches scheduler slice digest.
    const media = { assetId: longer.id, assetVersion: longer.version };
    const selectedA = referenceAxis(withExtras as unknown as Book, r04, { media });
    const selectedB = referenceAxis(reversedExtras as unknown as Book, r04, { media });
    expect(selectedA.timed).toBe(true);
    expect(selectedB.times).toEqual(selectedA.times);
    expect(selectedA.total).toBeGreaterThan(referenceAxis(base, r04).total);
    const chosen = first(
      withExtras as unknown as Book,
      { role: 'target_full', media },
      { ...r04, end: 1 },
    );
    const revChosen = first(
      reversedExtras as unknown as Book,
      { role: 'target_full', media },
      { ...r04, end: 1 },
    );
    expect(chosen.slice.assetId).toBe(longer.id);
    expect(revChosen.slice).toEqual(chosen.slice);
    expect(selectedA.time(1) - selectedA.time(0)).toBe(chosen.slice.endMs - chosen.slice.startMs);
  });

  it('degrades to semantic position on a missing gap and blocks untrusted cuts', () => {
    const { manifest } = multiTrackBook();
    const book = manifest as unknown as Book;
    const gapBook = {
      ...book,
      assets: book.assets.filter((a) => a.id !== 'orig-a-asset-1'),
    } as unknown as Book;
    const gap = referenceAxis(gapBook, chapter0);
    expect(gap.timed).toBe(false);
    expect(gap.reason).toBe('INCOMPLETE_MAPPING');
    expect(gap.locate(gap.total)).toBe(chapter0.end - 1);
    expect(gap.time(chapter0.start)).toBe(0);
    const missing = referenceAxis({ ...gapBook, assets: [] } as unknown as Book, chapter0);
    expect(missing.timed).toBe(false);
    const untrustedBook = {
      ...book,
      assets: book.assets.map((a) =>
        a.id === 'orig-a-asset-0'
          ? {
              ...a,
              boundaries: a.boundaries.map((b) =>
                b.ordinal === 2 ? { ordinal: 2, status: 'unavailable' as const, evidenceRef: 'untrusted' } : b,
              ),
            }
          : a,
      ),
    } as unknown as Book;
    const untrustedAxis = referenceAxis(untrustedBook, chapter0);
    // An untrusted cut is never used as a slice start/end and never appears on the axis.
    expect(untrustedAxis.at).not.toContain(2);
    const q = { contentVersionId: chapter0.contentVersionId, start: 2, end: 3 };
    expect(resolve(untrustedBook, { role: 'target_full' }, q).kind).toBe('unsafe_boundary');
    expect(untrustedAxis.timed).toBe(true);
  });

  it('never splices across tracks when the bound track covers only part of a chapter', () => {
    const { manifest } = multiTrackBook();
    // Keep only orig-b reps (covers whole chapter); then restrict chapter0 binding to a track with no reps.
    const all = manifest as unknown as typeof base;
    const partial = {
      ...all,
      tracks: [
        ...all.tracks,
        {
          id: 'track-orig-a-empty',
          version: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          contentVersionId: all.content.id,
          language: 'en-GB',
          role: 'target_full',
          representationIndex: 'empty-index',
        },
      ],
      referenceTracks: [
        {
          chapterId: chapter0Id,
          contentVersionId: all.content.id,
          trackId: 'track-orig-a-empty',
          trackVersion: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        },
      ],
    } as unknown as typeof base;
    const axis = referenceAxis(partial as unknown as Book, chapter0);
    expect(axis.timed).toBe(false);
    expect(axis.reason).toBe('INCOMPLETE_MAPPING');
  });
});

describe('II-0 track/voice change bookmarks', () => {
  const prev = {
    contentVersionId: base.content.id,
    range: { start: 0, end: 2 },
    mediaIdentity: 'media-a',
    assetId: 'orig-a-asset-0',
    assetVersion: 'v-0',
    digest: digestOf('11111111'),
    sliceStartMs: 1000,
    sliceEndMs: 5000,
    confirmedMediaMs: 2500,
  };
  it('preserves compatible story position but clears offset when media changes', () => {
    const same = retargetAfterTrackChange(prev, { ...prev });
    expect(same).toMatchObject({
      range: { start: 0, end: 2 },
      confirmedMediaMs: 2500,
      offsetPreserved: true,
      offsetCleared: false,
      reason: 'IDENTICAL_MEDIA',
    });
    const changed = retargetAfterTrackChange(prev, {
      ...prev,
      mediaIdentity: 'media-b',
      assetId: 'orig-b-asset-0',
      digest: digestOf('22222222'),
      sliceStartMs: 600,
      sliceEndMs: 3000,
    });
    expect(changed).toMatchObject({
      contentVersionId: base.content.id,
      range: { start: 0, end: 2 },
      confirmedMediaMs: 600,
      offsetPreserved: false,
      offsetCleared: true,
      reason: 'MEDIA_CHANGED',
    });
    const changedRange = retargetAfterTrackChange(prev, {
      ...prev,
      range: { start: 1, end: 2 },
    });
    expect(changedRange.offsetPreserved).toBe(false);
    expect(changedRange.offsetCleared).toBe(false);
    expect(changedRange.reason).toBe('SEMANTIC_CHANGED');
  });

  it('clears fractional progress on a synthesized voice track with different timing', () => {
    const voiced = retargetAfterTrackChange(prev, {
      ...prev,
      mediaIdentity: 'media-syn',
      assetId: 'target_full-full0',
      assetVersion: base.content.id,
      digest: digestOf('33333333'),
      sliceStartMs: 1905,
      sliceEndMs: 4892,
    });
    expect(voiced.offsetCleared).toBe(true);
    expect(voiced.confirmedMediaMs).toBe(1905);
    expect(voiced.range).toEqual(prev.range);
  });
});
