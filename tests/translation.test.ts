import { describe, expect, it } from 'vitest';
import {
  applyTranslationBatchToDocument, applyTranslationCandidate, beginTranslationBatch, buildBoundedTranslationContext,
  buildTranslationSourceSegments, cancelTranslationTask, compareTranslationCandidate, completeTranslationBatch,
  confirmTranslationSegment, createTranslationDocument, createTranslationDocumentFromTranscript,
  disableGlossaryTerm, editTranslationSegmentText, estimateTranslationTaskCost, exportGlossaryJson, failTranslationBatch,
  glossaryAffectedSegmentIds, glossaryFingerprint, importGlossaryJson, importTranslationPairsIntoDocument,
  invalidateTranslationSegmentsForGlossary, mapExecutorCostToTranslationCost, nextRunnableTranslationBatches,
  parseBilingualLines, pauseTranslationTask, planTranslationTask, recoverInterruptedTranslationTask,
  relevantGlossaryFingerprint, resolveEffectiveGlossary, restoreOriginalTranslationSegment,
  resumeTranslationTask, retryFailedTranslationBatches, switchTranslationTaskService,
  translationSegmentReuseKey, translationStats, undoTranslationEdit, upsertGlossaryTerm, validateTranslationBatchResult, waitTranslationTask,
} from '@glottoflux/application';
import type { Glossary, GlossaryTerm, TranscriptDocument, TranslationServiceBinding } from '@glottoflux/contracts';

const service: TranslationServiceBinding = {
  serviceId: 'svc-tr', serviceVersion: 'v1', providerId: 'glottoflux-local-translation', connection: 'local',
  environment: 'user_local_service', modelId: 'mock-mt', modelVersion: '1', paramsVersion: 'p1', promptVersion: 'v1',
  cost: { kind: 'free' },
};
const chapters = [
  { id: 'c0', index: 0, text: '第一段第一句。第一段第二句。\n第二段第一句。' },
  { id: 'c1', index: 1, text: '第二章第一句。' },
];
const sources = buildTranslationSourceSegments({ bookId: 'book-1', sourceKind: 'original_text', revision: 1, language: 'zh', chapters });
const makeDoc = () => createTranslationDocument({ id: 'tr-doc', bookId: 'book-1', sourceKind: 'original_text', sourceLanguage: 'zh', targetLanguage: 'en', sourceSegments: sources, sourceRevision: 1, createdAt: 1 });

function term(overrides: Partial<GlossaryTerm> & Pick<GlossaryTerm, 'id' | 'source' | 'target'>): GlossaryTerm {
  return { category: 'person', status: 'preferred', userConfirmed: false, createdAt: 1, updatedAt: 1, ...overrides };
}
function glossary(overrides: Partial<Glossary> = {}): Glossary {
  return { schemaVersion: 1, id: 'g-global', scope: 'global', name: 'Global', version: 1, revision: 1, terms: [], createdAt: 1, updatedAt: 1, ...overrides };
}

