import type {
  Id, Glossary, GlossaryTerm, GlossaryTermCategory, GlossaryTermStatus, ResolvedGlossaryTerm,
  Result, ServiceCost, TranslationBatch, TranslationBatchItem, TranslationBatchPolicy,
  TranslationBatchResult, TranslationBatchValidation, TranslationCandidate, TranslationContextPolicy,
  TranslationDocument, TranslationProvenance, TranslationReusedSegment,
  TranslationSegment, TranslationSelection, TranslationServiceBinding, TranslationSourceSegment,
  TranslationSourceKind, TranslationTask, TranslationTaskCostSummary, TranslationTaskIntent,
  TranslationTaskState, TranslationTaskStats, TranslationTargetSourceKind, TranslationUndoEntry, TranslationUndoChange, TranscriptDocument,
  TranslationAuthorizationBinding, TranslationDispatchState, TranslationOperationIdentity,
} from '@glottoflux/contracts';

function fail(code: string, detail?: string): { ok: false; error: { code: string; detail?: string } } {
  return { ok: false, error: { code, ...(detail !== undefined ? { detail } : {}) } };
}
function hash128(input: string): string {
  let a = 0x811c9dc5, b = 0x01000193, c = 0x9e3779b9, d = 0x85ebca6b;
  for (let i = 0; i < input.length; i++) {
    const x = input.charCodeAt(i);
    a = Math.imul(a ^ x, 0x01000193) >>> 0;
    b = Math.imul(b + x, 0x85ebca6b) >>> 0;
    c = Math.imul(c ^ x, 0xc2b2ae35) >>> 0;
    d = Math.imul(d + x, 0x27d4eb2f) >>> 0;
  }
  return [a, b, c, d].map((n) => n.toString(16).padStart(8, '0')).join('');
}
export function translationTextHash(text: string): string { return 'th-' + hash128(text); }
function utf8Bytes(text: string): number { return new TextEncoder().encode(text).length; }
export function estimateTranslationTokens(text: string): number {
  let cjk = 0, other = 0;
  for (const ch of text) { if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/u.test(ch)) cjk++; else other++; }
  return Math.max(1, Math.ceil(cjk * 1.05 + other / 4));
}

// ---------------------------------------------------------------------------
// Source segmentation
// ---------------------------------------------------------------------------
export type TranslationSourceChapterInput = Readonly<{
  id?: string;
  index?: number;
  title?: string;
  text: string;
  language?: string;
}>;

export type BuildTranslationSourceInput = Readonly<{
  bookId: string;
  sourceKind: TranslationSourceKind;
  revision: number;
  language?: string;
  chapters?: readonly TranslationSourceChapterInput[];
  transcript?: Readonly<{
    id: string;
    revision: number;
    language?: string;
    segments: readonly Readonly<{ id: string; text: string; chapterIndex?: number; chapterOrder?: number; chapterId?: string; paragraphIndex?: number; sentenceIndex?: number; segmentOrder?: number }>[];
  }>;
}>;

export function splitParagraphs(text: string): readonly Readonly<{ index: number; text: string; start: number; end: number }>[] {
  const out: Array<{ index: number; text: string; start: number; end: number }> = [];
  const re = /[^\n\r]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const raw = m[0];
    const lead = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const start = m.index + lead;
    out.push({ index: out.length, text: trimmed, start, end: start + trimmed.length });
  }
  return out;
}

/** Deterministic sentence splitting preserving offsets; handles CJK and Latin sentence punctuation. */
export function splitSentences(text: string): readonly Readonly<{ index: number; text: string; start: number; end: number }>[] {
  const out: Array<{ index: number; text: string; start: number; end: number }> = [];
  const isCjk = (ch: string) => /[\u3400-\u9fff]/u.test(ch);
  let start = 0;
  const push = (s: number, e: number) => {
    let a = s, b = e;
    while (a < b && /\s/.test(text[a]!)) a++;
    while (b > a && /\s/.test(text[b - 1]!)) b--;
    if (b > a) out.push({ index: out.length, text: text.slice(a, b), start: a, end: b });
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === '。' || ch === '！' || ch === '？' || ch === '；' || ch === '…' || ch === '!' || ch === '?' || ch === ';') {
      // Consume repeated closing punctuation/quotes.
      let j = i + 1;
      while (j < text.length && /[。！？!?；;…”’」』）)\]】]/.test(text[j]!)) j++;
      push(start, j);
      start = j; i = j - 1; continue;
    }
    if (ch === '.' && (!next || /\s/.test(next)) && !/\d/.test(text[i - 1] ?? '') ) {
      // Avoid splitting common abbreviations.
      const prevWord = (/(?:^|\s)([A-Za-z]{1,3})$/u.exec(text.slice(Math.max(0, i - 4), i)) ?? [])[1];
      if (prevWord && /^(Mr|Mrs|Ms|Dr|St|Jr|Sr|vs|etc|e\.g|i\.e)$/i.test(prevWord)) continue;
      if (next !== undefined) { push(start, i + 1); start = i + 1; }
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      push(start, i); start = i + 1;
    } else if (isCjk(ch) && next && isCjk(next) && text[i - 1] && isCjk(text[i - 1]!)) {
      // No automatic split inside CJK runs without punctuation.
    }
  }
  push(start, text.length);
  return out;
}

