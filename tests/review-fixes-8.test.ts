import { describe, expect, it } from 'vitest';
import * as audio from '@glottoflux/application';

describe('AR-R02 progress identity after chapter merge', () => {
  it('restores progress to the merged chapter containing original asset, not positional C', () => {
    const fn = (audio as unknown as {
      restoreMediaProgress?: (
        progress: { bookId: string; chapterIndex: number; rangeIndex: number; offsetInRangeMs: number; assetId?: string; chapterId?: string; playbackRate: number; updatedAt: number; absoluteMediaMs: number },
        chapters: readonly { id: string; index: number; title: string; ranges: readonly { assetId: string; startMs: number; endMs: number }[] }[],
      ) => { chapterIndex: number; rangeIndex: number; assetId?: string; offsetInRangeMs: number; absoluteMediaMs: number; needsReview: boolean };
    }).restoreMediaProgress;
    expect(fn).toBeTypeOf('function');
    if (!fn) return;
    const chapters = [
      {
        id: 'AB', index: 0, title: 'AB',
        ranges: [
          { assetId: 'A', startMs: 0, endMs: 60000 },
          { assetId: 'B', startMs: 0, endMs: 60000 },
        ],
      },
      { id: 'C', index: 1, title: 'C', ranges: [{ assetId: 'C', startMs: 0, endMs: 60000 }] },
    ];
    const p = { bookId: 'b', chapterIndex: 1, chapterId: 'B', rangeIndex: 0, offsetInRangeMs: 12345, absoluteMediaMs: 12345, assetId: 'B', playbackRate: 1, updatedAt: 1 };
    const r = fn(p, chapters);
    expect(r.assetId).toBe('B');
    expect(r.chapterIndex).toBe(0);
    expect(r.rangeIndex).toBe(1);
    expect(r.offsetInRangeMs).toBe(12345);
    expect(r.absoluteMediaMs).toBe(12345);
    expect(r.needsReview).toBe(false);
    // Ambiguous/missing asset must not silently restore to C
    const missing = fn({ ...p, assetId: 'MISSING' }, chapters);
    expect(missing.needsReview).toBe(true);
  });
});

describe('AR-R03 large-file replacement identity semantics', () => {
  it('does not fabricate verified same-content evidence from user assertion or ignore known digest mismatch', () => {
    const base = {
      oldDurationMs: 600000, newDurationMs: 600000, maxRangeEndMs: 600000,
      oldFormat: 'wav' as const, newFormat: 'wav' as const,
      oldMetadata: { title: 't', artist: 'a' }, newMetadata: { title: 't', artist: 'a' },
    };
    const unknown = audio.classifyAudioReplacement({ ...base, userConfirmedSameFile: true });
    expect(unknown.identityEvidence).not.toBe('verified_same_content');
    expect(unknown.reason).not.toBe('FULL_CONTENT_IDENTITY_MATCH');
    expect(unknown.mode).not.toBe('relink_same_asset');
    const mismatch = audio.classifyAudioReplacement({ ...base, oldContentSha256: 'sha256:aaa', newContentSha256: 'sha256:bbb', userConfirmedSameFile: true });
    expect(mismatch.identityEvidence).toBe('different_content');
    expect(mismatch.mode).not.toBe('relink_same_asset');
    expect(mismatch.reason).not.toBe('FULL_CONTENT_IDENTITY_MATCH');
    const same = audio.classifyAudioReplacement({ ...base, oldContentSha256: 'sha256:aaa', newContentSha256: 'sha256:aaa' });
    expect(same.identityEvidence).toBe('verified_same_content');
    expect(same.mode).toBe('relink_same_asset');
  });
});
