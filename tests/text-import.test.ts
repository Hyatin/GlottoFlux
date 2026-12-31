import { describe, expect, it } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import {
  buildAlignmentLinks,
  cleanText,
  cleanupChapters,
  computeChangeRange,
  confirmAlignmentLinks,
  decodeTextBytes,
  detectChapters,
  invalidateAlignmentsForEdit,
  localBasicSegmenter,
  mergeAlignmentLinks,
  mergeChapters,
  parseBilingualImport,
  parseEpub,
  prepareTextImport,
  relinkAlignment,
  reorderChapters,
  restoreOriginalChapter,
  segmentWindow,
  splitAlignmentLink,
  splitChapter,
  unlinkAlignment,
  updateChapterTitle,
  ignoreChapter,
} from '@glottoflux/application';

function utf8(s: string) {
  return new TextEncoder().encode(s);
}

describe('II-2 encoding detection and preview safety', () => {
  it('decodes UTF-8 BOM, UTF-16LE/BE, GB18030 and Big5; manual override works', () => {
    const bom8 = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('雨停了。')]);
    const d8 = decodeTextBytes(bom8);
    expect(d8.ok && d8.encoding).toBe('utf-8-bom');
    expect(d8.ok && d8.text).toBe('雨停了。');

    const text = 'Hello 世界';
    const le = new Uint8Array(2 + text.length * 2);
    le[0] = 0xff;
    le[1] = 0xfe;
    for (let i = 0; i < text.length; i++) {
      le[2 + i * 2] = text.charCodeAt(i) & 0xff;
      le[3 + i * 4 - i * 2] = text.charCodeAt(i) >> 8;
    }
    const dle = decodeTextBytes(le);
    expect(dle.ok && dle.encoding).toBe('utf-16le-bom');
    expect(dle.ok && dle.text).toBe(text);

    const be = new Uint8Array([0xfe, 0xff, 0x00, 0x48, 0x00, 0x69]);
    const dbe = decodeTextBytes(be);
    expect(dbe.ok && dbe.encoding).toBe('utf-16be-bom');
    expect(dbe.ok && dbe.text).toBe('Hi');

    const gbBytes = Uint8Array.from([0xC4, 0xE3, 0xBA, 0xC3, 0xCA, 0xC0, 0xBD, 0xE7]);
    const gb = decodeTextBytes(gbBytes);
    expect(gb.ok && gb.encoding).toBe('gb18030');
    expect(gb.ok && gb.text).toBe('你好世界');

    const big5Bytes = Uint8Array.from([0xA7, 0x41, 0xA6, 0x6E]);
    const big5 = decodeTextBytes(big5Bytes);
    expect(big5.ok && big5.encoding).toBe('big5');
    expect(big5.ok && big5.text).toBe('你好');

    const overridden = decodeTextBytes(gbBytes, 'gb18030');
    expect(overridden.ok && overridden.confidence).toBe('manual');
  });

  it('flags ambiguous/uncertain decoding rather than silently accepting garbled text', async () => {
    const bytes = Uint8Array.from([0x80, 0x81, 0x82, 0x83, 0xff, 0xfe, 0x01]);
    const d = decodeTextBytes(bytes);
    if (d.ok) expect(d.uncertain).toBe(true);
    const prep = await prepareTextImport({
      format: 'txt',
      files: [{ name: 'bad.txt', bytes }],
      targetLanguage: 'zh-Hans',
      nativeLanguage: 'en',
    });
    if (prep.ok) expect(prep.value.encodingUncertain).toBe(true);
  });

  it('cleanup is conservative, previewable and restores original', () => {
    const raw = 'Title  \n\n\n\nLine\u3000\nPage 1\nBody  ';
    const cleaned = cleanText(raw, {
      trimTrailingSpaces: true,
      collapseBlankLines: true,
      removePageHeadersFooters: true,
      removeFixedLines: ['Line'],
    });
    expect(cleaned.cleaned).not.toContain('Page 1');
    expect(cleaned.cleaned).not.toContain('Line');
    expect(cleaned.removedLines).toBe(4);
    const chapters = detectChapters(raw, { mode: 'line' }).chapters;
    const c = cleanupChapters(chapters, { trimTrailingSpaces: true });
    expect(c.chapters[0]!.text).not.toContain('  ');
    const restored = restoreOriginalChapter(c.chapters, 0);
    expect(restored[0]!.text).toBe(chapters[0]!.originalText);
  });
});

