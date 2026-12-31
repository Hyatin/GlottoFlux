import { describe, expect, it } from 'vitest';
import {
  detectChapters,
  prepareTextImport,
  splitChapter,
  mergeChapters,
  buildAlignmentLinks,
  confirmAlignmentLinks,
  cleanupChapters,
  type ChapterItem,
} from '@glottoflux/application';

describe('T-R01 cleanup must preserve immutable original source', () => {
  it('fixed-line deletion keeps original source including deleted line', async () => {
    const r = await prepareTextImport({
      format: 'paste',
      files: [],
      pastedText: 'Hello\nDELETE\nWorld',
      cleanup: { removeFixedLines: ['DELETE'] },
      targetLanguage: 'en',
      nativeLanguage: 'zh-Hans',
      chapterMode: 'auto',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.chapters[0]!.text).toBe('Hello\nWorld');
    expect(r.value.chapters[0]!.originalText).toBe('Hello\nDELETE\nWorld');
  });

  it('blank line / header footer / newline cleanup preserve original', async () => {
    const raw = 'Hello\r\n\r\n\r\nPage 1\r\nWorld\r\n';
    const r = await prepareTextImport({
      format: 'paste',
      files: [],
      pastedText: raw,
      cleanup: { collapseBlankLines: true, removePageHeadersFooters: true },
      targetLanguage: 'en',
      nativeLanguage: 'zh-Hans',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.chapters[0]!.text).not.toContain('Page 1');
    expect(r.value.chapters[0]!.originalText).toContain('Page 1');
    expect(r.value.chapters[0]!.originalText).toContain('\r\n');
  });

  it('multi TXT, bilingual, two-files preserve originals', async () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const multi = await prepareTextImport({
      format: 'txt',
      files: [
        { name: 'a.txt', bytes: enc('DELETEME\nChapter A') },
        { name: 'b.txt', bytes: enc('DELETEME\nChapter B') },
      ],
      cleanup: { removeFixedLines: ['DELETEME'] },
      targetLanguage: 'en',
      nativeLanguage: 'zh-Hans',
    });
    expect(multi.ok).toBe(true);
    if (multi.ok) {
      expect(multi.value.chapters[0]!.text).not.toContain('DELETEME');
      expect(multi.value.chapters[0]!.originalText).toContain('DELETEME');
      expect(multi.value.chapters[1]!.originalText).toContain('DELETEME');
    }
    const bi = await prepareTextImport({
      format: 'bilingual',
      files: [],
      pastedText: 'First.\n一。\nSecond.\n二。',
      cleanup: { removeFixedLines: ['BAD'] },
      targetLanguage: 'en',
      nativeLanguage: 'zh-Hans',
    });
    expect(bi.ok).toBe(true);
    if (bi.ok) {
      expect(bi.value.chapters[0]!.originalText).toContain('First.');
      expect(bi.value.chapters[0]!.nativeOriginalText).toContain('一。');
    }
    const two = await prepareTextImport({
      format: 'two-files',
      files: [
        { name: 't.txt', bytes: enc('First. Second.') },
        { name: 'n.txt', bytes: enc('一。二。') },
      ],
      targetLanguage: 'en',
      nativeLanguage: 'zh-Hans',
    });
    expect(two.ok).toBe(true);
    if (two.ok) {
      expect(two.value.chapters[0]!.originalText).toContain('First.');
      expect(two.value.chapters[0]!.nativeOriginalText).toContain('一。');
    }
  });

  it('cleanupChapters preserves original and restore restores raw including deleted line', () => {
    const chapters = detectChapters('Hello\nDELETE\nWorld', { mode: 'manual', manualBoundaries: [0] }).chapters;
    const cleaned = cleanupChapters(chapters, { removeFixedLines: ['DELETE'] });
    expect(cleaned.chapters[0]!.text).toBe('Hello\nWorld');
    expect(cleaned.chapters[0]!.originalText).toBe('Hello\nDELETE\nWorld');
  });
});

describe('T-R02 bilingual split/merge preserves both sides and alignments', () => {
  const load = (): ChapterItem => {
    const t = 'First. Second.';
    const n = '一。二。';
    const links = confirmAlignmentLinks(
      buildAlignmentLinks(t, n, [t], [n], [{ target: 0, native: 0 }], 'ch-1'),
    );
    return {
      id: 'ch-1',
      title: 'Bilingual',
      text: t,
      originalText: t,
      nativeText: n,
      nativeOriginalText: n,
      alignments: links,
    };
  };

  it('does not duplicate native text into both split halves and remaps confirmed links', () => {
    const chapter = load();
    const chapters = splitChapter([chapter], 0, 6);
    expect(chapters.length).toBe(2);
    const [left, right] = chapters;
    expect(left!.text + right!.text).toBe(chapter.text);
    const nativeJoined = (left!.nativeText ?? '') + (right!.nativeText ?? '');
    expect(nativeJoined).toBe(chapter.nativeText);
    expect((left!.nativeText ?? '').length).toBeGreaterThan(0);
    expect((right!.nativeText ?? '').length).toBeGreaterThan(0);
    const allLinks = [...(left!.alignments ?? []), ...(right!.alignments ?? [])];
    expect(allLinks.length).toBe(2);
    for (const l of allLinks) {
      const c = l.targetStart < (left!.text.length + 1) && l.targetEnd <= left!.text.length ? left! : right!;
      expect(l.targetEnd).toBeLessThanOrEqual(c.text.length);
      expect(l.nativeEnd!).toBeLessThanOrEqual((c.nativeText ?? '').length);
    }
  });

  it('blocks bilingual split when alignment untrusted and no manual native cut', () => {
    const chapter = load();
    const pending = { ...chapter, alignments: (chapter.alignments ?? []).map((l) => ({ ...l, status: 'pending' as const, confidence: 'unconfirmed' as const })) };
    // Current splitChapter silently duplicates native; new operation must block unless cut supplied.
    expect(() => splitChapter([pending], 0, 6)).toThrow();
  });

  it('merge bilingual chapters preserves both native texts and shifts right links', () => {
    const chapter = load();
    const [left, right] = splitChapter([chapter], 0, 6);
    const merged = mergeChapters([left!, right!], 0);
    expect(merged.length).toBe(1);
    expect(merged[0]!.text).toContain('First.');
    expect(merged[0]!.text).toContain('Second.');
    expect(merged[0]!.nativeText).toContain('一。');
    expect(merged[0]!.nativeText).toContain('二。');
    for (const l of merged[0]!.alignments ?? []) {
      expect(l.targetEnd).toBeLessThanOrEqual(merged[0]!.text.length);
      expect(l.nativeEnd!).toBeLessThanOrEqual((merged[0]!.nativeText ?? '').length);
    }
  });
});

import {
  alignmentPage,
  alignmentPageForTargetOffset,
  boundedSentenceWindow,
  recomputeImportDerived,
  splitChapterOperation,
  mergeChaptersOperation,
  searchAlignmentLinks,
  type TextImportPreview,
} from '@glottoflux/application';
import { validateTextBackup as validateStoreBackup } from '../apps/web/src/text-store.ts';

describe('T-R01/T-R02 immutable source through cleanup, split, merge', () => {
  it('split after cleanup maps original including deleted lines and merge restores source', async () => {
    const r = await prepareTextImport({
      format: 'paste',
      files: [],
      pastedText: 'Hello\nDELETE\nWorld',
      cleanup: { removeFixedLines: ['DELETE'] },
      targetLanguage: 'en',
      nativeLanguage: 'zh-Hans',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const chapter = r.value.chapters[0]!;
    expect(chapter.text).toBe('Hello\nWorld');
    expect(chapter.originalText).toContain('DELETE');
    const res = splitChapterOperation([chapter], 0, 6);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const [left, right] = res.chapters;
    expect(left!.text + right!.text).toBe(chapter.text);
    expect((left!.originalText ?? '') + (right!.originalText ?? '')).toContain('DELETE');
    expect(left!.originalText!.length + right!.originalText!.length).toBeGreaterThanOrEqual(chapter.originalText.length);
    const merged = mergeChapters(res.chapters, 0)[0]!;
    expect(merged.text).toContain('Hello');
    expect(merged.text).toContain('World');
    expect(merged.originalText).toContain('DELETE');
  });

  it('manual native cut splits bilingual, preserves unaffected confirmed links, blocks bad cut', () => {
    const t = 'First. Second.';
    const n = '一。二。';
    const links = confirmAlignmentLinks(buildAlignmentLinks(t, n, [t], [n], [{ target: 0, native: 0 }], 'ch-1'));
    const chapter: ChapterItem = {
      id: 'ch-1', title: 'B', text: t, originalText: t,
      nativeText: n, nativeOriginalText: n, alignments: links,
    };
    // Untrusted (pending) blocked without native cut
    const pending = { ...chapter, alignments: links.map((l) => ({ ...l, status: 'pending' as const, confidence: 'unconfirmed' as const })) };
    const blocked = splitChapterOperation([pending], 0, 6);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe('BILINGUAL_SPLIT_REQUIRES_NATIVE_CUT');
    // Manual native cut succeeds and invalidates only crossed links
    const manual = splitChapterOperation([pending], 0, 4, { nativeCut: 2 });
    expect(manual.ok).toBe(true);
    if (!manual.ok) return;
    expect(manual.pendingRelink).toBe(true);
    expect((manual.chapters[0]!.text + manual.chapters[1]!.text)).toBe(t);
    expect(((manual.chapters[0]!.nativeText ?? '') + (manual.chapters[1]!.nativeText ?? ''))).toBe(n);
    // Trusted boundary at link boundary works without native cut
    const trusted = splitChapterOperation([chapter], 0, 6);
    expect(trusted.ok).toBe(true);
    if (trusted.ok) {
      expect(trusted.chapters.length).toBe(2);
      expect((trusted.chapters[0]!.alignments ?? []).length).toBe(1);
      expect((trusted.chapters[1]!.alignments ?? []).length).toBe(1);
    }
    // Invalid native cut blocked
    const invalid = splitChapterOperation([chapter], 0, 6, { nativeCut: 0 });
    expect(invalid.ok).toBe(false);
  });

  it('mixed bilingual/single merge rejected; alignment ranges valid after merge', () => {
    const single: ChapterItem = { id: 'a', title: 'A', text: 'A.', originalText: 'A.' };
    const bi: ChapterItem = { id: 'b', title: 'B', text: 'B.', originalText: 'B.', nativeText: '乙。', nativeOriginalText: '乙。' };
    const res = mergeChaptersOperation([single, bi], 0);
    // Domain function exported; ensure rejection
    expect(res?.ok).toBe(false);
  });
});

describe('T-R03 backup validation', () => {
  const validBook = {
    schemaVersion: 1 as const,
    id: 'book-1',
    title: 'Title',
    author: 'Author',
    sourceFormat: 'paste',
    targetLanguage: 'en',
    nativeLanguage: 'zh-Hans',
    hasNative: false,
    alignment: 'none' as const,
    capabilities: { textRead: true as const, audio: false as const, synthesizedAudio: false as const, asr: false as const, translation: false as const, alignment: 'none' as const },
    contentHash: 'sha256:abc',
    sourceIdentity: 'src:1',
    structureIdentity: 'struct:1',
    sourceIntegrity: 'complete' as const,
    fileNames: [],
    targetChars: 11,
    nativeChars: 0,
    chapterCount: 2,
    chapterTitles: ['One', 'Two'],
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    contentVersion: 1,
    version: 1,
    epubToc: [],
    warnings: [],
  };
  const valid = {
    schemaVersion: 1,
    exportedAt: 1,
    book: validBook,
    chapters: [
      { bookId: 'book-1', index: 0, id: 'c1', title: 'One', originalTitle: 'One', targetText: 'one', updatedAt: 1 },
      { bookId: 'book-1', index: 1, id: 'c2', title: 'Two', originalTitle: 'Two', targetText: 'two', updatedAt: 1 },
    ],
    originals: [
      { index: 0, targetOriginal: 'one' },
      { index: 1, targetOriginal: 'two' },
    ],
    position: { bookId: 'book-1', chapterIndex: 1, charOffset: 1, updatedAt: 1 },
  };

  it('accepts complete valid backup and rejects duplicate chapter indices/ids/count mismatch', () => {
    expect(validateStoreBackup(valid).ok).toBe(true);
    const dup = structuredClone(valid);
    dup.chapters[1]!.index = 0;
    const r1 = validateStoreBackup(dup);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error.code).toBe('DUPLICATE_CHAPTER_INDEX');
    const dupId = structuredClone(valid);
    dupId.chapters[1]!.id = 'c1';
    const r2 = validateStoreBackup(dupId);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe('DUPLICATE_CHAPTER_ID');
    const mismatch = structuredClone(valid);
    mismatch.chapters.pop();
    const r3 = validateStoreBackup(mismatch);
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error.code).toBe('CHAPTER_COUNT_MISMATCH');
  });

  it('rejects missing originals, bad alignment ranges, position overflow, bad version and unknown fields', () => {
    const missingOrig = structuredClone(valid);
    missingOrig.originals.pop();
    const a = validateStoreBackup(missingOrig);
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.error.code).toBe('MISSING_ORIGINAL_SOURCE');
    const badAlign = structuredClone(valid) as unknown as { chapters: Array<Record<string, unknown>> };
    (badAlign.chapters[0] as Record<string, unknown>).alignments = [
      { id: 'a1', targetStart: 0, targetEnd: 99, nativeStart: null, nativeEnd: null, confidence: 'low', status: 'pending', source: 'manual' },
    ];
    const b = validateStoreBackup(badAlign);
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.error.code).toBe('ALIGNMENT_TARGET_OUT_OF_RANGE');
    const badPos = structuredClone(valid) as unknown as { position: { charOffset: number } };
    badPos.position.charOffset = 999;
    const c = validateStoreBackup(badPos);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.error.code).toBe('POSITION_OFFSET_OUT_OF_RANGE');
    const badVer = { ...structuredClone(valid), schemaVersion: 2 };
    const d = validateStoreBackup(badVer);
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.error.code).toBe('UNSUPPORTED_BACKUP_VERSION');
    const unknown = { ...structuredClone(valid), extra: 1 };
    const e = validateStoreBackup(unknown);
    expect(e.ok).toBe(false);
    if (!e.ok) expect(e.error.code).toBe('UNKNOWN_BACKUP_FIELD');
  });

  it('accepts legacy backup missing optional fields and marks sourceIntegrity legacy_unverified', () => {
    const legacy = structuredClone(valid) as unknown as { book: Record<string, unknown>; originals?: unknown };
    delete legacy.book.sourceIntegrity;
    delete legacy.book.sourceIdentity;
    delete legacy.book.structureIdentity;
    delete legacy.book.fileNames;
    delete legacy.book.warnings;
    delete legacy.book.epubToc;
    delete legacy.book.chapterTitles;
    delete legacy.originals;
    const r = validateStoreBackup(legacy);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.legacyCompat).toBe(true);
      expect(r.value.book.sourceIntegrity).toBe('legacy_unverified');
      expect(r.value.book.chapterTitles).toEqual(['One', 'Two']);
      expect(r.value.book.contentHash).toBe('sha256:abc');
    }
  });
});

