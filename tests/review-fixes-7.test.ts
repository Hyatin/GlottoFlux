import { describe, expect, it } from 'vitest';
import {
  activeCueAt,
  clampMediaProgress,
  parseSubtitle,
  sleepTimerExpired,
  validateSubtitleTrack,
} from '@glottoflux/application';

describe('A-R02 media time must not multiply playbackRate twice', () => {
  it('keeps absolute original media position equal across rates', () => {
    const chapter = {
      id: 'ch', index: 0, title: 'c',
      ranges: [{ assetId: 'a1', startMs: 0, endMs: 60000 }],
    };
    for (const rate of [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5]) {
      const r = clampMediaProgress(chapter, 0, 45000, rate);
      expect(r.absoluteMediaMs, 'rate ' + rate).toBe(45000);
      expect(r.offsetInRangeMs).toBe(45000);
      expect(r.assetId).toBe('a1');
      expect(r.playbackRate).toBe(rate);
    }
    const nonZero = { id: 'ch', index: 0, title: 'c', ranges: [{ assetId: 'a2', startMs: 30000, endMs: 90000 }] };
    for (const rate of [0.5, 1, 2]) {
      const r = clampMediaProgress(nonZero, 0, 45000, rate);
      expect(r.absoluteMediaMs).toBe(75000);
    }
    const clamped = clampMediaProgress(chapter, 0, 999999, 2);
    expect(clamped.offsetInRangeMs).toBe(60000);
    expect(clamped.absoluteMediaMs).toBe(60000);
  });
});

describe('A-R06 subtitle time validity and trust separation', () => {
  it('rejects zero/negative/non-finite durations and never marks ordinary subtitles as trusted semantic progress', () => {
    const zero = validateSubtitleTrack({ cues: [{ index: 0, startMs: 100, endMs: 100, text: 'zero', status: 'original' }], offsetMs: 0 }, { mediaDurationMs: 1000 });
    expect(zero.ok).toBe(false);
    expect(zero.errors.some((e) => e.includes('NON_POSITIVE_DURATION') || e.includes('END_BEFORE_START'))).toBe(true);
    expect(zero.trustedSlices).toBe(false);
    expect(zero.eligibleForSemanticProgress).toBe(false);
    const invalid = [
      { index: 0, startMs: Number.NaN, endMs: 10, text: 'nan', status: 'original' as const },
      { index: 1, startMs: 0, endMs: Number.POSITIVE_INFINITY, text: 'inf', status: 'original' as const },
      { index: -1, startMs: 0, endMs: 10, text: 'bad-index', status: 'original' as const },
    ];
    const r = validateSubtitleTrack({ cues: invalid, offsetMs: 0 });
    expect(r.ok).toBe(false);
    expect(r.errors.length).toBeGreaterThanOrEqual(3);
    expect(r.eligibleForSemanticProgress).toBe(false);
    const parsed = parseSubtitle('1\n00:00:00,100 --> 00:00:00,100\nZero\n');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const v = validateSubtitleTrack({ cues: parsed.cues, offsetMs: 0 }, { mediaDurationMs: 1000 });
      expect(v.ok).toBe(false);
      expect(v.trustedSlices).toBe(false);
      expect(v.eligibleForSemanticProgress).toBe(false);
    }
    const shifted = validateSubtitleTrack({ cues: [{ index: 0, startMs: 100, endMs: 200, text: 'ok', status: 'confirmed' }], offsetMs: -150 }, { mediaDurationMs: 1000 });
    expect(shifted.ok).toBe(false);
    expect(shifted.timeValid).toBe(false);
    const valid = validateSubtitleTrack({ cues: [{ index: 0, startMs: 0, endMs: 100, text: 'ok', status: 'confirmed' }], offsetMs: 0 }, { mediaDurationMs: 1000 });
    expect(valid.ok).toBe(true);
    expect(valid.timeValid).toBe(true);
    expect(valid.displayable).toBe(true);
    expect(valid.userConfirmed).toBe(true);
    // Even user-confirmed subtitles are not trusted alignment / semantic progress by default.
    expect(valid.trustedAlignment).toBe(false);
    expect(valid.eligibleForSemanticProgress).toBe(false);
    void activeCueAt;
    void sleepTimerExpired;
  });
});

import {
  buildSubtitleCueIndex,
  classifyAudioReplacement,
  normalizeMediaProgress,
  Sha256Stream,
  subtitleCueAtIndex,
  subtitleCuePage,
  subtitleCueSearch,
  subtitleCueIndexForTime,
  validateMediaRanges,
} from '@glottoflux/application';