describe('II-2 chapter detection and editing', () => {
  it('detects Chinese/English headings conservatively and not numeric body lines', () => {
    const text = [
      '书名：测试',
      '第一章 雨夜',
      '正文一。',
      '100 个苹果放在桌上。',
      '第二章 清晨',
      '正文二。',
      'Chapter 3 Dawn',
      'Body three.',
      'Prologue',
      'Before all.',
      '番外 后来',
      'Extra.',
    ].join('\n');
    const r = detectChapters(text);
    expect(r.chapters.map((c) => c.title)).toEqual(['Preface', '第一章 雨夜', '第二章 清晨', 'Chapter 3 Dawn', 'Prologue', '番外 后来']);
    expect(r.chapters[1]!.text).toContain('100 个苹果');
    expect(r.chapters[1]!.text).not.toContain('第二章');
    // Numeric-start body is never split as a chapter.
    expect(r.chapters.some((c) => c.title.startsWith('100'))).toBe(false);
  });

  it('supports line/blank/manual modes, split/merge/reorder/ignore/rename', () => {
    const base = detectChapters('一\n二\n三', { mode: 'line' }).chapters;
    expect(base.length).toBe(3);
    expect(detectChapters('A\n\nB\n\nC', { mode: 'blank' }).chapters.length).toBe(3);
    expect(detectChapters('abcdef', { mode: 'manual', manualBoundaries: [3] }).chapters.map((c) => c.text)).toEqual(['abc', 'def']);
    const renamed = updateChapterTitle(base, 0, '新标题');
    expect(renamed[0]!.title).toBe('新标题');
    const reordered = reorderChapters(base, 2, 0);
    expect(reordered.map((c) => c.text)).toEqual(['三', '一', '二']);
    const merged = mergeChapters(base, 0);
    expect(merged.length).toBe(2);
    expect(merged[0]!.text).toBe('一\n二');
    const split = splitChapter(merged, 0, 2);
    expect(split[0]!.text).toBe('一\n');
    expect(split[1]!.text).toBe('二');
    const ignored = ignoreChapter(base, 1, true);
    expect(ignored[1]!.ignored).toBe(true);
  });
});

describe('II-2 local sentence segmentation', () => {
  it('handles Chinese, English abbreviations, decimals, ellipsis, quotes and mixed text', () => {
    const text = '他说：“雨停了！”她却问：“真的吗？”\nMr. Smith paid 3.14 dollars... then left. "Hello?" she said.\n中文English混合。第二句！';
    const seg = localBasicSegmenter.segment(text, 'ch-1');
    const texts = seg.sentences.map((s) => s.text);
    expect(texts).toContain('他说：“雨停了！”');
    expect(texts).toContain('她却问：“真的吗？”');
    expect(texts.some((s) => s.includes('Mr. Smith paid 3.14 dollars...'))).toBe(true);
    expect(texts.some((s) => s.includes('then left.'))).toBe(true);
    expect(texts.some((s) => s.includes('"Hello?"'))).toBe(true);
    expect(texts).toContain('中文English混合。');
    expect(texts).toContain('第二句！');
    // Ranges stay inside text and cover non-whitespace content in order.
    let last = -1;
    for (const s of seg.sentences) {
      expect(s.start).toBeGreaterThanOrEqual(0);
      expect(s.end).toBeLessThanOrEqual(text.length);
      expect(s.start).toBeGreaterThanOrEqual(last);
      expect(text.slice(s.start, s.end)).toBe(s.text);
      last = s.end;
    }
    expect(seg.paragraphs.length).toBe(3);
    expect(seg.sentences.every((s) => s.paragraphIndex >= 0)).toBe(true);
  });

  it('window segmentation returns chapter-absolute offsets and no character loss across windows', () => {
    const text = Array.from({ length: 200 }, (_, i) => `这是第${i}句话。`).join('');
    const w1 = segmentWindow(text, 'ch-x', 0, 300);
    expect(w1.start).toBe(0);
    expect(w1.hasMore).toBe(true);
    let offset = 0;
    let count = 0;
    for (let guard = 0; guard < 100 && offset < text.length; guard++) {
      const w = segmentWindow(text, 'ch-x', offset, 400);
      for (const s of w.result.sentences) {
        expect(text.slice(s.start, s.end)).toBe(s.text);
        count++;
      }
      if (!w.hasMore) break;
      offset = w.end;
    }
    expect(count).toBeGreaterThan(50);
  });
});

