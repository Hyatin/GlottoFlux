/**
 * Phase II-2 local text import/content domain (pure; no DOM, network, storage or clock).
 * Reuses the existing contracts concepts (source/original, cleaned text, manual edits,
 * target/native representations, sentences/anchors/alignment) without creating a parallel
 * playback domain.
 */

export type TextEncodingChoice = 'auto' | 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030' | 'big5';
export type DetectedEncoding = Exclude<TextEncodingChoice, 'auto'> | 'utf-8-bom' | 'utf-16le-bom' | 'utf-16be-bom';

export type DecodeResult =
  | Readonly<{
      ok: true;
      text: string;
      encoding: DetectedEncoding;
      confidence: 'bom' | 'valid-utf8' | 'utf16-pattern' | 'heuristic' | 'manual';
      uncertain: boolean;
      replacementCount: number;
      alternatives?: readonly string[];
    }>
  | Readonly<{ ok: false; error: Readonly<{ code: string }> }>;

function decodeWith(bytes: Uint8Array, label: string, fatal = false): string | undefined {
  try {
    return new TextDecoder(label, { fatal }).decode(bytes);
  } catch {
    return undefined;
  }
}

function replacementCount(text: string): number {
  let n = 0;
  for (const ch of text) if (ch === '\uFFFD') n++;
  return n;
}

const COMMON_HAN = '的一是不了在人有我他她这這中大为為上个個们們到说說时要時和会會就都而及与與着過对對';
const SIMPLIFIED_ONLY = '这为个们说时会对过发后里总实应关开长门问间见东车书马鱼鸟乐乐爱听说写读学习题号';
const TRADITIONAL_ONLY = '這為個們說時會對過發後裡總實應關開長門問間見東車書馬魚鳥樂愛聽寫讀學習題號';

function encodingScore(text: string): number {
  let score = 0;
  let han = 0;
  for (const ch of text) {
    if (ch === '\uFFFD') score -= 20;
    else if (COMMON_HAN.includes(ch)) score += 2;
    else if (SIMPLIFIED_ONLY.includes(ch)) score += 3;
    else if (TRADITIONAL_ONLY.includes(ch)) score += 3;
    else {
      const c = ch.codePointAt(0)!;
      if (c >= 0x4e00 && c <= 0x9fff) han++;
      else if ((c >= 0x20 && c < 0x7f) || ch === '\n' || ch === '\r' || ch === '\t') score += 0;
      else if (c < 0x20) score -= 2;
    }
  }
  return score + Math.min(han, 200) * 0.01;
}

function looksUtf16(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | undefined {
  const n = Math.min(bytes.length, 4096);
  if (n < 16) return undefined;
  let evenZero = 0;
  let oddZero = 0;
  for (let i = 0; i < n; i++) {
    if (bytes[i] === 0) {
      if (i % 2 === 0) evenZero++;
      else oddZero++;
    }
  }
  const half = n / 2;
  if (half > 0 && oddZero / half > 0.25 && evenZero / half < 0.05) return 'utf-16le';
  if (half > 0 && evenZero / half > 0.25 && oddZero / half < 0.05) return 'utf-16be';
  return undefined;
}

/** Decode uploaded text bytes with BOM/UTF-8/UTF-16 heuristic and GB18030/Big5 scoring. */
export function decodeTextBytes(bytes: Uint8Array, choice: TextEncodingChoice = 'auto'): DecodeResult {
  if (!(bytes instanceof Uint8Array)) return { ok: false, error: { code: 'INVALID_BYTES' } };
  if (bytes.length === 0) return { ok: false, error: { code: 'EMPTY_FILE' } };
  if (choice !== 'auto') {
    const label =
      choice === 'utf-8' ? 'utf-8' : choice === 'utf-16le' ? 'utf-16le' : choice === 'utf-16be' ? 'utf-16be' : choice;
    const text = decodeWith(bytes, label);
    if (text === undefined) return { ok: false, error: { code: 'DECODE_FAILED' } };
    return {
      ok: true,
      text,
      encoding: choice,
      confidence: 'manual',
      uncertain: false,
      replacementCount: replacementCount(text),
    };
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const text = decodeWith(bytes.subarray(3), 'utf-8');
    if (text !== undefined)
      return { ok: true, text, encoding: 'utf-8-bom', confidence: 'bom', uncertain: false, replacementCount: replacementCount(text) };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const text = decodeWith(bytes.subarray(2), 'utf-16le');
    if (text !== undefined)
      return { ok: true, text, encoding: 'utf-16le-bom', confidence: 'bom', uncertain: false, replacementCount: replacementCount(text) };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const text = decodeWith(bytes.subarray(2), 'utf-16be');
    if (text !== undefined)
      return { ok: true, text, encoding: 'utf-16be-bom', confidence: 'bom', uncertain: false, replacementCount: replacementCount(text) };
  }
  const utf8 = decodeWith(bytes, 'utf-8', true);
  if (utf8 !== undefined) {
    return { ok: true, text: utf8, encoding: 'utf-8', confidence: 'valid-utf8', uncertain: false, replacementCount: 0 };
  }
  const u16 = looksUtf16(bytes);
  if (u16) {
    const text = decodeWith(bytes, u16);
    if (text !== undefined)
      return { ok: true, text, encoding: u16, confidence: 'utf16-pattern', uncertain: false, replacementCount: replacementCount(text) };
  }
  const gb = decodeWith(bytes, 'gb18030');
  const big5 = decodeWith(bytes, 'big5');
  if (gb === undefined && big5 === undefined) return { ok: false, error: { code: 'DECODE_FAILED' } };
  if (gb !== undefined && big5 === undefined)
    return {
      ok: true,
      text: gb,
      encoding: 'gb18030',
      confidence: 'heuristic',
      uncertain: replacementCount(gb) > 0,
      replacementCount: replacementCount(gb),
    };
  if (big5 !== undefined && gb === undefined)
    return {
      ok: true,
      text: big5,
      encoding: 'big5',
      confidence: 'heuristic',
      uncertain: replacementCount(big5) > 0,
      replacementCount: replacementCount(big5),
    };
  const gbScore = encodingScore(gb!);
  const big5Score = encodingScore(big5!);
  const diff = Math.abs(gbScore - big5Score);
  const tie = diff < 2 && replacementCount(gb!) === replacementCount(big5!);
  const winnerEncoding = gbScore >= big5Score ? 'gb18030' : 'big5';
  const winner = winnerEncoding === 'gb18030' ? gb! : big5!;
  const anyCjk = /[\u4e00-\u9fff]/.test(winner);
  const uncertain = tie || !anyCjk || replacementCount(winner) > 0;
  return {
    ok: true,
    text: winner,
    encoding: winnerEncoding,
    confidence: 'heuristic',
    uncertain,
    replacementCount: replacementCount(winner),
    alternatives: ['gb18030', 'big5'],
  };
}

export type CleanupOptions = Readonly<{
  normalizeNewlines?: boolean;
  trimTrailingSpaces?: boolean;
  collapseBlankLines?: boolean;
  removeBlankLines?: boolean;
  removeFixedLines?: readonly string[];
  removePageHeadersFooters?: boolean;
}>;

export type CleanupResult = Readonly<{
  cleaned: string;
  removedLines: number;
  changed: boolean;
  summary: readonly string[];
}>;

/** Conservative cleanup; every option is explicit and previewable/revertible. */
export function cleanText(text: string, options: CleanupOptions = {}): CleanupResult {
  const normalize = options.normalizeNewlines !== false;
  let s = normalize ? text.replace(/\r\n?/g, '\n') : text;
  const fixed = new Set((options.removeFixedLines ?? []).map((x) => x.trim()).filter(Boolean));
  const lines = s.split('\n');
  const kept: string[] = [];
  let removedLines = 0;
  let inBlankRun = 0;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    if (options.trimTrailingSpaces) line = line.replace(/[ \t\u3000]+$/u, '');
    const trimmed = line.trim();
    if (fixed.size && fixed.has(trimmed)) {
      removedLines++;
      continue;
    }
    if (
      options.removePageHeadersFooters &&
      (/^第\s*\d+\s*页(?:\s*\/\s*\d+)?$/.test(trimmed) ||
        /^Page\s+\d+(?:\s+of\s+\d+)?$/i.test(trimmed) ||
        /^-\s*\d+\s*-$/.test(trimmed))
    ) {
      removedLines++;
      continue;
    }
    if (options.removeBlankLines && !trimmed) {
      removedLines++;
      continue;
    }
    if (!trimmed) {
      if (options.collapseBlankLines) {
        inBlankRun++;
        if (inBlankRun > 1) {
          removedLines++;
          continue;
        }
      }
      kept.push('');
    } else {
      inBlankRun = 0;
      kept.push(line);
    }
  }
  s = kept.join('\n');
  return {
    cleaned: s,
    removedLines,
    changed: s !== text,
    summary: [
      ...(s !== text ? ['text_cleaned'] : []),
      ...(removedLines ? [`removed_lines:${removedLines}`] : []),
      ...(normalize && text !== s ? ['newlines_normalized'] : []),
    ],
  };
}

export type SourceSpan = Readonly<{
  cleanStart: number;
  cleanEnd: number;
  sourceStart: number;
  sourceEnd: number;
}>;

export type MappedCleanupResult = CleanupResult &
  Readonly<{ spans?: readonly SourceSpan[] }>;

/**
 * Cleanup with a compact clean→original source range map. Original source text is never
 * mutated or truncated; only the returned cleaned string omits removed lines/characters.
 */
export function cleanTextMapped(text: string, options: CleanupOptions = {}): MappedCleanupResult {
  const base = cleanText(text, options);
  if (options.normalizeNewlines === false || base.cleaned === text) {
    // Still provide identity spans when cleanup made no change.
    if (base.cleaned === text)
      return { ...base, spans: [{ cleanStart: 0, cleanEnd: text.length, sourceStart: 0, sourceEnd: text.length }] };
    return base;
  }
  // Parse original lines with exact source positions (supports CRLF/CR/LF normalization).
  type Line = { content: string; contentStart: number; contentEnd: number; term: string; termStart: number; termEnd: number };
  const lines: Line[] = [];
  const re = /([^\r\n]*)(\r\n|\r|\n|$)/g;
  let pos = 0;
  while (pos <= text.length) {
    re.lastIndex = pos;
    const m = re.exec(text);
    if (!m || (m[0] === '' && m.index === text.length)) {
      // Add trailing empty line only when text ends with a newline or is empty.
      if (pos === text.length && (text.length === 0 || /\r|\n$/.test(text)))
        lines.push({ content: '', contentStart: text.length, contentEnd: text.length, term: '', termStart: text.length, termEnd: text.length });
      break;
    }
    const content = m[1] ?? '';
    const term = m[2] ?? '';
    const contentStart = m.index;
    const contentEnd = contentStart + content.length;
    lines.push({ content, contentStart, contentEnd, term, termStart: contentEnd, termEnd: contentEnd + term.length });
    pos = contentEnd + term.length;
    if (term === '' || pos > text.length) break;
    if (pos === text.length) {
      lines.push({ content: '', contentStart: text.length, contentEnd: text.length, term: '', termStart: text.length, termEnd: text.length });
      break;
    }
  }
  const fixed = new Set((options.removeFixedLines ?? []).map((x) => x.trim()).filter(Boolean));
  const kept: Array<{ content: string; line: Line; srcContentStart: number; srcContentEnd: number }> = [];
  let inBlankRun = 0;
  for (const line of lines) {
    let content = line.content;
    const srcContentStart = line.contentStart;
    let srcContentEnd = line.contentEnd;
    if (options.trimTrailingSpaces) {
      const trimmed = content.replace(/[ \t\u3000]+$/u, '');
      srcContentEnd = srcContentStart + trimmed.length;
      content = trimmed;
    }
    const trimmed = content.trim();
    if (fixed.size && fixed.has(trimmed)) {
      continue;
    }
    if (
      options.removePageHeadersFooters &&
      (/^第\s*\d+\s*页(?:\s*\/\s*\d+)?$/.test(trimmed) ||
        /^Page\s+\d+(?:\s+of\s+\d+)?$/i.test(trimmed) ||
        /^-\s*\d+\s*-$/.test(trimmed))
    ) {
      continue;
    }
    if (options.removeBlankLines && !trimmed) {
      continue;
    }
    if (!trimmed) {
      if (options.collapseBlankLines) {
        inBlankRun++;
        if (inBlankRun > 1) {
              continue;
        }
      }
    } else {
      inBlankRun = 0;
    }
    kept.push({ content, line, srcContentStart, srcContentEnd });
  }
  // Build cleaned string and spans; newlines are inserted between kept lines like cleanText().
  let cleaned = '';
  const spans: SourceSpan[] = [];
  for (let i = 0; i < kept.length; i++) {
    const item = kept[i]!;
    if (item.content.length > 0) {
      const cleanStart = cleaned.length;
      cleaned += item.content;
      spans.push({
        cleanStart,
        cleanEnd: cleaned.length,
        sourceStart: item.srcContentStart,
        sourceEnd: item.srcContentEnd,
      });
    }
    if (i < kept.length - 1) {
      const cleanStart = cleaned.length;
      cleaned += '\n';
      const srcStart = item.line.termStart;
      const srcEnd = item.line.termEnd > item.line.termStart ? item.line.termEnd : item.srcContentEnd;
      // Map normalized newline to its original terminator range (or zero-width boundary).
      spans.push({ cleanStart, cleanEnd: cleaned.length, sourceStart: srcStart, sourceEnd: Math.max(srcStart, srcEnd) });
    }
  }
  if (cleaned !== base.cleaned) {
    // Fallback: behavior mismatch should never silently corrupt mapping; keep base text with identity if equal length.
    if (base.cleaned.length === text.length)
      return { ...base, spans: [{ cleanStart: 0, cleanEnd: text.length, sourceStart: 0, sourceEnd: text.length }] };
    return { ...base };
  }
  return { ...base, spans };
}