describe('A-R01/A-R02 canonical media progress recovery', () => {
  it('normalizes saved range/offset/rate and recomputes untrusted legacy absolute time from offset', () => {
    const chapter = {
      id: 'ch', index: 0, title: 'c',
      ranges: [
        { assetId: 'a1', startMs: 0, endMs: 60000 },
        { assetId: 'a2', startMs: 10000, endMs: 70000 },
      ],
    };
    const restored = normalizeMediaProgress(
      { chapterIndex: 0, rangeIndex: 1, offsetInRangeMs: 45000, absoluteMediaMs: 90000, playbackRate: 2, updatedAt: 1 },
      chapter,
    );
    expect(restored.rangeIndex).toBe(1);
    expect(restored.offsetInRangeMs).toBe(45000);
    expect(restored.absoluteMediaMs).toBe(55000);
    expect(restored.assetId).toBe('a2');
    expect(restored.playbackRate).toBe(2);
    expect(restored.needsReview).toBe(true); // legacy inconsistent absolute flagged, not trusted
    for (const rate of [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5]) {
      const c = normalizeMediaProgress({ rangeIndex: 0, offsetInRangeMs: 45000, playbackRate: rate }, chapter);
      expect(c.absoluteMediaMs).toBe(45000);
      expect(c.needsReview).toBe(false);
    }
    const bad = normalizeMediaProgress({ rangeIndex: 9, offsetInRangeMs: 999999, playbackRate: 2 }, chapter);
    expect(bad.rangeIndex).toBe(1);
    expect(bad.offsetInRangeMs).toBe(60000);
    expect(bad.absoluteMediaMs).toBe(70000);
  });
});

describe('A-R03/A-R04 hashing and replacement classification', () => {
  it('streams SHA-256 incrementally with bounded chunks', () => {
    const h = new Sha256Stream();
    const data = new TextEncoder().encode('abc');
    h.update(data.subarray(0, 1));
    h.update(data.subarray(1));
    expect(h.hex()).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const h2 = new Sha256Stream();
    h2.update(new TextEncoder().encode('a'.repeat(100000)));
    expect(h2.hex()).toHaveLength(64);
  });

  it('classifies relink, compatible, new recording, incompatible and never short-circuits to same asset by duration alone', () => {
    const base = { oldDurationMs: 60000, newDurationMs: 60000, maxRangeEndMs: 60000, oldContentSha256: 'sha256:aaa', newContentSha256: 'sha256:bbb', oldFormat: 'wav' as const, newFormat: 'wav' as const, oldMetadata: { title: 't', artist: 'a' }, newMetadata: { title: 't', artist: 'a' } };
    expect(classifyAudioReplacement(base).mode).toBe('replace_compatible_asset');
    expect(classifyAudioReplacement({ ...base, newContentSha256: 'sha256:aaa' })).toMatchObject({ mode: 'relink_same_asset', requiresConfirm: false });
    expect(classifyAudioReplacement({ ...base, newFormat: 'flac' }).mode).toBe('replace_new_recording');
    const short = classifyAudioReplacement({ ...base, newDurationMs: 45000 });
    expect(short.mode).toBe('replace_incompatible_content');
    expect(short.requiresConfirm).toBe(true);
    const invalid = classifyAudioReplacement({ ...base, newDurationMs: 0 });
    expect(invalid.requiresConfirm).toBe(true);
    expect(classifyAudioReplacement({ ...base, oldDurationMs: null, newDurationMs: 60000 }).requiresConfirm).toBe(true);
    // missing hashes require explicit user confirmation for same-file claim
    const { oldContentSha256: _oldHash, newContentSha256: _newHash, ...noHashes } = base;
    void _oldHash;
    void _newHash;
    // AR-R03 revised contract: user assertion is not verified identity; existing old source keeps new version.
    expect(classifyAudioReplacement({ ...noHashes, userConfirmedSameFile: true })).toMatchObject({ mode: 'replace_new_recording', identityEvidence: 'user_asserted_same_content' });
    expect(classifyAudioReplacement({ ...noHashes, userConfirmedSameFile: true, oldMediaMissing: true }).mode).toBe('relink_user_asserted');
  });
});