describe('Phase II-5.0/5.1 source segmentation, glossary, context and batch planning', () => {
  it('segments chapters into stable paragraph/sentence units with reversible offsets', () => {
    expect(sources).toHaveLength(4);
    expect(sources.map((s) => s.sourceText)).toEqual(['第一段第一句。', '第一段第二句。', '第二段第一句。', '第二章第一句。']);
    expect(sources.map((s) => [s.chapterId, s.chapterIndex, s.paragraphIndex, s.sentenceIndex, s.ordinal])).toEqual([
      ['c0', 0, 0, 0, 0], ['c0', 0, 0, 1, 1], ['c0', 0, 1, 2, 2], ['c1', 1, 0, 0, 3],
    ]);
    expect(chapters[0]!.text.slice(sources[0]!.startOffset, sources[0]!.endOffset)).toBe('第一段第一句。');
    expect(chapters[0]!.text.slice(sources[2]!.startOffset, sources[2]!.endOffset)).toBe('第二段第一句。');
    // Transcript source kind maps stable corrected transcript segments.
    const transcript: TranscriptDocument = {
      schemaVersion: 1, id: 'trans-1', bookId: 'book-1', language: 'zh', createdAt: 1, updatedAt: 2, revision: 3,
      sourceKind: 'asr_revision', segments: [
        { id: 'seg-1', text: '人工校订第一句。', media: [], source: 'user_correction', provenance: { origin: 'user_correction', createdAt: 2 }, timingTrust: 'asr_inferred', timingGranularity: 'segment', reviewStatus: 'confirmed', userConfirmed: true, manualEdit: true, chapterOrder: 0, segmentOrder: 0 },
        { id: 'seg-2', text: '第二句。', media: [], source: 'asr', provenance: { origin: 'asr', createdAt: 1 }, timingTrust: 'asr_inferred', timingGranularity: 'segment', reviewStatus: 'pending', userConfirmed: false, manualEdit: false, chapterOrder: 0, segmentOrder: 1 },
      ], originalSegments: [], trustedAlignment: false, eligibleForSemanticProgress: false,
    };
    const trDoc = createTranslationDocumentFromTranscript({ id: 'tr-trans', bookId: 'book-1', transcript, sourceLanguage: 'zh', targetLanguage: 'en', createdAt: 5 });
    expect(trDoc.sourceKind).toBe('corrected_transcript');
    expect(trDoc.segments.map((s) => [s.sourceText, s.sourceLayer])).toEqual([['人工校订第一句。', 'corrected_transcript'], ['第二句。', 'corrected_transcript']]);
    expect(trDoc.originalTextUnchanged).toBe(true);
  });

  it('resolves glossary priority, protects confirmed terms from AI overwrite, and localizes affected segments', () => {
    const globals = glossary({ id: 'g-global', terms: [
      term({ id: 't1', source: '张三', target: 'Zhang San', status: 'preferred' }),
      term({ id: 't2', source: '北京', target: 'Beijing', status: 'candidate' }),
      term({ id: 't3', source: '旧名', target: 'Old', status: 'forced', userConfirmed: true }),
    ] });
    const book = glossary({ id: 'g-book', scope: 'book', bookId: 'book-1', terms: [
      term({ id: 'b1', source: '张三', target: 'Zhang San (Book)', status: 'forced', userConfirmed: true }),
      term({ id: 'b2', source: '北京', target: 'Peking', status: 'disabled' }),
    ] });
    const resolved = resolveEffectiveGlossary([globals, book], { sourceLanguage: 'zh', targetLanguage: 'en' });
    expect(resolved.find((r) => r.term.source === '张三')?.term.target).toBe('Zhang San (Book)');
    expect(resolved.find((r) => r.term.source === '北京')).toBeUndefined(); // disabled suppresses
    expect(resolved.find((r) => r.term.source === '旧名')?.term.target).toBe('Old');
    // AI candidate cannot overwrite confirmed/forced term.
    const blocked = upsertGlossaryTerm(book, { id: 'b1', source: '张三', target: 'Zhang San AI', category: 'person', status: 'candidate', userConfirmed: false }, 10);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe('CONFIRMED_TERM_PROTECTED');
    const allowed = upsertGlossaryTerm(book, { id: 'b1', source: '张三', target: 'Zhang San User', category: 'person', status: 'forced', userConfirmed: true }, 12, { allowOverwriteConfirmed: true });
    expect(allowed.ok && allowed.value.terms.find((t) => t.id === 'b1')?.target).toBe('Zhang San User');
    const disabled = disableGlossaryTerm(allowed.ok ? allowed.value : book, 'b1', 13);
    expect(disabled.ok && disabled.value.terms.find((t) => t.id === 'b1')?.status).toBe('disabled');
    // Export/import roundtrip preserves terms and validation.
    const json = exportGlossaryJson(globals);
    const imported = importGlossaryJson(json, 20);
    expect(imported.ok && imported.value.terms).toHaveLength(3);
    expect(importGlossaryJson('{bad json', 20).ok).toBe(false);
    // Localized invalidation: only segments containing changed term surfaces are affected.
    const affected = glossaryAffectedSegmentIds(sources, [{ source: '第二段' }]);
    expect(affected).toEqual([sources[2]!.id]);
    const doc = makeDoc();
    const inv = invalidateTranslationSegmentsForGlossary(doc, [{ source: '第一段第二句' }], 50);
    expect(inv.affectedSegmentIds).toEqual([doc.segments[1]!.id]);
    expect(inv.doc.segments[0]).toEqual(doc.segments[0]);
    expect(inv.doc.segments[1]!.status).toBe('stale');
    expect(relevantGlossaryFingerprint(resolved)).toMatch(/^gf-/);
    expect(glossaryFingerprint(globals)).toMatch(/^gv-/);
  });

  it('builds bounded context without future spoilers and includes only relevant terms', () => {
    const resolved = resolveEffectiveGlossary([glossary({ terms: [term({ id: 't1', source: '第二段', target: 'Paragraph Two', status: 'forced', userConfirmed: true })] })]);
    const policy = { mode: 'previous_sentences' as const, maxPreviousSentences: 2, maxContextChars: 15, includeGlossaryTerms: true, exposeFuture: false as const };
    const ctx = buildBoundedTranslationContext(sources, sources[2]!, policy, resolved);
    expect(ctx.includesFuture).toBe(false);
    expect(ctx.contextText.length).toBeLessThanOrEqual(15);
    expect(ctx.contextText).not.toContain('第二章第一句');
    expect(ctx.contextText).toContain('第二句');
    expect(ctx.relevantTerms.map((r) => r.term.source)).toEqual(['第二段']);
    expect(ctx.contextId).toMatch(/^ctx-/);
    const futureSeg = sources[3]!;
    const ctxLast = buildBoundedTranslationContext(sources, futureSeg, { mode: 'chapter_background', maxContextChars: 1200, includeGlossaryTerms: false }, resolved);
    expect(ctxLast.contextText).not.toContain('第二章第一句');
    expect(ctxLast.relevantTerms).toEqual([]);
    expect(ctxLast.charCount).toBeLessThanOrEqual(1200);
    const none = buildBoundedTranslationContext(sources, sources[1]!, { mode: 'none', maxContextChars: 1200, includeGlossaryTerms: false }, resolved);
    expect(none.contextText).toBe('');
  });

  it('plans bounded multi-sentence batches instead of per-sentence requests and validates structured/plain responses', () => {
    const doc = makeDoc();
    const planned = planTranslationTask({
      id: 'task-1', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: sources,
      selection: { kind: 'whole_book' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 100,
      policy: { maxSegmentsPerBatch: 2, maxCharsPerBatch: 100, maxEstimatedTokensPerBatch: 100, maxRequestBodyBytes: 4096, chapterBoundary: 'hard' },
    });
    expect(planned.ok).toBe(true); if (!planned.ok) return;
    const t = planned.value;
    expect(t.batches.length).toBeLessThan(sources.length); // multiple sentences per batch, not one request per sentence
    expect(t.batches.flatMap((b) => b.segmentIds)).toEqual(sources.map((s) => s.id));
    expect(t.batches.every((b) => b.segmentIds.length <= 2 && b.segmentIds.length <= 3)).toBe(true);
    expect(t.batches.every((b) => b.items.every((i) => i.segmentId && i.sourceHash && i.reuseKey))).toBe(true);
    // Hard chapter boundary: chapter 0 and 1 never in the same batch.
    for (const b of t.batches) {
      const chs = new Set(b.items.map((i) => sources.find((s) => s.id === i.segmentId)!.chapterIndex));
      expect(chs.size).toBe(1);
    }
    const batch = t.batches[0]!;
    // Out-of-order response is remapped by stable segment id.
    const outOfOrder = { segments: batch.segmentIds.slice().reverse().map((id, i) => ({ id, text: `translated-${i}` })) };
    const v = validateTranslationBatchResult(batch, outOfOrder, { targetLanguage: 'en' });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.translations.map((x) => x.segmentId)).toEqual(batch.segmentIds);
    // Legitimate identical translations are allowed.
    const same = validateTranslationBatchResult({ ...batch, mode: 'plain', segmentIds: [batch.segmentIds[0]!], items: [batch.items[0]!] }, { text: 'Yes' }, { targetLanguage: 'en' });
    expect(same.ok).toBe(true);
    const same2 = validateTranslationBatchResult({ ...batch, mode: 'plain', segmentIds: [batch.segmentIds[1]!], items: [batch.items[1]!] }, { text: 'Yes' }, { targetLanguage: 'en' });
    expect(same2.ok).toBe(true);
  });

  it('validates all malformed/invalid provider response classes and never mis-maps order', () => {
    const doc = makeDoc();
    const t = planTranslationTask({ id: 'valid', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'whole_book' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 1 }).ok;
    expect(t).toBe(true);
    const planned = planTranslationTask({ id: 'valid2', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'whole_book' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 1 });
    if (!planned.ok) return;
    const fullBatch = planned.value.batches[0]!;
    const batch = { ...fullBatch, segmentIds: fullBatch.segmentIds.slice(0, 2), items: fullBatch.items.slice(0, 2) };
    const id0 = batch.segmentIds[0]!, id1 = batch.segmentIds[1]!;
    expect(validateTranslationBatchResult(batch, { segments: [{ id: id0, text: 'ok' }] }).ok).toBe(false); // missing
    expect(validateTranslationBatchResult(batch, { segments: [{ id: id0, text: 'a' }, { id: id1, text: 'b' }, { id: id1, text: 'c' }] }).ok).toBe(false); // duplicate
    expect(validateTranslationBatchResult(batch, { segments: [{ id: id0, text: 'a' }, { id: id1, text: 'b' }, { id: 'unknown', text: 'c' }] }).ok).toBe(false); // unknown
    expect(validateTranslationBatchResult(batch, { segments: [{ id: id0, text: '   ' }, { id: id1, text: 'b' }] }).ok).toBe(false); // blank
    expect(validateTranslationBatchResult(batch, '<html>502 Bad Gateway</html>').ok).toBe(false);
    expect(validateTranslationBatchResult(batch, { segments: 'bad' }).ok).toBe(false);
    expect(validateTranslationBatchResult(batch, { segments: [{ id: id0, text: '中文' }, { id: id1, text: '中文' }] }, { targetLanguage: 'en' }).ok).toBe(false); // wrong language
    expect(validateTranslationBatchResult(batch, { segments: [{ id: id0, text: 'x'.repeat(5000) }, { id: id1, text: 'b' }] }).ok).toBe(false); // abnormal length
    expect(validateTranslationBatchResult(batch, { segments: [{ id: id0, text: 'a' }, { id: id1, text: 'b' }], truncated: true }).ok).toBe(false);
    expect(validateTranslationBatchResult(batch, { segments: [{ id: id0, text: 'I am sorry, I cannot translate this.' }, { id: id1, text: 'b' }] }).ok).toBe(false);
    expect(validateTranslationBatchResult(batch, { segments: [{ id: id0, text: 'Sure, here is the translation' }, { id: id1, text: 'b' }] }).ok).toBe(false);
    const ok = validateTranslationBatchResult(batch, { segments: [{ id: id1, text: 'B text' }, { id: id0, text: 'A text' }] }, { targetLanguage: 'en' });
    expect(ok.ok && ok.translations).toEqual([{ segmentId: id0, text: 'A text' }, { segmentId: id1, text: 'B text' }]);
    // Plain protocol with one segment.
    const plainBatch = { ...batch, mode: 'plain' as const, segmentIds: [id0], items: [batch.items[0]!] };
    const plain = validateTranslationBatchResult(plainBatch, { text: 'Hello' }, { targetLanguage: 'en' });
    expect(plain.ok && plain.translations).toEqual([{ segmentId: id0, text: 'Hello' }]);
  });

  it('batch planning respects selections, missing/failed, force/compare no reuse and context/glossary/model-sensitive reuse keys', () => {
    const doc = makeDoc();
    // Existing translated segments with reuse keys matching context/quotes.
    const ctx0 = buildBoundedTranslationContext(sources, sources[0]!, { mode: 'none', maxContextChars: 1200, includeGlossaryTerms: false }, []);
    const key0 = translationSegmentReuseKey({ sourceSegment: sources[0]!, sourceLanguage: 'zh', targetLanguage: 'en', service, promptVersion: 'v1', paramsVersion: 'p1', contextId: ctx0.contextId, relevantGlossaryFingerprint: 'none', sourceRevision: 1, strategy: 'paragraph_context_full_translation_v1' });
    const existing = doc.segments.map((s) => s.id === sources[0]!.id ? { ...s, targetText: 'Existing translation', targetLayer: 'machine_translation' as const, status: 'translated' as const, reuseKey: key0, originalTargetText: 'Existing translation' } : s);
    const reuseTask = planTranslationTask({ id: 'reuse', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'whole_book' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 2, existingSegments: existing, contextPolicy: { mode: 'none', includeGlossaryTerms: false } });
    expect(reuseTask.ok).toBe(true); if (!reuseTask.ok) return;
    expect(reuseTask.value.reusedSegments?.map((r) => r.segmentId)).toEqual([sources[0]!.id]);
    expect(reuseTask.value.batches.flatMap((b) => b.segmentIds)).not.toContain(sources[0]!.id);
    // Missing_only selects only missing/stale.
    const missing = planTranslationTask({ id: 'missing', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'missing_only' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 3, existingSegments: existing, contextPolicy: { mode: 'none', includeGlossaryTerms: false } });
    expect(missing.ok && missing.value.batches.flatMap((b) => b.segmentIds)).toEqual(sources.slice(1).map((s) => s.id));
    const noMissing = planTranslationTask({ id: 'no-missing', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'missing_only' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 3, existingSegments: existing.map((s) => ({ ...s, targetText: 'x', status: 'translated' as const })) });
    expect(noMissing.ok).toBe(false);
    // Force retranslate / compare candidate never reuse.
    for (const intent of ['force_retranslate', 'compare_candidate'] as const) {
      const forced = planTranslationTask({ id: 'forced-' + intent, bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'sentence', chapterIndex: 0, sentenceIndex: 0 }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 4, existingSegments: existing, intent, contextPolicy: { mode: 'none', includeGlossaryTerms: false } });
      expect(forced.ok).toBe(true); if (!forced.ok) continue;
      expect(forced.value.reusedSegments).toBeUndefined();
      expect(forced.value.batches.flatMap((b) => b.segmentIds)).toEqual([sources[0]!.id]);
    }
    // Different model => different reuse key, no reuse.
    const otherModel = { ...service, modelId: 'other-mt' };
    const noReuse = planTranslationTask({ id: 'model', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'sentence', chapterIndex: 0, sentenceIndex: 0 }, service: otherModel, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 5, existingSegments: existing, contextPolicy: { mode: 'none', includeGlossaryTerms: false } });
    expect(noReuse.ok && noReuse.value.reusedSegments).toBeUndefined();
    // Context/actual relevant glossary change alters key only for affected segments.
    const techTerm = glossary({ id: 'g-tech', terms: [term({ id: 't1', source: '第二段', target: 'Paragraph Two', status: 'forced', userConfirmed: true })] });
    const resolved = resolveEffectiveGlossary([techTerm]);
    const ctxA = buildBoundedTranslationContext(sources, sources[2]!, { mode: 'previous_sentences', includeGlossaryTerms: true }, []);
    const ctxB = buildBoundedTranslationContext(sources, sources[2]!, { mode: 'previous_sentences', includeGlossaryTerms: true }, resolved);
    expect(ctxA.relevantTermsFingerprint).not.toBe(ctxB.relevantTermsFingerprint);
    const keyA = translationSegmentReuseKey({ sourceSegment: sources[2]!, sourceLanguage: 'zh', targetLanguage: 'en', service, promptVersion: 'v1', paramsVersion: 'p1', contextId: ctxA.contextId, relevantGlossaryFingerprint: ctxA.relevantTermsFingerprint, sourceRevision: 1 });
    const keyB = translationSegmentReuseKey({ sourceSegment: sources[2]!, sourceLanguage: 'zh', targetLanguage: 'en', service, promptVersion: 'v1', paramsVersion: 'p1', contextId: ctxB.contextId, relevantGlossaryFingerprint: ctxB.relevantTermsFingerprint, sourceRevision: 1 });
    expect(keyA).not.toBe(keyB);
    const ctxOther = buildBoundedTranslationContext(sources, sources[0]!, { mode: 'previous_sentences', includeGlossaryTerms: true }, resolved);
    const ctxOther2 = buildBoundedTranslationContext(sources, sources[0]!, { mode: 'previous_sentences', includeGlossaryTerms: true }, []);
    expect(ctxOther.relevantTermsFingerprint).toBe(ctxOther2.relevantTermsFingerprint);
    // Selections: chapter, chapters, paragraph, range.
    const chapTask = planTranslationTask({ id: 'chap', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'chapters', chapterIndexes: [1] }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 6 });
    expect(chapTask.ok && chapTask.value.batches.flatMap((b) => b.segmentIds)).toEqual([sources[3]!.id]);
    const paraTask = planTranslationTask({ id: 'para', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'paragraph', chapterIndex: 0, paragraphIndex: 1 }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 6 });
    expect(paraTask.ok && paraTask.value.batches.flatMap((b) => b.segmentIds)).toEqual([sources[2]!.id]);
    const rangeTask = planTranslationTask({ id: 'range', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'range', chapterIndex: 0, startOffset: 0, endOffset: 7 }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 6 });
    expect(rangeTask.ok && rangeTask.value.batches.flatMap((b) => b.segmentIds)).toEqual([sources[0]!.id]);
  });

  it('enforces provider limits, batches many segments together, and supports task lifecycle/recovery/service switch', () => {
    const doc = makeDoc();
    const bigSources = buildTranslationSourceSegments({ bookId: 'book-long', sourceKind: 'original_text', revision: 1, chapters: [{ id: 'c0', index: 0, text: Array.from({ length: 30 }, (_, i) => `第${i + 1}句。`).join('') }] });
    expect(bigSources).toHaveLength(30);
    const plan = planTranslationTask({ id: 'long', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: bigSources, selection: { kind: 'whole_book' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 1, policy: { maxSegmentsPerBatch: 20, maxCharsPerBatch: 1000 } });
    expect(plan.ok).toBe(true); if (!plan.ok) return;
    expect(plan.value.batches).toHaveLength(2);
    expect(plan.value.batches[0]!.segmentIds).toHaveLength(20);
    let task = plan.value;
    const b = beginTranslationBatch(task, task.batches[0]!.id, 'exec-1', 10);
    expect(b.ok).toBe(true); if (!b.ok) return; task = b.value;
    expect(task.state).toBe('processing');
    expect(nextRunnableTranslationBatches(task, 4).map((x) => x.id)).toEqual([task.batches[1]!.id]);
    const done = completeTranslationBatch(task, task.batches[0]!.id, { result: { translations: task.batches[0]!.segmentIds.map((id) => ({ segmentId: id, text: 'Translated' })), costState: 'free', costAmountMinor: 0 } }, 11);
    expect(done.ok).toBe(true); if (!done.ok) return; task = done.value;
    expect(task.state).toBe('partially_complete');
    const paused = pauseTranslationTask(task, 12); expect(paused.ok).toBe(true); if (!paused.ok) return; task = paused.value;
    expect(task.state).toBe('paused');
    const resumed = resumeTranslationTask(task, 13); expect(resumed.ok).toBe(true); if (!resumed.ok) return; task = resumed.value;
    const b2 = beginTranslationBatch(task, task.batches[1]!.id, 'exec-2', 14); expect(b2.ok).toBe(true); if (!b2.ok) return; task = b2.value;
    const failed = failTranslationBatch(task, task.batches[1]!.id, 'TIMEOUT', 15); expect(failed.ok).toBe(true); if (!failed.ok) return; task = failed.value;
    expect(task.state).toBe('partially_complete');
    const retried = retryFailedTranslationBatches(task, 16); expect(retried.ok).toBe(true); if (!retried.ok) return; task = retried.value;
    const b3 = beginTranslationBatch(task, task.batches[1]!.id, 'exec-3', 17); expect(b3.ok).toBe(true); if (!b3.ok) return; task = b3.value;
    expect(task.batches[1]!.attempts).toBe(2);
    const switched = switchTranslationTaskService(task, { ...service, serviceId: 'svc-2', modelId: 'mock-mt-2', promptVersion: 'v2' }, 18);
    expect(switched.ok).toBe(true); if (!switched.ok) return; task = switched.value;
    expect(task.batches[0]!.state).toBe('done');
    expect(task.batches[1]!.reuseKey).not.toBe(task.batches[0]!.reuseKey);
    const recovered = recoverInterruptedTranslationTask(task, 19); expect(recovered.ok).toBe(true); if (!recovered.ok) return; task = recovered.value;
    expect(task.batches[1]!.state).toBe('pending');
    const cancelled = cancelTranslationTask(task, 20); expect(cancelled.ok).toBe(true); if (!cancelled.ok) return;
    expect(cancelled.value.state).toBe('cancelled');
    // Oversized single segment is explicitly failed rather than silently truncated/sent.
    const hugeSources = buildTranslationSourceSegments({ bookId: 'book-big', sourceKind: 'original_text', revision: 1, chapters: [{ id: 'c0', index: 0, text: `${'很长的句子'.repeat(80)}。` }] });
    const over = planTranslationTask({ id: 'over', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: hugeSources, selection: { kind: 'whole_book' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 1, policy: { maxCharsPerBatch: 100, providerMaxInputChars: 100 } });
    expect(over.ok).toBe(true);
    if (over.ok) {
      expect(over.value.batches[0]!.state).toBe('failed');
      expect(over.value.batches[0]!.errorCode).toBe('SEGMENT_EXCEEDS_PROVIDER_LIMIT');
      expect(over.value.state).toBe('failed');
    }
  });

  it('models cost states honestly: unknown is never free; metered estimated; executor receipts map', () => {
    expect(estimateTranslationTaskCost({ cost: { kind: 'free' } }, { characters: 100, tokens: 50, requests: 1 }).state).toBe('free');
    expect(estimateTranslationTaskCost({ cost: { kind: 'free_quota', freeQuota: { amount: 100, period: 'day' } } }, { characters: 100, tokens: 50, requests: 1 }).state).toBe('estimated');
    const unknown = estimateTranslationTaskCost({ cost: { kind: 'unknown' } }, { characters: 100, tokens: 50, requests: 1 });
    expect(unknown.state).toBe('uncertain');
    expect(unknown.state).not.toBe('free');
    expect(unknown.unknownNotFree).toBe(true);
    const metered = estimateTranslationTaskCost({ cost: { kind: 'metered', unit: 'character', unitPriceMinor: 2, currency: 'USD' } }, { characters: 100, tokens: 50, requests: 1 });
    expect(metered).toMatchObject({ state: 'estimated', estimatedMinor: 200, currency: 'USD' });
    expect(mapExecutorCostToTranslationCost({ status: 'confirmed', estimatedMinor: 0, reservedMinor: 0, confirmedMinor: 0, basis: 'free_profile' }).state).toBe('free');
    expect(mapExecutorCostToTranslationCost({ status: 'uncertain', estimatedMinor: null, reservedMinor: null, confirmedMinor: null, reason: 'lost_response' }).state).toBe('uncertain');
    expect(mapExecutorCostToTranslationCost({ status: 'released', estimatedMinor: 10, reservedMinor: 0, confirmedMinor: 0, reason: 'not_sent' }).state).toBe('released');
  });
});