describe('II-2 bilingual text and alignment', () => {
  it('parses alternating bilingual text structurally, never claiming confident semantic alignment', () => {
    const r = parseBilingualImport({
      bilingualText: 'The rain stopped.\n雨停了。\nShe opened the door.\n她打开了门。',
      order: 'target-first',
      targetLanguage: 'en',
      nativeLanguage: 'zh-Hans',
    });
    expect(r.targetBlocks).toEqual(['The rain stopped.', 'She opened the door.']);
    expect(r.nativeBlocks).toEqual(['雨停了。', '她打开了门。']);
    expect(r.blockPairs.length).toBe(2);
    expect(r.warnings).toContain('structural_pairing_requires_confirmation');
  });

  it('builds pending links and supports confirm/unlink/relink/merge/split', () => {
    const t = 'The rain stopped. She opened the door.';
    const n = '雨停了。她打开了门。';
    const links = buildAlignmentLinks(t, n, [t], [n], [{ target: 0, native: 0 }], 'ch-1');
    expect(links.length).toBe(2);
    expect(links.every((l) => l.status === 'pending' && l.confidence === 'unconfirmed')).toBe(true);
    const confirmed = confirmAlignmentLinks(links, links[0]!.id);
    expect(confirmed[0]!.status).toBe('confirmed');
    expect(confirmed[1]!.status).toBe('pending');
    const merged = mergeAlignmentLinks(confirmed, confirmed[0]!.id, confirmed[1]!.id, 'ch-1');
    expect(merged.length).toBe(1);
    expect(merged[0]!.targetStart).toBe(links[0]!.targetStart);
    expect(merged[0]!.targetEnd).toBe(links[1]!.targetEnd);
    const split = splitAlignmentLink(merged, merged[0]!.id, links[0]!.targetEnd, 'ch-1');
    expect(split.length).toBe(2);
    const unlinked = unlinkAlignment(split, split[1]!.id);
    expect(unlinked.length).toBe(1);
    const relinked = relinkAlignment(unlinked, { start: 0, end: 10 }, { start: 0, end: 3 }, 'ch-1');
    expect(relinked.some((l) => l.source === 'manual' && l.status === 'pending')).toBe(true);
  });

  it('invalidates only alignments overlapping a text edit and shifts later ones', () => {
    const links = [
      { id: 'a', targetStart: 0, targetEnd: 10, nativeStart: 0, nativeEnd: 4, confidence: 'high' as const, status: 'confirmed' as const, source: 'manual' as const },
      { id: 'b', targetStart: 11, targetEnd: 20, nativeStart: 5, nativeEnd: 9, confidence: 'high' as const, status: 'confirmed' as const, source: 'manual' as const },
      { id: 'c', targetStart: 21, targetEnd: 30, nativeStart: 10, nativeEnd: 14, confidence: 'unconfirmed' as const, status: 'pending' as const, source: 'manual' as const },
    ];
    const oldText = '0123456789XabcdefghijKLMNOPQRST';
    const newText = '0123456789XabZZghijKLMNOPQRST';
    const change = computeChangeRange(oldText, newText);
    expect(change.changed).toBe(true);
    expect(change.start).toBe(13);
    const r = invalidateAlignmentsForEdit(links, change);
    expect(r.invalidated).toBe(1);
    expect(r.kept.map((x) => x.id)).toEqual(['a', 'c']);
    expect(r.kept[1]!.targetStart).toBeLessThan(links[2]!.targetStart);
  });
});