function mapSpanRange(
  spans: readonly SourceSpan[] | undefined,
  cleanStart: number,
  cleanEnd: number,
  fallbackSourceLen: number,
): { sourceStart: number; sourceEnd: number } {
  if (!spans || !spans.length) {
    return {
      sourceStart: Math.max(0, Math.min(fallbackSourceLen, cleanStart)),
      sourceEnd: Math.max(0, Math.min(fallbackSourceLen, cleanEnd)),
    };
  }
  const mapPoint = (offset: number, end: boolean): number => {
    if (offset <= 0) return end ? 0 : 0;
    for (const sp of spans) {
      if (offset >= sp.cleanStart && offset <= sp.cleanEnd) {
        if (sp.cleanEnd === sp.cleanStart) return sp.sourceStart;
        const ratio = (offset - sp.cleanStart) / (sp.cleanEnd - sp.cleanStart);
        return Math.round(sp.sourceStart + ratio * (sp.sourceEnd - sp.sourceStart));
      }
    }
    let prev: SourceSpan | undefined;
    for (const sp of spans) {
      if (sp.cleanEnd <= offset) prev = sp;
      else break;
    }
    if (prev) return prev.sourceEnd;
    return spans[0]?.sourceStart ?? 0;
  };
  const a = mapPoint(cleanStart, false);
  const b = mapPoint(cleanEnd, true);
  return { sourceStart: Math.min(a, b), sourceEnd: Math.max(a, b) };
}

function clipSpansToRange(
  spans: readonly SourceSpan[] | undefined,
  cleanStart: number,
  cleanEnd: number,
  sourceStart: number,
  sourceEnd: number,
): SourceSpan[] | undefined {
  if (!spans?.length) return undefined;
  const out: SourceSpan[] = [];
  for (const sp of spans) {
    if (sp.cleanEnd <= cleanStart || sp.cleanStart >= cleanEnd) continue;
    const c0 = Math.max(sp.cleanStart, cleanStart);
    const c1 = Math.min(sp.cleanEnd, cleanEnd);
    const cLen = sp.cleanEnd - sp.cleanStart;
    const sLen = sp.sourceEnd - sp.sourceStart;
    const map = (c: number) => (cLen <= 0 ? sp.sourceStart : sp.sourceStart + Math.round(((c - sp.cleanStart) / cLen) * sLen));
    const s0 = Math.max(sourceStart, Math.min(sourceEnd, map(c0)));
    const s1 = Math.max(sourceStart, Math.min(sourceEnd, map(c1)));
    if (c1 > c0) out.push({ cleanStart: c0 - cleanStart, cleanEnd: c1 - cleanStart, sourceStart: s0 - sourceStart, sourceEnd: s1 - sourceStart });
  }
  return out;
}

function attachChapterSource(
  chapters: readonly ChapterItem[],
  cleanedText: string,
  spans: readonly SourceSpan[] | undefined,
  rawOriginal: string,
): ChapterItem[] {
  if (!chapters.length) return [...chapters];
  const cleanTotal = cleanedText.length;
  if (chapters.length === 1) {
    const c = chapters[0]!;
    const sourceSpans = spans ? clipSpansToRange(spans, 0, cleanTotal, 0, rawOriginal.length) : undefined;
    return [
      {
        ...c,
        originalText: rawOriginal,
        ...(sourceSpans ? { sourceSpans } : {}),
      },
    ];
  }
  return chapters.map((c) => {
    const bs = c.bodyStart ?? c.sourceStart ?? 0;
    const be = c.bodyEnd ?? c.sourceEnd ?? Math.min(cleanedText.length, bs + c.text.length);
    const mapped = spans?.length
      ? mapSpanRange(spans, bs, Math.min(cleanTotal, be), rawOriginal.length)
      : { sourceStart: bs, sourceEnd: be };
    // Include removed lines within this chapter's source range (between first/last kept span)
    const clipped = spans ? clipSpansToRange(spans, bs, Math.min(cleanTotal, be), 0, rawOriginal.length) : undefined;
    let sourceStart = Math.min(mapped.sourceStart, clipped?.length ? clipped[0]!.sourceStart : mapped.sourceStart);
    let sourceEnd = Math.max(mapped.sourceEnd, clipped?.length ? clipped[clipped.length - 1]!.sourceEnd : mapped.sourceEnd);
    if (!spans?.length) {
      sourceStart = Math.max(0, Math.min(rawOriginal.length, sourceStart));
      sourceEnd = Math.max(sourceStart, Math.min(rawOriginal.length, sourceEnd));
    }
    const originalText = rawOriginal.slice(sourceStart, sourceEnd);
    const sourceSpans = clipped
      ? clipped.map((sp) => ({
          cleanStart: sp.cleanStart,
          cleanEnd: sp.cleanEnd,
          sourceStart: sp.sourceStart - sourceStart,
          sourceEnd: sp.sourceEnd - sourceStart,
        }))
      : undefined;
    return {
      ...c,
      originalText,
      ...(sourceSpans ? { sourceSpans } : {}),
    };
  });
}

export type ChapterItem = {
  id: string;
  title: string;
  text: string;
  originalText: string;
  ignored?: boolean;
  sourceStart?: number;
  sourceEnd?: number;
  /** Optional native-language counterpart and structural/manual alignment links (stored per chapter). */
  nativeText?: string;
  nativeOriginalText?: string;
  nativeSourceSpans?: readonly SourceSpan[];
  /** Compact cleaned-range → immutable original-source range map (never overwrites originalText). */
  sourceSpans?: readonly SourceSpan[];
  /** Body range in the detected/cleaned input text (used to map immutable original slices). */
  bodyStart?: number;
  bodyEnd?: number;
  alignments?: AlignmentLink[];
  /** Marker allowing exact reversible merge of split halves. */
  splitFrom?: string;
};

export type ChapterDetectionMode = 'auto' | 'line' | 'blank' | 'manual';

const CHAPTER_PATTERNS: readonly RegExp[] = [
  /^第\s*[0-9零一二三四五六七八九十百千万两〇]+\s*[章节回卷部集篇].*$/u,
  /^(序章|楔子|引子|尾声|后记|番外|终章|前言|序言)(?:\s*[：:·.\-]?\s*.*)?$/u,
  /^(Chapter|CHAPTER)\s+(?:\d+|[IVXLCDM]+|[A-Za-z]+)\b.*$/u,
  /^(Part|PART)\s+(?:\d+|[IVXLCDM]+|[A-Za-z]+)\b.*$/u,
  /^(Prologue|Epilogue|PROLOGUE|EPILOGUE)(?:\s*[：:.\-]?\s*.*)?$/u,
];

function isChapterHeading(line: string): boolean {
  const t = line.trim();
  if (!t || t.length > 80) return false;
  if (/^[0-9]+[.、)．]?\s*\S*$/.test(t) && !/^(Chapter|CHAPTER|Part|PART)\b/.test(t)) return false;
  return CHAPTER_PATTERNS.some((re) => re.test(t));
}

function headingTitle(line: string): string {
  return line.trim().replace(/\s+/g, ' ').slice(0, 120);
}

export type ChapterDetectionResult = Readonly<{
  chapters: readonly ChapterItem[];
  warnings: readonly string[];
  mode: ChapterDetectionMode;
}>;

/** Detect chapters conservatively; arbitrary numeric body lines are never treated as headings. */
export function detectChapters(
  text: string,
  options: Readonly<{ mode?: ChapterDetectionMode; manualBoundaries?: readonly number[]; defaultTitle?: string }> = {},
): ChapterDetectionResult {
  const mode = options.mode ?? 'auto';
  const warnings: string[] = [];
  const mk = (title: string, body: string, sourceStart: number, sourceEnd: number, idx: number): ChapterItem => ({
    id: `ch-${idx + 1}`,
    title,
    text: body,
    originalText: body,
    sourceStart,
    sourceEnd,
    bodyStart: sourceStart,
    bodyEnd: sourceEnd,
  });
  if (mode === 'line') {
    const chapters: ChapterItem[] = [];
    let offset = 0;
    for (const line of text.split('\n')) {
      const start = offset;
      offset += line.length + 1;
      if (!line.trim()) continue;
      chapters.push(mk(headingTitle(line).slice(0, 40) || `Chapter ${chapters.length + 1}`, line, start, start + line.length, chapters.length));
    }
    if (!chapters.length) chapters.push(mk(options.defaultTitle || 'Text', text, 0, text.length, 0));
    return { chapters, warnings, mode };
  }
  if (mode === 'blank') {
    const chapters: ChapterItem[] = [];
    const re = /(?:^|\n)([^\n]+(?:\n[^\n]+)*)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const body = m[1]!;
      const lead = m[0].length - body.length;
      if (!body.trim()) continue;
      const first = body.split('\n')[0]!.trim().slice(0, 40);
      chapters.push(mk(first || `Chapter ${chapters.length + 1}`, body, m.index + lead, m.index + lead + body.length, chapters.length));
    }
    if (!chapters.length) chapters.push(mk(options.defaultTitle || 'Text', text, 0, text.length, 0));
    return { chapters, warnings, mode };
  }
  if (mode === 'manual') {
    const raw = [...new Set((options.manualBoundaries ?? [0, text.length]).filter((n) => n >= 0 && n <= text.length))].sort(
      (a, b) => a - b,
    );
    const bounds = raw[0] === 0 ? raw : [0, ...raw];
    if (bounds[bounds.length - 1] !== text.length) bounds.push(text.length);
    const chapters: ChapterItem[] = [];
    for (let i = 0; i < bounds.length - 1; i++) {
      const start = bounds[i]!;
      const end = bounds[i + 1]!;
      if (end <= start) continue;
      const body = text.slice(start, end);
      if (!body.trim()) continue;
      const first = body.trim().split('\n')[0]!.slice(0, 40);
      chapters.push(mk(first || `Chapter ${chapters.length + 1}`, body, start, end, chapters.length));
    }
    if (!chapters.length) chapters.push(mk(options.defaultTitle || 'Text', text, 0, text.length, 0));
    return { chapters, warnings, mode };
  }
  // auto
  const lines = text.split('\n');
  const headings: Array<{ lineIndex: number; title: string; start: number }> = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isChapterHeading(line)) headings.push({ lineIndex: i, title: headingTitle(line), start: offset });
    offset += line.length + 1;
  }
  if (!headings.length) {
    warnings.push('no_chapter_headings_detected');
    return { chapters: [mk(options.defaultTitle || 'Text', text, 0, text.length, 0)], warnings, mode };
  }
  const chapters: ChapterItem[] = [];
  if (headings[0]!.start > 0) {
    const preface = text.slice(0, headings[0]!.start);
    if (preface.trim()) {
      chapters.push(mk('Preface', preface, 0, headings[0]!.start, chapters.length));
      warnings.push('preface_before_first_heading');
    }
  }
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]!;
    const start = h.start;
    const end = i + 1 < headings.length ? headings[i + 1]!.start : text.length;
    const raw = text.slice(start, end);
    const body = raw.replace(/^[^\n]*\n?/, '').replace(/^\n+/, '');
    const bodyStart = start + (raw.length - body.length);
    // Keep original chapter body (without heading line) like other modes; heading is preserved in title.
    chapters.push({
      id: `ch-${chapters.length + 1}`,
      title: h.title,
      text: body,
      originalText: body,
      sourceStart: start,
      sourceEnd: end,
      bodyStart,
      bodyEnd: end,
    });
  }
  if (!chapters.length) chapters.push(mk(options.defaultTitle || 'Text', text, 0, text.length, 0));
  return { chapters, warnings, mode };
}