describe('Phase II-5.2/5.3 translation documents, editing, import, candidates and undo', () => {
  it('applies batch translations without overwriting protected segments and keeps manual undo separate/bounded', () => {
    const doc = makeDoc();
    const plan = planTranslationTask({ id: 'apply', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'whole_book' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 1, policy: { chapterBoundary: 'soft' }, contextPolicy: { mode: 'none', includeGlossaryTerms: false } });
    expect(plan.ok).toBe(true); if (!plan.ok) return;
    let task = plan.value; const batch = task.batches[0]!;
    const b = beginTranslationBatch(task, batch.id, 'e1', 2); expect(b.ok).toBe(true); if (!b.ok) return; task = b.value;
    const done = completeTranslationBatch(task, batch.id, { result: { translations: batch.segmentIds.map((id) => ({ segmentId: id, text: `EN:${sources.find((s) => s.id === id)!.sourceText}` })), costState: 'free' } }, 3);
    expect(done.ok).toBe(true); if (!done.ok) return; task = done.value;
    let current = doc;
    const confirmed = confirmTranslationSegment(current, current.segments[0]!.id, 1);
    expect(confirmed.ok).toBe(false); // cannot confirm empty translation
    const firstApply = applyTranslationBatchToDocument(current, task, batch, batch.segmentIds.map((id) => ({ segmentId: id, text: `EN:${sources.find((s) => s.id === id)!.sourceText}` })), 'free', 4);
    expect(firstApply.ok).toBe(true); if (!firstApply.ok) return; current = firstApply.value.doc;
    expect(translationStats(current)).toMatchObject({ segments: 4, translated: 4, missing: 0 });
    const edit = editTranslationSegmentText(current, current.segments[0]!.id, 'Manual corrected translation', 5);
    expect(edit.ok).toBe(true); if (!edit.ok) return; current = edit.value;
    const conf = confirmTranslationSegment(current, current.segments[0]!.id, 6); expect(conf.ok).toBe(true); if (!conf.ok) return; current = conf.value;
    // Automatic batch re-application must not overwrite confirmed/manual segment nor write undo.
    const second = applyTranslationBatchToDocument(current, task, batch, batch.segmentIds.map((id) => ({ segmentId: id, text: 'Re-translated' })), 'free', 7);
    expect(second.ok).toBe(true); if (!second.ok) return;
    expect(second.value.doc.segments[0]!.targetText).toBe('Manual corrected translation');
    expect(second.value.skippedProtectedIds).toContain(current.segments[0]!.id);
    expect(second.value.doc.segments[1]!.targetText).toBe('Re-translated');
    const undoBefore = second.value.doc.undoStack?.length ?? 0;
    expect(undoBefore).toBe(2); // only human edit + confirm, no auto batch undo entries
    const undone = undoTranslationEdit(second.value.doc, 8); expect(undone.ok).toBe(true); if (!undone.ok) return;
    expect(undone.value.segments[0]!.targetText).toBe('Manual corrected translation');
    expect(undone.value.segments[0]!.userConfirmed).toBe(false);
    const undone2 = undoTranslationEdit(undone.value, 9); expect(undone2.ok).toBe(true); if (!undone2.ok) return;
    expect(undone2.value.segments[0]!.targetText).toBe(`EN:${sources[0]!.sourceText}`);
    // Restore original target after manual edit.
    const edited2 = editTranslationSegmentText(undone2.value, undone2.value.segments[1]!.id, 'Changed', 10); expect(edited2.ok).toBe(true); if (!edited2.ok) return;
    const restored = restoreOriginalTranslationSegment(edited2.value, edited2.value.segments[1]!.id, 11);
    expect(restored.ok).toBe(true);
    if (restored.ok) expect(restored.value.segments[1]!.targetText).toBe(`EN:${sources[1]!.sourceText}`);
    // Compact bounded undo after 30 manual edits.
    let many = doc;
    const applied = applyTranslationBatchToDocument(many, task, batch, batch.segmentIds.map((id) => ({ segmentId: id, text: `EN:${sources.find((s) => s.id === id)!.sourceText}` })), 'free', 4);
    expect(applied.ok).toBe(true); if (!applied.ok) return; many = applied.value.doc;
    for (let i = 0; i < 30; i++) { const e = editTranslationSegmentText(many, many.segments[0]!.id, `Edit ${i}`, 20 + i); expect(e.ok).toBe(true); if (!e.ok) break; many = e.value; }
    expect(many.undoStack!.length).toBeLessThanOrEqual(20);
    expect(many.undoStack!.every((e) => e.changes.length <= 1)).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(many.undoStack)).length).toBeLessThanOrEqual(512 * 1024);
  });

  it('imports existing bilingual pairs and rejects stale/conflicting candidate updates', () => {
    const doc = makeDoc();
    const pairs = parseBilingualLines('第一段第一句。\nFirst sentence.\n第一段第二句。\nSecond sentence.\n');
    expect(pairs).toHaveLength(2);
    const imported = importTranslationPairsIntoDocument(doc, pairs, 10);
    expect(imported.matched).toBe(2);
    expect(imported.doc.segments[0]!.targetLayer).toBe('imported_translation');
    expect(imported.doc.segments[0]!.targetText).toBe('First sentence.');
    expect(imported.doc.originalTextUnchanged).toBe(true);
    // Imported translation already present -> missing_only finds remaining segments.
    const missing = planTranslationTask({ id: 'missing-import', bookId: doc.bookId, documentId: doc.id, sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'missing_only' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 11, existingSegments: imported.doc.segments });
    expect(missing.ok && missing.value.batches.flatMap((b) => b.segmentIds)).toEqual([sources[2]!.id, sources[3]!.id]);
    // Confirm first segment; candidate for first conflicts protected; second replaceable; stale hash fails.
    let current = imported.doc;
    const confirmed = confirmTranslationSegment(current, current.segments[0]!.id, 12); expect(confirmed.ok).toBe(true); if (!confirmed.ok) return; current = confirmed.value;
    const candidate = {
      schemaVersion: 1 as const, id: 'cand-1', taskId: 't', documentId: doc.id, bookId: doc.bookId, sourceLanguage: 'zh', targetLanguage: 'en', scope: { kind: 'whole_book' as const }, createdAt: 13,
      segments: [
        { segmentId: current.segments[0]!.id, sourceHash: current.segments[0]!.sourceHash, targetText: 'AI overwrite', targetLayer: 'machine_translation' as const, provenance: { sourceLayer: 'original_text' as const, targetLayer: 'machine_translation' as const, sourceLanguage: 'zh', targetLanguage: 'en', createdAt: 13 } },
        { segmentId: current.segments[1]!.id, sourceHash: current.segments[1]!.sourceHash, targetText: 'AI second', targetLayer: 'machine_translation' as const, provenance: { sourceLayer: 'original_text' as const, targetLayer: 'machine_translation' as const, sourceLanguage: 'zh', targetLanguage: 'en', createdAt: 13 } },
      ],
    };
    const comp = compareTranslationCandidate(current, candidate);
    expect(comp.preservedSegmentIds).toEqual([current.segments[0]!.id]);
    expect(comp.replaceableSegmentIds).toEqual([current.segments[1]!.id]);
    const applied = applyTranslationCandidate(current, candidate, 'replace_unconfirmed', 14);
    expect(applied.ok).toBe(true); if (!applied.ok) return;
    expect(applied.value.segments[0]!.targetText).toBe('First sentence.');
    expect(applied.value.segments[0]!.userConfirmed).toBe(true);
    expect(applied.value.segments[1]!.targetText).toBe('AI second');
    const undone = undoTranslationEdit(applied.value, 15); expect(undone.ok).toBe(true); if (undone.ok) expect(undone.value.segments[1]!.targetText).toBe('Second sentence.');
    // All candidates conflict protected -> blocked.
    const onlyProtected = { ...candidate, segments: [candidate.segments[0]!] };
    const blocked = applyTranslationCandidate(current, onlyProtected, 'replace_unconfirmed', 16);
    expect(blocked.ok).toBe(false); if (!blocked.ok) expect(blocked.error.code).toBe('CANDIDATE_CONFLICTS_PROTECTED');
    // Stale candidate hash fails explicitly.
    const stale = { ...candidate, segments: [{ ...candidate.segments[1]!, sourceHash: 'changed-hash' }] };
    const staleRes = applyTranslationCandidate(current, stale, 'replace_unconfirmed', 17);
    expect(staleRes.ok).toBe(false); if (!staleRes.ok) expect(staleRes.error.code).toBe('STALE_TRANSLATION_CANDIDATE');
    // compare_only leaves doc unchanged.
    const compareOnly = applyTranslationCandidate(current, candidate, 'compare_only', 18);
    expect(compareOnly.ok && compareOnly.value).toBe(current);
  });

  it('plans single-segment plain batches, scoped cache reuse, explicit waiting state and indexed context equivalence', () => {
    const plainService = { ...service, protocol: 'plain' as const };
    const plainTask = planTranslationTask({ id: 'plain', bookId: 'book-1', documentId: 'doc', sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'whole_book' }, service: plainService, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 1 });
    expect(plainTask.ok).toBe(true); if (!plainTask.ok) return;
    expect(plainTask.value.batches.length).toBe(sources.length);
    expect(plainTask.value.batches.every((b) => b.mode === 'plain' && b.segmentIds.length === 1)).toBe(true);
    // Context text/ids produced by planner context index equal public bounded context builder without future spoilers.
    for (const mode of ['previous_sentences', 'current_paragraph', 'previous_paragraph', 'chapter_background'] as const) {
      const policy = { mode, maxPreviousSentences: 2, maxPreviousParagraphs: 1, maxContextChars: 1200, includeGlossaryTerms: true, exposeFuture: false as const };
      const ctx = buildBoundedTranslationContext(sources, sources[2]!, policy, []);
      const planned = planTranslationTask({ id: 'ctx-' + mode, bookId: 'book-1', documentId: 'doc', sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'whole_book' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 2, contextPolicy: policy });
      expect(planned.ok).toBe(true); if (!planned.ok) return;
      const item = planned.value.batches.flatMap((b) => b.items).find((i) => i.segmentId === sources[2]!.id);
      expect(item, mode).toBeTruthy();
      expect(item!.contextText, mode).toBe(ctx.contextText);
      expect(item!.contextId, mode).toBe(ctx.contextId);
      expect(item!.contextText, mode).not.toContain('第二章第一句');
    }
    // Cache reuse is keyed by scoped reuse key; mutation of source/context/service changes key.
    const nonePolicy = { mode: 'none' as const, maxContextChars: 1200, includeGlossaryTerms: false, exposeFuture: false as const };
    const ctx0 = buildBoundedTranslationContext(sources, sources[0]!, nonePolicy, []);
    const key0 = translationSegmentReuseKey({ sourceSegment: sources[0]!, sourceLanguage: 'zh', targetLanguage: 'en', service, promptVersion: 'v1', paramsVersion: 'p1', contextId: ctx0.contextId, relevantGlossaryFingerprint: 'none', sourceRevision: 1, strategy: 'paragraph_context_full_translation_v1' });
    const cached = planTranslationTask({ id: 'cache', bookId: 'book-1', documentId: 'doc', sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'whole_book' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 3, contextPolicy: nonePolicy, cachedTranslations: { [key0]: { targetText: 'Cached', targetLayer: 'machine_translation' } } });
    expect(cached.ok).toBe(true); if (!cached.ok) return;
    expect(cached.value.reusedSegments?.map((r) => r.segmentId)).toEqual([sources[0]!.id]);
    expect(cached.value.batches.flatMap((b) => b.segmentIds)).not.toContain(sources[0]!.id);
    // Waiting state requeues in-flight batch without losing completed work.
    const two = planTranslationTask({ id: 'wait', bookId: 'book-1', documentId: 'doc', sourceKind: 'original_text', sourceSegments: sources, selection: { kind: 'whole_book' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 4, policy: { maxSegmentsPerBatch: 1, chapterBoundary: 'soft' } });
    expect(two.ok).toBe(true); if (!two.ok) return;
    const wt = beginTranslationBatch(two.value, two.value.batches[0]!.id, 'exec-w', 5); expect(wt.ok).toBe(true); if (!wt.ok) return;
    const waiting = waitTranslationTask(wt.value, wt.value.batches[0]!.id, 'external', 'HTTP_429', 6);
    expect(waiting.ok).toBe(true); if (!waiting.ok) return;
    expect(waiting.value.state).toBe('waiting_external');
    expect(waiting.value.waitReason).toBe('HTTP_429');
    expect(waiting.value.batches[0]!.state).toBe('pending');
  });
});