describe('II-2 import pipeline and duplicate identity', () => {
  it('imports pasted single text, multiple TXT chapters and two language files', async () => {
    const single = await prepareTextImport({
      format: 'paste',
      files: [],
      pastedText: '第一章 开始\n你好。\n第二章 继续\n再见。',
      targetLanguage: 'zh-Hans',
      nativeLanguage: 'en',
      title: '测试书',
      author: '作者',
    });
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.value.title).toBe('测试书');
      expect(single.value.chapters.length).toBe(2);
      expect(single.value.capabilities.textRead).toBe(true);
      expect(single.value.capabilities.audio).toBe(false);
      expect(single.value.capabilities.translation).toBe(false);
      expect(single.value.contentHash.startsWith('sha256:')).toBe(true);
    }
    const multi = await prepareTextImport({
      format: 'txt',
      files: [
        { name: '01 启程.txt', bytes: utf8('第一段。') },
        { name: '02 归途.txt', bytes: utf8('第二段。') },
      ],
      targetLanguage: 'zh-Hans',
      nativeLanguage: 'en',
    });
    expect(multi.ok).toBe(true);
    if (multi.ok) {
      expect(multi.value.chapters.map((c) => c.title)).toEqual(['01 启程', '02 归途']);
    }
    const two = await prepareTextImport({
      format: 'two-files',
      files: [
        { name: 'target.txt', bytes: utf8('Chapter 1\nHello world.\nChapter 2\nGoodbye.') },
        { name: 'native.txt', bytes: utf8('第1章\n你好世界。\n第2章\n再见。') },
      ],
      targetLanguage: 'en',
      nativeLanguage: 'zh-Hans',
      title: 'Two Files',
    });
    expect(two.ok).toBe(true);
    if (two.ok) {
      expect(two.value.hasNative).toBe(true);
      expect(two.value.chapters[0]!.nativeText).toContain('你好世界');
      expect(two.value.chapters[0]!.alignments?.length).toBeGreaterThan(0);
      expect(two.value.chapters[0]!.alignments?.every((l) => l.status === 'pending')).toBe(true);
    }
  });

  it('produces stable content hash for duplicate recognition and changes with content', async () => {
    const a = await prepareTextImport({ format: 'paste', files: [], pastedText: 'Hello', targetLanguage: 'en', nativeLanguage: 'zh-Hans' });
    const b = await prepareTextImport({ format: 'paste', files: [], pastedText: 'Hello', targetLanguage: 'en', nativeLanguage: 'zh-Hans' });
    const c = await prepareTextImport({ format: 'paste', files: [], pastedText: 'Hello!', targetLanguage: 'en', nativeLanguage: 'zh-Hans' });
    expect(a.ok && b.ok && c.ok).toBe(true);
    if (a.ok && b.ok && c.ok) {
      expect(a.value.contentHash).toBe(b.value.contentHash);
      expect(a.value.contentHash).not.toBe(c.value.contentHash);
    }
  });
});