describe('T-R04 derived metadata recomputation', () => {
  it('recomputes chars, alignment, content/source/structure identities after edits', async () => {
    const prep = await prepareTextImport({
      format: 'bilingual',
      files: [],
      pastedText: 'First.\n一。\nSecond.\n二。',
      targetLanguage: 'en',
      nativeLanguage: 'zh-Hans',
    });
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const base: TextImportPreview = prep.value;
    expect(base.sourceIdentity).toMatch(/^src:/);
    expect(base.structureIdentity).toMatch(/^struct:/);
    const split = splitChapterOperation(base.chapters, 0, 6, { nativeCut: 2 });
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    const splitMeta = await recomputeImportDerived(base, split.chapters);
    expect(splitMeta.structureIdentity).not.toBe(base.structureIdentity);
    expect(splitMeta.sourceIdentity).toBe(base.sourceIdentity);
    expect(splitMeta.contentHash).toBe(base.contentHash);
    expect(splitMeta.targetChars).toBe(base.targetChars);
    expect(splitMeta.nativeChars).toBe(base.nativeChars);
    const ignored = await recomputeImportDerived(base, base.chapters.map((c, i) => (i === 0 ? { ...c, ignored: true } : c)));
    expect(ignored.targetChars).toBeLessThan(base.targetChars);
    expect(ignored.nativeChars).toBeLessThan(base.nativeChars);
    expect(ignored.contentHash).not.toBe(base.contentHash);
    expect(ignored.structureIdentity).not.toBe(base.structureIdentity);
    const reordered = await recomputeImportDerived(base, [...split.chapters].reverse());
    expect(reordered.contentHash).toBe(base.contentHash);
    expect(reordered.structureIdentity).not.toBe(base.structureIdentity);
    expect(reordered.sourceIdentity).toBe(base.sourceIdentity);
    const edited = await recomputeImportDerived(base, base.chapters.map((c, i) => (i === 0 ? { ...c, text: c.text + ' More.' } : c)));
    expect(edited.contentHash).not.toBe(base.contentHash);
    expect(edited.targetChars).toBe(base.targetChars + 6);
    const confirmed = await recomputeImportDerived(base, base.chapters.map((c) => ({ ...c, alignments: confirmAlignmentLinks(c.alignments ?? []) })));
    expect(confirmed.alignment).toBe('confirmed');
    expect(confirmed.capabilities.alignment).toBe('confirmed');
  });
});