export function renumberChapters(chapters: readonly ChapterItem[]): ChapterItem[] {
  return chapters.map((c, i) => ({ ...c, id: `ch-${i + 1}` }));
}
export function updateChapterTitle(chapters: readonly ChapterItem[], index: number, title: string): ChapterItem[] {
  return chapters.map((c, i) => (i === index ? { ...c, title: title.trim().slice(0, 160) || c.title } : c));
}
export function ignoreChapter(chapters: readonly ChapterItem[], index: number, ignored: boolean): ChapterItem[] {
  return chapters.map((c, i) => (i === index ? { ...c, ignored } : c));
}
export function reorderChapters(chapters: readonly ChapterItem[], from: number, to: number): ChapterItem[] {
  if (from < 0 || from >= chapters.length || to < 0 || to >= chapters.length || from === to) return [...chapters];
  const out = [...chapters];
  const [item] = out.splice(from, 1);
  out.splice(to, 0, item!);
  return renumberChapters(out);
}
function splitSide(
  text: string,
  originalText: string,
  spans: readonly SourceSpan[] | undefined,
  cut: number,
): { textLeft: string; textRight: string; origLeft: string; origRight: string; spansLeft?: SourceSpan[]; spansRight?: SourceSpan[] } {
  const cleanLen = text.length;
  const origLen = originalText.length;
  const sourceCut =
    spans && spans.length
      ? mapSpanRange(spans, cut, cut, origLen).sourceStart
      : originalText === text
        ? cut
        : Math.max(0, Math.min(origLen, Math.round((cut / Math.max(1, cleanLen)) * origLen)));
  const clampedCut = Math.max(1, Math.min(cleanLen - 1, cut));
  const origLeft = originalText.slice(0, sourceCut);
  const origRight = originalText.slice(sourceCut);
  const spansLeft = spans?.length
    ? clipSpansToRange(spans, 0, clampedCut, 0, sourceCut)
    : undefined;
  const spansRight = spans?.length
    ? clipSpansToRange(spans, clampedCut, cleanLen, sourceCut, origLen)
    : undefined;
  return {
    textLeft: text.slice(0, clampedCut),
    textRight: text.slice(clampedCut),
    origLeft,
    origRight,
    ...(spansLeft ? { spansLeft } : {}),
    ...(spansRight ? { spansRight } : {}),
  };
}

export type SplitChapterResult =
  | Readonly<{ ok: true; chapters: ChapterItem[]; pendingRelink: boolean }>
  | Readonly<{ ok: false; error: Readonly<{ code: string; detail?: string }> }>;

function trustedNativeCut(chapter: ChapterItem, targetCut: number): number | undefined {
  const links = chapter.alignments ?? [];
  if (!links.length || !chapter.nativeText) return undefined;
  // A trusted cut must coincide with a confirmed/high-confidence link boundary and not split any link.
  for (const l of links) {
    if (l.status !== 'confirmed' || l.confidence !== 'high') continue;
    if (l.targetEnd === targetCut && l.nativeEnd !== null && l.nativeEnd > 0 && l.nativeEnd < chapter.nativeText.length) {
      if (!links.some((x) => x.targetStart < targetCut && x.targetEnd > targetCut))
        return l.nativeEnd;
    }
    if (l.targetStart === targetCut && l.nativeStart !== null && l.nativeStart > 0 && l.nativeStart < chapter.nativeText.length) {
      if (!links.some((x) => x.targetStart < targetCut && x.targetEnd > targetCut))
        return l.nativeStart;
    }
  }
  return undefined;
}

/**
 * Split a chapter with immutable source ranges and bilingual alignment remapping.
 * Untrusted bilingual splits are blocked unless the user explicitly supplies a native cut;
 * crossed alignments are dropped (pending relink) while unaffected links keep their confirmed state.
 */
export function splitChapterOperation(
  chapters: readonly ChapterItem[],
  index: number,
  targetCut: number,
  options: Readonly<{ nativeCut?: number; allowPending?: boolean }> = {},
): SplitChapterResult {
  const c = chapters[index];
  if (!c) return { ok: false, error: { code: 'CHAPTER_NOT_FOUND' } };
  const cut = Math.floor(targetCut);
  if (!Number.isFinite(cut) || cut <= 0 || cut >= c.text.length)
    return { ok: false, error: { code: 'INVALID_SPLIT_OFFSET' } };
  const target = splitSide(c.text, c.originalText, c.sourceSpans, cut);
  let nativeCut: number | undefined;
  let nativeSide:
    | ReturnType<typeof splitSide>
    | undefined;
  if (c.nativeText !== undefined) {
    const manual = options.nativeCut !== undefined;
    if (manual) {
      nativeCut = Math.floor(options.nativeCut!);
      if (!Number.isFinite(nativeCut) || nativeCut <= 0 || nativeCut >= c.nativeText.length)
        return { ok: false, error: { code: 'INVALID_NATIVE_SPLIT_OFFSET' } };
    } else {
      nativeCut = trustedNativeCut(c, cut);
      if (nativeCut === undefined)
        return {
          ok: false,
          error: {
            code: 'BILINGUAL_SPLIT_REQUIRES_NATIVE_CUT',
            detail: 'alignment_not_trusted_at_cut',
          },
        };
    }
    nativeSide = splitSide(c.nativeText, c.nativeOriginalText ?? c.nativeText, c.nativeSourceSpans, nativeCut);
  }
  const links = c.alignments ?? [];
  const needTarget = (l: AlignmentLink) => l.targetStart < cut && l.targetEnd > cut;
  const needNative = (l: AlignmentLink) =>
    nativeCut !== undefined &&
    l.nativeStart !== null &&
    l.nativeEnd !== null &&
    l.nativeStart < nativeCut &&
    l.nativeEnd > nativeCut;
  const crossing = (l: AlignmentLink) => needTarget(l) || needNative(l);
  // If a link is partially before/after in a mismatched way (e.g., target left but native right), treat crossing.
  const mismatched = (l: AlignmentLink): boolean => {
    if (nativeCut === undefined) return false;
    const tLeft = l.targetEnd <= cut;
    const tRight = l.targetStart >= cut;
    const nLeft = l.nativeEnd !== null && l.nativeEnd <= nativeCut;
    const nRight = l.nativeStart !== null && l.nativeStart >= nativeCut;
    return !((tLeft && nLeft) || (tRight && nRight));
  };
  const affected = links.filter((l) => crossing(l) || mismatched(l));
  if (affected.length > 0 && options.nativeCut === undefined && !options.allowPending)
    return { ok: false, error: { code: 'ALIGNMENT_CROSSES_SPLIT', detail: affected.map((l) => l.id).join(',') } };
  const leftLinks: AlignmentLink[] = [];
  const rightLinks: AlignmentLink[] = [];
  for (const l of links) {
    if (affected.includes(l)) continue;
    if (l.targetEnd <= cut && (nativeCut === undefined || (l.nativeEnd !== null && l.nativeEnd <= nativeCut))) {
      leftLinks.push(l);
    } else if (
      l.targetStart >= cut &&
      (nativeCut === undefined || (l.nativeStart !== null && l.nativeStart >= nativeCut))
    ) {
      rightLinks.push({
        ...l,
        targetStart: l.targetStart - cut,
        targetEnd: l.targetEnd - cut,
        nativeStart: l.nativeStart !== null && nativeCut !== undefined ? l.nativeStart - nativeCut : l.nativeStart,
        nativeEnd: l.nativeEnd !== null && nativeCut !== undefined ? l.nativeEnd - nativeCut : l.nativeEnd,
      });
    }
  }
  const leftTitle = c.title;
  const splitFrom = c.splitFrom ?? c.id;
  const left: ChapterItem = {
    ...c,
    id: `${c.id}-a`,
    splitFrom,
    title: leftTitle,
    text: target.textLeft,
    originalText: target.origLeft,
    ...(target.spansLeft ? { sourceSpans: target.spansLeft } : {}),
    ...(c.nativeText !== undefined && nativeSide
      ? {
          nativeText: nativeSide.textLeft,
          nativeOriginalText: nativeSide.origLeft,
          ...(nativeSide.spansLeft ? { nativeSourceSpans: nativeSide.spansLeft } : {}),
        }
      : {}),
    alignments: leftLinks,
  };
  const right: ChapterItem = {
    ...c,
    id: `${c.id}-b`,
    splitFrom,
    title: `${c.title} (2)`,
    text: target.textRight,
    originalText: target.origRight,
    ...(target.spansRight ? { sourceSpans: target.spansRight } : {}),
    ...(c.nativeText !== undefined && nativeSide
      ? {
          nativeText: nativeSide.textRight,
          nativeOriginalText: nativeSide.origRight,
          ...(nativeSide.spansRight ? { nativeSourceSpans: nativeSide.spansRight } : {}),
        }
      : {}),
    alignments: rightLinks,
  };
  const out = chapters.map((x, i) => (i === index ? left : x));
  out.splice(index + 1, 0, right);
  return { ok: true, chapters: renumberChapters(out), pendingRelink: affected.length > 0 };
}

export function splitChapter(chapters: readonly ChapterItem[], index: number, charOffsetInChapter: number): ChapterItem[] {
  const res = splitChapterOperation(chapters, index, charOffsetInChapter);
  if (!res.ok) throw Error(res.error.code);
  return res.chapters;
}

export type MergeChapterResult =
  | Readonly<{ ok: true; chapters: ChapterItem[] }>
  | Readonly<{ ok: false; error: Readonly<{ code: string }> }>;