// ---- minimal ZIP builder for EPUB tests ----
function crc32(buf: Buffer): number {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function makeZip(files: Array<{ path: string; data: string | Buffer; method?: 0 | 8 }>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.path, 'utf8');
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const method = f.method ?? 0;
    const comp = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    locals.push(local, comp);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, eocd]));
}
function epubFiles(extra: Record<string, string | Buffer> = {}): Array<{ path: string; data: string | Buffer; method?: 0 | 8 }> {
  return [
    { path: 'mimetype', data: 'application/epub+zip', method: 0 },
    {
      path: 'META-INF/container.xml',
      data: '<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    },
    {
      path: 'OEBPS/content.opf',
      data: `<package><metadata><dc:title>雨夜之书</dc:title><dc:creator>原作作者</dc:creator><dc:language>zh-Hans</dc:language><meta name="cover" content="cover-img"/></metadata><manifest>
        <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
        <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/>
        <item id="cover-img" href="cover.png" media-type="image/png" properties="cover-image"/>
      </manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`,
    },
    {
      path: 'OEBPS/nav.xhtml',
      data: '<html><body><nav><ol><li><a href="c1.xhtml">第一章 起点</a></li><li><a href="c2.xhtml">第二章 归途</a></li></ol></nav></body></html>',
    },
    {
      path: 'OEBPS/c1.xhtml',
      method: 8,
      data: '<html><head><script>alert(1)</script><link rel="stylesheet" href="https://evil.example/x.css"/></head><body><h1>Ignored heading</h1><p>第一段 &amp; 内容。</p><img src="https://evil.example/track.png"/><p>Second paragraph.</p></body></html>',
    },
    {
      path: 'OEBPS/c2.xhtml',
      method: 8,
      data: '<html><body><p>归途很长。</p></body></html>',
    },
    { path: 'OEBPS/cover.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) },
    ...Object.entries(extra).map(([path, data]) => ({ path, data })),
  ];
}

describe('II-2 EPUB safety and content extraction', () => {
  it('parses spine, metadata, TOC, cover metadata and strips scripts/external resources', async () => {
    const bytes = makeZip(epubFiles());
    const r = await parseEpub(bytes);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.title).toBe('雨夜之书');
    expect(r.value.author).toBe('原作作者');
    expect(r.value.language).toBe('zh-Hans');
    expect(r.value.chapters.map((c) => c.title)).toEqual(['第一章 起点', '第二章 归途']);
    expect(r.value.chapters[0]!.text).toContain('第一段 & 内容。');
    expect(r.value.chapters[0]!.text).not.toContain('alert');
    expect(r.value.chapters[0]!.text).not.toContain('evil.example');
    expect(r.value.toc.length).toBe(2);
    expect(r.value.cover?.mediaType).toBe('image/png');
    expect(r.value.cover?.bytesLength).toBe(7);
  });

  it('rejects DRM, unsafe paths, excessive entries, oversized entries and corrupted archives', async () => {
    const drm = await parseEpub(makeZip(epubFiles({ 'META-INF/encryption.xml': '<encryption/>' })));
    expect(drm.ok).toBe(false);
    if (!drm.ok) expect(drm.error.code).toBe('DRM_PROTECTED');
    const unsafe = await parseEpub(makeZip([...epubFiles(), { path: '../evil.txt', data: 'x' }]));
    expect(unsafe.ok).toBe(false);
    if (!unsafe.ok) expect(unsafe.error.code).toBe('EPUB_UNSAFE_PATH');
    const tooMany = await parseEpub(makeZip(epubFiles()), { maxEntries: 2 });
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.error.code).toBe('EPUB_TOO_MANY_ENTRIES');
    const tooLarge = await parseEpub(makeZip(epubFiles()), { maxEntryBytes: 10 });
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.error.code).toBe('EPUB_ENTRY_TOO_LARGE');
    const corrupt = await parseEpub(Uint8Array.from([1, 2, 3, 4, 5]));
    expect(corrupt.ok).toBe(false);
    if (!corrupt.ok) expect(corrupt.error.code).toBe('CORRUPT_EPUB_EOCD');
  });
});
