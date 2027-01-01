import { describe, expect, it } from 'vitest';
import {
  activeCueAt,
  buildAudioBookStructure,
  clampMediaProgress,
  confirmSubtitleCues,
  correctSubtitleCue,
  detectAudioFormat,
  formatPlayability,
  mergeAudioChapters,
  naturalCompare,
  parseId3v2,
  parseSubtitle,
  planSemanticMigration,
  shiftSubtitleTrack,
  sleepTimerExpired,
  sleepTimerRemainingMs,
  sortAudioFiles,
  splitAudioChapter,
  validateMediaRanges,
  validateSubtitleTrack,
} from '@glottoflux/application';

describe('II-3 original audio source domain', () => {
  it('sorts natural audio file names (episode/zero-padded/chapter order)', () => {
    const names = ['第10集.mp3', '第2集.mp3', '第1集.mp3'].map((fileName) => ({ fileName }));
    expect(sortAudioFiles(names).map((x) => x.fileName)).toEqual(['第1集.mp3', '第2集.mp3', '第10集.mp3']);
    const zero = ['010.wav', '002.wav', '001.wav'].map((fileName) => ({ fileName }));
    expect(sortAudioFiles(zero).map((x) => x.fileName)).toEqual(['001.wav', '002.wav', '010.wav']);
    expect(naturalCompare('Chapter 2', 'Chapter 10')).toBeLessThan(0);
  });

  it('detects formats and reports browser playability honestly', () => {
    expect(detectAudioFormat('a.mp3')).toBe('mp3');
    expect(detectAudioFormat('a.flac')).toBe('flac');
    expect(detectAudioFormat('a.m4b')).toBe('m4b');
    expect(detectAudioFormat('a.bin', 'audio/ogg')).toBe('ogg');
    expect(detectAudioFormat('a.xyz')).toBe('unknown');
    expect(formatPlayability('mp3', (m) => (m === 'audio/mpeg' ? 'probably' : '')).playable).toBe(true);
    const unsupported = formatPlayability('m4b', () => '');
    expect(unsupported.playable).toBe(false);
    expect(unsupported.reason).toContain('UNSUPPORTED_FORMAT');
    expect(formatPlayability('unknown', () => 'maybe').playable).toBe(false);
  });

  it('parses ID3v2 title/artist/album/cover locally', () => {
    const frame = (id: string, data: number[]) => {
      const size = data.length;
      return [...Buffer.from(id, 'ascii'), (size >> 24) & 0xff, (size >> 16) & 0xff, (size >> 8) & 0xff, size & 0xff, 0, 0, ...data];
    };
    const text = (s: string) => [3, ...Buffer.from(s, 'utf8')];
    const cover = [0, ...Buffer.from('image/png', 'latin1'), 0, 3, 0, 0x89, 0x50, 0x4e, 0x47, 1, 2];
    const body = [...frame('TIT2', text('My Audio')), ...frame('TPE1', text('Author')), ...frame('TALB', text('Album')), ...frame('APIC', cover)];
    const size = body.length;
    const header = [0x49, 0x44, 0x33, 3, 0, 0, (size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f];
    const meta = parseId3v2(Uint8Array.from([...header, ...body]));
    expect(meta.title).toBe('My Audio');
    expect(meta.artist).toBe('Author');
    expect(meta.album).toBe('Album');
    expect(meta.coverDataUrl?.startsWith('data:image/png;base64,')).toBe(true);
    expect(parseId3v2(Uint8Array.from([1, 2, 3]))).toEqual({});
  });

  it('parses SRT/VTT/LRC, distinguishes display overlaps from trusted slices', () => {
    const srt = parseSubtitle(`1\n00:00:01,000 --> 00:00:03,500\nHello\n\n2\n00:00:02,000 --> 00:00:04,000\nOverlap\n`);
    expect(srt.ok).toBe(true);
    if (!srt.ok) return;
    expect(srt.format).toBe('srt');
    expect(srt.cues.length).toBe(2);
    const v = validateSubtitleTrack({ cues: srt.cues, offsetMs: 0 }, { mediaDurationMs: 10000 });
    expect(v.ok).toBe(true);
    expect(v.overlaps.length).toBe(1);
    expect(v.warnings).toContain('OVERLAPPING_CUES:1');
    expect(v.trustedSlices).toBe(false); // display allowed but not trusted slices
    const nonOverlap = validateSubtitleTrack({ cues: [{ index: 0, startMs: 0, endMs: 1000, text: 'a', status: 'original' }, { index: 1, startMs: 1000, endMs: 2000, text: 'b', status: 'original' }], offsetMs: 0 }, { mediaDurationMs: 5000 });
    expect(nonOverlap.trustedSlices).toBe(true);
    const negative = validateSubtitleTrack({ cues: [{ index: 0, startMs: -5, endMs: 10, text: '', status: 'original' }, { index: 1, startMs: 20, endMs: 10, text: 'x', status: 'original' }], offsetMs: 0 });
    expect(negative.ok).toBe(false);
    expect(negative.errors.some((e) => e.startsWith('NEGATIVE_TIME'))).toBe(true);
    expect(negative.errors.some((e) => e.startsWith('END_BEFORE_START'))).toBe(true);
    const dup = validateSubtitleTrack({ cues: [{ index: 0, startMs: 0, endMs: 100, text: 'x', status: 'original' }, { index: 1, startMs: 0, endMs: 100, text: 'x', status: 'original' }], offsetMs: 0 }, { mediaDurationMs: 5000 });
    expect(dup.duplicates).toEqual([1]);
    expect(dup.trustedSlices).toBe(false);
    const range = validateSubtitleTrack({ cues: [{ index: 0, startMs: 4000, endMs: 6000, text: 'x', status: 'original' }], offsetMs: 0 }, { mediaDurationMs: 5000 });
    expect(range.outOfRange).toEqual([0]);
    expect(range.ok).toBe(true);
    const vtt = parseSubtitle(`WEBVTT\n\n00:01.000 --> 00:02.000\nHi <b>there</b>\n`);
    expect(vtt.ok && vtt.format === 'vtt' && vtt.cues[0]!.text === 'Hi there').toBe(true);
    const lrc = parseSubtitle('[00:01.00]Line one\n[00:05.50]Line two\n');
    expect(lrc.ok && lrc.format === 'lrc' && lrc.cues.length === 2).toBe(true);
    expect(lrc.ok && lrc.cues[0]!.endMs).toBe(5500);
    expect(parseSubtitle('not subtitles').ok).toBe(false);
    const shifted = shiftSubtitleTrack({ id: 't', bookId: 'b', language: 'en', format: 'srt', cues: srt.cues, offsetMs: 0, source: 'original_subtitle', provenance: 'f' }, 500);
    expect(shifted.offsetMs).toBe(500);
    expect(shifted.source).toBe('user_corrected');
    const corrected = correctSubtitleCue(shifted, 0, { startMs: 2000, endMs: 4000 });
    expect(corrected.cues[0]!.status).toBe('confirmed');
    expect(corrected.cues[0]!.startMs).toBe(2000);
    const confirmed = confirmSubtitleCues(corrected.cues);
    expect(confirmed.every((c) => c.status === 'confirmed')).toBe(true);
    expect(activeCueAt(srt.cues, 2500)?.index).toBe(1);
    expect(activeCueAt(srt.cues, 2500, 1500)?.index).toBe(0);
  });

  it('builds multi-chapter ranges from embedded chapters and file-per-chapter, merges without duplicating audio', () => {
    const assets = [
      { id: 'a1', fileName: 'book.m4b', durationMs: 60000, embeddedChapters: [{ title: 'Ch1', startMs: 0, endMs: 20000 }, { title: 'Ch2', startMs: 20000, endMs: 60000 }] },
      { id: 'a2', fileName: '02.mp3', durationMs: 30000 },
    ];
    const s = buildAudioBookStructure(assets, { language: 'en' });
    expect(s.chapters.length).toBe(3);
    expect(s.chapters[0]!.ranges[0]).toMatchObject({ assetId: 'a1', startMs: 0, endMs: 20000 });
    expect(s.chapters[1]!.ranges[0]).toMatchObject({ assetId: 'a1', startMs: 20000, endMs: 60000 });
    expect(s.chapters[2]!.ranges[0]!.assetId).toBe('a2');
    expect(s.totalChapterDurationMs).toBe(90000);
    expect(s.distinctAssetDurationMs).toBe(90000);
    expect(s.tracks[0]!.original).toBe(true);
    const merged = mergeAudioChapters(s.chapters, 0);
    expect(merged.length).toBe(2);
    expect(merged[0]!.ranges.length).toBe(2);
    expect(merged[0]!.ranges[0]!.assetId).toBe('a1');
    expect(merged[0]!.ranges[1]!.assetId).toBe('a1');
    expect(validateMediaRanges(s.chapters, [{ id: 'a1', durationMs: 60000 }, { id: 'a2', durationMs: 30000 }])).toEqual([]);
    expect(validateMediaRanges([{ ...s.chapters[0]!, ranges: [{ assetId: 'missing', startMs: 0, endMs: 1 }] }], [{ id: 'a1', durationMs: 1 }])[0]).toContain('MISSING_ASSET');
    const split = splitAudioChapter(s.chapters, 0, 0, 10000);
    expect(split.length).toBe(4);
    expect(split[0]!.ranges[0]!.endMs).toBe(10000);
    expect(split[1]!.ranges[0]!.startMs).toBe(10000);
    expect(clampMediaProgress(s.chapters[0]!, 0, 999999, 1).offsetInRangeMs).toBe(20000);
    expect(clampMediaProgress(s.chapters[1]!, 0, 1000, 1).absoluteMediaMs).toBe(21000);
  });

  it('1000 chapter metadata scales and keeps immutable originals / independent media migration', () => {
    const assets = Array.from({ length: 1000 }, (_, i) => ({ id: `a${i}`, fileName: `第${i + 1}集.mp3`, durationMs: 1000 }));
    const s = buildAudioBookStructure(assets, { language: 'zh-Hans' });
    expect(s.chapters.length).toBe(1000);
    expect(s.totalChapterDurationMs).toBe(1_000_000);
    expect(s.distinctAssetDurationMs).toBe(1_000_000);
    const media = { bookId: 'b', chapterIndex: 0, rangeIndex: 0, offsetInRangeMs: 500, absoluteMediaMs: 500, playbackRate: 1, updatedAt: 1 };
    expect(planSemanticMigration({ mediaPosition: media, book: { capabilities: { trustedAlignment: false } } }).mode).toBe('media_only_untrusted');
    expect(
      planSemanticMigration({
        mediaPosition: media,
        book: { linkedTextBookId: 't', capabilities: { trustedAlignment: true } },
        trustedAnchors: [{ mediaMs: 400, semanticOrdinal: 7 }],
      }),
    ).toEqual({ mode: 'semantic_trusted', semanticOrdinal: 7, reason: 'TRUSTED_ANCHOR' });
    expect(sleepTimerExpired(0, 5, 5 * 60_000)).toBe(true);
    expect(sleepTimerRemainingMs(0, 5, 60_000)).toBe(4 * 60_000);
    expect(sleepTimerExpired(0, 0, 1000)).toBe(false);
  });
});