export function mergeChaptersOperation(chapters: readonly ChapterItem[], index: number): MergeChapterResult {
  if (index < 0 || index + 1 >= chapters.length) return { ok: false, error: { code: 'CHAPTER_NOT_FOUND' } };
  const a = chapters[index]!;
  const b = chapters[index + 1]!;
  const aHasNative = a.nativeText !== undefined;
  const bHasNative = b.nativeText !== undefined;
  if (aHasNative !== bHasNative) return { ok: false, error: { code: 'BILINGUAL_NATIVE_MISMATCH' } };
  const reversible = a.splitFrom !== undefined && a.splitFrom === b.splitFrom;
  const sepTarget = reversible || a.text.endsWith('\n') || !a.text ? '' : '\n';
  const targetText = a.text + sepTarget + b.text;
  const tShift = targetText.length - b.text.length;
  const targetOriginal = a.originalText + sepTarget + b.originalText;
  const tOrigShift = targetOriginal.length - b.originalText.length;
  const mergeSpans = (
    aSpans: readonly SourceSpan[] | undefined,
    bSpans: readonly SourceSpan[] | undefined,
    cleanShift: number,
    origShift: number,
  ): SourceSpan[] | undefined => {
    if (!aSpans && !bSpans) return undefined;
    return [
      ...(aSpans ?? []),
      ...(bSpans ?? []).map((sp) => ({
        cleanStart: sp.cleanStart + cleanShift,
        cleanEnd: sp.cleanEnd + cleanShift,
        sourceStart: sp.sourceStart + origShift,
        sourceEnd: sp.sourceEnd + origShift,
      })),
    ];
  };
  const sourceSpans = mergeSpans(a.sourceSpans, b.sourceSpans, tShift, tOrigShift);
  let nativeText: string | undefined;
  let nativeOriginalText: string | undefined;
  let nativeSourceSpans: SourceSpan[] | undefined;
  let nShift = 0;
  if (aHasNative && bHasNative) {
    const sepNative = reversible || a.nativeText!.endsWith('\n') || !a.nativeText ? '' : '\n';
    nativeText = a.nativeText! + sepNative + b.nativeText!;
    nShift = nativeText.length - b.nativeText!.length;
    const aNatOrig = a.nativeOriginalText ?? a.nativeText!;
    const bNatOrig = b.nativeOriginalText ?? b.nativeText!;
    nativeOriginalText = aNatOrig + sepNative + bNatOrig;
    const nOrigShift = nativeOriginalText.length - bNatOrig.length;
    nativeSourceSpans = mergeSpans(a.nativeSourceSpans, b.nativeSourceSpans, nShift, nOrigShift);
  }
  const alignments = [
    ...(a.alignments ?? []),
    ...(b.alignments ?? []).map((l) => ({
      ...l,
      targetStart: l.targetStart + tShift,
      targetEnd: l.targetEnd + tShift,
      nativeStart: l.nativeStart !== null ? l.nativeStart + nShift : null,
      nativeEnd: l.nativeEnd !== null ? l.nativeEnd + nShift : null,
    })),
  ];
  const merged: ChapterItem = {
    ...a,
    title: a.title,
    text: targetText,
    originalText: targetOriginal,
    ...(sourceSpans ? { sourceSpans } : {}),
    ...(nativeText !== undefined
      ? {
          nativeText,
          ...(nativeOriginalText !== undefined ? { nativeOriginalText } : {}),
          ...(nativeSourceSpans ? { nativeSourceSpans } : {}),
        }
      : {}),
    alignments,
    ...(b.sourceEnd !== undefined ? { sourceEnd: b.sourceEnd } : {}),
  };
  const out = chapters.map((c, i) => (i === index ? merged : c));
  out.splice(index + 1, 1);
  return { ok: true, chapters: renumberChapters(out) };
}

export function mergeChapters(chapters: readonly ChapterItem[], index: number): ChapterItem[] {
  const res = mergeChaptersOperation(chapters, index);
  if (!res.ok) throw Error(res.error.code);
  return res.chapters;
}

export function validateAlignmentLinks(chapter: Pick<ChapterItem, 'text' | 'nativeText' | 'alignments'>): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const l of chapter.alignments ?? []) {
    if (!l.id || ids.has(l.id)) errors.push('DUPLICATE_ALIGNMENT_ID');
    ids.add(l.id);
    if (!Number.isInteger(l.targetStart) || !Number.isInteger(l.targetEnd) || l.targetStart < 0 || l.targetEnd < l.targetStart || l.targetEnd > chapter.text.length)
      errors.push('TARGET_RANGE_OUT_OF_BOUNDS');
    if (l.nativeStart === null || l.nativeEnd === null) {
      if (l.nativeStart !== l.nativeEnd) errors.push('NATIVE_RANGE_INVALID');
      if (l.nativeStart !== null || l.nativeEnd !== null) errors.push('NATIVE_RANGE_INVALID');
    } else {
      if (!chapter.nativeText) errors.push('NATIVE_TEXT_MISSING');
      else if (!Number.isInteger(l.nativeStart) || !Number.isInteger(l.nativeEnd) || l.nativeStart < 0 || l.nativeEnd < l.nativeStart || l.nativeEnd > chapter.nativeText.length)
        errors.push('NATIVE_RANGE_OUT_OF_BOUNDS');
    }
  }
  return errors;
}

export function restoreOriginalChapter(chapters: readonly ChapterItem[], index: number): ChapterItem[] {
  return chapters.map((c, i) => {
    if (i !== index) return c;
    const nextText = c.originalText;
    const hasNative = c.nativeText !== undefined;
    const nextNative = hasNative ? (c.nativeOriginalText ?? c.nativeText) : undefined;
    const changed = nextText !== c.text || (hasNative && nextNative !== c.nativeText);
    const rest: ChapterItem = { ...c, text: nextText, alignments: changed ? [] : (c.alignments ?? []) };
    const rawRest = rest as unknown as Record<string, unknown>;
    delete rawRest.sourceSpans;
    delete rawRest.bodyStart;
    delete rawRest.bodyEnd;
    if (hasNative && nextNative !== undefined) {
      rest.nativeText = nextNative;
      delete rawRest.nativeSourceSpans;
    }
    return rest;
  });
}
export function cleanupChapters(chapters: readonly ChapterItem[], options: CleanupOptions): { chapters: ChapterItem[]; removedLines: number } {
  let removedLines = 0;
  const out = chapters.map((c) => {
    // Original source text is immutable: derive cleaned text + span map relative to original.
    const raw = c.originalText;
    const r = cleanTextMapped(raw, options);
    removedLines += r.removedLines;
    const spans = r.spans;
    const base: ChapterItem = {
      ...c,
      text: r.cleaned,
      originalText: raw,
      ...(spans ? { sourceSpans: spans } : {}),
      // Cleanup may change target offsets; validate alignments and drop out-of-range ones.
      alignments: (c.alignments ?? []).filter(
        (l) =>
          l.targetEnd <= r.cleaned.length &&
          (!c.nativeText || (l.nativeEnd !== null && l.nativeEnd <= c.nativeText.length)),
      ),
    };
    const rawBase = base as unknown as Record<string, unknown>;
    delete rawBase.bodyStart;
    delete rawBase.bodyEnd;
    return base;
  });
  return { chapters: out, removedLines };
}

// ---------------------------------------------------------------------------
// Local sentence segmentation
// ---------------------------------------------------------------------------
export type ParagraphRange = Readonly<{ index: number; start: number; end: number; text: string }>;
export type SentenceRange = Readonly<{
  id: string;
  paragraphIndex: number;
  start: number;
  end: number;
  text: string;
}>;
export type SegmentationResult = Readonly<{
  paragraphs: readonly ParagraphRange[];
  sentences: readonly SentenceRange[];
  segmenter: string;
}>;

export interface SentenceSegmenter {
  readonly id: string;
  segment(text: string, chapterId: string): SegmentationResult;
}

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'e.g', 'i.e', 'no', 'fig', 'vol', 'ch', 'inc', 'ltd', 'co', 'mt', 'ft',
]);
const CHINESE_CLOSERS = new Set(['”', '’', '」', '』', '）', '】', '》', '〕', '］']);
const ENGLISH_TERMINATORS = new Set(['.', '!', '?']);
const CHINESE_TERMINATORS = new Set(['。', '！', '？', '；', '…']);

function isCjkChar(ch: string): boolean {
  const c = ch.codePointAt(0)!;
  return (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf);
}
function isLatinLetter(ch: string): boolean {
  return /[A-Za-z]/.test(ch);
}

function nextNonSpace(text: string, from: number): number {
  let i = from;
  while (i < text.length && /[ \t]/.test(text[i]!)) i++;
  return i;
}

function isAbbreviationAt(text: string, dotIndex: number, sentenceStart: number): boolean {
  let i = dotIndex - 1;
  while (i >= sentenceStart && /[A-Za-z.]/.test(text[i]!)) i--;
  const word = text.slice(i + 1, dotIndex).toLowerCase().replace(/^[^a-z]+/, '');
  if (ABBREVIATIONS.has(word)) return true;
  // single-letter initial like "J. K."
  if (/^[a-z]$/.test(word) && dotIndex > sentenceStart + 1) return true;
  return false;
}

function splitSentencesInParagraph(text: string, pStart: number, pEnd: number, paragraphIndex: number, chapterId: string): SentenceRange[] {
  const out: SentenceRange[] = [];
  const raw = text.slice(pStart, pEnd);
  let start = 0;
  let i = 0;
  const push = (endLocal: number) => {
    let a = start;
    let b = endLocal;
    while (a < b && /\s/.test(raw[a]!)) a++;
    // keep leading spaces attached to previous sentence? Trim boundary whitespace for display but preserve offsets; we attach trailing whitespace to same sentence to cover full range.
    while (b > a && /\s/.test(raw[b - 1]!)) b--;
    if (b > a) {
      const s = pStart + a;
      const e = pStart + b;
      out.push({
        id: `${chapterId}:s${out.length}:${s}`,
        paragraphIndex,
        start: s,
        end: e,
        text: text.slice(s, e),
      });
    }
    start = endLocal;
  };
  while (i < raw.length) {
    const ch = raw[i]!;
    if (CHINESE_TERMINATORS.has(ch)) {
      let end = i + 1;
      while (end < raw.length && (CHINESE_TERMINATORS.has(raw[end]!) || raw[end] === '~' || raw[end] === '～')) end++;
      while (end < raw.length && CHINESE_CLOSERS.has(raw[end]!)) end++;
      push(end);
      i = end;
      continue;
    }
    if (ENGLISH_TERMINATORS.has(ch)) {
      if (ch === '.') {
        // ellipsis "..."
        if (raw[i + 1] === '.' && raw[i + 2] === '.') {
          let end = i + 3;
          while (end < raw.length && raw[end] === '.') end++;
          while (end < raw.length && (raw[end] === '"' || raw[end] === "'" || raw[end] === '”' || raw[end] === '’')) end++;
          push(end);
          i = end;
          continue;
        }
        // decimal 3.14
        if (i > 0 && i + 1 < raw.length && /\d/.test(raw[i - 1]!) && /\d/.test(raw[i + 1]!)) {
          i++;
          continue;
        }
        if (isAbbreviationAt(raw, i, 0)) {
          i++;
          continue;
        }
      }
      let end = i + 1;
      while (end < raw.length && ENGLISH_TERMINATORS.has(raw[end]!)) end++;
      while (end < raw.length && (raw[end] === '"' || raw[end] === "'" || raw[end] === '”' || raw[end] === '’' || raw[end] === ')' || raw[end] === ']')) end++;
      const after = nextNonSpace(raw, end);
      if (after >= raw.length) {
        push(raw.length);
        i = raw.length;
        break;
      }
      const nextChar = raw[after]!;
      // When followed by CJK text, punctuation may not end an English sentence inside mixed text; still treat .!? as boundary if space or CJK follows.
      if (end === i + 1 && ch === '.' && after < raw.length && isLatinLetter(raw[after - 1] ?? '') && /[a-z]/.test(nextChar)) {
        // "Mr." etc handled; lowercase word after standalone dot in abbreviations unlikely; treat as boundary if next uppercase? continue.
      }
      push(end);
      i = end;
      continue;
    }
    i++;
  }
  if (start < raw.length) {
    push(raw.length);
  }
  return out;
}

/** Local deterministic basic segmenter; preserves every character and original offsets. */
export const localBasicSegmenter: SentenceSegmenter = {
  id: 'local-basic-v1',
  segment(text: string, chapterId: string): SegmentationResult {
    const paragraphs: ParagraphRange[] = [];
    const sentences: SentenceRange[] = [];
    // Paragraphs separated by blank lines, or single newlines when no blank lines? Use newline blocks to preserve dialogue lines as paragraphs.
    const re = /[^\n]+/g;
    let m: RegExpExecArray | null;
    let pIndex = 0;
    while ((m = re.exec(text))) {
      const pStart = m.index;
      const pEnd = m.index + m[0].length;
      paragraphs.push({ index: pIndex, start: pStart, end: pEnd, text: m[0] });
      sentences.push(...splitSentencesInParagraph(text, pStart, pEnd, pIndex, chapterId));
      pIndex++;
    }
    return { paragraphs, sentences, segmenter: this.id };
  },
};

