/** Language-agnostic structural/numeric chapter marker extraction (no novel-specific title rules). */
export type ChapterStructureKind = 'front_matter' | 'prologue' | 'volume' | 'chapter' | 'epilogue' | 'appendix' | 'notes' | 'unknown';
export type ChapterMarker = Readonly<{
  kind: ChapterStructureKind;
  number?: number;
  volumeNumber?: number;
  rawDigits: readonly string[];
}>;
export function splitParagraphs(text: string): readonly Readonly<{ index: number; text: string; start: number; end: number }>[] {
  const out: { index: number; text: string; start: number; end: number }[] = [];
  let start = 0, idx = 0;
  const push = (s: number, e: number) => {
    const raw = text.slice(s, e);
    const lead = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    if (trimmed) out.push({ index: idx++, text: trimmed, start: s + lead, end: s + lead + trimmed.length });
  };
  const re = /\r?\n[ \t]*\r?\n+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) { push(start, m.index); start = m.index + m[0].length; }
  push(start, text.length);
  return out;
}
export function splitSentences(paragraph: string): readonly Readonly<{ index: number; text: string; start: number; end: number }>[] {
  const out: { index: number; text: string; start: number; end: number }[] = [];
  let start = 0, idx = 0;
  const push = (s: number, e: number) => {
    const raw = paragraph.slice(s, e);
    const lead = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    if (trimmed) out.push({ index: idx++, text: trimmed, start: s + lead, end: s + lead + trimmed.length });
  };
  const re = /(?:[。！？!?…]+["'”’」』)）]*|[.](?=\s|$|["'”’])["'”’]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(paragraph))) {
    const end = m.index + m[0].length;
    if (end > start) push(start, end);
    start = end;
  }
  if (start < paragraph.length) push(start, paragraph.length);
  return out;
}
export function textShapeFeatures(text: string): { nonSpaceChars: number; punctuationCount: number; digitCount: number; cjkCount: number; latinCount: number; quoteCount: number; questionCount: number; exclamationCount: number } {
  const nonSpaceChars = text.replace(/\s/gu, '').length;
  const punctuationCount = (text.match(/[\p{P}\p{S}]/gu) ?? []).length;
  const digitCount = (text.match(/\d/gu) ?? []).length;
  const cjkCount = (text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/gu) ?? []).length;
  const latinCount = (text.match(/[A-Za-z]/gu) ?? []).length;
  const quoteCount = (text.match(/["“”'‘’「」『』«»]/gu) ?? []).length;
  const questionCount = (text.match(/[?？]/gu) ?? []).length;
  const exclamationCount = (text.match(/[!！]/gu) ?? []).length;
  return { nonSpaceChars, punctuationCount, digitCount, cjkCount, latinCount, quoteCount, questionCount, exclamationCount };
}
const CN_DIGITS: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
export function chineseNumberToInt(s: string): number | undefined {
  if (!s) return undefined;
  let total = 0, section = 0, number = 0;
  for (const ch of s) {
    if (ch in CN_DIGITS) number = CN_DIGITS[ch]!;
    else if (ch in CN_UNITS) {
      const unit = CN_UNITS[ch]!;
      if (unit >= 10000) { section = (section + number) * unit; total += section; section = 0; number = 0; }
      else { section += (number || 1) * unit; number = 0; }
    } else return undefined;
  }
  const n = total + section + number;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
export function romanToInt(s: string): number | undefined {
  const t = s.trim().toUpperCase();
  if (!/^[IVXLCDM]+$/.test(t) || !t) return undefined;
  const vals: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let i = 0; i < t.length; i++) {
    const v = vals[t[i]!]!, next = vals[t[i + 1] ?? ''] ?? 0;
    total += v < next ? -v : v;
  }
  return total > 0 ? total : undefined;
}
export function parseNumericToken(token: string): number | undefined {
  const t = token.trim();
  if (/^\d+$/.test(t)) return Number(t);
  if (/^[０-９]+$/.test(t)) return Number(t.replace(/[０-９]/g, (c) => String(c.charCodeAt(0) - 0xff10)));
  const cn = chineseNumberToInt(t); if (cn !== undefined) return cn;
  return romanToInt(t);
}
export function normalizeNumberTokens(text: string): string[] {
  const out: string[] = [];
  const re = /[0-9０-９]+(?:\.[0-9０-９]+)?/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const tok = m[0];
    const n = parseNumericToken(tok);
    if (n !== undefined) out.push(String(n));
    else if (/^[0-9０-９.]+$/.test(tok)) out.push(tok.replace(/[０-９]/g, (c) => String(c.charCodeAt(0) - 0xff10)));
  }
  // Also normalize year-like patterns.
  return [...new Set(out)];
}
const SPECIAL_KINDS: ReadonlyArray<readonly [ChapterStructureKind, RegExp]> = [
  ['prologue', /(?:序章|序幕|序言|楔子|引子|前言|开篇|\b(?:prologue|preface|foreword|introduction|intro)\b)/i],
  ['front_matter', /(?:扉页|版权页|内容简介|作者简介|献词|\b(?:dedication|title\s*page|copyright|epigraph)\b)/i],
  ['epilogue', /(?:尾声|终章|后记|結尾|结尾|\b(?:epilogue|afterword|conclusion)\b)/i],
  ['appendix', /(?:附录|附錄|\b(?:appendix|appendices)\b)/i],
  ['notes', /(?:譯註|译注|译者注|注释|註釋|注解|尾注|脚注|\b(?:notes|glossary|acknowledg(?:e)?ments|bibliography)\b|致谢|参考文献)/i],
];
export function extractChapterMarker(title: string, bodyHint = ''): ChapterMarker {
  void bodyHint;
  const t = title.trim();
  const lower = t.toLowerCase();
  const rawDigits = normalizeNumberTokens(t);
  for (const [kind, re] of SPECIAL_KINDS) if (re.test(lower) || re.test(t)) return { kind, rawDigits };
  const volPatterns = [
    /第\s*([0-9０-９]+|[零〇一二两三四五六七八九十百千万]+)\s*[卷部册]/u,
    /\b(?:volume|vol\.?|part|book)\s*([0-9]+|[ivxlcdm]+)\b/i,
  ];
  for (const re of volPatterns) {
    const m = re.exec(t);
    if (m) { const n = parseNumericToken(m[1]!); if (n !== undefined) return { kind: 'volume', number: n, volumeNumber: n, rawDigits }; }
  }
  const chapterPatterns = [
    /第\s*([0-9０-９]+|[零〇一二两三四五六七八九十百千万]+)\s*[章回节幕]/u,
    /^\s*(?:chapter|ch\.?|section|part)\s*([0-9]+|[ivxlcdm]+)\b/i,
    /^\s*([0-9]+(?:\.[0-9]+)*)\s*[、.:：)\-]?\s+\S/u,
  ];
  for (const re of chapterPatterns) {
    const m = re.exec(t);
    if (m) {
      const token = m[1]!;
      const first = token.split('.')[0]!;
      const n = parseNumericToken(first);
      if (n !== undefined) return { kind: 'chapter', number: n, rawDigits };
    }
  }
  return { kind: 'unknown', rawDigits };
}