export function buildTranslationSourceSegments(input: BuildTranslationSourceInput): readonly TranslationSourceSegment[] {
  const out: TranslationSourceSegment[] = [];
  if (input.sourceKind === 'corrected_transcript') {
    const tr = input.transcript;
    if (!tr) return [];
    const ordered = [...tr.segments];
    let ordinal = 0;
    const counters = new Map<number, number>();
    for (const seg of ordered) {
      const text = seg.text.trim();
      if (!text) continue;
      const chapterIndex = seg.chapterIndex ?? seg.chapterOrder ?? 0;
      const sentenceIndex = seg.sentenceIndex ?? (counters.get(chapterIndex) ?? 0);
      counters.set(chapterIndex, sentenceIndex + 1);
      const sourceText = text;
      out.push({
        id: `${input.bookId}:tr:${seg.id}`,
        bookId: input.bookId,
        ...(seg.chapterId !== undefined ? { chapterId: seg.chapterId } : {}),
        chapterIndex,
        paragraphIndex: seg.paragraphIndex ?? 0,
        sentenceIndex,
        ordinal: ordinal++,
        sourceKind: 'corrected_transcript',
        sourceText,
        sourceHash: translationTextHash(sourceText),
        sourceRevision: tr.revision,
        charCount: sourceText.length,
        tokenEstimate: estimateTranslationTokens(sourceText),
        startOffset: 0,
        endOffset: sourceText.length,
        paragraphKey: `${chapterIndex}:${seg.paragraphIndex ?? 0}`,
        transcriptSegmentId: seg.id,
        ...(tr.language ?? input.language ? { language: tr.language ?? input.language } : {}),
      });
    }
    return out;
  }
  let ordinal = 0;
  const chapters = input.chapters ?? [];
  for (let ci = 0; ci < chapters.length; ci++) {
    const ch = chapters[ci]!;
    const chapterIndex = typeof ch.index === 'number' ? ch.index : ci;
    const paragraphs = splitParagraphs(ch.text);
    let sentenceIndex = 0;
    for (const p of paragraphs) {
      const sentences = splitSentences(p.text);
      for (const s of sentences) {
        const startOffset = p.start + s.start;
        const endOffset = p.start + s.end;
        const sourceText = s.text;
        out.push({
          id: `${input.bookId}:c${chapterIndex}:p${p.index}:s${s.index}`,
          bookId: input.bookId,
          ...(ch.id !== undefined ? { chapterId: ch.id } : {}),
          chapterIndex,
          paragraphIndex: p.index,
          sentenceIndex: sentenceIndex++,
          ordinal: ordinal++,
          sourceKind: 'original_text',
          sourceText,
          sourceHash: translationTextHash(sourceText),
          sourceRevision: input.revision,
          charCount: sourceText.length,
          tokenEstimate: estimateTranslationTokens(sourceText),
          startOffset,
          endOffset,
          paragraphKey: `${chapterIndex}:${p.index}`,
          ...(ch.language ?? input.language ? { language: ch.language ?? input.language } : {}),
        });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Glossary resolution / editing / import-export
// ---------------------------------------------------------------------------
const STATUS_RANK: Record<GlossaryTermStatus, number> = { forced: 40, preferred: 30, candidate: 20, pending: 10, disabled: 0 };
export function normalizeGlossarySource(text: string, caseSensitive = false): string {
  return caseSensitive ? text.trim() : text.trim().toLowerCase();
}
function termPriority(term: GlossaryTerm, scope: 'global' | 'book'): number {
  return STATUS_RANK[term.status] + (scope === 'book' ? 5 : 0) + (term.userConfirmed ? 10 : 0);
}

/** Resolve effective glossary definitions: user-confirmed/forced > book > global > preferred/candidate/pending; disabled suppresses. */
export function resolveEffectiveGlossary(
  glossaries: readonly Glossary[],
  filters?: Readonly<{ sourceLanguage?: string; targetLanguage?: string }>,
): readonly ResolvedGlossaryTerm[] {
  const candidatesByKey = new Map<string, Array<{ term: GlossaryTerm; glossary: Glossary; score: number }>>();
  const keyOf = (term: GlossaryTerm) => `${normalizeGlossarySource(term.source, term.caseSensitive === true)}|${term.category}`;
  const bookDisabled = new Set<string>();
  for (const g of glossaries) {
    if (g.scope !== 'book') continue;
    for (const term of g.terms) if (term.status === 'disabled') bookDisabled.add(keyOf(term));
  }
  for (const g of glossaries) {
    for (const term of g.terms) {
      if (term.sourceLanguage && filters?.sourceLanguage && term.sourceLanguage !== filters.sourceLanguage) continue;
      if (term.targetLanguage && filters?.targetLanguage && term.targetLanguage !== filters.targetLanguage) continue;
      const key = keyOf(term);
      if (bookDisabled.has(key) && !(g.scope === 'book' && term.status === 'disabled')) continue;
      const score = termPriority(term, g.scope);
      const arr = candidatesByKey.get(key) ?? [];
      arr.push({ term, glossary: g, score });
      candidatesByKey.set(key, arr);
    }
  }
  const out: ResolvedGlossaryTerm[] = [];
  for (const arr of candidatesByKey.values()) {
    arr.sort((a, b) => b.score - a.score || b.term.updatedAt - a.term.updatedAt || a.term.id.localeCompare(b.term.id));
    const winner = arr[0]!;
    if (winner.term.status === 'disabled') continue;
    out.push({ term: winner.term, glossaryId: winner.glossary.id, scope: winner.glossary.scope, priorityScore: winner.score });
  }
  out.sort((a, b) => b.priorityScore - a.priorityScore || a.term.source.localeCompare(b.term.source));
  return out;
}

export function computeRelevantGlossaryTerms(sourceText: string, resolved: readonly ResolvedGlossaryTerm[]): readonly ResolvedGlossaryTerm[] {
  const out: ResolvedGlossaryTerm[] = [];
  for (const r of resolved) {
    const surfaces = [r.term.source, ...(r.term.variants ?? [])].filter(Boolean);
    const hit = surfaces.some((s) => {
      if (r.term.caseSensitive) return sourceText.includes(s);
      return sourceText.toLowerCase().includes(s.toLowerCase());
    });
    if (hit) out.push(r);
  }
  return out;
}

export function relevantGlossaryFingerprint(terms: readonly ResolvedGlossaryTerm[]): string {
  const material = terms.map((r) => [r.term.id, r.term.source, r.term.target, r.term.status, r.term.variants ?? [], r.scope, r.term.updatedAt]);
  return 'gf-' + hash128(JSON.stringify(material));
}
export function glossaryFingerprint(glossary: Glossary): string {
  return 'gv-' + hash128(JSON.stringify([glossary.id, glossary.scope, glossary.scope === 'book' ? glossary.bookId ?? '' : '', glossary.version, glossary.revision, glossary.terms]));
}

/** Only AI candidate/pending terms are rejected from overwriting a user-confirmed/forced term. */
export function upsertGlossaryTerm(
  glossary: Glossary,
  term: Omit<GlossaryTerm, 'createdAt' | 'updatedAt'> & Partial<Pick<GlossaryTerm, 'createdAt' | 'updatedAt'>>,
  now: number,
  opts: Readonly<{ allowOverwriteConfirmed?: boolean }> = {},
): Result<Glossary> {
  const src = term.source.trim();
  const tgt = term.target.trim();
  if (!src || !tgt) return fail('INVALID_GLOSSARY_TERM');
  const existingIdx = glossary.terms.findIndex((t) => t.id === term.id);
  const existingBySource = glossary.terms.findIndex((t) => normalizeGlossarySource(t.source, t.caseSensitive === true) === normalizeGlossarySource(src, term.caseSensitive === true) && t.category === term.category);
  const idx = existingIdx >= 0 ? existingIdx : existingBySource;
  if (idx >= 0) {
    const old = glossary.terms[idx]!;
    if ((old.userConfirmed || old.status === 'forced') && !opts.allowOverwriteConfirmed && term.status !== 'forced' && !term.userConfirmed) {
      return fail('CONFIRMED_TERM_PROTECTED', old.id);
    }
  }
  const base: GlossaryTerm = {
    ...term, id: term.id, source: src, target: tgt,
    createdAt: idx >= 0 ? glossary.terms[idx]!.createdAt : (term.createdAt ?? now),
    updatedAt: now,
  };
  const terms = idx >= 0 ? glossary.terms.map((t, i) => (i === idx ? base : t)) : [...glossary.terms, base];
  return { ok: true, value: { ...glossary, terms, revision: glossary.revision + 1, updatedAt: now } };
}
export function deleteGlossaryTerm(glossary: Glossary, termId: string, now: number): Result<Glossary> {
  if (!glossary.terms.some((t) => t.id === termId)) return fail('GLOSSARY_TERM_NOT_FOUND');
  return { ok: true, value: { ...glossary, terms: glossary.terms.filter((t) => t.id !== termId), revision: glossary.revision + 1, updatedAt: now } };
}
export function disableGlossaryTerm(glossary: Glossary, termId: string, now: number): Result<Glossary> {
  if (!glossary.terms.some((t) => t.id === termId)) return fail('GLOSSARY_TERM_NOT_FOUND');
  return { ok: true, value: { ...glossary, terms: glossary.terms.map((t) => (t.id === termId ? { ...t, status: 'disabled' as const, userConfirmed: false, updatedAt: now } : t)), revision: glossary.revision + 1, updatedAt: now } };
}
export function exportGlossaryJson(glossary: Glossary): string {
  return JSON.stringify({ schemaVersion: 1, kind: 'glottoflux-glossary', glossary }, null, 2);
}
export function importGlossaryJson(json: string, now: number): Result<Glossary> {
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return fail('INVALID_GLOSSARY_JSON'); }
  const raw = (parsed && typeof parsed === 'object' && 'glossary' in (parsed as Record<string, unknown>)) ? (parsed as { glossary?: unknown }).glossary : parsed;
  if (!raw || typeof raw !== 'object') return fail('INVALID_GLOSSARY');
  const g = raw as Partial<Glossary>;
  const scopes = ['global', 'book'];
  const statuses: readonly GlossaryTermStatus[] = ['forced', 'preferred', 'candidate', 'pending', 'disabled'];
  const categories: readonly GlossaryTermCategory[] = ['person', 'place', 'organization', 'item', 'term', 'title', 'fixed_expression', 'custom'];
  if (typeof g.id !== 'string' || !g.id.trim() || typeof g.name !== 'string' || !scopes.includes(g.scope ?? '') || !Array.isArray(g.terms)) return fail('INVALID_GLOSSARY');
  const seen = new Set<string>();
  const terms: GlossaryTerm[] = [];
  for (const rawTerm of g.terms) {
    if (!rawTerm || typeof rawTerm !== 'object') return fail('INVALID_GLOSSARY_TERM');
    const t = rawTerm as Partial<GlossaryTerm>;
    if (typeof t.id !== 'string' || !t.id.trim() || typeof t.source !== 'string' || !t.source.trim() || typeof t.target !== 'string' || !t.target.trim()) return fail('INVALID_GLOSSARY_TERM');
    if (seen.has(t.id)) return fail('DUPLICATE_GLOSSARY_TERM_ID', t.id);
    seen.add(t.id);
    if (!statuses.includes(t.status as GlossaryTermStatus) || !categories.includes(t.category as GlossaryTermCategory)) return fail('INVALID_GLOSSARY_TERM', t.id);
    terms.push({
      id: t.id, source: t.source.trim(), target: t.target.trim(),
      ...(t.sourceLanguage ? { sourceLanguage: t.sourceLanguage } : {}),
      ...(t.targetLanguage ? { targetLanguage: t.targetLanguage } : {}),
      category: t.category as GlossaryTermCategory, status: t.status as GlossaryTermStatus,
      ...(Array.isArray(t.variants) ? { variants: t.variants.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) } : {}),
      ...(t.caseSensitive !== undefined ? { caseSensitive: t.caseSensitive === true } : {}),
      ...(typeof t.notes === 'string' ? { notes: t.notes } : {}),
      userConfirmed: t.userConfirmed === true,
      createdAt: typeof t.createdAt === 'number' ? t.createdAt : now, updatedAt: typeof t.updatedAt === 'number' ? t.updatedAt : now,
    });
  }
  return {
    ok: true, value: {
      schemaVersion: 1, id: g.id, scope: g.scope as Glossary['scope'],
      ...(typeof g.bookId === 'string' ? { bookId: g.bookId } : {}),
      name: typeof g.name === 'string' && g.name.trim() ? g.name.trim() : g.id,
      ...(typeof g.sourceLanguage === 'string' ? { sourceLanguage: g.sourceLanguage } : {}),
      ...(typeof g.targetLanguage === 'string' ? { targetLanguage: g.targetLanguage } : {}),
      version: typeof g.version === 'number' && Number.isFinite(g.version) ? g.version : 1,
      revision: typeof g.revision === 'number' && Number.isFinite(g.revision) ? g.revision : 1,
      terms, createdAt: typeof g.createdAt === 'number' ? g.createdAt : now, updatedAt: now,
    },
  };
}

/** Find source segments containing any changed term surface (old/new); for localized invalidation. */
export function glossaryAffectedSegmentIds(
  sourceSegments: readonly TranslationSourceSegment[],
  changedTerms: readonly Readonly<{ source: string; variants?: readonly string[]; caseSensitive?: boolean }>[],
): readonly string[] {
  const out: string[] = [];
  for (const seg of sourceSegments) {
    const text = seg.sourceText;
    const lower = text.toLowerCase();
    const hit = changedTerms.some((t) => [t.source, ...(t.variants ?? [])].some((s) => {
      if (!s) return false;
      return t.caseSensitive ? text.includes(s) : lower.includes(s.toLowerCase());
    }));
    if (hit) out.push(seg.id);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bounded context policy
// ---------------------------------------------------------------------------
export const DEFAULT_TRANSLATION_CONTEXT_POLICY: TranslationContextPolicy = Object.freeze({
  mode: 'previous_sentences', maxPreviousSentences: 2, maxContextChars: 1200, includeGlossaryTerms: true, exposeFuture: false,
});
export function normalizeTranslationContextPolicy(policy?: Partial<TranslationContextPolicy>): TranslationContextPolicy {
  const mode = policy?.mode ?? DEFAULT_TRANSLATION_CONTEXT_POLICY.mode;
  const maxContextChars = Math.max(0, Math.min(4000, Math.round(policy?.maxContextChars ?? DEFAULT_TRANSLATION_CONTEXT_POLICY.maxContextChars)));
  return {
    mode,
    ...(policy?.maxPreviousSentences !== undefined ? { maxPreviousSentences: Math.max(0, Math.min(20, Math.round(policy.maxPreviousSentences))) } : {}),
    ...(policy?.maxPreviousParagraphs !== undefined ? { maxPreviousParagraphs: Math.max(0, Math.min(5, Math.round(policy.maxPreviousParagraphs))) } : {}),
    maxContextChars,
    includeGlossaryTerms: policy?.includeGlossaryTerms ?? true,
    ...(policy?.includeCharacterInfo !== undefined ? { includeCharacterInfo: policy.includeCharacterInfo === true } : {}),
    exposeFuture: false,
  };
}

export type BoundedTranslationContext = Readonly<{
  mode: TranslationContextPolicy['mode'];
  contextText: string;
  contextId: string;
  includedSourceIds: readonly string[];
  relevantTerms: readonly ResolvedGlossaryTerm[];
  relevantTermsFingerprint: string;
  charCount: number;
  bounded: true;
  includesFuture: false;
}>;

export function buildBoundedTranslationContext(
  allSegments: readonly TranslationSourceSegment[],
  segment: TranslationSourceSegment,
  policyInput: Partial<TranslationContextPolicy> | undefined,
  resolvedTerms: readonly ResolvedGlossaryTerm[],
): BoundedTranslationContext {
  const policy = normalizeTranslationContextPolicy(policyInput);
  const ordered = [...allSegments].sort((a, b) => a.ordinal - b.ordinal);
  const idx = ordered.findIndex((s) => s.id === segment.id);
  const relevant = policy.includeGlossaryTerms ? computeRelevantGlossaryTerms(segment.sourceText, resolvedTerms) : [];
  const termsFp = relevantGlossaryFingerprint(relevant);
  let texts: string[] = [];
  let includedIds: string[] = [];
  const previous = idx > 0 ? ordered.slice(0, idx).filter((s) => s.chapterIndex === segment.chapterIndex) : [];
  if (policy.mode === 'previous_sentences') {
    const n = policy.maxPreviousSentences ?? 2;
    const picked = n > 0 ? previous.slice(-n) : [];
    texts = picked.map((s) => s.sourceText); includedIds = picked.map((s) => s.id);
  } else if (policy.mode === 'current_paragraph') {
    const picked = previous.filter((s) => s.paragraphIndex === segment.paragraphIndex);
    texts = picked.map((s) => s.sourceText); includedIds = picked.map((s) => s.id);
  } else if (policy.mode === 'previous_paragraph') {
    const prevParas = [...new Set(previous.filter((s) => s.paragraphIndex < segment.paragraphIndex).map((s) => s.paragraphIndex))].sort((a, b) => b - a);
    const maxPrev = policy.maxPreviousParagraphs ?? 1;
    const pickedParas = new Set(prevParas.slice(0, maxPrev));
    const picked = previous.filter((s) => pickedParas.has(s.paragraphIndex));
    texts = picked.map((s) => s.sourceText); includedIds = picked.map((s) => s.id);
  } else if (policy.mode === 'chapter_background') {
    texts = previous.map((s) => s.sourceText); includedIds = previous.map((s) => s.id);
  }
  let contextText = texts.join('\n');
  if (policy.maxContextChars === 0) { contextText = ''; includedIds = []; }
  else if (contextText.length > policy.maxContextChars) contextText = contextText.slice(-policy.maxContextChars);
  const contextId = 'ctx-' + hash128(JSON.stringify({ mode: policy.mode, maxContextChars: policy.maxContextChars, includedIds, contextText, termsFp: policy.includeGlossaryTerms ? termsFp : 'none', chapterIndex: segment.chapterIndex }));
  return {
    mode: policy.mode, contextText, contextId, includedSourceIds: includedIds, relevantTerms: relevant,
    relevantTermsFingerprint: termsFp, charCount: contextText.length, bounded: true, includesFuture: false,
  };
}

type ContextIndex = Readonly<{
  ordered: readonly TranslationSourceSegment[];
  indexById: ReadonlyMap<string, number>;
  byChapter: ReadonlyMap<number, readonly TranslationSourceSegment[]>;
  byParagraph: ReadonlyMap<string, readonly TranslationSourceSegment[]>;
  chapterParagraphGroups: ReadonlyMap<number, ReadonlyArray<{ paragraphIndex: number; segments: readonly TranslationSourceSegment[] }>>;
  chapterPosById: ReadonlyMap<string, number>;
  paragraphPosById: ReadonlyMap<string, number>;
  groupPosByParagraphKey: ReadonlyMap<string, number>;
}>;
function buildContextIndex(allSegments: readonly TranslationSourceSegment[]): ContextIndex {
  const ordered = [...allSegments].sort((a, b) => a.ordinal - b.ordinal);
  const indexById = new Map<string, number>();
  const chapterMap = new Map<number, TranslationSourceSegment[]>();
  const paragraphMap = new Map<string, TranslationSourceSegment[]>();
  const groupMap = new Map<number, Array<{ paragraphIndex: number; segments: TranslationSourceSegment[] }>>();
  const groupLookup = new Map<string, { paragraphIndex: number; segments: TranslationSourceSegment[] }>();
  const chapterPosById = new Map<string, number>();
  const paragraphPosById = new Map<string, number>();
  const groupPosByParagraphKey = new Map<string, number>();
  for (let i = 0; i < ordered.length; i++) {
    const seg = ordered[i]!;
    indexById.set(seg.id, i);
    let ch = chapterMap.get(seg.chapterIndex);
    if (!ch) { ch = []; chapterMap.set(seg.chapterIndex, ch); }
    chapterPosById.set(seg.id, ch.length);
    ch.push(seg);
    const pkey = `${seg.chapterIndex}:${seg.paragraphIndex}`;
    let par = paragraphMap.get(pkey);
    if (!par) { par = []; paragraphMap.set(pkey, par); }
    paragraphPosById.set(seg.id, par.length);
    par.push(seg);
    let groups = groupMap.get(seg.chapterIndex);
    if (!groups) { groups = []; groupMap.set(seg.chapterIndex, groups); }
    let g = groupLookup.get(pkey);
    if (!g) { g = { paragraphIndex: seg.paragraphIndex, segments: par }; groups.push(g); groupLookup.set(pkey, g); groupPosByParagraphKey.set(pkey, groups.length - 1); }
  }
  return { ordered, indexById, byChapter: chapterMap, byParagraph: paragraphMap, chapterParagraphGroups: groupMap, chapterPosById, paragraphPosById, groupPosByParagraphKey };
}
function buildBoundedContextIndexed(
  index: ContextIndex,
  segment: TranslationSourceSegment,
  policyInput: Partial<TranslationContextPolicy> | undefined,
  resolvedTerms: readonly ResolvedGlossaryTerm[],
): BoundedTranslationContext {
  const policy = normalizeTranslationContextPolicy(policyInput);
  const relevant = policy.includeGlossaryTerms ? computeRelevantGlossaryTerms(segment.sourceText, resolvedTerms) : [];
  const termsFp = relevantGlossaryFingerprint(relevant);
  const chapter = index.byChapter.get(segment.chapterIndex) ?? [];
  const inChapterPos = index.chapterPosById.get(segment.id) ?? -1;
  let previous: TranslationSourceSegment[] | undefined;
  const getPrevious = (): TranslationSourceSegment[] => {
    if (!previous) previous = inChapterPos >= 0 ? chapter.slice(0, inChapterPos) : [];
    return previous;
  };
  let picked: TranslationSourceSegment[] = [];
  if (policy.mode === 'previous_sentences') {
    const n = policy.maxPreviousSentences ?? 2;
    picked = n > 0 && inChapterPos >= 0 ? chapter.slice(Math.max(0, inChapterPos - n), inChapterPos) : [];
  } else if (policy.mode === 'current_paragraph') {
    const par = index.byParagraph.get(`${segment.chapterIndex}:${segment.paragraphIndex}`) ?? [];
    const pidx = index.paragraphPosById.get(segment.id) ?? -1;
    picked = pidx >= 0 ? par.slice(0, pidx) : [];
  } else if (policy.mode === 'previous_paragraph') {
    const groups = index.chapterParagraphGroups.get(segment.chapterIndex) ?? [];
    const currentGroupPos = index.groupPosByParagraphKey.get(`${segment.chapterIndex}:${segment.paragraphIndex}`) ?? -1;
    const previousGroups = currentGroupPos >= 0 ? groups.slice(0, currentGroupPos) : groups;
    const prevParas = [...new Set(previousGroups.filter((g) => g.paragraphIndex < segment.paragraphIndex).map((g) => g.paragraphIndex))].sort((a, b) => b - a);
    const maxPrev = policy.maxPreviousParagraphs ?? 1;
    const pickedParas = new Set(prevParas.slice(0, maxPrev));
    for (const g of previousGroups) if (pickedParas.has(g.paragraphIndex)) picked.push(...g.segments);
  } else if (policy.mode === 'chapter_background') {
    picked = getPrevious();
  }
  const texts = picked.map((s) => s.sourceText);
  let includedIds = picked.map((s) => s.id);
  let contextText = texts.join('\n');
  if (policy.maxContextChars === 0) { contextText = ''; includedIds = []; }
  else if (contextText.length > policy.maxContextChars) contextText = contextText.slice(-policy.maxContextChars);
  const contextId = 'ctx-' + hash128(JSON.stringify({ mode: policy.mode, maxContextChars: policy.maxContextChars, includedIds, contextText, termsFp: policy.includeGlossaryTerms ? termsFp : 'none', chapterIndex: segment.chapterIndex }));
  return { mode: policy.mode, contextText, contextId, includedSourceIds: includedIds, relevantTerms: relevant, relevantTermsFingerprint: termsFp, charCount: contextText.length, bounded: true, includesFuture: false };
}

// ---------------------------------------------------------------------------
// Reuse keys & batch planning
// ---------------------------------------------------------------------------
export function translationSegmentReuseKey(input: Readonly<{
  sourceSegment: TranslationSourceSegment;
  sourceLanguage: string;
  targetLanguage: string;
  service: TranslationServiceBinding;
  promptVersion: string;
  paramsVersion: string;
  strategy?: string;
  contextId: string;
  relevantGlossaryFingerprint: string;
  sourceRevision?: number;
}>): string {
  return 'tsr-' + hash128(JSON.stringify([
    input.sourceSegment.id, input.sourceSegment.sourceKind, input.sourceSegment.sourceHash, input.sourceSegment.sourceRevision, input.sourceRevision ?? null,
    input.sourceLanguage, input.targetLanguage, input.service.serviceId, input.service.serviceVersion, input.service.providerId,
    input.service.modelId ?? '', input.service.modelVersion ?? '', input.service.connection, input.service.environment,
    input.promptVersion, input.paramsVersion, input.strategy ?? '', input.contextId, input.relevantGlossaryFingerprint,
  ]));
}

// ---------------------------------------------------------------------------
// Task/range-bound authorization (TR-R04)
// ---------------------------------------------------------------------------
export function translationEndpointIdentity(input: Readonly<{
  providerId: string; connection: string; endpointUrl?: string; endpointHost?: string;
}>): Id {
  const url = (input.endpointUrl ?? '').trim().replace(/\/+$/, '');
  const host = (input.endpointHost ?? '').trim().toLowerCase();
  return 'ep-' + hash128(JSON.stringify([input.providerId, input.connection, url, host]));
}
export function translationSelectionFingerprint(task: Pick<TranslationTask, 'bookId' | 'documentId' | 'sourceKind' | 'selection' | 'sourceLanguage' | 'targetLanguage' | 'sourceRevision'>): Id {
  return 'tsel-' + hash128(JSON.stringify([
    task.bookId, task.documentId, task.sourceKind, task.selection,
    task.sourceLanguage, task.targetLanguage, task.sourceRevision,
  ]));
}
export function translationTaskPurpose(task: Pick<TranslationTask, 'purpose' | 'intent'>): TranslationAuthorizationBinding['purpose'] {
  if (task.purpose === 'compare_candidate' || task.intent === 'compare_candidate') return 'candidate_compare';
  if (task.purpose === 'retranslate' || task.intent === 'force_retranslate') return 'retranslate';
  return 'translate';
}
export function translationAuthorizationFingerprint(binding: TranslationAuthorizationBinding): Id {
  const { id: _id, createdAt: _ca, expiresAt: _ea, revoked: _rv, revokedAt: _ra, revokeReason: _rr, ...scope } = binding;
  void _id; void _ca; void _ea; void _rv; void _ra; void _rr;
  return 'taf-' + hash128(JSON.stringify(scope));
}
export function createTranslationAuthorizationBinding(input: Readonly<{
  task: TranslationTask;
  owner: string;
  workspace?: string;
  endpointUrl?: string;
  endpointHost?: string;
  adapterId?: string;
  fields?: readonly string[];
  budgetLimits?: Readonly<{ bookLimitMinor: number | null; dayLimitMinor: number | null; monthLimitMinor: number | null }>;
  now: number;
  ttlMs?: number;
  version?: number;
}>): TranslationAuthorizationBinding {
  const task = input.task;
  const fields = input.fields ?? [
    'source_text', 'target_language',
    ...(task.contextPolicy.mode !== 'none' && task.contextPolicy.maxContextChars > 0 ? ['context'] : []),
    ...(task.contextPolicy.includeGlossaryTerms ? ['glossary_terms'] : []),
  ];
  const selectionFingerprint = translationSelectionFingerprint(task);
  const purpose = translationTaskPurpose(task);
  const version = input.version ?? 1;
  const endpointIdentity = (input.endpointUrl !== undefined || input.endpointHost !== undefined)
    ? translationEndpointIdentity({
        providerId: task.service.providerId, connection: task.service.connection,
        ...(input.endpointUrl !== undefined ? { endpointUrl: input.endpointUrl } : {}),
        ...(input.endpointHost !== undefined ? { endpointHost: input.endpointHost } : {}),
      })
    : task.service.endpointIdentity ?? translationEndpointIdentity({
        providerId: task.service.providerId, connection: task.service.connection,
      });
  const id = 'ta-' + hash128(JSON.stringify([
    task.id, purpose, task.service.serviceId, task.service.serviceVersion, task.service.providerId,
    endpointIdentity, task.service.modelId ?? '', task.service.modelVersion ?? '',
    task.sourceLanguage, task.targetLanguage, selectionFingerprint, task.sourceRevision, version,
  ]));
  const glossaryMaterial = [...new Set(task.batches.flatMap((b) => b.items.map((it) => `${it.segmentId}:${it.glossaryFingerprint}`)))].sort();
  return {
    id, version, owner: input.owner, workspace: input.workspace ?? (input.owner || 'guest'), taskId: task.id,
    providerId: task.service.providerId, serviceId: task.service.serviceId, serviceVersion: task.service.serviceVersion,
    ...(input.adapterId ?? task.service.adapterId ? { adapterId: input.adapterId ?? task.service.adapterId } : {}),
    endpointIdentity,
    ...(task.service.modelId !== undefined ? { modelId: task.service.modelId } : {}),
    ...(task.service.modelVersion !== undefined ? { modelVersion: task.service.modelVersion } : {}),
    purpose, bookId: task.bookId, sourceRevision: task.sourceRevision,
    selectionFingerprint, sourceLanguage: task.sourceLanguage, targetLanguage: task.targetLanguage,
    fields,
    ...(task.batches[0]?.items[0]?.contextId ? { contextId: task.batches[0].items[0].contextId } : {}),
    ...(task.batches[0]?.contextFingerprint ? { contextFingerprint: task.batches[0].contextFingerprint } : {}),
    ...(task.glossaryVersion ? { glossaryVersion: task.glossaryVersion } : {}),
    glossaryFingerprint: 'gvf-' + hash128(JSON.stringify([task.glossaryVersion ?? '', ...glossaryMaterial])),
    promptVersion: task.service.promptVersion, paramsVersion: task.service.paramsVersion,
    protocol: task.service.protocol ?? 'structured',
    costKind: task.service.cost?.kind ?? 'free',
    ...(input.budgetLimits ? {
      budgetBookLimitMinor: input.budgetLimits.bookLimitMinor,
      budgetDayLimitMinor: input.budgetLimits.dayLimitMinor,
      budgetMonthLimitMinor: input.budgetLimits.monthLimitMinor,
    } : {}),
    createdAt: input.now, expiresAt: input.now + Math.max(1000, input.ttlMs ?? 12 * 60 * 60 * 1000),
    revoked: false,
  };
}
export function attachTranslationAuthorization(task: TranslationTask, binding: TranslationAuthorizationBinding): TranslationTask {
  return { ...task, authorization: binding, revision: task.revision + 1, updatedAt: binding.createdAt };
}
export function revokeTranslationAuthorization(binding: TranslationAuthorizationBinding, reason: string, now: number): TranslationAuthorizationBinding {
  return { ...binding, revoked: true, revokedAt: now, revokeReason: reason, version: binding.version + 1 };
}
export type TranslationAuthorizationRuntime = Readonly<{
  owner: string;
  workspace?: string;
  now: number;
  endpointUrl?: string;
  endpointHost?: string;
  endpointIdentity?: string;
  providerId?: string;
  serviceId?: string;
  serviceVersion?: string;
  modelId?: string;
  modelVersion?: string;
  promptVersion?: string;
  paramsVersion?: string;
  protocol?: 'structured' | 'plain';
  serviceCostKind?: 'free' | 'free_quota' | 'metered' | 'unknown';
  enabled?: boolean;
  localOnly?: boolean;
  remote?: boolean;
  accountActive?: boolean;
  authorizationError?: string;
  identity?: string;
  credentialRequired?: boolean;
  credentialPresent?: boolean;
  credentialRevoked?: boolean;
  budgetLimits?: Readonly<{ bookLimitMinor: number | null; dayLimitMinor: number | null; monthLimitMinor: number | null }>;
  contextFingerprint?: string;
  glossaryVersion?: string;
  glossaryFingerprint?: string;
  selectionFingerprint?: string;
}>;
export function validateTranslationAuthorization(
  task: TranslationTask,
  binding: TranslationAuthorizationBinding,
  runtime: TranslationAuthorizationRuntime,
): Result<{ binding: TranslationAuthorizationBinding }> {
  if (binding.revoked) return fail('TRANSLATION_AUTHORIZATION_REVOKED');
  if (runtime.now >= binding.expiresAt) return fail('TRANSLATION_AUTHORIZATION_EXPIRED');
  if (runtime.identity !== undefined && runtime.identity !== binding.owner) return fail('IDENTITY_CHANGED');
  if (runtime.owner !== binding.owner) return fail('IDENTITY_CHANGED');
  if ((runtime.workspace ?? (runtime.owner || 'guest')) !== binding.workspace) return fail('IDENTITY_CHANGED');
  if (runtime.accountActive === false) return fail('ACCOUNT_INACTIVE');
  if (runtime.authorizationError) return fail(runtime.authorizationError);
  if (binding.taskId !== task.id) return fail('TRANSLATION_AUTHORIZATION_SCOPE_MISMATCH', 'taskId');
  if (binding.bookId !== task.bookId || binding.sourceRevision !== task.sourceRevision) return fail('TRANSLATION_AUTHORIZATION_SCOPE_MISMATCH', 'book_range');
  if (binding.selectionFingerprint !== translationSelectionFingerprint(task)) return fail('TRANSLATION_AUTHORIZATION_SCOPE_MISMATCH', 'selection');
  if (runtime.selectionFingerprint !== undefined && runtime.selectionFingerprint !== binding.selectionFingerprint) return fail('TRANSLATION_AUTHORIZATION_SCOPE_MISMATCH', 'selection');
  if (binding.purpose !== translationTaskPurpose(task)) return fail('TRANSLATION_AUTHORIZATION_SCOPE_MISMATCH', 'purpose');
  if (binding.sourceLanguage !== task.sourceLanguage || binding.targetLanguage !== task.targetLanguage) return fail('TRANSLATION_AUTHORIZATION_SCOPE_MISMATCH', 'languages');
  if (binding.providerId !== task.service.providerId || binding.serviceId !== task.service.serviceId || binding.serviceVersion !== task.service.serviceVersion) return fail('TRANSLATION_AUTHORIZATION_SERVICE_CHANGED', 'service');
  if (binding.modelId !== task.service.modelId || binding.modelVersion !== task.service.modelVersion) return fail('TRANSLATION_AUTHORIZATION_SERVICE_CHANGED', 'model');
  if (binding.promptVersion !== task.service.promptVersion || binding.paramsVersion !== task.service.paramsVersion) return fail('TRANSLATION_AUTHORIZATION_SERVICE_CHANGED', 'prompt_params');
  if (binding.protocol !== (task.service.protocol ?? 'structured')) return fail('TRANSLATION_AUTHORIZATION_SERVICE_CHANGED', 'protocol');
  if (binding.costKind !== (task.service.cost?.kind ?? 'free')) return fail('TRANSLATION_AUTHORIZATION_SERVICE_CHANGED', 'cost');
  if (runtime.providerId !== undefined && runtime.providerId !== binding.providerId) return fail('TRANSLATION_AUTHORIZATION_SERVICE_CHANGED', 'provider');
  if (runtime.serviceId !== undefined && runtime.serviceId !== binding.serviceId) return fail('TRANSLATION_AUTHORIZATION_SERVICE_CHANGED', 'service_id');
  if (runtime.serviceVersion !== undefined && runtime.serviceVersion !== binding.serviceVersion) return fail('SERVICE_VERSION_CHANGED');
  if (runtime.modelId !== undefined && runtime.modelId !== binding.modelId) return fail('TRANSLATION_AUTHORIZATION_SERVICE_CHANGED', 'model');
  if (runtime.modelVersion !== undefined && runtime.modelVersion !== binding.modelVersion) return fail('TRANSLATION_AUTHORIZATION_SERVICE_CHANGED', 'model_version');
  if (runtime.promptVersion !== undefined && runtime.promptVersion !== binding.promptVersion) return fail('TRANSLATION_AUTHORIZATION_SERVICE_CHANGED', 'prompt');
  if (runtime.paramsVersion !== undefined && runtime.paramsVersion !== binding.paramsVersion) return fail('TRANSLATION_AUTHORIZATION_SERVICE_CHANGED', 'params');
  if (runtime.protocol !== undefined && runtime.protocol !== binding.protocol) return fail('TRANSLATION_AUTHORIZATION_SERVICE_CHANGED', 'protocol');
  if (runtime.serviceCostKind !== undefined && runtime.serviceCostKind !== binding.costKind) return fail('TRANSLATION_AUTHORIZATION_SERVICE_CHANGED', 'cost');
  if (runtime.enabled === false) return fail('SERVICE_DISABLED');
  if (runtime.localOnly === true && runtime.remote === true) return fail('LOCAL_ONLY_BLOCKED');
  if (runtime.credentialRevoked === true) return fail('CREDENTIAL_REVOKED');
  if (runtime.credentialRequired === true && runtime.credentialPresent === false) return fail('AUTH_REQUIRED');
  const endpointIdentity = runtime.endpointIdentity ?? (
    runtime.endpointUrl !== undefined || runtime.endpointHost !== undefined
      ? translationEndpointIdentity({ providerId: binding.providerId, connection: task.service.connection, ...(runtime.endpointUrl !== undefined ? { endpointUrl: runtime.endpointUrl } : {}), ...(runtime.endpointHost !== undefined ? { endpointHost: runtime.endpointHost } : {}) })
      : undefined
  );
  if (endpointIdentity !== undefined && endpointIdentity !== binding.endpointIdentity) return fail('TRANSLATION_AUTHORIZATION_ENDPOINT_CHANGED');
  if (runtime.budgetLimits) {
    const b = runtime.budgetLimits;
    const bound = [binding.budgetBookLimitMinor ?? null, binding.budgetDayLimitMinor ?? null, binding.budgetMonthLimitMinor ?? null];
    if (binding.budgetBookLimitMinor !== undefined || binding.budgetDayLimitMinor !== undefined || binding.budgetMonthLimitMinor !== undefined) {
      if (b.bookLimitMinor !== bound[0] || b.dayLimitMinor !== bound[1] || b.monthLimitMinor !== bound[2]) return fail('TRANSLATION_AUTHORIZATION_BUDGET_CHANGED');
    }
  }
  if (runtime.contextFingerprint !== undefined && binding.contextFingerprint !== undefined && runtime.contextFingerprint !== binding.contextFingerprint) return fail('TRANSLATION_AUTHORIZATION_CONTEXT_CHANGED');
  if (runtime.glossaryVersion !== undefined && binding.glossaryVersion !== undefined && runtime.glossaryVersion !== binding.glossaryVersion) return fail('TRANSLATION_AUTHORIZATION_GLOSSARY_CHANGED');
  if (runtime.glossaryFingerprint !== undefined && runtime.glossaryFingerprint !== binding.glossaryFingerprint) return fail('TRANSLATION_AUTHORIZATION_GLOSSARY_CHANGED');
  return { ok: true, value: { binding } };
}

export const DEFAULT_TRANSLATION_BATCH_POLICY: TranslationBatchPolicy = Object.freeze({
  maxSegmentsPerBatch: 20, maxCharsPerBatch: 1200, maxEstimatedTokensPerBatch: 1000, maxRequestBodyBytes: 16 * 1024,
  maxConcurrency: 1, chapterBoundary: 'hard', naturalParagraphBoundary: false, sentenceBoundary: true,
});
export function normalizeTranslationBatchPolicy(input?: Partial<TranslationBatchPolicy>): Result<TranslationBatchPolicy> {
  const d = DEFAULT_TRANSLATION_BATCH_POLICY;
  const maxSegmentsPerBatch = Math.round(input?.maxSegmentsPerBatch ?? d.maxSegmentsPerBatch);
  const maxCharsPerBatch = Math.round(input?.maxCharsPerBatch ?? d.maxCharsPerBatch);
  const maxEstimatedTokensPerBatch = Math.round(input?.maxEstimatedTokensPerBatch ?? d.maxEstimatedTokensPerBatch);
  const maxRequestBodyBytes = Math.round(input?.maxRequestBodyBytes ?? d.maxRequestBodyBytes);
  const maxConcurrency = Math.round(input?.maxConcurrency ?? d.maxConcurrency);
  if (![maxSegmentsPerBatch, maxCharsPerBatch, maxEstimatedTokensPerBatch, maxRequestBodyBytes, maxConcurrency].every((n) => Number.isFinite(n) && n >= 1))
    return fail('INVALID_TRANSLATION_BATCH_POLICY');
  if (maxSegmentsPerBatch > 200 || maxCharsPerBatch > 10000 || maxEstimatedTokensPerBatch > 8000 || maxRequestBodyBytes > 1024 * 1024 || maxConcurrency > 8)
    return fail('INVALID_TRANSLATION_BATCH_POLICY', 'limit');
  return {
    ok: true,
    value: {
      maxSegmentsPerBatch, maxCharsPerBatch, maxEstimatedTokensPerBatch, maxRequestBodyBytes, maxConcurrency,
      chapterBoundary: input?.chapterBoundary ?? d.chapterBoundary,
      naturalParagraphBoundary: input?.naturalParagraphBoundary ?? d.naturalParagraphBoundary,
      sentenceBoundary: input?.sentenceBoundary ?? d.sentenceBoundary,
      ...(input?.providerMaxInputChars !== undefined ? { providerMaxInputChars: input.providerMaxInputChars } : {}),
      ...(input?.providerMaxInputBytes !== undefined ? { providerMaxInputBytes: input.providerMaxInputBytes } : {}),
    },
  };
}

export function estimateTranslationTaskCost(
  service: Pick<TranslationServiceBinding, 'cost'>,
  input: Readonly<{ characters: number; tokens: number; requests: number }>,
): TranslationTaskCostSummary {
  const cost: ServiceCost | undefined = service.cost;
  if (!cost || cost.kind === 'free') return { state: 'free', estimatedMinor: 0, reservedMinor: 0, confirmedMinor: 0, unknownNotFree: true };
  if (cost.kind === 'free_quota') return { state: 'estimated', estimatedMinor: 0, reason: 'free_quota_pending_confirmation', unknownNotFree: true };
  if (cost.kind === 'unknown') return { state: 'uncertain', reason: 'provider_cost_unknown', unknownNotFree: true };
  const unit = cost.unit ?? 'character';
  const qty = unit === 'character' ? input.characters : unit === 'token' ? input.tokens : unit === 'request' ? input.requests : unit === 'byte' ? utf8Bytes(String(input.characters)) : undefined;
  const price = cost.unitPriceMinor ?? 0;
  if (qty === undefined || !Number.isSafeInteger(price) || !Number.isSafeInteger(qty)) return { state: 'uncertain', reason: 'missing_cost_quantity', unknownNotFree: true };
  const amount = qty * price;
  if (!Number.isSafeInteger(amount)) return { state: 'uncertain', reason: 'cost_amount_out_of_range', unknownNotFree: true };
  return { state: 'estimated', estimatedMinor: amount, ...(cost.currency ? { currency: cost.currency } : {}), unknownNotFree: true };
}

export function mapExecutorCostToTranslationCost(
  cost: Readonly<{ status: 'confirmed' | 'estimated_only' | 'uncertain' | 'released'; estimatedMinor: number | null; reservedMinor: number | null; confirmedMinor: number | null; basis?: string; currency?: string; reason?: string }> | undefined,
  service?: Pick<TranslationServiceBinding, 'cost'>,
): TranslationTaskCostSummary {
  if (!cost) {
    if (!service?.cost || service.cost.kind === 'free') return { state: 'free', confirmedMinor: 0, unknownNotFree: true };
    if (service.cost.kind === 'unknown') return { state: 'uncertain', reason: 'provider_cost_unknown', unknownNotFree: true };
    return { state: 'estimated', unknownNotFree: true };
  }
  if (cost.status === 'confirmed') {
    const free = cost.basis === 'free_profile' || (cost.confirmedMinor === 0 && (!service?.cost || service.cost.kind === 'free' || service.cost.kind === 'free_quota'));
    return {
      state: free ? 'free' : 'confirmed',
      ...(cost.estimatedMinor !== null ? { estimatedMinor: cost.estimatedMinor } : {}),
      ...(cost.reservedMinor !== null ? { reservedMinor: cost.reservedMinor } : {}),
      confirmedMinor: cost.confirmedMinor ?? 0,
      ...(cost.currency ? { currency: cost.currency } : {}),
      unknownNotFree: true,
    };
  }
  if (cost.status === 'estimated_only') return { state: 'estimated_only', ...(cost.estimatedMinor !== null ? { estimatedMinor: cost.estimatedMinor } : {}), ...(cost.reservedMinor !== null ? { reservedMinor: cost.reservedMinor } : {}), reason: cost.reason ?? 'estimated_only', unknownNotFree: true };
  if (cost.status === 'uncertain') return { state: 'uncertain', ...(cost.estimatedMinor !== null ? { estimatedMinor: cost.estimatedMinor } : {}), ...(cost.reservedMinor !== null ? { reservedMinor: cost.reservedMinor } : {}), reason: cost.reason ?? 'uncertain', unknownNotFree: true };
  return { state: 'released', ...(cost.estimatedMinor !== null ? { estimatedMinor: cost.estimatedMinor } : {}), reservedMinor: 0, confirmedMinor: 0, reason: cost.reason ?? 'released', unknownNotFree: true };
}

export type PlanTranslationTaskInput = Readonly<{
  id: string;
  bookId: string;
  documentId: string;
  sourceKind: TranslationSourceKind;
  transcriptId?: string;
  sourceSegments: readonly TranslationSourceSegment[];
  selection: TranslationSelection;
  intent?: TranslationTaskIntent;
  purpose?: TranslationTask['purpose'];
  policy?: Partial<TranslationBatchPolicy>;
  contextPolicy?: Partial<TranslationContextPolicy>;
  service: TranslationServiceBinding;
  sourceLanguage: string;
  targetLanguage: string;
  nativeLanguage?: string;
  glossaries?: readonly Glossary[];
  promptVersion?: string;
  paramsVersion?: string;
  strategy?: string;
  existingSegments?: readonly TranslationSegment[];
  /** Optional scoped cache entries keyed by reuseKey (never cross-account; caller loads owner-scoped). */
  cachedTranslations?: Readonly<Record<string, Readonly<{ targetText: string; targetLayer: TranslationTargetSourceKind; provenance?: TranslationProvenance }>>>;
  sourceRevision: number;
  now: number;
  operationId?: string;
}>;

export function selectTranslationSourceSegments(
  sourceSegments: readonly TranslationSourceSegment[],
  selection: TranslationSelection,
  existingBySourceId: ReadonlyMap<string, TranslationSegment>,
): readonly TranslationSourceSegment[] {
  const sorted = [...sourceSegments].sort((a, b) => a.ordinal - b.ordinal);
  switch (selection.kind) {
    case 'whole_book': return sorted;
    case 'current_chapter': return sorted.filter((s) => s.chapterIndex === selection.chapterIndex);
    case 'chapters': { const set = new Set(selection.chapterIndexes); return sorted.filter((s) => set.has(s.chapterIndex)); }
    case 'paragraph': return sorted.filter((s) => s.chapterIndex === selection.chapterIndex && s.paragraphIndex === selection.paragraphIndex);
    case 'sentence': return sorted.filter((s) => s.chapterIndex === selection.chapterIndex && s.sentenceIndex === selection.sentenceIndex);
    case 'range': {
      const start = Math.min(selection.startOffset, selection.endOffset), end = Math.max(selection.startOffset, selection.endOffset);
      return sorted.filter((s) => s.chapterIndex === selection.chapterIndex && s.startOffset < end && s.endOffset > start);
    }
    case 'missing_only':
      return sorted.filter((s) => {
        const ex = existingBySourceId.get(s.id);
        if (!ex) return true;
        if (ex.status === 'failed') return false;
        return !ex.targetText || ex.status === 'pending' || ex.status === 'stale' || ex.status === 'needs_review' || ex.status === 'cancelled';
      });
    case 'failed_only':
      return sorted.filter((s) => existingBySourceId.get(s.id)?.status === 'failed');
  }
}

export function planTranslationTask(input: PlanTranslationTaskInput): Result<TranslationTask> {
  if (!input.id || !input.bookId) return fail('INVALID_TRANSLATION_TASK');
  const policyResult = normalizeTranslationBatchPolicy(input.policy);
  if (!policyResult.ok) return policyResult;
  const policy = policyResult.value;
  const contextPolicy = normalizeTranslationContextPolicy(input.contextPolicy);
  const intent: TranslationTaskIntent = input.intent ?? (input.purpose === 'retranslate' || input.purpose === 'compare_candidate' ? 'compare_candidate' : (input.selection.kind === 'missing_only' ? 'missing_only' : input.selection.kind === 'failed_only' ? 'retry_failed' : 'translate'));
  const allowReuse = intent !== 'force_retranslate' && intent !== 'compare_candidate';
  const existingBySource = new Map<string, TranslationSegment>();
  for (const s of input.existingSegments ?? []) existingBySource.set(s.sourceSegmentId, s);
  const selected = selectTranslationSourceSegments(input.sourceSegments, input.selection, existingBySource);
  if (!selected.length) {
    const code = input.selection.kind === 'missing_only' ? 'NO_MISSING_TRANSLATIONS' : input.selection.kind === 'failed_only' ? 'NO_FAILED_TRANSLATIONS' : 'NO_TRANSLATION_SEGMENTS';
    return fail(code);
  }
  const resolvedGlossary = resolveEffectiveGlossary(input.glossaries ?? [], { sourceLanguage: input.sourceLanguage, targetLanguage: input.targetLanguage });
  const contextIndex = buildContextIndex(input.sourceSegments);
  const glossaryVersion = input.service.glossaryVersion ?? (input.glossaries?.length ? 'gv-' + hash128(JSON.stringify(input.glossaries.map((g) => [g.id, g.version, g.revision, glossaryFingerprint(g)]))) : undefined);
  const promptVersion = input.service.promptVersion ?? input.promptVersion ?? 'prompt-v1';
  const paramsVersion = input.service.paramsVersion ?? input.paramsVersion ?? 'params-v1';
  const strategy = input.strategy ?? 'paragraph_context_full_translation_v1';
  const reusedSegments: TranslationReusedSegment[] = [];
  const skippedProtectedSegmentIds: string[] = [];
  type PlannedItem = { source: TranslationSourceSegment; item: TranslationBatchItem; itemChars: number; itemTokens: number; itemBytes: number };
  const planned: PlannedItem[] = [];
  for (const source of selected) {
    const ctx = buildBoundedContextIndexed(contextIndex, source, contextPolicy, resolvedGlossary);
    const relevantFingerprint = contextPolicy.includeGlossaryTerms ? ctx.relevantTermsFingerprint : 'none';
    const reuseKey = translationSegmentReuseKey({
      sourceSegment: source, sourceLanguage: input.sourceLanguage, targetLanguage: input.targetLanguage,
      service: input.service, promptVersion, paramsVersion, strategy, contextId: ctx.contextId,
      relevantGlossaryFingerprint: relevantFingerprint, sourceRevision: input.sourceRevision,
    });
    const existing = existingBySource.get(source.id);
    const protectedExisting = existing && (existing.userConfirmed || existing.manualEdit || existing.targetLayer === 'user_corrected_translation' || existing.targetLayer === 'user_confirmed_translation');
    if (protectedExisting) { skippedProtectedSegmentIds.push(source.id); continue; }
    if (allowReuse && existing?.targetText && existing.reuseKey === reuseKey && existing.status !== 'stale' && existing.status !== 'failed' && existing.sourceHash === source.sourceHash) {
      reusedSegments.push({
        segmentId: source.id, targetText: existing.targetText,
        targetLayer: existing.targetLayer ?? 'machine_translation',
        reuseKey,
        ...(existing.provenance ? { provenance: existing.provenance } : {}),
      });
      continue;
    }
    const cached = allowReuse ? input.cachedTranslations?.[reuseKey] : undefined;
    if (cached && cached.targetText.trim() && (cached.targetLayer === 'machine_translation' || cached.targetLayer === 'imported_translation')) {
      reusedSegments.push({
        segmentId: source.id, targetText: cached.targetText, targetLayer: cached.targetLayer, reuseKey,
        ...(cached.provenance ? { provenance: cached.provenance } : {}),
      });
      continue;
    }
    const item: TranslationBatchItem = {
      segmentId: source.id, sourceText: source.sourceText, sourceHash: source.sourceHash,
      contextText: ctx.contextText, contextId: ctx.contextId,
      relevantTerms: ctx.relevantTerms.map((r) => ({ source: r.term.source, target: r.term.target, status: r.term.status, category: r.term.category })),
      glossaryFingerprint: relevantFingerprint, reuseKey,
    };
    const itemChars = source.sourceText.length + item.contextText.length + item.relevantTerms.reduce((n, t) => n + t.source.length + t.target.length, 0);
    const itemTokens = source.tokenEstimate + estimateTranslationTokens(item.contextText) + item.relevantTerms.length * 4;
    const itemBytes = utf8Bytes(JSON.stringify({ id: source.id, text: source.sourceText, context: item.contextText, terms: item.relevantTerms }));
    planned.push({ source, item, itemChars, itemTokens, itemBytes });
  }
  const batches: TranslationBatch[] = [];
  let current: PlannedItem[] = [];
  let curChars = 0, curTokens = 0, curBytes = 0;
  const flush = () => {
    if (!current.length) return;
    const items = current.map((x) => x.item);
    const mode = input.service.protocol === 'plain' ? 'plain' : 'structured';
    const index = batches.length;
    const sourceFingerprint = 'sf-' + hash128(JSON.stringify(items.map((x) => [x.segmentId, x.sourceHash, x.contextId, x.glossaryFingerprint, x.sourceText.length])));
    const contextFingerprint = 'cf-' + hash128(JSON.stringify(items.map((x) => x.contextId)));
    const reuseKey = 'tbr-' + hash128(JSON.stringify({
      keys: items.map((x) => x.reuseKey), mode, sourceLanguage: input.sourceLanguage, targetLanguage: input.targetLanguage,
      service: [input.service.serviceId, input.service.serviceVersion, input.service.providerId, input.service.modelId ?? '', input.service.modelVersion ?? '', input.service.connection, input.service.environment],
      promptVersion, paramsVersion, strategy,
    }));
    batches.push({
      id: `${input.id}:b${index}`, index, taskId: input.id, segmentIds: items.map((x) => x.segmentId), items,
      sourceLanguage: input.sourceLanguage, targetLanguage: input.targetLanguage, mode,
      sourceFingerprint, reuseKey, contextFingerprint, ...(glossaryVersion !== undefined ? { glossaryVersion } : {}),
      promptVersion, paramsVersion,
      estimatedChars: curChars, estimatedTokens: curTokens, requestBodyBytes: curBytes,
      state: 'pending', attempts: 0,
    });
    current = []; curChars = 0; curTokens = 0; curBytes = 0;
  };
  for (const p of planned) {
    const exceedsProvider = (policy.providerMaxInputChars !== undefined && p.itemChars > policy.providerMaxInputChars)
      || (policy.providerMaxInputBytes !== undefined && p.itemBytes > policy.providerMaxInputBytes)
      || p.itemChars > policy.maxCharsPerBatch || p.itemTokens > policy.maxEstimatedTokensPerBatch || p.itemBytes > policy.maxRequestBodyBytes;
    if (exceedsProvider) {
      const mode = input.service.protocol === 'plain' ? 'plain' : 'structured';
      const oversized: TranslationBatch = {
        id: `${input.id}:b${batches.length}`, index: batches.length, taskId: input.id, segmentIds: [p.item.segmentId], items: [p.item],
        sourceLanguage: input.sourceLanguage, targetLanguage: input.targetLanguage, mode,
        sourceFingerprint: 'sf-' + hash128(JSON.stringify([p.item.segmentId, p.item.sourceHash, p.item.contextId])),
        reuseKey: 'tbr-' + hash128(JSON.stringify([p.item.reuseKey, mode, input.sourceLanguage, input.targetLanguage, input.service.serviceId])),
        contextFingerprint: 'cf-' + hash128(p.item.contextId), ...(glossaryVersion !== undefined ? { glossaryVersion } : {}),
        promptVersion, paramsVersion, estimatedChars: p.itemChars, estimatedTokens: p.itemTokens, requestBodyBytes: p.itemBytes,
        state: 'failed', attempts: 0, errorCode: 'SEGMENT_EXCEEDS_PROVIDER_LIMIT',
      };
      batches.push(oversized);
      continue;
    }
    const maxSegmentsInMode = input.service.protocol === 'plain' ? 1 : policy.maxSegmentsPerBatch;
    const boundary = current.length > 0 && (
      current.length >= maxSegmentsInMode ||
      curChars + p.itemChars > policy.maxCharsPerBatch ||
      curTokens + p.itemTokens > policy.maxEstimatedTokensPerBatch ||
      curBytes + p.itemBytes > policy.maxRequestBodyBytes ||
      (policy.chapterBoundary === 'hard' && current[0]!.source.chapterIndex !== p.source.chapterIndex) ||
      (policy.naturalParagraphBoundary && current[0]!.source.paragraphKey !== p.source.paragraphKey)
    );
    if (boundary) flush();
    current.push(p); curChars += p.itemChars; curTokens += p.itemTokens; curBytes += p.itemBytes;
  }
  flush();
  const estimatedChars = batches.reduce((n, b) => n + b.estimatedChars, 0);
  const estimatedTokens = batches.reduce((n, b) => n + b.estimatedTokens, 0);
  const costSummary = estimateTranslationTaskCost(input.service, { characters: estimatedChars, tokens: estimatedTokens, requests: batches.filter((b) => b.state !== 'failed').length });
  const pendingBatches = batches.filter((b) => b.state === 'pending' && b.attempts === 0 && !b.reusedFromSegmentId);
  const allFailed = batches.length > 0 && batches.every((b) => b.state === 'failed');
  const state: TranslationTaskState = allFailed ? 'failed' : (pendingBatches.length === 0 && batches.every((b) => b.state === 'done' || b.state === 'reused') ? 'complete' : 'queued');
  const operationId = input.operationId ?? (intent === 'force_retranslate' || intent === 'compare_candidate' ? `${input.id}:${intent}:${input.now}` : input.id);
  const task: TranslationTask = {
    schemaVersion: 1, id: input.id, bookId: input.bookId, documentId: input.documentId, sourceKind: input.sourceKind,
    ...(input.transcriptId !== undefined ? { transcriptId: input.transcriptId } : {}),
    sourceLanguage: input.sourceLanguage, targetLanguage: input.targetLanguage,
    ...(input.nativeLanguage !== undefined ? { nativeLanguage: input.nativeLanguage } : {}),
    selection: input.selection, intent,
    ...(input.purpose !== undefined ? { purpose: input.purpose } : (intent === 'force_retranslate' ? { purpose: 'retranslate' as const } : intent === 'compare_candidate' ? { purpose: 'compare_candidate' as const } : { purpose: 'translate' as const })),
    policy, contextPolicy,
    service: { ...input.service, promptVersion, paramsVersion, ...(glossaryVersion !== undefined ? { glossaryVersion } : {}) },
    ...(glossaryVersion !== undefined ? { glossaryVersion } : {}),
    batches, ...(reusedSegments.length ? { reusedSegments } : {}),
    ...(skippedProtectedSegmentIds.length ? { skippedProtectedSegmentIds } : {}),
    state, revision: 1, createdAt: input.now, updatedAt: input.now, sourceRevision: input.sourceRevision,
    operationId, costSummary, originalTextUnchanged: true,
    ...(state === 'complete' ? { completedAt: input.now } : {}),
  };
  return { ok: true, value: task };
}

export function createTranslationTask(input: PlanTranslationTaskInput): Result<TranslationTask> {
  return planTranslationTask(input);
}

// ---------------------------------------------------------------------------
// Batch result validation
// ---------------------------------------------------------------------------
function isRecord(v: unknown): v is Record<string, unknown> { return typeof v === 'object' && v !== null && !Array.isArray(v); }
function targetScriptMismatch(text: string, targetLanguage: string): boolean {
  const base = targetLanguage.toLowerCase().split(/[-_]/)[0] ?? '';
  const cjk = (text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/gu) ?? []).length;
  const latin = (text.match(/[A-Za-z]/gu) ?? []).length;
  if (cjk === 0 && latin === 0) return false;
  if (base === 'zh' || base === 'ja' || base === 'ko') return cjk === 0 && latin > 0;
  if (base === 'en' || base === 'fr' || base === 'de' || base === 'es' || base === 'it' || base === 'pt' || base === 'ru') return cjk > 0 && latin === 0;
  return false;
}
export function validateTranslationBatchResult(
  batch: Pick<TranslationBatch, 'segmentIds' | 'items' | 'mode'>,
  raw: unknown,
  opts: Readonly<{ targetLanguage?: string; truncated?: boolean; finishReason?: string }> = {},
): TranslationBatchValidation {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: false, code: 'EMPTY_TRANSLATION' };
    if (/^<(!doctype|html|body)/i.test(trimmed)) return { ok: false, code: 'HTTP_ERROR' };
    return { ok: false, code: 'INVALID_STRUCTURE' };
  }
  if (Array.isArray(raw) && batch.mode === 'plain' && batch.segmentIds.length === 1) {
    raw = { segments: raw };
  }
  if (!isRecord(raw)) return { ok: false, code: 'INVALID_STRUCTURE' };
  if (raw.truncated === true || opts.truncated === true || opts.finishReason === 'length' || raw.finishReason === 'length' || raw.finish_reason === 'length') {
    return { ok: false, code: 'TRUNCATED_TRANSLATION' };
  }
  const topMessage = [raw.explanation, raw.message, raw.text].filter((v): v is string => typeof v === 'string').join(' ');
  if (topMessage) {
    if (/^(I('m| am) sorry|As an AI|I can(?:not|'t) (?:assist|help|translate)|抱歉[，,]?我(?:无法|不能)|作为(?:一个|一名)?AI)/i.test(topMessage.trim())) return { ok: false, code: 'PROVIDER_REFUSAL' };
  }
  if (batch.mode === 'plain') {
    if (batch.segmentIds.length !== 1) return { ok: false, code: 'INVALID_STRUCTURE' };
    const text = typeof raw.text === 'string' ? raw.text : typeof raw.translation === 'string' ? raw.translation : typeof raw.translatedText === 'string' ? raw.translatedText : undefined;
    if (text === undefined) return { ok: false, code: 'INVALID_STRUCTURE' };
    return validateTranslationTexts(batch, [{ segmentId: batch.segmentIds[0]!, text }], opts);
  }
  let rows: unknown[] | undefined;
  if (Array.isArray(raw.segments)) rows = raw.segments;
  else if (Array.isArray(raw.translations)) rows = raw.translations;
  else if (Array.isArray(raw)) rows = raw;
  if (!rows) return { ok: false, code: 'INVALID_STRUCTURE' };
  if (typeof raw.explanation === 'string' && raw.explanation.trim()) return { ok: false, code: 'UNEXPECTED_EXPLANATION' };
  const parsed: Array<{ segmentId: string; text: string }> = [];
  for (const row of rows) {
    if (!isRecord(row)) return { ok: false, code: 'INVALID_STRUCTURE' };
    const id = typeof row.id === 'string' ? row.id : typeof row.segmentId === 'string' ? row.segmentId : undefined;
    const text = typeof row.text === 'string' ? row.text : typeof row.translation === 'string' ? row.translation : typeof row.targetText === 'string' ? row.targetText : undefined;
    if (id === undefined || text === undefined) return { ok: false, code: 'INVALID_STRUCTURE' };
    parsed.push({ segmentId: id, text });
  }
  return validateTranslationTexts(batch, parsed, opts);
}
function validateTranslationTexts(
  batch: Pick<TranslationBatch, 'segmentIds' | 'items' | 'mode'>,
  rows: readonly Readonly<{ segmentId: string; text: string }>[],
  opts: Readonly<{ targetLanguage?: string }>,
): TranslationBatchValidation {
  const expected = new Set(batch.segmentIds);
  const seen = new Set<string>();
  const duplicateIds: string[] = [];
  const unknownIds: string[] = [];
  const byId = new Map<string, string>();
  for (const row of rows) {
    if (!expected.has(row.segmentId)) { unknownIds.push(row.segmentId); continue; }
    if (seen.has(row.segmentId)) { duplicateIds.push(row.segmentId); continue; }
    seen.add(row.segmentId);
    const text = row.text.trim();
    if (!text) return { ok: false, code: 'EMPTY_TRANSLATION', detail: row.segmentId };
    if (/^<(!doctype|html|body)/i.test(text)) return { ok: false, code: 'HTTP_ERROR', detail: row.segmentId };
    if (/^(I('m| am) sorry|As an AI|I can(?:not|'t) (?:assist|help|translate)|抱歉[，,]?我(?:无法|不能)|作为(?:一个|一名)?AI)/i.test(text)) return { ok: false, code: 'PROVIDER_REFUSAL', detail: row.segmentId };
    if (/^(Sure[,，!]|Certainly[,，!]|Here (?:is|are|'s)\b|Translation:|以下是|译文如下)/i.test(text)) return { ok: false, code: 'UNEXPECTED_EXPLANATION', detail: row.segmentId };
    const item = batch.items.find((i) => i.segmentId === row.segmentId);
    const sourceLen = item?.sourceText.length ?? 0;
    if (text.length > Math.max(600, sourceLen * 12)) return { ok: false, code: 'ABNORMAL_LENGTH', detail: row.segmentId };
    if (sourceLen >= 60 && text.length < Math.max(2, Math.floor(sourceLen * 0.02))) return { ok: false, code: 'ABNORMAL_LENGTH', detail: row.segmentId };
    if (opts.targetLanguage && targetScriptMismatch(text, opts.targetLanguage)) return { ok: false, code: 'WRONG_LANGUAGE', detail: row.segmentId };
    byId.set(row.segmentId, text);
  }
  if (unknownIds.length) return { ok: false, code: 'UNKNOWN_SEGMENT_IDS', unknownIds };
  if (duplicateIds.length) return { ok: false, code: 'DUPLICATE_SEGMENT_IDS', duplicateIds };
  const missingIds = batch.segmentIds.filter((id) => !byId.has(id));
  if (missingIds.length) return { ok: false, code: 'MISSING_SEGMENTS', missingIds };
  return { ok: true, translations: batch.segmentIds.map((id) => ({ segmentId: id, text: byId.get(id)! })) };
}

// ---------------------------------------------------------------------------
// Task lifecycle
// ---------------------------------------------------------------------------
export function translationTaskStats(task: TranslationTask): TranslationTaskStats {
  const reusedSegments = task.reusedSegments?.length ?? 0;
  if (task.batches.length === 0 && task.batchSummary) {
    const s = task.batchSummary;
    return {
      totalBatches: s.totalBatches, doneBatches: s.doneBatches, failedBatches: s.failedBatches,
      pendingBatches: s.pendingBatches, processingBatches: s.processingBatches,
      totalSegments: s.totalSegments ?? 0, translatedSegments: s.translatedSegments ?? 0,
      reusedSegments: s.reusedSegments ?? reusedSegments, serviceCalls: s.serviceCalls ?? 0,
      estimatedChars: 0, estimatedTokens: 0,
    };
  }
  let done = 0, failed = 0, pending = 0, processing = 0, serviceCalls = 0, totalSegments = 0, translatedSegments = 0, estimatedChars = 0, estimatedTokens = 0;
  for (const b of task.batches) {
    totalSegments += b.segmentIds.length; estimatedChars += b.estimatedChars; estimatedTokens += b.estimatedTokens;
    if (b.state === 'done' || b.state === 'reused') { done++; translatedSegments += b.segmentIds.length + (b.reusedFromSegmentId ? 1 : 0); serviceCalls += b.attempts; }
    else if (b.state === 'failed') { failed++; serviceCalls += b.attempts; }
    else if (b.state === 'processing') { processing++; serviceCalls++; }
    else pending++;
  }
  return { totalBatches: task.batches.length, doneBatches: done, failedBatches: failed, pendingBatches: pending, processingBatches: processing, totalSegments, translatedSegments, reusedSegments, serviceCalls, estimatedChars, estimatedTokens };
}
function deriveTranslationState(task: TranslationTask, preserve?: TranslationTaskState): TranslationTaskState {
  if (preserve) return preserve;
  if (task.cancelledAt !== undefined) return 'cancelled';
  const st = translationTaskStats(task);
  if (st.totalBatches === 0) return 'complete';
  if (st.doneBatches === st.totalBatches) return 'complete';
  if (st.processingBatches > 0) return 'processing';
  if (st.doneBatches > 0) return 'partially_complete';
  if (st.failedBatches === st.totalBatches) return 'failed';
  if (st.failedBatches > 0 && st.pendingBatches === 0) return 'failed';
  return 'queued';
}
export function beginTranslationBatch(task: TranslationTask, batchId: string, executionId: string, now: number): Result<TranslationTask> {
  if (!executionId) return fail('EXECUTION_ID_REQUIRED');
  const idx = task.batches.findIndex((b) => b.id === batchId);
  if (idx < 0) return fail('TRANSLATION_BATCH_NOT_FOUND');
  const b = task.batches[idx]!;
  if (b.state !== 'pending') return fail('TRANSLATION_BATCH_NOT_PENDING', b.state);
  if (['cancelled', 'complete', 'paused', 'waiting_authorization', 'waiting_budget', 'waiting_external', 'waiting_review'].includes(task.state)) return fail('INVALID_TRANSLATION_TASK_TRANSITION', task.state);
  const updated: TranslationBatch = { ...b, state: 'processing', attempts: b.attempts + 1, executionId, startedAt: now };
  const batches = task.batches.map((x, i) => (i === idx ? updated : x));
  const { waitReason: _w, errorCode: _e, ...rest } = task; void _w; void _e;
  return { ok: true, value: { ...rest, batches, state: 'processing', revision: task.revision + 1, updatedAt: now } };
}
export function completeTranslationBatch(
  task: TranslationTask,
  batchId: string,
  output: Readonly<{ result: TranslationBatchResult }>,
  now: number,
): Result<TranslationTask> {
  const idx = task.batches.findIndex((b) => b.id === batchId);
  if (idx < 0) return fail('TRANSLATION_BATCH_NOT_FOUND');
  const b = task.batches[idx]!;
  if (b.state !== 'processing' && b.state !== 'pending') return fail('TRANSLATION_BATCH_STATE_INVALID', b.state);
  const updated: TranslationBatch = { ...b, state: 'done', result: output.result, completedAt: now };
  const { executionId: _ex, errorCode: _er, ...restB } = updated; void _ex; void _er;
  const batches = task.batches.map((x, i) => (i === idx ? restB : x));
  const next = { ...task, batches };
  const state = deriveTranslationState(next, task.state === 'paused' ? 'paused' : undefined);
  const costSummary = mergeTaskCost(task.costSummary, output.result);
  const { waitReason: _w, errorCode: _e, ...rest } = next; void _w; void _e;
  return { ok: true, value: { ...rest, state, revision: task.revision + 1, updatedAt: now, costSummary, ...(state === 'complete' ? { completedAt: now } : {}) } };
}
function mergeTaskCost(summary: TranslationTaskCostSummary, result: TranslationBatchResult): TranslationTaskCostSummary {
  if (result.costState === 'uncertain') return { ...summary, state: 'uncertain', unknownNotFree: true };
  if (result.costState === 'estimated_only') return { ...summary, state: 'estimated_only', unknownNotFree: true };
  if (result.costState === 'free') return summary.state === 'free' ? summary : { ...summary, state: 'free', confirmedMinor: (summary.confirmedMinor ?? 0) + 0, unknownNotFree: true };
  if (result.costState === 'confirmed') {
    const prev = summary.state === 'confirmed' || summary.state === 'free' ? summary : { ...summary, state: 'confirmed' as const };
    return { ...prev, state: 'confirmed', confirmedMinor: (prev.confirmedMinor ?? 0) + (result.costAmountMinor ?? 0), ...(result.currency ? { currency: result.currency } : {}), unknownNotFree: true };
  }
  return summary;
}
export function failTranslationBatch(task: TranslationTask, batchId: string, errorCode: string, now: number): Result<TranslationTask> {
  const idx = task.batches.findIndex((b) => b.id === batchId);
  if (idx < 0) return fail('TRANSLATION_BATCH_NOT_FOUND');
  const b = task.batches[idx]!;
  const { executionId: _ex, ...restB } = b; void _ex;
  const updated: TranslationBatch = { ...restB, state: 'failed', errorCode };
  const batches = task.batches.map((x, i) => (i === idx ? updated : x));
  const next = { ...task, batches };
  return { ok: true, value: { ...next, state: deriveTranslationState(next), errorCode, revision: task.revision + 1, updatedAt: now } };
}
export function requeueTranslationBatch(task: TranslationTask, batchId: string, now: number, preserveState = false): Result<TranslationTask> {
  const idx = task.batches.findIndex((b) => b.id === batchId);
  if (idx < 0) return fail('TRANSLATION_BATCH_NOT_FOUND');
  const b = task.batches[idx]!;
  if (b.state === 'done' || b.state === 'reused') return fail('TRANSLATION_BATCH_STATE_INVALID', b.state);
  const { executionId: _ex, executionOwner: _eo, executionFence: _ef, startedAt: _st, errorCode: _er, operation: _op, ...restB } = b; void _ex; void _eo; void _ef; void _st; void _er; void _op;
  const batches = task.batches.map((x, i) => (i === idx ? { ...restB, state: 'pending' as const, dispatchState: 'not_sent' as const } : x));
  const next = { ...task, batches };
  const preserve = preserveState ? task.state : undefined;
  return { ok: true, value: { ...next, state: deriveTranslationState(next, preserve), revision: task.revision + 1, updatedAt: now } };
}
export function pauseTranslationTask(task: TranslationTask, now: number): Result<TranslationTask> {
  if (task.state === 'cancelled' || task.state === 'complete') return fail('INVALID_TRANSLATION_TASK_TRANSITION', task.state);
  const batches = task.batches.map((b) => (b.state === 'processing' ? (({ executionId: _ex, executionOwner: _eo, executionFence: _ef, startedAt: _st, operation: _op, ...rest }) => { void _ex; void _eo; void _ef; void _st; void _op; return { ...rest, state: 'pending' as const, dispatchState: 'not_sent' as const }; })(b) : b));
  const { executionOwner: _eo, executionFence: _ef, leaseExpiresAt: _le, heartbeatAt: _hb, ...restTask } = task; void _eo; void _ef; void _le; void _hb;
  return { ok: true, value: { ...restTask, batches, state: 'paused', revision: task.revision + 1, updatedAt: now } };
}
export function resumeTranslationTask(task: TranslationTask, now: number): Result<TranslationTask> {
  if (!['paused', 'waiting_external', 'waiting_authorization', 'waiting_budget', 'waiting_review', 'failed', 'partially_complete'].includes(task.state))
    return fail('INVALID_TRANSLATION_TASK_TRANSITION', task.state);
  const batches = task.batches.map((b) => (
    b.state === 'processing' ? (({ executionId: _ex, executionOwner: _eo, executionFence: _ef, startedAt: _st, operation: _op, ...rest }) => { void _ex; void _eo; void _ef; void _st; void _op; return { ...rest, state: 'pending' as const, dispatchState: 'not_sent' as const }; })(b)
    : task.state === 'failed' && b.state === 'failed' ? (({ errorCode: _er, ...rest }) => { void _er; return { ...rest, state: 'pending' as const }; })(b)
    : b
  ));
  const next = { ...task, batches };
  const { waitReason: _w, errorCode: _e, ...rest } = next; void _w; void _e;
  return { ok: true, value: { ...rest, state: deriveTranslationState(next), revision: task.revision + 1, updatedAt: now } };
}
export function cancelTranslationTask(task: TranslationTask, now: number): Result<TranslationTask> {
  if (task.state === 'complete' || task.state === 'cancelled') return fail('INVALID_TRANSLATION_TASK_TRANSITION', task.state);
  const batches = task.batches.map((b) => (b.state === 'pending' || b.state === 'processing' ? (({ executionId: _ex, ...rest }) => { void _ex; return { ...rest, state: 'cancelled' as const }; })(b) : b));
  return { ok: true, value: { ...task, batches, state: 'cancelled', cancelledAt: now, revision: task.revision + 1, updatedAt: now } };
}
export function retryFailedTranslationBatches(task: TranslationTask, now: number): Result<TranslationTask> {
  if (task.state === 'cancelled' || task.state === 'complete') return fail('INVALID_TRANSLATION_TASK_TRANSITION', task.state);
  let changed = false;
  const batches = task.batches.map((b) => {
    if (b.state !== 'failed') return b;
    if (b.errorCode === 'OUTCOME_UNCERTAIN' || b.dispatchState === 'outcome_uncertain') {
      // Sent unknown-cost operation must be explicitly reconciled before any resend.
      return b;
    }
    changed = true;
    const { errorCode: _er, executionId: _ex, operation: _op, dispatchState: _ds, ...rest } = b; void _er; void _ex; void _op; void _ds;
    return { ...rest, state: 'pending' as const, dispatchState: 'not_sent' as const };
  });
  if (!changed) return fail('NO_FAILED_TRANSLATION_BATCHES');
  const next = { ...task, batches };
  const { waitReason: _w, errorCode: _e, ...rest } = next; void _w; void _e;
  return { ok: true, value: { ...rest, state: deriveTranslationState(next), revision: task.revision + 1, updatedAt: now } };
}
export type TranslationReplanMode = 'continue_unfinished' | 'retranslate_unconfirmed' | 'candidate_compare';
export type TranslationReplanOptions = Readonly<{
  mode?: TranslationReplanMode;
  policy?: Partial<TranslationBatchPolicy>;
  contextPolicy?: Partial<TranslationContextPolicy>;
  glossaries?: readonly Glossary[];
  sourceSegments?: readonly TranslationSourceSegment[];
  now?: number;
  authorization?: TranslationAuthorizationBinding;
  taskId?: string;
}>;

function batchCostStateForService(service: TranslationServiceBinding, chars: number, tokens: number, requests: number, previous?: TranslationTaskCostSummary): TranslationTaskCostSummary {
  const next = estimateTranslationTaskCost(service, { characters: chars, tokens, requests });
  if (previous && previous.confirmedMinor !== undefined && previous.confirmedMinor > 0 && next.state === 'free') {
    return { ...next, state: 'confirmed', confirmedMinor: previous.confirmedMinor, ...(previous.currency ? { currency: previous.currency } : {}) };
  }
  if (previous && previous.state === 'uncertain' && next.state !== 'uncertain') {
    return { ...next, state: 'uncertain', reason: previous.reason ?? 'previous_uncertain_cost_pending', unknownNotFree: true };
  }
  return next;
}
function rebuildBatchItemsForService(
  task: TranslationTask,
  items: readonly TranslationBatchItem[],
  service: TranslationServiceBinding,
  contextPolicy: TranslationContextPolicy,
  glossaries: readonly Glossary[] | undefined,
  sourceSegments: readonly TranslationSourceSegment[] | undefined,
): TranslationBatchItem[] {
  const resolved = glossaries ? resolveEffectiveGlossary(glossaries, { sourceLanguage: task.sourceLanguage, targetLanguage: task.targetLanguage }) : [];
  const byId = new Map((sourceSegments ?? []).map((s) => [s.id, s]));
  const promptVersion = service.promptVersion;
  const paramsVersion = service.paramsVersion;
  const strategy = 'paragraph_context_full_translation_v1';
  return items.map((item) => {
    const seg = byId.get(item.segmentId);
    let contextText = item.contextText;
    let contextId = item.contextId;
    let relevantTerms = item.relevantTerms;
    let glossaryFingerprint = item.glossaryFingerprint;
    if (seg) {
      const ctx = buildBoundedTranslationContext(sourceSegments ?? [seg], seg, contextPolicy, resolved);
      contextText = ctx.contextText;
      contextId = ctx.contextId;
      relevantTerms = ctx.relevantTerms.map((r) => ({ source: r.term.source, target: r.term.target, status: r.term.status, category: r.term.category }));
      glossaryFingerprint = contextPolicy.includeGlossaryTerms ? ctx.relevantTermsFingerprint : 'none';
    } else if (glossaries && contextPolicy.includeGlossaryTerms) {
      const matched = computeRelevantGlossaryTerms(item.sourceText, resolved);
      relevantTerms = matched.map((r) => ({ source: r.term.source, target: r.term.target, status: r.term.status, category: r.term.category }));
      glossaryFingerprint = relevantGlossaryFingerprint(matched);
    }
    const minimal: TranslationSourceSegment = seg ?? {
      id: item.segmentId, bookId: task.bookId, chapterIndex: 0, paragraphIndex: 0, sentenceIndex: 0, ordinal: 0,
      sourceKind: task.sourceKind, sourceText: item.sourceText, sourceHash: item.sourceHash, sourceRevision: task.sourceRevision,
      charCount: item.sourceText.length, tokenEstimate: estimateTranslationTokens(item.sourceText), startOffset: 0, endOffset: item.sourceText.length, paragraphKey: '0:0',
    };
    const reuseKey = translationSegmentReuseKey({
      sourceSegment: minimal, sourceLanguage: task.sourceLanguage, targetLanguage: task.targetLanguage,
      service, promptVersion, paramsVersion, strategy, contextId,
      relevantGlossaryFingerprint: contextPolicy.includeGlossaryTerms ? glossaryFingerprint : 'none',
      sourceRevision: task.sourceRevision,
    });
    return { ...item, contextText, contextId, relevantTerms, glossaryFingerprint, reuseKey };
  }).sort((a, b) => {
    const sa = byId.get(a.segmentId), sb = byId.get(b.segmentId);
    if (sa && sb) return sa.ordinal - sb.ordinal;
    return 0;
  });
}
function buildReplannedBatches(
  task: TranslationTask,
  taskId: string,
  revision: number,
  items: readonly TranslationBatchItem[],
  service: TranslationServiceBinding,
  policy: TranslationBatchPolicy,
): TranslationBatch[] {
  const mode = service.protocol === 'plain' ? 'plain' : 'structured';
  const maxSegments = mode === 'plain' ? 1 : policy.maxSegmentsPerBatch;
  const batches: TranslationBatch[] = [];
  let current: TranslationBatchItem[] = [];
  let curChars = 0, curTokens = 0, curBytes = 0;
  const flush = () => {
    if (!current.length) return;
    const index = batches.length;
    const batchItems = current;
    const itemChars = batchItems.reduce((n, x) => n + x.sourceText.length + x.contextText.length + x.relevantTerms.reduce((m, t) => m + t.source.length + t.target.length, 0), 0);
    const itemTokens = batchItems.reduce((n, x) => {
      const segText = x.sourceText;
      return n + estimateTranslationTokens(segText) + estimateTranslationTokens(x.contextText) + x.relevantTerms.length * 4;
    }, 0);
    const itemBytes = utf8Bytes(JSON.stringify(batchItems.map((x) => ({ id: x.segmentId, text: x.sourceText, context: x.contextText, terms: x.relevantTerms }))));
    const sourceFingerprint = 'sf-' + hash128(JSON.stringify(batchItems.map((x) => [x.segmentId, x.sourceHash, x.contextId, x.glossaryFingerprint, x.sourceText.length])));
    const contextFingerprint = 'cf-' + hash128(JSON.stringify(batchItems.map((x) => x.contextId)));
    const reuseKey = 'tbr-' + hash128(JSON.stringify({
      keys: batchItems.map((x) => x.reuseKey), mode, sourceLanguage: task.sourceLanguage, targetLanguage: task.targetLanguage,
      service: [service.serviceId, service.serviceVersion, service.providerId, service.modelId ?? '', service.modelVersion ?? '', service.connection, service.environment],
      promptVersion: service.promptVersion, paramsVersion: service.paramsVersion, strategy: task.sourceKind,
    }));
    batches.push({
      id: `${taskId}:r${revision}:b${index}`, index, taskId, segmentIds: batchItems.map((x) => x.segmentId), items: batchItems,
      sourceLanguage: task.sourceLanguage, targetLanguage: task.targetLanguage, mode,
      sourceFingerprint, reuseKey, contextFingerprint,
      ...(service.glossaryVersion !== undefined ? { glossaryVersion: service.glossaryVersion } : {}),
      promptVersion: service.promptVersion, paramsVersion: service.paramsVersion,
      estimatedChars: itemChars, estimatedTokens: itemTokens, requestBodyBytes: itemBytes,
      state: 'pending', attempts: 0, dispatchState: 'not_sent',
    });
    current = []; curChars = 0; curTokens = 0; curBytes = 0;
  };
  for (const item of items) {
    const itemChars = item.sourceText.length + item.contextText.length + item.relevantTerms.reduce((n, t) => n + t.source.length + t.target.length, 0);
    const itemTokens = estimateTranslationTokens(item.sourceText) + estimateTranslationTokens(item.contextText) + item.relevantTerms.length * 4;
    const itemBytes = utf8Bytes(JSON.stringify({ id: item.segmentId, text: item.sourceText, context: item.contextText, terms: item.relevantTerms }));
    if (itemChars > policy.maxCharsPerBatch || itemTokens > policy.maxEstimatedTokensPerBatch || itemBytes > policy.maxRequestBodyBytes) {
      flush();
      batches.push({
        id: `${taskId}:r${revision}:b${batches.length}`, index: batches.length, taskId, segmentIds: [item.segmentId], items: [item],
        sourceLanguage: task.sourceLanguage, targetLanguage: task.targetLanguage, mode,
        sourceFingerprint: 'sf-' + hash128(JSON.stringify([item.segmentId, item.sourceHash, item.contextId])),
        reuseKey: 'tbr-' + hash128(JSON.stringify([item.reuseKey, mode, service.serviceId])),
        contextFingerprint: 'cf-' + hash128(item.contextId),
        ...(service.glossaryVersion !== undefined ? { glossaryVersion: service.glossaryVersion } : {}),
        promptVersion: service.promptVersion, paramsVersion: service.paramsVersion,
        estimatedChars: itemChars, estimatedTokens: itemTokens, requestBodyBytes: itemBytes,
        state: 'failed', attempts: 0, errorCode: 'SEGMENT_EXCEEDS_PROVIDER_LIMIT', dispatchState: 'not_sent',
      });
      continue;
    }
    const boundary = current.length > 0 && (
      current.length >= maxSegments || curChars + itemChars > policy.maxCharsPerBatch ||
      curTokens + itemTokens > policy.maxEstimatedTokensPerBatch || curBytes + itemBytes > policy.maxRequestBodyBytes
    );
    if (boundary) flush();
    current.push(item); curChars += itemChars; curTokens += itemTokens; curBytes += itemBytes;
  }
  flush();
  return batches;
}

/**
 * Replan unfinished work for a new service/model/protocol/context without touching completed results or protected text.
 * Completed batches keep original provenance; the returned task drops prior authorization (must re-authorize).
 */
export function replanTranslationTask(
  task: TranslationTask,
  service: TranslationServiceBinding,
  opts: TranslationReplanOptions = {},
): Result<TranslationTask> {
  const now = opts.now ?? Date.now();
  const mode: TranslationReplanMode = opts.mode ?? 'continue_unfinished';
  if (mode !== 'candidate_compare' && (task.state === 'cancelled' || task.state === 'complete')) {
    return fail('INVALID_TRANSLATION_TASK_TRANSITION', task.state);
  }
  const normalizedService: TranslationServiceBinding = { ...service };
  const policyResult = normalizeTranslationBatchPolicy(opts.policy ?? task.policy);
  if (!policyResult.ok) return policyResult;
  const policy = { ...policyResult.value, maxSegmentsPerBatch: normalizedService.protocol === 'plain' ? 1 : policyResult.value.maxSegmentsPerBatch };
  const contextPolicy = normalizeTranslationContextPolicy(opts.contextPolicy ?? task.contextPolicy);
  const protectedIds = new Set(task.skippedProtectedSegmentIds ?? []);
  const existingProtected = new Set(task.skippedProtectedSegmentIds ?? []);
  const allItems = task.batches.flatMap((b) => b.items);
  let selectedItems: TranslationBatchItem[];
  let keptBatches: TranslationBatch[];
  if (mode === 'continue_unfinished') {
    const pendingBatches = task.batches.filter((b) => b.state !== 'done' && b.state !== 'reused');
    if (pendingBatches.some((b) => b.errorCode === 'OUTCOME_UNCERTAIN' || b.dispatchState === 'outcome_uncertain')) {
      return fail('RECONCILIATION_REQUIRED', 'OUTCOME_UNCERTAIN');
    }
    selectedItems = pendingBatches.flatMap((b) => b.items).filter((it) => !protectedIds.has(it.segmentId));
    keptBatches = task.batches.filter((b) => b.state === 'done' || b.state === 'reused');
    if (!selectedItems.length) return fail('NO_UNFINISHED_TRANSLATION_BATCHES');
  } else if (mode === 'retranslate_unconfirmed') {
    const candidates = allItems.filter((it) => !protectedIds.has(it.segmentId));
    if (!candidates.length) return fail('NO_RETRANSLATE_TRANSLATION_SEGMENTS');
    selectedItems = candidates;
    const selectedSet = new Set(selectedItems.map((i) => i.segmentId));
    keptBatches = task.batches.filter((b) => (b.state === 'done' || b.state === 'reused') && b.items.length > 0 && b.items.every((it) => !selectedSet.has(it.segmentId) || existingProtected.has(it.segmentId)));
  } else {
    // candidate_compare: create an independent candidate task; never overwrite existing document results.
    const candidates = allItems.filter((it) => !protectedIds.has(it.segmentId));
    if (!candidates.length) return fail('NO_COMPARE_TRANSLATION_SEGMENTS');
    selectedItems = candidates;
    keptBatches = [];
  }
  const rebuiltItems = rebuildBatchItemsForService(task, selectedItems, normalizedService, contextPolicy, opts.glossaries, opts.sourceSegments);
  const isCandidate = mode === 'candidate_compare';
  const nextTaskId = isCandidate ? (opts.taskId ?? `${task.id}:candidate:${now}`) : task.id;
  const revision = isCandidate ? 1 : (task.replanRevision ?? 0) + 1;
  // Candidate tasks use fresh batch ids based on candidate task id; existing kept batches unchanged.
  const newBatches = buildReplannedBatches(task, nextTaskId, revision, rebuiltItems, normalizedService, policy);
  const kept = keptBatches.map((b) => ({
    ...b,
    // Completed results remain immutable and keep their original service provenance.
  }));
  const batches = [...kept, ...newBatches].map((b, i) => ({ ...b, index: i }));
  const estimatedChars = newBatches.reduce((n, b) => n + b.estimatedChars, 0);
  const estimatedTokens = newBatches.reduce((n, b) => n + b.estimatedTokens, 0);
  const costSummary = batchCostStateForService(normalizedService, estimatedChars, estimatedTokens, newBatches.filter((b) => b.state !== 'failed').length, task.costSummary);
  const baseNext: TranslationTask = {
    ...task,
    id: nextTaskId,
    intent: isCandidate ? 'compare_candidate' : (mode === 'retranslate_unconfirmed' ? 'force_retranslate' : task.intent),
    ...(isCandidate ? { purpose: 'compare_candidate' as const } : mode === 'retranslate_unconfirmed' ? { purpose: 'retranslate' as const } : task.purpose !== undefined ? { purpose: task.purpose } : {}),
    policy, contextPolicy,
    service: {
      ...normalizedService,
      promptVersion: normalizedService.promptVersion ?? task.service.promptVersion,
      paramsVersion: normalizedService.paramsVersion ?? task.service.paramsVersion,
      ...(normalizedService.glossaryVersion ?? task.glossaryVersion ? { glossaryVersion: normalizedService.glossaryVersion ?? task.glossaryVersion } : {}),
    },
    ...(normalizedService.glossaryVersion ?? task.glossaryVersion ? { glossaryVersion: normalizedService.glossaryVersion ?? task.glossaryVersion } : {}),
    batches,
    replanRevision: revision,
    revision: isCandidate ? 1 : task.revision + 1,
    updatedAt: now,
    createdAt: isCandidate ? now : task.createdAt,
    costSummary,
    originalTextUnchanged: true,
  };
  const { authorization: _auth, executionOwner: _eo, executionFence: _ef, leaseExpiresAt: _le, heartbeatAt: _hb, waitReason: _wr, errorCode: _ec, cancelledAt: _ca, completedAt: _co, ...clean } = baseNext; void _auth; void _eo; void _ef; void _le; void _hb; void _wr; void _ec; void _ca; void _co;
  const state = isCandidate ? (newBatches.length ? 'queued' : 'failed') : deriveTranslationState(clean as TranslationTask);
  return {
    ok: true,
    value: {
      ...clean,
      state,
      ...(opts.authorization && !isCandidate ? { authorization: opts.authorization } : {}),
      ...(state === 'complete' ? { completedAt: now } : {}),
    },
  };
}
export function switchTranslationTaskService(
  task: TranslationTask,
  service: TranslationServiceBinding,
  now: number,
  opts: Omit<TranslationReplanOptions, 'now'> = {},
): Result<TranslationTask> {
  return replanTranslationTask(task, { ...service, promptVersion: service.promptVersion, paramsVersion: service.paramsVersion }, { ...opts, now });
}
export function validateTranslationTaskOwnership(
  task: Pick<TranslationTask, 'executionOwner' | 'executionFence' | 'leaseExpiresAt'>,
  ownerId: string,
  fence: number,
  now: number,
): Result<true> {
  if (!ownerId || !task.executionOwner || task.executionOwner !== ownerId) return fail('TASK_OWNERSHIP_LOST', task.executionOwner ?? 'none');
  if ((task.executionFence ?? 0) !== fence) return fail('TASK_FENCE_MISMATCH', `${task.executionFence ?? 0}!=${fence}`);
  if (task.leaseExpiresAt !== undefined && now >= task.leaseExpiresAt) return fail('TASK_LEASE_EXPIRED', String(task.leaseExpiresAt));
  return { ok: true, value: true };
}
export function isTranslationTaskLeaseValid(task: Pick<TranslationTask, 'executionOwner' | 'leaseExpiresAt'>, now: number): boolean {
  return Boolean(task.executionOwner) && task.leaseExpiresAt !== undefined && task.leaseExpiresAt > now;
}
export function heartbeatTranslationTask(
  task: TranslationTask,
  ownerId: string,
  fence: number,
  now: number,
  leaseMs: number,
): Result<TranslationTask> {
  const own = validateTranslationTaskOwnership(task, ownerId, fence, now);
  if (!own.ok) return own;
  return { ok: true, value: { ...task, heartbeatAt: now, leaseExpiresAt: now + Math.max(1000, leaseMs), revision: task.revision + 1, updatedAt: now } };
}
function isPaidService(service: TranslationServiceBinding): boolean {
  return service.cost?.kind === 'metered' || service.cost?.kind === 'unknown';
}
function nextOperationSequenceFor(task: TranslationTask): { issuer: string; scope: string; next: number } {
  const issuer = task.operationIssuer ?? task.id;
  const scope = task.operationScope ?? `${task.bookId}:${task.id}:${task.purpose ?? 'translate'}`;
  const next = task.nextOperationSequence ?? 1;
  return { issuer, scope, next };
}
export function claimTranslationBatchOwned(
  task: TranslationTask,
  batchId: string,
  executionId: string,
  ownerId: string,
  leaseMs: number,
  now: number,
  opts: Readonly<{ allowTakeover?: boolean }> = {},
): Result<Readonly<{ task: TranslationTask; duplicate: boolean; fence: number }>> {
  if (!executionId || !ownerId) return fail('EXECUTION_ID_REQUIRED');
  const idx = task.batches.findIndex((b) => b.id === batchId);
  if (idx < 0) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
  const batch = task.batches[idx]!;
  if (batch.state === 'done' || batch.state === 'reused') return { ok: true, value: { task, duplicate: true, fence: task.executionFence ?? 0 } };
  if (batch.state === 'processing') {
    if (batch.dispatchState === 'outcome_uncertain' || (isPaidService(task.service) && (batch.dispatchState === 'sent' || batch.dispatchState === 'response_received'))) {
      return fail('BATCH_OUTCOME_UNCERTAIN', batchId);
    }
    if (isTranslationTaskLeaseValid(task, now) && task.executionOwner !== ownerId) return fail('TASK_LEASED_BY_OTHER', task.executionOwner ?? '');
    if (!opts.allowTakeover) return fail('TRANSLATION_BATCH_ALREADY_CLAIMED', batchId);
  }
  if (batch.state !== 'pending') return fail('TRANSLATION_BATCH_NOT_PENDING', batch.state);
  if (['cancelled', 'complete', 'paused', 'waiting_authorization', 'waiting_budget', 'waiting_external', 'waiting_review'].includes(task.state)) {
    return fail('INVALID_TRANSLATION_TASK_TRANSITION', task.state);
  }
  if (task.state === 'processing' && task.executionOwner && task.executionOwner !== ownerId && isTranslationTaskLeaseValid(task, now)) {
    return fail('TASK_LEASED_BY_OTHER', task.executionOwner);
  }
  const sameOwnerLease = task.executionOwner === ownerId && task.executionFence !== undefined && isTranslationTaskLeaseValid(task, now);
  const fence = sameOwnerLease ? task.executionFence! : (task.executionFence ?? 0) + 1;
  const opInfo = nextOperationSequenceFor(task);
  let operation: TranslationOperationIdentity;
  let nextSequence = opInfo.next;
  if (batch.operation) operation = batch.operation;
  else {
    operation = { issuer: opInfo.issuer, scope: opInfo.scope, sequence: nextSequence };
    nextSequence += 1;
  }
  const updatedBatch: TranslationBatch = {
    ...batch, state: 'processing', attempts: batch.attempts + 1, executionId,
    executionOwner: ownerId, executionFence: fence, dispatchState: 'not_sent', operation, startedAt: now,
  };
  const batches = task.batches.map((x, i) => (i === idx ? updatedBatch : x));
  const { waitReason: _w, errorCode: _e, completedAt: _c, ...rest } = task; void _w; void _e; void _c;
  return {
    ok: true,
    value: {
      task: {
        ...rest, batches, state: 'processing', revision: task.revision + 1, updatedAt: now,
        executionOwner: ownerId, executionFence: fence, leaseExpiresAt: now + Math.max(1000, leaseMs), heartbeatAt: now,
        operationIssuer: opInfo.issuer, operationScope: opInfo.scope, nextOperationSequence: nextSequence,
      },
      duplicate: false, fence,
    },
  };
}
export function markTranslationBatchDispatch(
  task: TranslationTask,
  batchId: string,
  ownerId: string,
  fence: number,
  dispatchState: TranslationDispatchState,
  now: number,
  leaseMs = 30_000,
): Result<TranslationTask> {
  const own = validateTranslationTaskOwnership(task, ownerId, fence, now);
  if (!own.ok) return own;
  const idx = task.batches.findIndex((b) => b.id === batchId);
  if (idx < 0) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
  const b = task.batches[idx]!;
  if (b.state !== 'processing' || b.executionOwner !== ownerId || b.executionFence !== fence) return fail('TRANSLATION_BATCH_CLAIM_CONFLICT', batchId);
  const prev = b.dispatchState ?? 'not_sent';
  const allowed: Record<TranslationDispatchState, readonly TranslationDispatchState[]> = {
    not_sent: ['sent', 'outcome_uncertain'],
    sent: ['response_received', 'committed', 'outcome_uncertain'],
    response_received: ['committed', 'outcome_uncertain'],
    committed: [],
    outcome_uncertain: [],
  };
  if (dispatchState !== prev && !allowed[prev].includes(dispatchState)) return fail('INVALID_DISPATCH_TRANSITION', `${prev}->${dispatchState}`);
  const batches = task.batches.map((x, i) => (i === idx ? { ...x, dispatchState } : x));
  return { ok: true, value: { ...task, batches, heartbeatAt: now, leaseExpiresAt: now + Math.max(1000, leaseMs), revision: task.revision + 1, updatedAt: now } };
}
export function markTranslationBatchOutcomeUncertain(
  task: TranslationTask,
  batchId: string,
  now: number,
): Result<TranslationTask> {
  const idx = task.batches.findIndex((b) => b.id === batchId);
  if (idx < 0) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
  const b = task.batches[idx]!;
  const { executionId: _ex, ...restB } = b; void _ex;
  const updated: TranslationBatch = { ...restB, state: 'failed', errorCode: 'OUTCOME_UNCERTAIN', dispatchState: 'outcome_uncertain' };
  const batches = task.batches.map((x, i) => (i === idx ? updated : x));
  const { executionOwner: _eo, executionFence: _ef, leaseExpiresAt: _le, heartbeatAt: _hb, ...rest } = task; void _eo; void _ef; void _le; void _hb;
  return { ok: true, value: { ...rest, batches, state: 'waiting_review', waitReason: 'OUTCOME_UNCERTAIN', revision: task.revision + 1, updatedAt: now } };
}
/** Move an in-flight retryable/auth/budget/external failure into an explicit waiting state; batch is requeued for resume without losing completed work. */
export function waitTranslationTask(
  task: TranslationTask,
  batchId: string,
  wait: 'authorization' | 'budget' | 'external',
  reason: string,
  now: number,
): Result<TranslationTask> {
  if (task.state === 'cancelled' || task.state === 'complete') return fail('INVALID_TRANSLATION_TASK_TRANSITION', task.state);
  const idx = task.batches.findIndex((b) => b.id === batchId);
  if (idx < 0) return fail('TRANSLATION_BATCH_NOT_FOUND', batchId);
  const b = task.batches[idx]!;
  if (b.state === 'done' || b.state === 'reused') return fail('TRANSLATION_BATCH_STATE_INVALID', b.state);
  const { executionId: _ex, executionOwner: _oo, executionFence: _ff, startedAt: _st, errorCode: _er, ...restB } = b; void _ex; void _oo; void _ff; void _st; void _er;
  const batches = task.batches.map((x, i) => (i === idx ? { ...restB, state: 'pending' as const, dispatchState: 'not_sent' as const } : x));
  const { executionOwner: _eo, executionFence: _ef, leaseExpiresAt: _le, heartbeatAt: _hb, ...rest } = task; void _eo; void _ef; void _le; void _hb;
  return {
    ok: true,
    value: { ...rest, batches, state: `waiting_${wait}` as TranslationTaskState, waitReason: reason, revision: task.revision + 1, updatedAt: now },
  };
}
export function recoverInterruptedTranslationTask(task: TranslationTask, now: number, opts: Readonly<{ force?: boolean; ignoreLease?: boolean }> = {}): Result<TranslationTask> {
  if (task.state === 'cancelled' || task.state === 'complete') return fail('INVALID_TRANSLATION_TASK_TRANSITION', task.state);
  // Valid leases are never reset by observer tabs or fresh workspaces.
  if (!opts.force && !opts.ignoreLease && isTranslationTaskLeaseValid(task, now)) return { ok: true, value: task };
  let changed = false;
  let uncertain = false;
  const batches = task.batches.map((b) => {
    if (b.state !== 'processing') return b;
    changed = true;
    if (isPaidService(task.service) && (b.dispatchState === 'sent' || b.dispatchState === 'response_received' || b.dispatchState === 'outcome_uncertain')) {
      uncertain = true;
      const { executionId: _ex, ...restB } = b; void _ex;
      return { ...restB, state: 'failed' as const, errorCode: 'OUTCOME_UNCERTAIN', dispatchState: 'outcome_uncertain' as const };
    }
    const { executionId: _ex, executionOwner: _oo, executionFence: _ff, startedAt: _st, ...restB } = b; void _ex; void _oo; void _ff; void _st;
    return { ...restB, state: 'pending' as const, dispatchState: 'not_sent' as const };
  });
  if (!changed && task.state !== 'processing') return { ok: true, value: task };
  const next = { ...task, batches };
  const { executionOwner: _eo, executionFence: _ef, leaseExpiresAt: _le, heartbeatAt: _hb, waitReason: _wr, errorCode: _ec, ...rest } = next;
  void _eo; void _ef; void _le; void _hb; void _wr; void _ec;
  if (uncertain) {
    return { ok: true, value: { ...rest, state: 'waiting_review', waitReason: 'OUTCOME_UNCERTAIN', revision: task.revision + 1, updatedAt: now } };
  }
  return { ok: true, value: { ...rest, state: deriveTranslationState(rest as TranslationTask), revision: task.revision + 1, updatedAt: now } };
}
export function nextRunnableTranslationBatches(task: TranslationTask, limit = 1): readonly TranslationBatch[] {
  if (['paused', 'cancelled', 'complete', 'waiting_authorization', 'waiting_budget', 'waiting_external', 'waiting_review'].includes(task.state)) return [];
  return task.batches.filter((b) => b.state === 'pending').slice(0, Math.max(1, limit));
}

// ---------------------------------------------------------------------------
// Translation documents, editing, import, undo, candidate apply
// ---------------------------------------------------------------------------
export function createTranslationDocument(input: Readonly<{
  id: string; bookId: string; sourceKind: TranslationSourceKind; transcriptId?: string;
  sourceLanguage: string; targetLanguage: string; nativeLanguage?: string;
  sourceSegments: readonly TranslationSourceSegment[]; sourceRevision: number; createdAt: number; importedFrom?: string;
}>): TranslationDocument {
  const segments: TranslationSegment[] = [...input.sourceSegments].sort((a, b) => a.ordinal - b.ordinal).map((s) => ({
    id: s.id, sourceSegmentId: s.id, ordinal: s.ordinal,
    ...(s.chapterId !== undefined ? { chapterId: s.chapterId } : {}),
    chapterIndex: s.chapterIndex, paragraphIndex: s.paragraphIndex, sentenceIndex: s.sentenceIndex,
    paragraphKey: s.paragraphKey, sourceLayer: s.sourceKind, sourceText: s.sourceText, sourceHash: s.sourceHash,
    sourceRevision: s.sourceRevision, sourceLanguage: input.sourceLanguage, targetLanguage: input.targetLanguage,
    status: 'pending', userConfirmed: false, manualEdit: false, updatedAt: input.createdAt,
  }));
  return {
    schemaVersion: 1, id: input.id, bookId: input.bookId, sourceKind: input.sourceKind,
    ...(input.transcriptId !== undefined ? { transcriptId: input.transcriptId } : {}),
    sourceLanguage: input.sourceLanguage, targetLanguage: input.targetLanguage,
    ...(input.nativeLanguage !== undefined ? { nativeLanguage: input.nativeLanguage } : {}),
    sourceRevision: input.sourceRevision, createdAt: input.createdAt, updatedAt: input.createdAt, revision: 1,
    segments, undoStack: [], ...(input.importedFrom !== undefined ? { importedFrom: input.importedFrom } : {}), originalTextUnchanged: true,
  };
}
export function createTranslationDocumentFromTranscript(input: Readonly<{
  id: string; bookId: string; transcript: TranscriptDocument; sourceLanguage?: string; targetLanguage: string; nativeLanguage?: string; createdAt: number;
}>): TranslationDocument {
  const sourceSegments = buildTranslationSourceSegments({
    bookId: input.bookId, sourceKind: 'corrected_transcript', revision: input.transcript.revision,
    ...(input.sourceLanguage ?? input.transcript.language ? { language: input.sourceLanguage ?? input.transcript.language } : {}),
    transcript: {
      id: input.transcript.id, revision: input.transcript.revision,
      ...(input.transcript.language ? { language: input.transcript.language } : {}),
      segments: input.transcript.segments.map((s) => ({
        id: s.id, text: s.text,
        ...(s.chapterOrder !== undefined ? { chapterIndex: s.chapterOrder } : s.chapterId ? { chapterId: s.chapterId } : {}),
        ...(s.chapterId !== undefined ? { chapterId: s.chapterId } : {}),
        ...(s.chapterOrder !== undefined ? { chapterOrder: s.chapterOrder } : {}),
        ...(s.segmentOrder !== undefined ? { segmentOrder: s.segmentOrder } : {}),
      })),
    },
  });
  return createTranslationDocument({
    id: input.id, bookId: input.bookId, sourceKind: 'corrected_transcript', transcriptId: input.transcript.id,
    sourceLanguage: input.sourceLanguage ?? input.transcript.language ?? 'zh', targetLanguage: input.targetLanguage,
    ...(input.nativeLanguage !== undefined ? { nativeLanguage: input.nativeLanguage } : {}),
    sourceSegments, sourceRevision: input.transcript.revision, createdAt: input.createdAt,
  });
}

export function parseBilingualLines(text: string): readonly Readonly<{ sourceText: string; targetText: string }>[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const pairs: Array<{ sourceText: string; targetText: string }> = [];
  for (let i = 0; i + 1 < lines.length; i += 2) pairs.push({ sourceText: lines[i]!, targetText: lines[i + 1]! });
  return pairs;
}
/** Import existing translation pairs into a translation document (target layer imported_translation; source untouched). */
export function importTranslationPairsIntoDocument(
  doc: TranslationDocument,
  pairs: readonly Readonly<{ sourceText: string; targetText: string }>[],
  now: number,
): Readonly<{ doc: TranslationDocument; matched: number; unmatched: number }> {
  if (doc.segments.some((s) => s.targetText)) return { doc, matched: 0, unmatched: pairs.length };
  const used = new Set<string>();
  const updates = new Map<string, TranslationSegment>();
  let matched = 0;
  for (const pair of pairs) {
    const src = pair.sourceText.trim();
    const tgt = pair.targetText.trim();
    if (!src || !tgt) continue;
    let seg = doc.segments.find((s) => !used.has(s.id) && s.sourceText.trim() === src);
    if (!seg) seg = doc.segments.find((s) => !used.has(s.id) && s.status === 'pending' && doc.segments.indexOf(s) === matched);
    if (!seg) continue;
    used.add(seg.id);
    matched++;
    updates.set(seg.id, {
      ...seg, targetText: tgt, originalTargetText: tgt, targetLayer: 'imported_translation', status: 'translated',
      provenance: { sourceLayer: seg.sourceLayer, targetLayer: 'imported_translation', sourceLanguage: doc.sourceLanguage, targetLanguage: doc.targetLanguage, createdAt: now, note: 'imported_translation' },
      updatedAt: now,
    });
  }
  if (!matched) return { doc, matched, unmatched: pairs.length };
  return {
    doc: { ...doc, segments: doc.segments.map((s) => updates.get(s.id) ?? s), revision: doc.revision + 1, updatedAt: now, importedFrom: 'bilingual_import' },
    matched, unmatched: pairs.length - matched,
  };
}

export const MAX_TRANSLATION_UNDO_ENTRIES = 20;
export const MAX_TRANSLATION_UNDO_BYTES = 512 * 1024;
function undoBytes(stack: readonly TranslationUndoEntry[]): number { let n = 0; for (const e of stack) n += JSON.stringify(e).length * 2; return n; }
function withTranslationUndo(doc: TranslationDocument, label: string, at: number, changes: readonly TranslationUndoChange[], recordUndo = true): readonly TranslationUndoEntry[] {
  const existing = doc.undoStack ?? [];
  if (!recordUndo) return existing;
  const entry: TranslationUndoEntry = { label, at, changes: changes.map((c) => ({ segmentId: c.segmentId, ...(c.before ? { before: c.before } : {}) })) };
  const stack = [...existing, entry];
  while (stack.length > MAX_TRANSLATION_UNDO_ENTRIES || undoBytes(stack) > MAX_TRANSLATION_UNDO_BYTES) {
    if (stack.length === 1) return existing;
    stack.shift();
  }
  return stack;
}
export function undoTranslationEdit(doc: TranslationDocument, now: number): Result<TranslationDocument> {
  const stack = doc.undoStack ?? [];
  if (!stack.length) return fail('NOTHING_TO_UNDO');
  const last = stack[stack.length - 1]!;
  const segments = [...doc.segments];
  for (const change of last.changes) {
    const idx = segments.findIndex((s) => s.id === change.segmentId);
    if (change.before) {
      if (idx >= 0) segments[idx] = change.before;
      else return fail('UNDO_TARGET_MISSING', change.segmentId);
    } else if (idx >= 0) segments.splice(idx, 1);
  }
  return { ok: true, value: { ...doc, segments, undoStack: stack.slice(0, -1), revision: doc.revision + 1, updatedAt: now } };
}
export function editTranslationSegmentText(doc: TranslationDocument, segmentId: string, targetText: string, now: number): Result<TranslationDocument> {
  const idx = doc.segments.findIndex((s) => s.id === segmentId);
  if (idx < 0) return fail('TRANSLATION_SEGMENT_NOT_FOUND');
  const trimmed = targetText.trim();
  if (!trimmed) return fail('EMPTY_TRANSLATION');
  const old = doc.segments[idx]!;
  const updated: TranslationSegment = {
    ...old, targetText: trimmed, originalTargetText: old.originalTargetText ?? old.targetText ?? trimmed,
    targetLayer: 'user_corrected_translation', status: 'user_edited', manualEdit: true, userConfirmed: false, needsReview: false,
    provenance: {
      ...(old.provenance ?? { sourceLayer: old.sourceLayer, targetLayer: 'user_corrected_translation' as const, sourceLanguage: doc.sourceLanguage, targetLanguage: doc.targetLanguage, createdAt: now }),
      targetLayer: 'user_corrected_translation', sourceLanguage: doc.sourceLanguage, targetLanguage: doc.targetLanguage, createdAt: now, revisedFromSegmentId: old.id, note: 'user_edit',
    },
    updatedAt: now,
  };
  const segments = doc.segments.map((s, i) => (i === idx ? updated : s));
  return { ok: true, value: { ...doc, segments, undoStack: withTranslationUndo(doc, 'edit-translation', now, [{ segmentId, before: old }]), revision: doc.revision + 1, updatedAt: now } };
}
export function confirmTranslationSegment(doc: TranslationDocument, segmentId: string, now: number): Result<TranslationDocument> {
  const idx = doc.segments.findIndex((s) => s.id === segmentId);
  if (idx < 0) return fail('TRANSLATION_SEGMENT_NOT_FOUND');
  const old = doc.segments[idx]!;
  if (!old.targetText || !old.targetText.trim()) return fail('EMPTY_TRANSLATION');
  const updated: TranslationSegment = {
    ...old, targetLayer: 'user_confirmed_translation', status: 'user_confirmed', userConfirmed: true, needsReview: false,
    provenance: { ...(old.provenance ?? { sourceLayer: old.sourceLayer, targetLayer: 'user_confirmed_translation' as const, sourceLanguage: doc.sourceLanguage, targetLanguage: doc.targetLanguage, createdAt: now }), targetLayer: 'user_confirmed_translation', sourceLanguage: doc.sourceLanguage, targetLanguage: doc.targetLanguage, createdAt: now, note: 'user_confirmed' },
    updatedAt: now,
  };
  return { ok: true, value: { ...doc, segments: doc.segments.map((s, i) => (i === idx ? updated : s)), undoStack: withTranslationUndo(doc, 'confirm-translation', now, [{ segmentId, before: old }]), revision: doc.revision + 1, updatedAt: now } };
}
export function markTranslationSegmentNeedsReview(doc: TranslationDocument, segmentId: string, now: number): Result<TranslationDocument> {
  const idx = doc.segments.findIndex((s) => s.id === segmentId);
  if (idx < 0) return fail('TRANSLATION_SEGMENT_NOT_FOUND');
  const old = doc.segments[idx]!;
  const updated: TranslationSegment = { ...old, status: 'needs_review', needsReview: true, userConfirmed: false, updatedAt: now };
  return { ok: true, value: { ...doc, segments: doc.segments.map((s, i) => (i === idx ? updated : s)), undoStack: withTranslationUndo(doc, 'needs-review-translation', now, [{ segmentId, before: old }]), revision: doc.revision + 1, updatedAt: now } };
}
export function restoreOriginalTranslationSegment(doc: TranslationDocument, segmentId: string, now: number): Result<TranslationDocument> {
  const idx = doc.segments.findIndex((s) => s.id === segmentId);
  if (idx < 0) return fail('TRANSLATION_SEGMENT_NOT_FOUND');
  const old = doc.segments[idx]!;
  if (old.originalTargetText === undefined) return fail('NO_ORIGINAL_TRANSLATION');
  const updated: TranslationSegment = {
    ...old, targetText: old.originalTargetText, targetLayer: 'machine_translation', status: 'translated', userConfirmed: false, manualEdit: false, needsReview: false,
    provenance: old.provenance ? { ...old.provenance, targetLayer: 'machine_translation', createdAt: now, note: 'restored_original_target' } : { sourceLayer: old.sourceLayer, targetLayer: 'machine_translation', sourceLanguage: doc.sourceLanguage, targetLanguage: doc.targetLanguage, createdAt: now, note: 'restored_original_target' },
    updatedAt: now,
  };
  return { ok: true, value: { ...doc, segments: doc.segments.map((s, i) => (i === idx ? updated : s)), undoStack: withTranslationUndo(doc, 'restore-original-translation', now, [{ segmentId, before: old }]), revision: doc.revision + 1, updatedAt: now } };
}

export function isProtectedTranslationSegment(seg: TranslationSegment): boolean {
  return seg.userConfirmed || seg.manualEdit || seg.targetLayer === 'user_corrected_translation' || seg.targetLayer === 'user_confirmed_translation' || seg.status === 'user_confirmed' || seg.status === 'user_edited';
}

/** Apply one completed batch's translations to a document (no undo for automatic machine append; protected segments preserved). */
export function applyTranslationBatchToDocument(
  doc: TranslationDocument,
  task: TranslationTask,
  batch: TranslationBatch,
  translations: readonly Readonly<{ segmentId: string; text: string }>[],
  resultCost: TranslationBatchResult['costState'],
  now: number,
  opts: Readonly<{ recordUndo?: boolean }> = {},
): Result<Readonly<{ doc: TranslationDocument; changedSegmentIds: readonly string[]; skippedProtectedIds: readonly string[] }>> {
  if (batch.mode === 'structured' && translations.length !== batch.segmentIds.length) return fail('TRANSLATION_RESPONSE_COUNT_MISMATCH');
  const byId = new Map(translations.map((t) => [t.segmentId, t.text]));
  for (const id of batch.segmentIds) if (!byId.has(id)) return fail('MISSING_TRANSLATIONS', id);
  const changed: string[] = [];
  const skipped: string[] = [];
  const changes: TranslationUndoChange[] = [];
  const segments = doc.segments.map((seg) => {
    const text = byId.get(seg.id);
    if (text === undefined) return seg;
    const item = batch.items.find((i) => i.segmentId === seg.id);
    if (!item || item.sourceHash !== seg.sourceHash) return seg; // stale source: do not apply
    if (isProtectedTranslationSegment(seg)) { skipped.push(seg.id); return seg; }
    const prevLayer = seg.targetLayer;
    const provenance: TranslationProvenance = {
      sourceLayer: seg.sourceLayer, targetLayer: 'machine_translation', taskId: task.id, batchId: batch.id,
      serviceId: task.service.serviceId, serviceVersion: task.service.serviceVersion, providerId: task.service.providerId,
      ...(task.service.modelId !== undefined ? { modelId: task.service.modelId } : {}),
      ...(task.service.modelVersion !== undefined ? { modelVersion: task.service.modelVersion } : {}),
      sourceLanguage: doc.sourceLanguage, targetLanguage: doc.targetLanguage,
      paramsVersion: batch.paramsVersion, promptVersion: batch.promptVersion, contextId: item.contextId,
      ...(batch.glossaryVersion !== undefined ? { glossaryVersion: batch.glossaryVersion } : {}),
      ...(task.sourceRevision !== undefined ? { sourceRevision: task.sourceRevision } : {}),
      createdAt: now, note: 'machine_translation',
    };
    const prevText = seg.targetText;
    if (seg.manualEdit || seg.userConfirmed) return seg;
    // For replacement of previous machine translation, keep the first imported/machine snapshot as originalTargetText.
    const updated: TranslationSegment = {
      ...seg, targetText: text, originalTargetText: seg.originalTargetText ?? prevText ?? text,
      targetLayer: 'machine_translation', status: 'translated', userConfirmed: false, manualEdit: false, needsReview: false,
      staleReason: undefined as never, provenance, reuseKey: item.reuseKey, contextId: item.contextId,
      ...(batch.glossaryVersion !== undefined ? { glossaryVersion: batch.glossaryVersion } : {}), updatedAt: now,
    };
    void prevLayer; void resultCost;
    const clean = (() => { const { staleReason: _sr, ...rest } = updated; void _sr; return rest; })();
    changed.push(seg.id);
    changes.push({ segmentId: seg.id, before: seg });
    return clean;
  });
  if (!changed.length) return { ok: true, value: { doc, changedSegmentIds: [], skippedProtectedIds: skipped } };
  return {
    ok: true,
    value: {
      doc: { ...doc, segments, undoStack: withTranslationUndo(doc, 'machine-translate-batch', now, changes, opts.recordUndo === true), revision: doc.revision + 1, updatedAt: now },
      changedSegmentIds: changed, skippedProtectedIds: skipped,
    },
  };
}

export function compareTranslationCandidate(
  doc: TranslationDocument,
  candidate: TranslationCandidate | readonly Readonly<{ segmentId: string; sourceHash: string; targetText: string }>[],
): Readonly<{
  preservedSegmentIds: readonly string[];
  replaceableSegmentIds: readonly string[];
  staleCandidateIds: readonly string[];
  unknownSegmentIds: readonly string[];
  conflictProtectedIds: readonly string[];
}> {
  const candSegs = 'segments' in candidate && !Array.isArray(candidate) ? candidate.segments : candidate;
  const byId = new Map(doc.segments.map((s) => [s.id, s]));
  const preserved: string[] = [], replaceable: string[] = [], stale: string[] = [], unknown: string[] = [], conflict: string[] = [];
  for (const c of candSegs) {
    const seg = byId.get(c.segmentId);
    if (!seg) { unknown.push(c.segmentId); continue; }
    if (seg.sourceHash !== c.sourceHash) { stale.push(c.segmentId); continue; }
    if (isProtectedTranslationSegment(seg)) { preserved.push(seg.id); conflict.push(c.segmentId); continue; }
    replaceable.push(seg.id);
  }
  return { preservedSegmentIds: preserved, replaceableSegmentIds: replaceable, staleCandidateIds: stale, unknownSegmentIds: unknown, conflictProtectedIds: conflict };
}

export type TranslationCandidateApplyMode = 'keep_existing' | 'compare_only' | 'replace_unconfirmed';
export function applyTranslationCandidate(
  doc: TranslationDocument,
  candidate: TranslationCandidate | readonly Readonly<{ segmentId: string; sourceHash: string; targetText: string }>[],
  mode: TranslationCandidateApplyMode,
  now: number,
): Result<TranslationDocument> {
  if (mode === 'keep_existing') return fail('CANDIDATE_NOT_APPLIED');
  if (mode === 'compare_only') return { ok: true, value: doc };
  const candSegs = 'segments' in candidate && !Array.isArray(candidate) ? candidate.segments : candidate;
  if (!candSegs.length) return fail('EMPTY_CANDIDATE');
  const comparison = compareTranslationCandidate(doc, candSegs);
  if (comparison.unknownSegmentIds.length) return fail('UNKNOWN_SEGMENT_IDS', comparison.unknownSegmentIds.join(','));
  if (comparison.staleCandidateIds.length) return fail('STALE_TRANSLATION_CANDIDATE', comparison.staleCandidateIds.join(','));
  if (!comparison.replaceableSegmentIds.length) {
    if (comparison.conflictProtectedIds.length) return fail('CANDIDATE_CONFLICTS_PROTECTED', comparison.conflictProtectedIds.join(','));
    return fail('EMPTY_CANDIDATE');
  }
  const candById = new Map(candSegs.map((c) => [c.segmentId, c]));
  const replaceable = new Set(comparison.replaceableSegmentIds);
  const changes: TranslationUndoChange[] = [];
  const segments = doc.segments.map((seg) => {
    if (!replaceable.has(seg.id)) return seg;
    const c = candById.get(seg.id)!;
    const text = c.targetText.trim();
    if (!text) return seg;
    const candidateProvenance = 'provenance' in c && c.provenance ? c.provenance : undefined;
    const provenance: TranslationProvenance = {
      ...(candidateProvenance ?? { sourceLayer: seg.sourceLayer, targetLayer: 'machine_translation' as const, sourceLanguage: doc.sourceLanguage, targetLanguage: doc.targetLanguage, createdAt: now }),
      targetLayer: 'machine_translation', sourceLanguage: doc.sourceLanguage, targetLanguage: doc.targetLanguage, createdAt: now, revisedFromSegmentId: seg.id, note: 'translation_candidate_applied',
    };
    const updated: TranslationSegment = {
      ...seg, targetText: text, originalTargetText: seg.originalTargetText ?? seg.targetText ?? text,
      targetLayer: 'machine_translation', status: 'translated', userConfirmed: false, manualEdit: false, needsReview: false,
      provenance, reuseKey: c.reuseKey ?? seg.reuseKey, contextId: c.contextId ?? seg.contextId, updatedAt: now,
    };
    const { staleReason: _sr, ...clean } = updated; void _sr;
    changes.push({ segmentId: seg.id, before: seg });
    return clean;
  });
  return { ok: true, value: { ...doc, segments, undoStack: withTranslationUndo(doc, 'apply-translation-candidate', now, changes), revision: doc.revision + 1, updatedAt: now } };
}

/** Localized glossary invalidation: only segments containing changed term surfaces become stale/review. */
export function invalidateTranslationSegmentsForGlossary(
  doc: TranslationDocument,
  changedTerms: readonly Readonly<{ source: string; variants?: readonly string[]; caseSensitive?: boolean }>[],
  now: number,
): Readonly<{ doc: TranslationDocument; affectedSegmentIds: readonly string[] }> {
  const affected = new Set(glossaryAffectedSegmentIds(doc.segments.map((s) => ({
    id: s.id, bookId: doc.bookId, chapterIndex: s.chapterIndex, paragraphIndex: s.paragraphIndex, sentenceIndex: s.sentenceIndex, ordinal: s.ordinal,
    sourceKind: s.sourceLayer, sourceText: s.sourceText, sourceHash: s.sourceHash, sourceRevision: s.sourceRevision,
    charCount: s.sourceText.length, tokenEstimate: estimateTranslationTokens(s.sourceText), startOffset: 0, endOffset: s.sourceText.length, paragraphKey: s.paragraphKey,
  })), changedTerms));
  const resulting = new Set<string>();
  const segments = doc.segments.map((seg) => {
    if (!affected.has(seg.id)) return seg;
    resulting.add(seg.id);
    // Protected confirmed/manual translations are never overwritten; only flagged for review.
    if (isProtectedTranslationSegment(seg)) return { ...seg, needsReview: true, updatedAt: now };
    const { reuseKey: _rk, ...rest } = seg; void _rk;
    return { ...rest, status: 'stale' as const, staleReason: 'glossary_changed', needsReview: true, updatedAt: now };
  });
  if (!resulting.size) return { doc, affectedSegmentIds: [] };
  return { doc: { ...doc, segments, revision: doc.revision + 1, updatedAt: now }, affectedSegmentIds: [...resulting] };
}

export function translationStats(doc: TranslationDocument): Readonly<{
  segments: number; translated: number; confirmed: number; manualEdits: number; pending: number; failed: number; stale: number; needsReview: number; imported: number; missing: number;
}> {
  let translated = 0, confirmed = 0, manualEdits = 0, pending = 0, failed = 0, stale = 0, needsReview = 0, imported = 0, missing = 0;
  for (const s of doc.segments) {
    if (s.targetText && s.targetText.trim()) translated++; else missing++;
    if (s.userConfirmed || s.status === 'user_confirmed') confirmed++;
    if (s.manualEdit) manualEdits++;
    if (s.status === 'pending' || s.status === 'queued' || s.status === 'translating') pending++;
    if (s.status === 'failed') failed++;
    if (s.status === 'stale') stale++;
    if (s.needsReview || s.status === 'needs_review') needsReview++;
    if (s.targetLayer === 'imported_translation') imported++;
  }
  return { segments: doc.segments.length, translated, confirmed, manualEdits, pending, failed, stale, needsReview, imported, missing };
}

export function translationDocumentFromImportedLines(input: Readonly<{
  id: string; bookId: string; sourceLanguage: string; targetLanguage: string; sourceSegments: readonly TranslationSourceSegment[];
  linesText: string; sourceRevision: number; createdAt: number;
}>): Readonly<{ doc: TranslationDocument; matched: number; unmatched: number }> {
  const doc = createTranslationDocument({ id: input.id, bookId: input.bookId, sourceKind: 'original_text', sourceLanguage: input.sourceLanguage, targetLanguage: input.targetLanguage, sourceSegments: input.sourceSegments, sourceRevision: input.sourceRevision, createdAt: input.createdAt });
  return importTranslationPairsIntoDocument(doc, parseBilingualLines(input.linesText), input.createdAt);
}