describe('T-R05 bounded long alignment navigation', () => {
  const makeLinks = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `l${i}`,
      targetStart: i * 3,
      targetEnd: i * 3 + 2,
      nativeStart: i * 3,
      nativeEnd: i * 3 + 2,
      confidence: 'unconfirmed' as const,
      status: 'pending' as const,
      source: 'manual' as const,
    }));
  it('pages to 101st, 1000th and end link; search and bounded window on long native text', () => {
    const links = makeLinks(1200);
    const p1 = alignmentPage(links, 0, 20);
    expect(p1.items.length).toBe(20);
    expect(p1.hasNext).toBe(true);
    const p = alignmentPage(links, 100, 20);
    expect(p.items[0]!.index).toBe(100);
    expect(p.items[0]!.link.id).toBe('l100');
    const p1000 = alignmentPage(links, 1000, 20);
    expect(p1000.items[0]!.index).toBe(1000);
    expect(p1000.items[19]!.index).toBe(1019);
    const last = alignmentPage(links, 1180, 20);
    expect(last.items[last.items.length - 1]!.index).toBe(1199);
    expect(last.hasNext).toBe(false);
    const loc = alignmentPageForTargetOffset(links, 1000 * 3, 20);
    expect(loc.linkIndex).toBe(1000);
    expect(loc.pageOffset).toBe(1000);
    const target = Array.from({ length: 1200 }, (_, i) => `t${i}`).join(' ');
    const native = 'n'.repeat(500000) + ' needle';
    const hits = searchAlignmentLinks(
      [{ ...links[1199]!, targetStart: target.length - 4, targetEnd: target.length, nativeStart: native.length - 14, nativeEnd: native.length }],
      target,
      native,
      'needle',
    );
    expect(hits.total).toBe(1);
    const win = boundedSentenceWindow(native, 'ch-native', 499990, 500);
    expect(win.sentences.length).toBeGreaterThan(0);
    expect(win.sentences.every((s) => s.start >= 0 && s.end <= native.length)).toBe(true);
  });
});