export function segmentChapter(
  text: string,
  chapterId: string,
  segmenter: SentenceSegmenter = localBasicSegmenter,
): SegmentationResult {
  return segmenter.segment(text, chapterId);
}

/**
 * Windowed sentinel segmentation for large single chapters: returns only the requested slice
 * as paragraphs/sentences with chapter-absolute offsets.
 */
export function segmentWindow(
  text: string,
  chapterId: string,
  startOffset: number,
  maxChars: number,
  segmenter: SentenceSegmenter = localBasicSegmenter,
): { start: number; end: number; hasMore: boolean; result: SegmentationResult } {
  const total = text.length;
  const start = Math.max(0, Math.min(total, Math.floor(startOffset)));
  let end = Math.min(total, start + Math.max(200, maxChars));
  if (end < total) {
    // extend to a natural paragraph/sentence boundary within +50% maxChars
    const limit = Math.min(total, start + Math.max(200, maxChars) * 2);
    let candidate = -1;
    for (let i = end; i < limit; i++) {
      if (text[i] === '\n' || CHINESE_TERMINATORS.has(text[i]!) || (text[i] === '.' && /\s/.test(text[i + 1] ?? ' '))) {
        candidate = i + 1;
        break;
      }
    }
    if (candidate > start) end = candidate;
  }
  const slice = text.slice(start, end);
  const local = segmenter.segment(slice, chapterId);
  const shift = (r: { start: number; end: number }) => ({ ...r, start: r.start + start, end: r.end + start });
  return {
    start,
    end,
    hasMore: end < total,
    result: {
      segmenter: local.segmenter,
      paragraphs: local.paragraphs.map((p) => ({ index: p.index, ...shift(p), text: text.slice(p.start + start, p.end + start) })),
      sentences: local.sentences.map((s) => ({
        ...s,
        id: `${chapterId}:w${start}:${s.id}`,
        ...shift(s),
        text: text.slice(s.start + start, s.end + start),
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// Bilingual alignment
// ---------------------------------------------------------------------------
export type AlignmentConfidence = 'high' | 'medium' | 'low' | 'unconfirmed';
export type AlignmentLink = {
  id: string;
  targetStart: number;
  targetEnd: number;
  nativeStart: number | null;
  nativeEnd: number | null;
  confidence: AlignmentConfidence;
  status: 'pending' | 'confirmed';
  source: 'alternating-structure' | 'two-files-structure' | 'manual';
};

export type BilingualParseResult = Readonly<{
  blocks: readonly string[];
  warnings: readonly string[];
}>;

export type BilingualImportInput = Readonly<{
  targetText?: string;
  nativeText?: string;
  bilingualText?: string;
  order?: 'target-first' | 'native-first';
  targetLanguage: string;
  nativeLanguage: string;
}>;

export type BilingualImportResult = Readonly<{
  targetText: string;
  nativeText: string;
  targetBlocks: readonly string[];
  nativeBlocks: readonly string[];
  blockPairs: readonly Readonly<{ target: number; native: number }>[];
  unpairedTarget: readonly number[];
  unpairedNative: readonly number[];
  warnings: readonly string[];
}>;

export function guessScriptLanguage(text: string): 'zh' | 'en' | 'mixed' | 'other' {
  let cjk = 0;
  let latin = 0;
  for (const ch of text) {
    if (isCjkChar(ch)) cjk++;
    else if (isLatinLetter(ch)) latin++;
  }
  if (cjk === 0 && latin === 0) return 'other';
  if (cjk > latin * 2) return 'zh';
  if (latin > cjk * 2) return 'en';
  return 'mixed';
}

function splitBilingualBlocks(text: string): string[] {
  const blocks: string[] = [];
  const paragraphs = text.replace(/\r\n?/g, '\n').split(/\n\s*\n/);
  for (const para of paragraphs) {
    const lines = para.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    if (lines.length === 1) blocks.push(lines[0]!);
    else {
      // Preserve paired lines when alternating bilingual text has one sentence per line.
      for (const l of lines) blocks.push(l);
    }
  }
  return blocks;
}

/** Parse alternating bilingual text or two independent files; structural pairing is unconfirmed. */
export function parseBilingualImport(input: BilingualImportInput): BilingualImportResult {
  const warnings: string[] = [];
  if (input.nativeText !== undefined) {
    const tBlocks = splitBilingualBlocks(input.targetText ?? '');
    const nBlocks = splitBilingualBlocks(input.nativeText);
    const pairs: Array<{ target: number; native: number }> = [];
    const min = Math.min(tBlocks.length, nBlocks.length);
    for (let i = 0; i < min; i++) pairs.push({ target: i, native: i });
    if (tBlocks.length !== nBlocks.length)
      warnings.push('block_count_mismatch_structural_pairing_unconfirmed');
    return {
      targetText: input.targetText ?? '',
      nativeText: input.nativeText,
      targetBlocks: tBlocks,
      nativeBlocks: nBlocks,
      blockPairs: pairs,
      unpairedTarget: tBlocks.map((_, i) => i).slice(min),
      unpairedNative: nBlocks.map((_, i) => i).slice(min),
      warnings,
    };
  }
  const blocks = splitBilingualBlocks(input.bilingualText ?? input.targetText ?? '');
  const targetBlocks: string[] = [];
  const nativeBlocks: string[] = [];
  const pairs: Array<{ target: number; native: number }> = [];
  const unpairedTarget: number[] = [];
  const unpairedNative: number[] = [];
  const firstIsNative = input.order === 'native-first';
  let i = 0;
  while (i < blocks.length) {
    const a = blocks[i]!;
    const b = blocks[i + 1];
    if (b !== undefined) {
      const la = guessScriptLanguage(a);
      const lb = guessScriptLanguage(b);
      if (la !== 'other' && lb !== 'other' && la !== lb && la !== 'mixed' && lb !== 'mixed') {
        const aIsTarget = firstIsNative ? la !== 'zh' && false : true;
        void aIsTarget;
        // Determine which block is target by order flag; if order unspecified default first target.
        const targetBlock = firstIsNative ? b : a;
        const nativeBlock = firstIsNative ? a : b;
        targetBlocks.push(targetBlock);
        nativeBlocks.push(nativeBlock);
        pairs.push({ target: targetBlocks.length - 1, native: nativeBlocks.length - 1 });
        i += 2;
        continue;
      }
    }
    const l = guessScriptLanguage(a);
    // unpaired block: decide side by language/order heuristics only for non-mixed; otherwise target default.
    if (l === 'mixed') {
      warnings.push('mixed_or_uncertain_bilingual_block');
    }
    if (firstIsNative && l === 'zh') {
      nativeBlocks.push(a);
      unpairedNative.push(nativeBlocks.length - 1);
    } else if (l === 'zh' && !firstIsNative) {
      nativeBlocks.push(a);
      unpairedNative.push(nativeBlocks.length - 1);
    } else {
      targetBlocks.push(a);
      unpairedTarget.push(targetBlocks.length - 1);
    }
    i++;
  }
  warnings.push('structural_pairing_requires_confirmation');
  return {
    targetText: targetBlocks.join('\n\n'),
    nativeText: nativeBlocks.join('\n\n'),
    targetBlocks,
    nativeBlocks,
    blockPairs: pairs,
    unpairedTarget,
    unpairedNative,
    warnings,
  };
}

export function buildAlignmentLinks(
  targetText: string,
  nativeText: string,
  targetBlocks: readonly string[],
  nativeBlocks: readonly string[],
  blockPairs: readonly Readonly<{ target: number; native: number }>[],
  chapterId: string,
): AlignmentLink[] {
  const tSeg = localBasicSegmenter.segment(targetText, `${chapterId}:t`);
  const nSeg = localBasicSegmenter.segment(nativeText, `${chapterId}:n`);
  const blockRange = (text: string, blocks: readonly string[], index: number) => {
    let cursor = 0;
    for (let i = 0; i < index; i++) {
      const pos = text.indexOf(blocks[i]!, cursor);
      if (pos >= 0) cursor = pos + blocks[i]!.length;
    }
    const start = text.indexOf(blocks[index]!, cursor);
    if (start < 0) return { start: 0, end: 0 };
    return { start, end: start + blocks[index]!.length };
  };
  const tSentencesIn = (s: number, e: number) =>
    tSeg.sentences.filter((x) => x.end > s && x.start < e);
  const nSentencesIn = (s: number, e: number) =>
    nSeg.sentences.filter((x) => x.end > s && x.start < e);
  const links: AlignmentLink[] = [];
  let id = 0;
  for (const pair of blockPairs) {
    const tb = blockRange(targetText, targetBlocks, pair.target);
    const nb = blockRange(nativeText, nativeBlocks, pair.native);
    if (tb.end <= tb.start || nb.end <= nb.start) continue;
    const ts = tSentencesIn(tb.start, tb.end);
    const ns = nSentencesIn(nb.start, nb.end);
    if (ts.length && ns.length && ts.length === ns.length) {
      for (let i = 0; i < ts.length; i++) {
        links.push({
          id: `${chapterId}:al${++id}`,
          targetStart: ts[i]!.start,
          targetEnd: ts[i]!.end,
          nativeStart: ns[i]!.start,
          nativeEnd: ns[i]!.end,
          confidence: 'unconfirmed',
          status: 'pending',
          source: 'alternating-structure',
        });
      }
    } else {
      links.push({
        id: `${chapterId}:al${++id}`,
        targetStart: tb.start,
        targetEnd: tb.end,
        nativeStart: nb.start,
        nativeEnd: nb.end,
        confidence: ts.length !== ns.length ? 'low' : 'unconfirmed',
        status: 'pending',
        source: 'alternating-structure',
      });
    }
  }
  return links;
}

export function confirmAlignmentLinks(links: readonly AlignmentLink[], id?: string): AlignmentLink[] {
  return links.map((l) => (!id || l.id === id ? { ...l, status: 'confirmed', confidence: 'high' } : l));
}
export function unlinkAlignment(links: readonly AlignmentLink[], id: string): AlignmentLink[] {
  return links.filter((l) => l.id !== id);
}
export function relinkAlignment(
  links: readonly AlignmentLink[],
  target: Readonly<{ start: number; end: number }>,
  native: Readonly<{ start: number; end: number }>,
  chapterId: string,
): AlignmentLink[] {
  const next: AlignmentLink = {
    id: `${chapterId}:al-manual-${links.length + 1}`,
    targetStart: target.start,
    targetEnd: target.end,
    nativeStart: native.start,
    nativeEnd: native.end,
    confidence: 'unconfirmed',
    status: 'pending',
    source: 'manual',
  };
  return [...links.filter((l) => !(l.targetStart < target.end && l.targetEnd > target.start)), next];
}
export function mergeAlignmentLinks(
  links: readonly AlignmentLink[],
  aId: string,
  bId: string,
  chapterId: string,
): AlignmentLink[] {
  const a = links.find((l) => l.id === aId);
  const b = links.find((l) => l.id === bId);
  if (!a || !b) return [...links];
  const targetStart = Math.min(a.targetStart, b.targetStart);
  const targetEnd = Math.max(a.targetEnd, b.targetEnd);
  const nativeStarts = [a.nativeStart, b.nativeStart].filter((x): x is number => x !== null);
  const nativeEnds = [a.nativeEnd, b.nativeEnd].filter((x): x is number => x !== null);
  const merged: AlignmentLink = {
    id: `${chapterId}:al-merged-${links.length + 1}`,
    targetStart,
    targetEnd,
    nativeStart: nativeStarts.length ? Math.min(...nativeStarts) : null,
    nativeEnd: nativeEnds.length ? Math.max(...nativeEnds) : null,
    confidence: 'low',
    status: 'pending',
    source: 'manual',
  };
  return [...links.filter((l) => l.id !== aId && l.id !== bId), merged];
}
export function splitAlignmentLink(
  links: readonly AlignmentLink[],
  id: string,
  splitOffset: number,
  chapterId: string,
): AlignmentLink[] {
  const link = links.find((l) => l.id === id);
  if (!link) return [...links];
  if (splitOffset <= link.targetStart || splitOffset >= link.targetEnd) return [...links];
  const a: AlignmentLink = { ...link, id: `${link.id}-a`, targetEnd: splitOffset, status: 'pending', confidence: 'low', source: 'manual' };
  const b: AlignmentLink = {
    ...link,
    id: `${chapterId}:al-split-${links.length + 1}`,
    targetStart: splitOffset,
    nativeStart: link.nativeStart,
    nativeEnd: link.nativeEnd,
    status: 'pending',
    confidence: 'low',
    source: 'manual',
  };
  return [...links.filter((l) => l.id !== id), a, b];
}

/** Compute the minimal changed range between two texts (for localized invalidation). */
export function computeChangeRange(
  oldText: string,
  newText: string,
): { start: number; oldEnd: number; newEnd: number; changed: boolean } {
  if (oldText === newText) return { start: 0, oldEnd: oldText.length, newEnd: newText.length, changed: false };
  let prefix = 0;
  const maxPrefix = Math.min(oldText.length, newText.length);
  while (prefix < maxPrefix && oldText[prefix] === newText[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < oldText.length - prefix &&
    suffix < newText.length - prefix &&
    oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
  )
    suffix++;
  return {
    start: prefix,
    oldEnd: oldText.length - suffix,
    newEnd: newText.length - suffix,
    changed: true,
  };
}

export type AlignmentPage = Readonly<{
  items: readonly Readonly<{ link: AlignmentLink; index: number }>[];
  offset: number;
  limit: number;
  total: number;
  hasPrev: boolean;
  hasNext: boolean;
}>;

/** Bounded pagination for alignment editing; does not load the whole chapter's links at once. */
export function alignmentPage(
  links: readonly AlignmentLink[],
  offset: number,
  limit = 20,
): AlignmentPage {
  const boundedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const total = links.length;
  const maxOffset = Math.max(0, Math.ceil(total / boundedLimit) - 1) * boundedLimit;
  const off = Math.max(0, Math.min(maxOffset, Math.floor(offset / boundedLimit) * boundedLimit));
  const items = links.slice(off, off + boundedLimit).map((link, i) => ({ link, index: off + i }));
  return {
    items,
    offset: off,
    limit: boundedLimit,
    total,
    hasPrev: off > 0,
    hasNext: off + boundedLimit < total,
  };
}

/** Locate the alignment page containing a target character offset (or nearest link). */
export function alignmentPageForTargetOffset(
  links: readonly AlignmentLink[],
  targetOffset: number,
  limit = 20,
): { pageOffset: number; linkIndex: number } {
  let idx = links.findIndex((l) => l.targetStart <= targetOffset && l.targetEnd >= targetOffset);
  if (idx < 0) {
    idx = links.findIndex((l) => l.targetStart >= targetOffset);
    if (idx < 0) idx = links.length - 1;
  }
  if (idx < 0) return { pageOffset: 0, linkIndex: -1 };
  const boundedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  return { pageOffset: Math.floor(idx / boundedLimit) * boundedLimit, linkIndex: idx };
}

export type AlignmentSearchHit = Readonly<{
  index: number;
  linkId: string;
  targetSnippet: string;
  nativeSnippet: string;
}>;

/** Search alignment links by target/native substring with bounded results. */
export function searchAlignmentLinks(
  links: readonly AlignmentLink[],
  targetText: string,
  nativeText: string | undefined,
  query: string,
  options: Readonly<{ offset?: number; limit?: number }> = {},
): { hits: AlignmentSearchHit[]; offset: number; limit: number; total: number; hasMore: boolean } {
  const q = query.trim().toLowerCase();
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const hits: AlignmentSearchHit[] = [];
  if (!q) return { hits, offset, limit, total: 0, hasMore: false };
  let total = 0;
  for (let i = 0; i < links.length; i++) {
    const l = links[i]!;
    const t = targetText.slice(l.targetStart, l.targetEnd);
    const n =
      nativeText && l.nativeStart !== null && l.nativeEnd !== null
        ? nativeText.slice(l.nativeStart, l.nativeEnd)
        : '';
    if (!t.toLowerCase().includes(q) && !n.toLowerCase().includes(q)) continue;
    if (total >= offset && hits.length < limit)
      hits.push({ index: i, linkId: l.id, targetSnippet: t.slice(0, 80), nativeSnippet: n.slice(0, 80) });
    total++;
  }
  return { hits, offset, limit, total, hasMore: offset + limit < total };
}

/** Bounded target/native sentence window for manual relinking at any chapter position. */
export function boundedSentenceWindow(
  text: string,
  chapterId: string,
  startOffset: number,
  maxChars = 2200,
  segmenter: SentenceSegmenter = localBasicSegmenter,
): { start: number; end: number; hasMore: boolean; sentences: readonly SentenceRange[] } {
  const w = segmentWindow(text, chapterId, startOffset, maxChars, segmenter);
  return { start: w.start, end: w.end, hasMore: w.hasMore, sentences: w.result.sentences };
}

/** Invalidate only alignments overlapping the edited range; unrelated alignments remain. */
export function invalidateAlignmentsForEdit(
  links: readonly AlignmentLink[],
  change: Readonly<{ start: number; oldEnd: number; newEnd: number; changed: boolean }>,
): { kept: AlignmentLink[]; invalidated: number } {
  if (!change.changed) return { kept: [...links], invalidated: 0 };
  const delta = change.newEnd - change.oldEnd;
  const pad = Math.max(0, delta);
  const left = change.start;
  const rightOld = change.oldEnd;
  let invalidated = 0;
  const kept: AlignmentLink[] = [];
  for (const l of links) {
    const overlaps = l.targetStart < rightOld && l.targetEnd > left;
    if (overlaps) {
      invalidated++;
      continue;
    }
    if (l.targetStart >= rightOld && delta !== 0) {
      kept.push({ ...l, targetStart: l.targetStart + delta, targetEnd: l.targetEnd + delta });
    } else if (l.targetEnd <= left) {
      kept.push(l);
    } else {
      // conservative: alignment touching boundary is invalidated
      invalidated++;
    }
  }
  void pad;
  return { kept, invalidated };
}

// ---------------------------------------------------------------------------
// EPUB (no DRM, no scripts/external resources)
// ---------------------------------------------------------------------------
export type EpubLimits = Readonly<{
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  maxPathDepth?: number;
}>;
const EPUB_DEFAULTS: Required<EpubLimits> = {
  maxEntries: 2048,
  maxEntryBytes: 16 * 1024 * 1024,
  maxTotalBytes: 128 * 1024 * 1024,
  maxPathDepth: 12,
};

export type EpubBook = Readonly<{
  title: string;
  author: string;
  language: string;
  chapters: readonly ChapterItem[];
  toc: readonly Readonly<{ title: string; href: string }>[];
  cover?: Readonly<{ path: string; mediaType: string; bytesLength: number; bytes?: Uint8Array }>;
  warnings: readonly string[];
}>;

function u16(view: DataView, o: number) {
  return view.getUint16(o, true);
}
function u32(view: DataView, o: number) {
  return view.getUint32(o, true);
}
function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}
function safeZipPath(path: string, maxDepth: number): string | undefined {
  if (!path || path.startsWith('/') || path.includes('\\') || path.includes('\0')) return undefined;
  const parts = path.split('/');
  if (parts.some((p) => p === '..' || p === '.' || p === '')) return undefined;
  if (parts.length > maxDepth) return undefined;
  return parts.join('/');
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const DS = (globalThis as unknown as { DecompressionStream?: new (format: string) => TransformStream<Uint8Array, Uint8Array> }).DecompressionStream;
  if (!DS) throw Error('DECOMPRESSION_UNAVAILABLE');
  const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(new DS('deflate-raw'));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

function parseZipEntries(bytes: Uint8Array, limits: Required<EpubLimits>): { ok: true; entries: Map<string, { method: number; data: Uint8Array; compressedSize: number; size: number }> } | { ok: false; error: { code: string } } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Find EOCD signature 0x06054b50 from end (max comment 65535).
  let eocd = -1;
  const min = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= min; i--) {
    if (u32(view, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return { ok: false, error: { code: 'CORRUPT_EPUB_EOCD' } };
  const entryCount = u16(view, eocd + 10);
  const cdOffset = u32(view, eocd + 16);
  if (entryCount > limits.maxEntries) return { ok: false, error: { code: 'EPUB_TOO_MANY_ENTRIES' } };
  if (cdOffset > bytes.length) return { ok: false, error: { code: 'CORRUPT_EPUB_CD' } };
  const entries = new Map<string, { method: number; data: Uint8Array; compressedSize: number; size: number }>();
  let pos = cdOffset;
  let total = 0;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > bytes.length || u32(view, pos) !== 0x02014b50)
      return { ok: false, error: { code: 'CORRUPT_EPUB_CD_ENTRY' } };
    const method = u16(view, pos + 10);
    const compressedSize = u32(view, pos + 20);
    const size = u32(view, pos + 24);
    const nameLen = u16(view, pos + 28);
    const extraLen = u16(view, pos + 30);
    const commentLen = u16(view, pos + 32);
    const localOffset = u32(view, pos + 42);
    const name = decodeUtf8(bytes.subarray(pos + 46, pos + 46 + nameLen));
    const isDirectoryEntry = name.endsWith('/');
    const path = safeZipPath(isDirectoryEntry ? name.slice(0, -1) : name, limits.maxPathDepth);
    if (!path) return { ok: false, error: { code: 'EPUB_UNSAFE_PATH' } };
    if (size > limits.maxEntryBytes) return { ok: false, error: { code: 'EPUB_ENTRY_TOO_LARGE' } };
    total += size;
    if (total > limits.maxTotalBytes) return { ok: false, error: { code: 'EPUB_TOO_LARGE' } };
    if (localOffset + 30 > bytes.length || u32(view, localOffset) !== 0x04034b50)
      return { ok: false, error: { code: 'CORRUPT_EPUB_LOCAL' } };
    const lNameLen = u16(view, localOffset + 26);
    const lExtraLen = u16(view, localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compressedSize > bytes.length) return { ok: false, error: { code: 'CORRUPT_EPUB_DATA' } };
    const data = bytes.subarray(dataStart, dataStart + compressedSize);
    if (method !== 0 && method !== 8) return { ok: false, error: { code: 'EPUB_UNSUPPORTED_COMPRESSION' } };
    if (!isDirectoryEntry) entries.set(path, { method, data, compressedSize, size });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return { ok: true, entries };
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (_, d: string) => {
      try {
        return String.fromCodePoint(Number(d));
      } catch {
        return '';
      }
    })
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function attr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(tag);
  return m ? decodeXmlEntities(m[1] ?? m[2] ?? '') : undefined;
}
function stripTags(html: string): string {
  return decodeXmlEntities(html.replace(/<[^>]*>/g, ''));
}
function resolveHref(basePath: string, href: string): string {
  const clean = href.split('#')[0]!;
  const parts = basePath.split('/').slice(0, -1);
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}
function extractXhtml(xhtml: string): { title?: string; text: string } {
  const withoutDanger = xhtml
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, ' ')
    .replace(/<object\b[\s\S]*?<\/object>/gi, ' ');
  const titleMatch = /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(withoutDanger) ?? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(withoutDanger);
  const title = titleMatch ? stripTags(titleMatch[1]!).replace(/\s+/g, ' ').trim().slice(0, 160) : undefined;
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(withoutDanger);
  const body = bodyMatch ? bodyMatch[1]! : withoutDanger;
  const withBreaks = body
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|blockquote|section|article)>/gi, '\n\n')
    .replace(/<(p|div|li|h[1-6]|blockquote|section|article)\b[^>]*>/gi, '');
  const text = decodeXmlEntities(withBreaks.replace(/<[^>]*>/g, ''))
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { ...(title ? { title } : {}), text };
}

/** Parse EPUB without executing scripts or loading external resources; DRM rejected. */
export async function parseEpub(bytes: Uint8Array, limits: EpubLimits = {}): Promise<{ ok: true; value: EpubBook } | { ok: false; error: { code: string } }> {
  const lim = { ...EPUB_DEFAULTS, ...limits };
  if (!(bytes instanceof Uint8Array) || !bytes.length) return { ok: false, error: { code: 'EMPTY_FILE' } };
  const zip = parseZipEntries(bytes, lim);
  if (!zip.ok) return zip;
  const read = async (path: string): Promise<string | undefined> => {
    const e = zip.entries.get(path);
    if (!e) return undefined;
    const data = e.method === 0 ? e.data : await inflateRaw(e.data);
    if (data.length > lim.maxEntryBytes) throw Error('EPUB_ENTRY_TOO_LARGE');
    return decodeUtf8(data);
  };
  try {
    if (zip.entries.has('META-INF/encryption.xml') || zip.entries.has('META-INF/rights.xml'))
      return { ok: false, error: { code: 'DRM_PROTECTED' } };
    const container = await read('META-INF/container.xml');
    if (!container) return { ok: false, error: { code: 'MISSING_CONTAINER' } };
    const rootMatch = /<rootfile\b[^>]*full-path\s*=\s*"([^"]+)"[^>]*>/i.exec(container) ?? /<rootfile\b[^>]*full-path\s*=\s*'([^']+)'[^>]*>/i.exec(container);
    const opfPath = rootMatch ? decodeXmlEntities(rootMatch[1]!) : undefined;
    if (!opfPath) return { ok: false, error: { code: 'MISSING_OPF' } };
    const opf = await read(opfPath);
    if (!opf) return { ok: false, error: { code: 'MISSING_OPF' } };
    const titleMatch = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opf) ?? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(opf);
    const title = decodeXmlEntities(titleMatch?.[1] ?? '').replace(/<[^>]*>/g, '').trim() || 'Untitled';
    const author = decodeXmlEntities((/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(opf)?.[1] ?? '')).replace(/<[^>]*>/g, '').trim();
    const language = decodeXmlEntities((/<dc:language[^>]*>([\s\S]*?)<\/dc:language>/i.exec(opf)?.[1] ?? '')).trim() || 'und';
    const manifest = new Map<string, { href: string; mediaType: string; properties: string }>();
    const itemRe = /<item\b[^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(opf))) {
      const tag = m[0];
      const id = attr(tag, 'id');
      const href = attr(tag, 'href');
      if (!id || !href) continue;
      manifest.set(id, {
        href: resolveHref(opfPath, href),
        mediaType: attr(tag, 'media-type') ?? '',
        properties: attr(tag, 'properties') ?? '',
      });
    }
    const spine: string[] = [];
    const spineRe = /<itemref\b[^>]*>/gi;
    while ((m = spineRe.exec(opf))) {
      const idref = attr(m[0], 'idref');
      if (!idref) continue;
      const linear = attr(m[0], 'linear');
      if (linear && linear.toLowerCase() === 'no') continue;
      const item = manifest.get(idref);
      if (item) spine.push(item.href);
    }
    if (!spine.length) return { ok: false, error: { code: 'EMPTY_SPINE' } };
    // Optional TOC title map from nav document.
    const tocMap = new Map<string, string>();
    const toc: Array<{ title: string; href: string }> = [];
    const navItem = [...manifest.values()].find((x) => /\bnav\b/.test(x.properties));
    if (navItem) {
      const navHtml = await read(navItem.href).catch(() => undefined);
      if (navHtml) {
        const aRe = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
        while ((m = aRe.exec(navHtml))) {
          const href = resolveHref(navItem.href, decodeXmlEntities(m[1]!));
          const label = stripTags(m[2]!).replace(/\s+/g, ' ').trim();
          if (label) {
            toc.push({ title: label.slice(0, 160), href });
            if (!tocMap.has(href)) tocMap.set(href, label.slice(0, 160));
          }
        }
      }
    }
    const warnings: string[] = [];
    const chapters: ChapterItem[] = [];
    for (const href of spine) {
      const xhtml = await read(href).catch(() => undefined);
      if (xhtml === undefined) {
        warnings.push(`missing_spine_resource:${href.slice(0, 80)}`);
        continue;
      }
      const extracted = extractXhtml(xhtml);
      if (!extracted.text.trim()) continue;
      const titleFromToc = tocMap.get(href);
      const title = titleFromToc ?? extracted.title ?? `Chapter ${chapters.length + 1}`;
      chapters.push({
        id: `ch-${chapters.length + 1}`,
        title: title.slice(0, 160),
        text: extracted.text,
        originalText: extracted.text,
      });
    }
    if (!chapters.length) return { ok: false, error: { code: 'EMPTY_CONTENT' } };
    let cover: EpubBook['cover'];
    const coverMeta = /<meta\b[^>]*name\s*=\s*["']cover["'][^>]*content\s*=\s*["']([^"']+)["']/i.exec(opf);
    const coverItem =
      (coverMeta ? manifest.get(coverMeta[1]!) : undefined) ??
      [...manifest.values()].find((x) => /cover-image/.test(x.properties) || /^image\//.test(x.mediaType) && /cover/i.test(x.href));
    if (coverItem) {
      const entry = zip.entries.get(coverItem.href);
      if (entry) {
        const imageBytes = entry.method === 0 ? entry.data : await inflateRaw(entry.data).catch(() => undefined);
        if (imageBytes && imageBytes.length <= 512 * 1024)
          cover = { path: coverItem.href, mediaType: coverItem.mediaType || 'image/jpeg', bytesLength: imageBytes.length, bytes: imageBytes };
        else
          cover = { path: coverItem.href, mediaType: coverItem.mediaType || 'image/jpeg', bytesLength: entry.size };
      }
    }
    return { ok: true, value: { title, author, language, chapters, toc, ...(cover ? { cover } : {}), warnings } };
  } catch (e) {
    const code = e instanceof Error && e.message.startsWith('EPUB_') ? e.message : 'CORRUPT_EPUB';
    return { ok: false, error: { code } };
  }
}

// ---------------------------------------------------------------------------
// Hashing/content identity
// ---------------------------------------------------------------------------
export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function contentIdentity(text: string, language: string): Promise<string> {
  const normalized = text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim();
  return 'sha256:' + (await sha256Hex(language + '\u0000' + normalized));
}

export type ImportFormat = 'txt' | 'epub' | 'paste' | 'bilingual' | 'two-files';
export type TextCapabilities = Readonly<{
  textRead: true;
  audio: false;
  synthesizedAudio: false;
  asr: false;
  translation: false;
  alignment: 'none' | 'unconfirmed' | 'partial' | 'confirmed';
}>;

export type TextImportInput = Readonly<{
  format: ImportFormat;
  files: readonly Readonly<{ name: string; bytes: Uint8Array }>[];
  pastedText?: string;
  encoding?: TextEncodingChoice;
  cleanup?: CleanupOptions;
  chapterMode?: ChapterDetectionMode;
  manualBoundaries?: readonly number[];
  title?: string;
  author?: string;
  targetLanguage: string;
  nativeLanguage: string;
  bilingualOrder?: 'target-first' | 'native-first';
}>;

export type TextImportPreview = Readonly<{
  title: string;
  author: string;
  sourceFormat: ImportFormat;
  encoding: string;
  encodingUncertain: boolean;
  encodingConfidence: string;
  chapters: readonly ChapterItem[];
  warnings: readonly string[];
  cleanupRemovedLines: number;
  targetLanguage: string;
  nativeLanguage: string;
  hasNative: boolean;
  alignment: 'none' | 'unconfirmed' | 'partial' | 'confirmed';
  capabilities: TextCapabilities;
  targetChars: number;
  nativeChars: number;
  contentHash: string;
  sourceIdentity: string;
  structureIdentity: string;
  sourceIntegrity: 'complete' | 'legacy_unverified';
  fileNames: readonly string[];
  cover?: Readonly<{ mediaType: string; dataUrl?: string; bytesLength: number; path?: string }>;
  epubToc: readonly Readonly<{ title: string; href: string }>[];
}>;

function bytesToDataUrl(bytes: Uint8Array, mediaType: string): string | undefined {
  if (bytes.length > 512 * 1024) return undefined;
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return `data:${mediaType};base64,${btoa(binary)}`;
}

export function chapterTargetCharCount(chapters: readonly ChapterItem[]): number {
  return chapters.reduce((n, c) => n + (c.ignored ? 0 : c.text.length), 0);
}

/**
 * Pure import pipeline used by UI and Web Worker. Parses TXT/paste/EPUB/bilingual, cleans,
 * detects chapters, and returns previewable drafts plus a content hash (no private content
 * enters keys or logs).
 */
function attachNativeChapterSource(
  chapters: readonly ChapterItem[],
  nativeChapters: readonly ChapterItem[] | undefined,
  nativeCleaned: string,
  nativeSpans: readonly SourceSpan[] | undefined,
  nativeRaw: string,
): ChapterItem[] {
  if (!nativeChapters || !nativeChapters.length) return [...chapters];
  const attachedNative = attachChapterSource(nativeChapters, nativeCleaned, nativeSpans, nativeRaw);
  if (chapters.length === attachedNative.length) {
    return chapters.map((c, i) => {
      const n = attachedNative[i]!;
      return {
        ...c,
        nativeText: n.text,
        nativeOriginalText: n.originalText,
        ...(n.sourceSpans ? { nativeSourceSpans: n.sourceSpans } : {}),
      };
    });
  }
  return chapters.map((c, i) =>
    i === 0
      ? {
          ...c,
          nativeText: nativeCleaned,
          nativeOriginalText: nativeRaw,
          ...(nativeSpans ? { nativeSourceSpans: nativeSpans } : {}),
        }
      : c,
  );
}

function sortedSourceLines(text: string): string[] {
  return text
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean)
    .sort();
}

export async function recomputeImportDerived(
  preview: TextImportPreview,
  chapters: readonly ChapterItem[],
): Promise<TextImportPreview> {
  const active = chapters.filter((c) => !c.ignored);
  const targetChars = active.reduce((n, c) => n + c.text.length, 0);
  const nativeChars = active.reduce((n, c) => n + (c.nativeText?.length ?? 0), 0);
  const hasNative = active.some((c) => c.nativeText !== undefined);
  const links = active.flatMap((c) => c.alignments ?? []);
  let alignment: TextImportPreview['alignment'];
  if (!hasNative) alignment = 'none';
  else if (!links.length) alignment = 'unconfirmed';
  else if (links.every((l) => l.status === 'confirmed')) alignment = 'confirmed';
  else if (links.some((l) => l.status === 'confirmed')) alignment = 'partial';
  else alignment = 'unconfirmed';
  const capabilities: TextCapabilities = { ...preview.capabilities, alignment };
  const contentLines = [
    ...active.flatMap((c) => sortedSourceLines(c.text)),
    ...active.flatMap((c) => (c.nativeText ? sortedSourceLines(c.nativeText) : [])),
  ].sort();
  const contentHash = await contentIdentity(
    contentLines.join('\n'),
    preview.targetLanguage + '\u0000' + preview.nativeLanguage,
  );
  const sourceLines = [
    ...chapters.flatMap((c) => sortedSourceLines(c.originalText)),
    ...chapters.flatMap((c) => (c.nativeOriginalText ? sortedSourceLines(c.nativeOriginalText) : [])),
  ].sort();
  const sourceIdentity = 'src:' + (await sha256Hex(
    [preview.targetLanguage, preview.nativeLanguage, preview.sourceFormat, ...sourceLines].join('\n'),
  ));
  const structureMaterial = [
    preview.targetLanguage,
    preview.nativeLanguage,
    ...chapters.map((c) =>
      JSON.stringify({
        title: c.title,
        t: c.text.length,
        n: c.nativeText?.length ?? 0,
        ignored: c.ignored === true,
        links: (c.alignments ?? []).length,
      }),
    ),
  ].join('\n');
  const structureIdentity = 'struct:' + (await sha256Hex(structureMaterial));
  return {
    ...preview,
    chapters,
    targetChars,
    nativeChars,
    hasNative,
    alignment,
    capabilities,
    contentHash,
    sourceIdentity,
    structureIdentity,
  };
}

export async function prepareTextImport(input: TextImportInput): Promise<{ ok: true; value: TextImportPreview } | { ok: false; error: { code: string } }> {
  try {
    if (!input.targetLanguage.trim() || !input.nativeLanguage.trim())
      return { ok: false, error: { code: 'LANGUAGE_REQUIRED' } };
    let title = (input.title ?? '').trim();
    let author = (input.author ?? '').trim();
    let targetText = '';
    let nativeText: string | undefined;
    let chapters: ChapterItem[] = [];
    let encodingLabel = 'utf-8';
    let encodingUncertain = false;
    let encodingConfidence = 'manual';
    const warnings: string[] = [];
    let cover: TextImportPreview['cover'];
    let epubToc: TextImportPreview['epubToc'] = [];
    const fileNames = input.files.map((f) => f.name);

    if (input.format === 'epub') {
      if (input.files.length !== 1) return { ok: false, error: { code: 'SINGLE_EPUB_REQUIRED' } };
      const file = input.files[0]!;
      const parsed = await parseEpub(file.bytes);
      if (!parsed.ok) return parsed;
      const book = parsed.value;
      title = title || book.title;
      author = author || book.author;
      chapters = [...book.chapters];
      targetText = chapters.map((c) => c.text).join('\n\n');
      encodingLabel = 'utf-8';
      warnings.push(...book.warnings);
      epubToc = book.toc;
      if (book.cover) {
        const dataUrl = book.cover.bytes ? bytesToDataUrl(book.cover.bytes, book.cover.mediaType) : undefined;
        cover = {
          mediaType: book.cover.mediaType,
          bytesLength: book.cover.bytesLength,
          path: book.cover.path,
          ...(dataUrl !== undefined ? { dataUrl } : {}),
        };
      }
      if (input.cleanup && Object.values(input.cleanup).some(Boolean)) {
        const r = cleanupChapters(chapters, input.cleanup);
        chapters = r.chapters;
        warnings.push(`cleaned_lines:${r.removedLines}`);
      }
    } else if (input.format === 'two-files') {
      if (input.files.length !== 2) return { ok: false, error: { code: 'TWO_FILES_REQUIRED' } };
      const decT = decodeTextBytes(input.files[0]!.bytes, input.encoding ?? 'auto');
      const decN = decodeTextBytes(input.files[1]!.bytes, input.encoding ?? 'auto');
      if (!decT.ok) return decT;
      if (!decN.ok) return decN;
      encodingLabel = `${decT.encoding}+${decN.encoding}`;
      encodingUncertain = decT.uncertain || decN.uncertain;
      encodingConfidence = decT.uncertain || decN.uncertain ? 'heuristic' : decT.confidence;
      const tClean = cleanTextMapped(decT.text, input.cleanup ?? {});
      const nClean = cleanTextMapped(decN.text, input.cleanup ?? {});
      const tChaptersRaw = detectChapters(tClean.cleaned, { mode: input.chapterMode ?? 'auto', ...(input.manualBoundaries ? { manualBoundaries: input.manualBoundaries } : {}), defaultTitle: title || input.files[0]!.name }).chapters;
      const nChaptersRaw = detectChapters(nClean.cleaned, { mode: input.chapterMode ?? 'auto', defaultTitle: title || input.files[1]!.name }).chapters;
      const tAttached = attachChapterSource(tChaptersRaw, tClean.cleaned, tClean.spans, decT.text);
      const nAttached = attachChapterSource(nChaptersRaw, nClean.cleaned, nClean.spans, decN.text);
      targetText = tClean.cleaned;
      nativeText = nClean.cleaned;
      if (tAttached.length === nAttached.length) {
        chapters = tAttached.map((c, i) => {
          const nativeChapter = nAttached[i]!;
          const links = buildAlignmentLinks(
            c.text,
            nativeChapter.text,
            [c.text],
            [nativeChapter.text],
            [{ target: 0, native: 0 }],
            c.id,
          );
          return {
            ...c,
            nativeText: nativeChapter.text,
            nativeOriginalText: nativeChapter.originalText,
            ...(nativeChapter.sourceSpans ? { nativeSourceSpans: nativeChapter.sourceSpans } : {}),
            ...(links.length ? { alignments: links } : {}),
          };
        });
        warnings.push('two_file_chapter_counts_match_structural_unconfirmed');
      } else {
        warnings.push('two_file_chapter_count_mismatch_unpaired');
        chapters = attachNativeChapterSource(tAttached, nAttached, nClean.cleaned, nClean.spans, decN.text);
      }
      warnings.push('alignment_requires_confirmation');
      if (tClean.removedLines + nClean.removedLines)
        warnings.push(`cleaned_lines:${tClean.removedLines + nClean.removedLines}`);
    } else if (input.format === 'bilingual') {
      let raw: string;
      if (input.files.length) {
        const dec = decodeTextBytes(input.files[0]!.bytes, input.encoding ?? 'auto');
        if (!dec.ok) return dec;
        raw = dec.text;
        encodingLabel = dec.encoding;
        encodingUncertain = dec.uncertain;
        encodingConfidence = dec.confidence;
      } else raw = input.pastedText ?? '';
      if (!raw.trim()) return { ok: false, error: { code: 'EMPTY_TEXT' } };
      const parse = parseBilingualImport({
        bilingualText: raw,
        order: input.bilingualOrder ?? 'target-first',
        targetLanguage: input.targetLanguage,
        nativeLanguage: input.nativeLanguage,
      });
      warnings.push(...parse.warnings);
      const tMapped = cleanTextMapped(parse.targetText, input.cleanup ?? {});
      const nMapped = cleanTextMapped(parse.nativeText, input.cleanup ?? {});
      targetText = tMapped.cleaned;
      nativeText = nMapped.cleaned;
      const tChRaw = detectChapters(targetText, { mode: input.chapterMode ?? 'auto', defaultTitle: title || 'Text' }).chapters;
      const nChRaw = detectChapters(nativeText, { mode: input.chapterMode ?? 'auto', defaultTitle: title || 'Text' }).chapters;
      const tCh = attachChapterSource(tChRaw, targetText, tMapped.spans, parse.targetText);
      const nCh = attachChapterSource(nChRaw, nativeText, nMapped.spans, parse.nativeText);
      if (tCh.length === nCh.length && tCh.length > 0) {
        chapters = tCh.map((c, i) => {
          const nativeChapter = nCh[i]!;
          const links = buildAlignmentLinks(
            c.text,
            nativeChapter.text,
            parse.targetBlocks.filter((b) => c.text.includes(b)),
            parse.nativeBlocks.filter((b) => nativeChapter.text.includes(b)),
            parse.blockPairs,
            c.id,
          );
          if (parse.blockPairs.length && !links.length) {
            // preserve block-level fallback
            for (const pair of parse.blockPairs) {
              const t = parse.targetBlocks[pair.target];
              const n = parse.nativeBlocks[pair.native];
              if (!t || !n) continue;
              const ts = c.text.indexOf(t);
              const ns = nativeChapter.text.indexOf(n);
              if (ts >= 0 && ns >= 0)
                links.push({
                  id: `${c.id}:al-block-${links.length + 1}`,
                  targetStart: ts,
                  targetEnd: ts + t.length,
                  nativeStart: ns,
                  nativeEnd: ns + n.length,
                  confidence: 'unconfirmed',
                  status: 'pending',
                  source: 'alternating-structure',
                });
            }
          }
          return {
            ...c,
            nativeText: nativeChapter.text,
            nativeOriginalText: nativeChapter.originalText,
            ...(nativeChapter.sourceSpans ? { nativeSourceSpans: nativeChapter.sourceSpans } : {}),
            alignments: links,
          };
        });
      } else {
        warnings.push('bilingual_chapter_count_mismatch');
        chapters = attachNativeChapterSource(tCh, nCh, nativeText, nMapped.spans, parse.nativeText);
      }
      warnings.push('alignment_requires_confirmation');
    } else {
      // txt or paste or multiple TXT files as chapters
      let raw: string;
      if (input.files.length === 1) {
        const dec = decodeTextBytes(input.files[0]!.bytes, input.encoding ?? 'auto');
        if (!dec.ok) return dec;
        raw = dec.text;
        encodingLabel = dec.encoding;
        encodingUncertain = dec.uncertain;
        encodingConfidence = dec.confidence;
        if (!title) title = input.files[0]!.name.replace(/\.[^.]+$/, '');
      } else if (input.files.length > 1) {
        const parts: string[] = [];
        for (const f of input.files) {
          const dec = decodeTextBytes(f.bytes, input.encoding ?? 'auto');
          if (!dec.ok) return dec;
          if (dec.uncertain) encodingUncertain = true;
          parts.push(dec.text);
        }
        raw = parts.join('\n\n');
        encodingLabel = 'utf-8'; // mixed files decoded individually below if needed; multi-file uses chapter titles
        encodingConfidence = 'manual';
      } else raw = input.pastedText ?? '';
      if (!raw.trim()) return { ok: false, error: { code: 'EMPTY_TEXT' } };
      if (input.files.length > 1) {
        let totalRemoved = 0;
        let combinedCleaned = '';
        chapters = input.files.map((f, i) => {
          const dec = decodeTextBytes(f.bytes, input.encoding ?? 'auto');
          const rawFile = dec.ok ? dec.text : '';
          const mapped = cleanTextMapped(rawFile, input.cleanup ?? {});
          totalRemoved += mapped.removedLines;
          if (combinedCleaned) combinedCleaned += '\n\n';
          combinedCleaned += mapped.cleaned;
          return {
            id: `ch-${i + 1}`,
            title: f.name.replace(/\.[^.]+$/, '').slice(0, 120) || `Chapter ${i + 1}`,
            text: mapped.cleaned,
            originalText: rawFile,
            ...(mapped.spans ? { sourceSpans: mapped.spans } : {}),
          };
        });
        targetText = combinedCleaned;
        if (totalRemoved) warnings.push(`cleaned_lines:${totalRemoved}`);
      } else {
        const cleaned = cleanTextMapped(raw, input.cleanup ?? {});
        if (cleaned.removedLines) warnings.push(`cleaned_lines:${cleaned.removedLines}`);
        const detected = detectChapters(cleaned.cleaned, {
          mode: input.chapterMode ?? 'auto',
          ...(input.manualBoundaries ? { manualBoundaries: input.manualBoundaries } : {}),
          defaultTitle: title || 'Text',
        });
        chapters = attachChapterSource(detected.chapters, cleaned.cleaned, cleaned.spans, raw);
        warnings.push(...detected.warnings);
        targetText = cleaned.cleaned;
      }
    }
    if (!title) title = 'Untitled';
    if (!chapters.length) return { ok: false, error: { code: 'EMPTY_CONTENT' } };
    const basePreview: TextImportPreview = {
      title: title.slice(0, 160),
      author: author.slice(0, 160),
      sourceFormat: input.format,
      encoding: encodingLabel,
      encodingUncertain,
      encodingConfidence,
      chapters,
      warnings: [...new Set(warnings)],
      cleanupRemovedLines: 0,
      targetLanguage: input.targetLanguage,
      nativeLanguage: input.nativeLanguage,
      hasNative: false,
      alignment: 'none',
      capabilities: {
        textRead: true,
        audio: false,
        synthesizedAudio: false,
        asr: false,
        translation: false,
        alignment: 'none',
      },
      targetChars: 0,
      nativeChars: 0,
      contentHash: '',
      sourceIdentity: '',
      structureIdentity: '',
      sourceIntegrity: 'complete',
      fileNames,
      ...(cover ? { cover } : {}),
      epubToc,
    };
    const value = await recomputeImportDerived(basePreview, chapters);
    void targetText;
    void nativeText;
    return { ok: true, value };
  } catch (e) {
    const code = e instanceof Error && /^[A-Z_]+$/.test(e.message) ? e.message : 'IMPORT_FAILED';
    return { ok: false, error: { code } };
  }
}