describe('A-R06/A-R07 subtitle validation, indexing and scaling', () => {
  it('validates asset/version consistency, offset revalidation, unknown duration and bounded overlap diagnostics', () => {
    const basic = { id: 's', bookId: 'b', language: 'en', format: 'srt' as const, offsetMs: 0, source: 'original_subtitle' as const, provenance: 'f', assetId: 'a1', assetVersion: 'v1', cues: [{ index: 0, startMs: 0, endMs: 1000, text: 'hi', status: 'original' as const }] };
    expect(validateSubtitleTrack(basic, { mediaDurationMs: 2000, assetId: 'a1', assetVersion: 'v1' })).toMatchObject({ ok: true, timeValid: true, displayable: true, trustedSlices: true, trustedAlignment: false, eligibleForSemanticProgress: false });
    expect(validateSubtitleTrack(basic, { mediaDurationMs: 2000, assetId: 'a2' }).ok).toBe(false);
    const versionMismatch = validateSubtitleTrack(basic, { mediaDurationMs: 2000, assetId: 'a1', assetVersion: 'v2' });
    expect(versionMismatch.ok).toBe(true);
    expect(versionMismatch.requiresReview).toBe(true);
    expect(versionMismatch.trustedSlices).toBe(false);
    const shiftedNegative = validateSubtitleTrack({ ...basic, offsetMs: -200 }, { mediaDurationMs: 2000 });
    expect(shiftedNegative.ok).toBe(false);
    expect(shiftedNegative.timeValid).toBe(false);
    const unknownDuration = validateSubtitleTrack({ cues: basic.cues, offsetMs: 0 }, {});
    expect(unknownDuration.ok).toBe(true);
    expect(unknownDuration.warnings).toContain('UNKNOWN_MEDIA_DURATION');
    expect(unknownDuration.trustedSlices).toBe(false);
    const rangeLimit = validateSubtitleTrack({ cues: basic.cues, offsetMs: 0 }, { mediaDurationMs: 2000, allowedRange: { startMs: 100, endMs: 900 } });
    expect(rangeLimit.outOfRangeCount).toBe(1);
    expect(rangeLimit.trustedSlices).toBe(false);
  });

  it('handles 100/1000/10000/100000 cues with bounded diagnostics and logarithmic current-cue lookup', () => {
    for (const n of [100, 1000, 10000, 100000]) {
      const cues = Array.from({ length: n }, (_, i) => ({ index: i, startMs: i * 10, endMs: i * 10 + 5, text: `cue ${i}`, status: 'original' as const }));
      const t0 = performance.now();
      const v = validateSubtitleTrack({ cues, offsetMs: 0 }, { mediaDurationMs: n * 10 + 100 });
      const validateMs = performance.now() - t0;
      expect(v.ok).toBe(true);
      expect(v.trustedSlices).toBe(true);
      expect(validateMs).toBeLessThan(3000);
      const idx = buildSubtitleCueIndex(cues);
      const q0 = performance.now();
      for (let i = 0; i < 1000; i++) {
        const target = (i * 97) % n;
        const cue = subtitleCueAtIndex(idx, cues, target * 10 + 1);
        expect(cue?.index).toBe(target);
      }
      const queryMs = performance.now() - q0;
      expect(queryMs).toBeLessThan(1500);
      const page = subtitleCuePage(cues, Math.min(n - 1, 1000), 40);
      expect(page.items[0]!.index).toBe(Math.floor(Math.min(n - 1, 1000) / 40) * 40);
      const search = subtitleCueSearch(cues, `cue ${Math.min(n - 1, 999)}`, 0, 40);
      expect(search.total).toBeGreaterThanOrEqual(1);
      if (n === 100000) {
        console.log('A-R07 timings', { n, validateMs: Math.round(validateMs), query1000Ms: Math.round(queryMs) });
      }
    }
    // Fully overlapping worst case: diagnostic arrays stay bounded while count stays exact.
    const n = 10000;
    const allOverlap = Array.from({ length: n }, (_, i) => ({ index: i, startMs: 0, endMs: 1000, text: `x${i}`, status: 'original' as const }));
    const t0 = performance.now();
    const v = validateSubtitleTrack({ cues: allOverlap, offsetMs: 0 }, { mediaDurationMs: 2000 });
    const ms = performance.now() - t0;
    expect(v.overlapCount).toBe((n * (n - 1)) / 2);
    expect(v.overlaps.length).toBeLessThanOrEqual(200);
    expect(v.trustedSlices).toBe(false);
    expect(ms).toBeLessThan(3000);
    expect(subtitleCueIndexForTime(allOverlap, 500)).toBe(n - 1);
    expect(validateMediaRanges).toBeDefined();
  });
});
