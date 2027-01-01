import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AiServiceProfile, Glossary, GlossaryTerm, GlossaryTermCategory, GlossaryTermStatus, Result,
  ServiceCenterState, TranscriptDocument, TranslationCandidate, TranslationContextMode, TranslationDocument,
  TranslationSegment, TranslationSelection, TranslationTask,
} from '@glottoflux/contracts';
import {
  applyTranslationCandidate, buildTranslationSourceSegments, cancelTranslationTask, compareTranslationCandidate,
  confirmTranslationSegment, createTranslationDocument, deleteGlossaryTerm, disableGlossaryTerm,
  editTranslationSegmentText, exportGlossaryJson, importGlossaryJson, importTranslationPairsIntoDocument,
  invalidateTranslationSegmentsForGlossary, markTranslationSegmentNeedsReview, parseBilingualLines,
  pauseTranslationTask, planTranslationTask, resumeTranslationTask, restoreOriginalTranslationSegment,
  retryFailedTranslationBatches, switchTranslationTaskService, translationStats, undoTranslationEdit,
  upsertGlossaryTerm, createTranslationAuthorizationBinding, attachTranslationAuthorization, translationTaskStats,
} from '@glottoflux/application';
import {
  commitTranslationTaskPlan, getTranslationDocument, getTranslationTask, listTranslationCandidates,
  listTranslationGlossaries, listTranslationTasks, loadTranslationCache, mutateTranslationDocument,
  mutateTranslationTask, repairTranslationTasks, saveTranslationCandidate, saveTranslationDocument,
  saveTranslationGlossary, translationStoreStats, saveTranslationAuthorization, revokeTranslationTaskAuthorization,
} from './translation-store.ts';
import { getTranslationBudgetLimits } from './budget-store.ts';
import { runTranslationTaskLoop, translationBindingForProfile } from './translation-runner.ts';
import { loadServiceCenter } from './service-store.ts';
import './translation-workspace.css';

type T = (zh: string, en: string) => string;
export type TranslationSourceInput =
  | Readonly<{
      kind: 'original_text';
      bookId: string;
      title: string;
      sourceLanguage?: string;
      sourceRevision?: number;
      chapters: readonly Readonly<{ id?: string; index: number; text: string }>[];
    }>
  | Readonly<{
      kind: 'corrected_transcript';
      bookId: string;
      title: string;
      transcript: TranscriptDocument;
      sourceLanguage?: string;
    }>;
export type TranslationWorkspaceProps = Readonly<{
  t: T;
  owner: string;
  source: TranslationSourceInput;
  onClose?: () => void;
}>;

const LANGS: readonly Readonly<{ value: string; zh: string; en: string }>[] = [
  { value: 'zh-Hans', zh: '中文（简体）', en: 'Chinese (Simplified)' },
  { value: 'zh', zh: '中文', en: 'Chinese' },
  { value: 'en', zh: '英语', en: 'English' },
  { value: 'ja', zh: '日语', en: 'Japanese' },
  { value: 'fr', zh: '法语', en: 'French' },
  { value: 'de', zh: '德语', en: 'German' },
  { value: 'es', zh: '西班牙语', en: 'Spanish' },
];
const CATS: readonly GlossaryTermCategory[] = ['person', 'place', 'organization', 'item', 'term', 'title', 'fixed_expression', 'custom'];
const STATUSES: readonly GlossaryTermStatus[] = ['forced', 'preferred', 'candidate', 'pending'];
const CONTEXT_MODES: readonly TranslationContextMode[] = ['none', 'previous_sentences', 'current_paragraph', 'previous_paragraph', 'chapter_background', 'user_allowed_terms'];

function baseLang(lang?: string): string {
  const l = (lang ?? 'zh').toLowerCase();
  if (l.startsWith('zh')) return 'zh';
  if (l.startsWith('en')) return 'en';
  if (l.startsWith('ja')) return 'ja';
  if (l.startsWith('fr')) return 'fr';
  return l.split(/[-_]/)[0] || 'zh';
}
function isLoopback(url?: string): boolean {
  if (!url) return false;
  try { const u = new URL(url); return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]'); } catch { return false; }
}
function serviceLeavesDevice(p: AiServiceProfile): boolean {
  if (p.connection === 'browser_builtin') return false;
  if (p.connection === 'local') return !(p.endpointUrl ? isLoopback(p.endpointUrl) : false);
  if (p.connection === 'self_hosted' && p.endpointUrl && isLoopback(p.endpointUrl)) return false;
  return true;
}
function costLabel(task: TranslationTask, t: T): string {
  const s = task.costSummary;
  const base = (() => {
    switch (s.state) {
      case 'free': return t('免费（服务声明，已确认 0）', 'Free (service declared, confirmed 0)');
      case 'estimated': return t('仅预估，未确认', 'Estimated only, not confirmed');
      case 'reserved': return t('已预留，等待确认', 'Reserved, pending confirmation');
      case 'confirmed': return `${t('已确认费用', 'Confirmed cost')} ${s.confirmedMinor ?? 0} ${s.currency ?? ''}`.trim();
      case 'estimated_only': return t('仅预估，尚未确认（不会显示为免费）', 'Estimated only, not confirmed (never shown as free)');
      case 'uncertain': return t('费用未知（不会显示为免费）', 'Cost unknown (never shown as free)');
      case 'released': return t('预留已释放', 'Reservation released');
    }
  })();
  const extra = [s.estimatedMinor !== undefined && s.state !== 'free' ? `${t('预估', 'est')} ${s.estimatedMinor}` : '', s.reason ? s.reason : ''].filter(Boolean).join(' · ');
  return extra ? `${base} · ${extra}` : base;
}
function mapError(code: string, t: T): string {
  const m: Record<string, [string, string]> = {
    NO_TRANSLATION_SEGMENTS: ['当前范围没有可翻译片段', 'No translatable segments in selection'],
    NO_MISSING_TRANSLATIONS: ['没有缺失译文需要补译', 'No missing translations'],
    NO_FAILED_TRANSLATIONS: ['没有失败片段需要重试', 'No failed segments to retry'],
    EXPLICIT_CONSENT_REQUIRED: ['需要明确确认数据流向与发送授权', 'Explicit data-flow consent required'],
    PAID_NOT_AUTHORIZED: ['该服务可能收费，需要单独确认费用授权', 'Paid use requires separate authorization'],
    BUDGET_EXCEEDED: ['已达到费用预算限制', 'Budget limit reached'],
    LOCAL_ONLY_BLOCKED: ['已开启仅本机模式，阻止外部服务发送', 'Local-only mode blocks external service'],
    CREDENTIAL_REVOKED: ['凭据已撤销或不可用', 'Credential revoked'],
    AUTH_REQUIRED: ['需要在本机配置凭据', 'Credential required'],
    TRANSLATION_DOCUMENT_CONFLICT: ['译文已被其他标签页更新，已重新载入，请确认后重试', 'Translation changed in another tab; reloaded, please review and retry'],
    STALE_TRANSLATION_CANDIDATE: ['候选已过期（源文已变化），未应用', 'Candidate is stale; not applied'],
    CANDIDATE_CONFLICTS_PROTECTED: ['候选与已确认/人工译文冲突，已保留受保护译文', 'Candidate conflicts with protected translation; preserved'],
    CONFIRMED_TERM_PROTECTED: ['已确认术语受保护，不能被 AI 候选覆盖', 'Confirmed glossary term is protected'],
    EMPTY_TRANSLATION: ['译文不能为空', 'Translation cannot be empty'],
    INVALID_TRANSLATION_TASK: ['任务参数无效', 'Invalid task parameters'],
    INVALID_TRANSLATION_BATCH_POLICY: ['批处理参数超出允许范围', 'Batch policy out of range'],
    NOTHING_TO_UNDO: ['没有可撤销的本地编辑', 'Nothing to undo'],
    NO_ORIGINAL_TRANSLATION: ['该片段没有可恢复的原始机器译文', 'No original machine translation to restore'],
    SEGMENT_EXCEEDS_PROVIDER_LIMIT: ['存在超过服务限制的单片段，已显式失败', 'A segment exceeds provider limits and failed explicitly'],
    NO_TRANSLATION_SERVICE: ['请先选择可用的翻译服务', 'Choose an available translation service'],
  };
  const hit = m[code];
  return hit ? t(hit[0], hit[1]) : code;
}
function downloadFile(name: string, text: string, mime: string) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1200);
}
function safeFileName(s: string): string {
  return (s || 'translation').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80);
}

export function TranslationWorkspace({ t, owner, source, onClose }: TranslationWorkspaceProps) {
  const [serviceState, setServiceState] = useState<ServiceCenterState>();
  const [selectedServiceId, setSelectedServiceId] = useState('');
  const [candidateServiceId, setCandidateServiceId] = useState('');
  const [switchServiceId, setSwitchServiceId] = useState('');
  const initSourceLang = source.kind === 'original_text' ? (source.sourceLanguage ?? 'zh-Hans') : (source.sourceLanguage ?? source.transcript.language ?? 'zh');
  const [sourceLanguage, setSourceLanguage] = useState(initSourceLang);
  const [targetLanguage, setTargetLanguage] = useState(baseLang(initSourceLang) === 'en' ? 'zh-Hans' : 'en');
  const [selectionKind, setSelectionKind] = useState<'whole_book' | 'current_chapter' | 'chapters' | 'paragraph' | 'sentence' | 'range' | 'missing_only' | 'failed_only'>('whole_book');
  const [chapterIndex, setChapterIndex] = useState(0);
  const [chaptersInput, setChaptersInput] = useState('1');
  const [paragraphIndex, setParagraphIndex] = useState(0);
  const [sentenceIndex, setSentenceIndex] = useState(0);
  const [rangeStart, setRangeStart] = useState(0);
  const [rangeEnd, setRangeEnd] = useState(200);
  const [forceRetranslate, setForceRetranslate] = useState(false);
  const [contextMode, setContextMode] = useState<TranslationContextMode>('current_paragraph');
  const [maxContextChars, setMaxContextChars] = useState(1200);
  const [maxSegments, setMaxSegments] = useState(20);
  const [maxChars, setMaxChars] = useState(1200);
  const [maxTokens, setMaxTokens] = useState(1000);
  const [chapterBoundary, setChapterBoundary] = useState<'hard' | 'soft'>('hard');
  const [consent, setConsent] = useState(false);
  const [paidAuthorized, setPaidAuthorized] = useState(false);
  const [glossaries, setGlossaries] = useState<Glossary[]>([]);
  const [termSource, setTermSource] = useState('');
  const [termTarget, setTermTarget] = useState('');
  const [termCategory, setTermCategory] = useState<GlossaryTermCategory>('person');
  const [termStatus, setTermStatus] = useState<GlossaryTermStatus>('preferred');
  const [glossaryNotice, setGlossaryNotice] = useState('');
  const [affectedIds, setAffectedIds] = useState<readonly string[]>([]);
  const [doc, setDoc] = useState<TranslationDocument>();
  const [tasks, setTasks] = useState<TranslationTask[]>([]);
  const [currentTask, setCurrentTask] = useState<TranslationTask>();
  const [preview, setPreview] = useState<TranslationTask>();
  const [candidates, setCandidates] = useState<TranslationCandidate[]>([]);
  const [selectedCandidateId, setSelectedCandidateId] = useState('');
  const [compareView, setCompareView] = useState(false);
  const [layout, setLayout] = useState<'vertical' | 'left_right' | 'target_only' | 'native_full' | 'on_demand'>('vertical');
  const [selectedSegmentId, setSelectedSegmentId] = useState('');
  const [editingId, setEditingId] = useState('');
  const [editDraft, setEditDraft] = useState('');
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState<'idle' | 'preview' | 'running'>('idle');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [storeStats, setStoreStats] = useState<Awaited<ReturnType<typeof translationStoreStats>>>();
  const abortRef = useRef<AbortController | null>(null);

  const sourceSegments = useMemo(() => {
    if (source.kind === 'original_text') {
      return buildTranslationSourceSegments({
        bookId: source.bookId, sourceKind: 'original_text', revision: source.sourceRevision ?? 1,
        language: sourceLanguage, chapters: source.chapters.map((c) => ({ ...(c.id !== undefined ? { id: c.id } : {}), index: c.index, text: c.text })),
      });
    }
    const tr = source.transcript;
    return buildTranslationSourceSegments({
      bookId: source.bookId, sourceKind: 'corrected_transcript', revision: tr.revision,
      language: sourceLanguage,
      transcript: {
        id: tr.id, revision: tr.revision, language: sourceLanguage,
        segments: tr.segments.map((s) => ({
          id: s.id, text: s.text,
          ...(s.chapterId !== undefined ? { chapterId: s.chapterId } : {}),
          ...(s.chapterOrder !== undefined ? { chapterOrder: s.chapterOrder } : {}),
          ...(s.segmentOrder !== undefined ? { segmentOrder: s.segmentOrder } : {}),
          ...(s.segmentOrder !== undefined ? { chapterIndex: s.segmentOrder } : {}),
        })),
      },
    });
  }, [source, sourceLanguage]);
  const sourceRevisionValue = source.kind === 'original_text' ? (source.sourceRevision ?? 1) : source.transcript.revision;
  const docId = useMemo(() => (
    source.kind === 'original_text'
      ? `${source.bookId}:orig:${sourceLanguage}->${targetLanguage}:r${sourceRevisionValue}`
      : `${source.bookId}:tr:${source.transcript.id}:r${source.transcript.revision}:${sourceLanguage}->${targetLanguage}`
  ), [source, sourceLanguage, targetLanguage, sourceRevisionValue]);
  const translationServices = useMemo(
    () => (serviceState?.services ?? []).filter((s) => s.enabled !== false && s.capabilities.includes('translation')),
    [serviceState],
  );
  const selectedProfile = translationServices.find((s) => s.id === selectedServiceId);
  const candidateProfile = translationServices.find((s) => s.id === candidateServiceId);
  const switchProfile = translationServices.find((s) => s.id === switchServiceId);
  const docTasks = useMemo(() => tasks.filter((x) => x.documentId === docId), [tasks, docId]);
  const activeTask = currentTask && currentTask.documentId === docId ? currentTask : docTasks[0];
  const docCandidates = useMemo(() => candidates.filter((c) => c.documentId === docId), [candidates, docId]);
  const selectedCandidate = docCandidates.find((c) => c.id === selectedCandidateId);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const state = await loadServiceCenter(owner);
      await repairTranslationTasks(owner);
      const gs = await listTranslationGlossaries(owner);
      const cs = await listTranslationCandidates(owner);
      if (!alive) return;
      setServiceState(state);
      setGlossaries(gs);
      setCandidates(cs);
    })();
    return () => { alive = false; };
  }, [owner]);

  useEffect(() => {
    if (!serviceState) return;
    const list = serviceState.services.filter((s) => s.enabled !== false && s.capabilities.includes('translation'));
    if (!selectedServiceId || !list.some((s) => s.id === selectedServiceId)) {
      const def = serviceState.defaults.find((d) => d.capability === 'translation');
      const pick = list.find((s) => s.id === def?.serviceId) ?? list[0];
      if (pick) setSelectedServiceId(pick.id);
    }
    if (!candidateServiceId || !list.some((s) => s.id === candidateServiceId)) {
      const other = list.find((s) => s.id !== selectedServiceId) ?? list[0];
      if (other) setCandidateServiceId(other.id);
    }
    if (!switchServiceId || !list.some((s) => s.id === switchServiceId)) {
      const other = list.find((s) => s.id !== selectedServiceId) ?? list[0];
      if (other) setSwitchServiceId(other.id);
    }
  }, [serviceState, selectedServiceId, candidateServiceId, switchServiceId]);

  useEffect(() => {
    let alive = true;
    setPreview(undefined);
    setSelectedSegmentId('');
    setEditingId('');
    setPage(0);
    setCompareView(false);
    void (async () => {
      const d = await getTranslationDocument(owner, docId);
      const allTasks = await listTranslationTasks(owner, source.bookId);
      const cs = await listTranslationCandidates(owner, docId);
      if (!alive) return;
      setDoc(d);
      const forDoc = allTasks.filter((x) => x.documentId === docId);
      setTasks(allTasks);
      setCurrentTask(forDoc[0]);
      setCandidates((prev) => [...prev.filter((c) => c.documentId !== docId), ...cs]);
      setGlossaryNotice('');
      setAffectedIds([]);
    })();
    return () => { alive = false; };
  }, [owner, docId, source.bookId]);

  useEffect(() => {
    if (!docCandidates.length) { if (selectedCandidateId) setSelectedCandidateId(''); return; }
    if (!docCandidates.some((c) => c.id === selectedCandidateId)) setSelectedCandidateId(docCandidates[0]!.id);
  }, [docCandidates, selectedCandidateId]);

  useEffect(() => {
    setPreview(undefined);
  }, [selectedServiceId, sourceLanguage, targetLanguage, selectionKind, chapterIndex, chaptersInput, paragraphIndex, sentenceIndex, rangeStart, rangeEnd, forceRetranslate, contextMode, maxContextChars, maxSegments, maxChars, maxTokens, chapterBoundary, glossaries]);

  function buildSelection(): TranslationSelection {
    const ci = Math.max(0, Math.min(99999, Number(chapterIndex) || 0));
    switch (selectionKind) {
      case 'whole_book': return { kind: 'whole_book' };
      case 'current_chapter': return { kind: 'current_chapter', chapterIndex: ci };
      case 'chapters': {
        const nums = chaptersInput.split(/[,，\s]+/).map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n >= 1).map((n) => n - 1);
        return { kind: 'chapters', chapterIndexes: [...new Set(nums)].sort((a, b) => a - b) };
      }
      case 'paragraph': return { kind: 'paragraph', chapterIndex: ci, paragraphIndex: Math.max(0, Number(paragraphIndex) || 0) };
      case 'sentence': return { kind: 'sentence', chapterIndex: ci, sentenceIndex: Math.max(0, Number(sentenceIndex) || 0) };
      case 'range': return { kind: 'range', chapterIndex: ci, startOffset: Math.max(0, Number(rangeStart) || 0), endOffset: Math.max(0, Number(rangeEnd) || 0) };
      case 'missing_only': return { kind: 'missing_only' };
      case 'failed_only': return { kind: 'failed_only' };
    }
  }

  async function computePlan(
    profile: AiServiceProfile,
    opts: Readonly<{ selectionOverride?: TranslationSelection; intent?: 'force_retranslate' | 'compare_candidate'; purpose?: 'translate' | 'retranslate' | 'compare_candidate' }> = {},
  ): Promise<Result<TranslationTask>> {
    const freshDoc = await getTranslationDocument(owner, docId);
    const cache = await loadTranslationCache(owner);
    const binding = translationBindingForProfile(profile);
    const intent = opts.intent ?? (forceRetranslate && selectionKind !== 'missing_only' && selectionKind !== 'failed_only' ? 'force_retranslate' : undefined);
    const policy = {
      maxSegmentsPerBatch: Math.max(1, Number(maxSegments) || 20),
      maxCharsPerBatch: Math.max(1, Number(maxChars) || 1200),
      maxEstimatedTokensPerBatch: Math.max(1, Number(maxTokens) || 1000),
      maxRequestBodyBytes: 32 * 1024,
      maxConcurrency: 1,
      chapterBoundary,
      naturalParagraphBoundary: false,
      sentenceBoundary: true,
    };
    return planTranslationTask({
      id: `trtask-${crypto.randomUUID()}`,
      bookId: source.bookId, documentId: docId,
      sourceKind: source.kind === 'original_text' ? 'original_text' : 'corrected_transcript',
      ...(source.kind === 'corrected_transcript' ? { transcriptId: source.transcript.id } : {}),
      sourceSegments,
      selection: opts.selectionOverride ?? buildSelection(),
      ...(intent ? { intent } : {}),
      ...(opts.purpose ? { purpose: opts.purpose } : (intent === 'force_retranslate' ? { purpose: 'retranslate' as const } : intent === 'compare_candidate' ? { purpose: 'compare_candidate' as const } : {})),
      policy,
      contextPolicy: { mode: contextMode, maxContextChars: Math.max(50, Number(maxContextChars) || 1200), includeGlossaryTerms: true },
      service: binding,
      sourceLanguage, targetLanguage,
      glossaries,
      existingSegments: freshDoc?.segments ?? [],
      cachedTranslations: cache,
      sourceRevision: sourceRevisionValue,
      now: Date.now(),
    });
  }

  async function ensureDocument(): Promise<TranslationDocument> {
    const fresh = await getTranslationDocument(owner, docId);
    if (fresh) { setDoc(fresh); return fresh; }
    const created = createTranslationDocument({
      id: docId, bookId: source.bookId,
      sourceKind: source.kind === 'original_text' ? 'original_text' : 'corrected_transcript',
      ...(source.kind === 'corrected_transcript' ? { transcriptId: source.transcript.id } : {}),
      sourceLanguage, targetLanguage, sourceSegments, sourceRevision: sourceRevisionValue, createdAt: Date.now(),
    });
    await saveTranslationDocument(owner, created);
    setDoc(created);
    return created;
  }

  function attachBinding(task: TranslationTask, profile: AiServiceProfile): TranslationTask {
    const binding = createTranslationAuthorizationBinding({
      task, owner, workspace: owner || 'guest',
      ...(profile.endpointUrl !== undefined ? { endpointUrl: profile.endpointUrl } : {}),
      ...(profile.endpointHost !== undefined ? { endpointHost: profile.endpointHost } : {}),
      budgetLimits: getTranslationBudgetLimits(owner),
      now: Date.now(),
    });
    return attachTranslationAuthorization(task, binding);
  }

  async function refreshDocAndLists() {
    const fresh = await getTranslationDocument(owner, docId);
    if (fresh) setDoc(fresh);
    const allTasks = await listTranslationTasks(owner, source.bookId);
    setTasks(allTasks);
    const cs = await listTranslationCandidates(owner, docId);
    setCandidates((prev) => [...prev.filter((c) => c.documentId !== docId), ...cs]);
    setStoreStats(await translationStoreStats(owner));
  }

  async function handlePreview() {
    if (!selectedProfile) { setError(mapError('NO_TRANSLATION_SERVICE', t)); return; }
    setBusy('preview'); setError(''); setNotice('');
    try {
      const r = await computePlan(selectedProfile);
      if (!r.ok) { setPreview(undefined); setError(mapError(r.error.code, t)); return; }
      setPreview(r.value);
    } catch (e) { setError(String(e instanceof Error ? e.message : e)); }
    finally { setBusy('idle'); }
  }

  async function collectCandidateFromTask(task: TranslationTask): Promise<boolean> {
    const now = Date.now();
    const rows: TranslationCandidate['segments'][number][] = [];
    for (const b of task.batches) {
      if (b.state !== 'done' || !b.result) continue;
      for (const tr of b.result.translations) {
        const item = b.items.find((i) => i.segmentId === tr.segmentId);
        if (!item) continue;
        rows.push({
          segmentId: tr.segmentId, sourceHash: item.sourceHash, targetText: tr.text, targetLayer: 'machine_translation',
          provenance: {
            sourceLayer: task.sourceKind, targetLayer: 'machine_translation', taskId: task.id, batchId: b.id,
            serviceId: task.service.serviceId, serviceVersion: task.service.serviceVersion,
            providerId: task.service.providerId,
            ...(task.service.modelId !== undefined ? { modelId: task.service.modelId } : {}),
            ...(task.service.modelVersion !== undefined ? { modelVersion: task.service.modelVersion } : {}),
            sourceLanguage: task.sourceLanguage, targetLanguage: task.targetLanguage,
            paramsVersion: task.service.paramsVersion, promptVersion: task.service.promptVersion,
            contextId: item.contextId,
            ...(b.glossaryVersion !== undefined ? { glossaryVersion: b.glossaryVersion } : {}),
            createdAt: now, note: 'compare_candidate',
          },
        });
      }
    }
    if (!rows.length) { setError(t('候选对比未产生可用译文（原译文未改动）', 'Candidate comparison produced no usable translation (existing document untouched)')); return false; }
    const cand: TranslationCandidate = {
      schemaVersion: 1, id: 'trcand-' + crypto.randomUUID(), taskId: task.id, documentId: task.documentId,
      bookId: task.bookId, sourceLanguage: task.sourceLanguage, targetLanguage: task.targetLanguage,
      scope: task.selection, createdAt: now, segments: rows,
    };
    await saveTranslationCandidate(owner, cand);
    setSelectedCandidateId(cand.id);
    setCandidates((prev) => [cand, ...prev.filter((c) => c.id !== cand.id)]);
    setNotice(t(`候选对比已生成（${rows.length} 段），原译文未被覆盖；请比较后明确选择接受或保留旧译。`, `Candidate generated (${rows.length} segments); existing translation was not overwritten. Compare and explicitly accept or keep existing.`));
    return true;
  }

  async function runTask(task: TranslationTask, opts: Readonly<{ isCompare?: boolean }> = {}) {
    const state = serviceState ?? await loadServiceCenter(owner);
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy('running'); setError(''); setNotice('');
    try {
      const final = await runTranslationTaskLoop(owner, task.id, {
        serviceState: state,
        explicitConsent: consent,
        paidAuthorized,
        signal: controller.signal,
        onTask: (next) => {
          setCurrentTask(next);
          setTasks((prev) => [next, ...prev.filter((x) => x.id !== next.id)]);
        },
        onDocument: (nextDoc) => setDoc(nextDoc),
      });
      if (final) {
        setCurrentTask(final);
        setTasks((prev) => [final, ...prev.filter((x) => x.id !== final.id)]);
        if (opts.isCompare || final.purpose === 'compare_candidate' || final.intent === 'compare_candidate') {
          const fullFinal = (await getTranslationTask(owner, task.id)) ?? final;
          await collectCandidateFromTask(fullFinal);
        }
      }
      await refreshDocAndLists();
      const latest = final ?? await getTranslationTask(owner, task.id);
      if (latest && latest.state === 'complete' && !opts.isCompare) {
        setNotice(t('翻译任务已完成；可继续编辑、确认、对比候选、局部重译或导出。', 'Translation task complete. You can edit, confirm, compare candidates, retranslate locally, or export.'));
      } else if (latest && latest.state.startsWith('waiting_')) {
        setNotice(t(`任务已进入等待状态：${latest.waitReason ?? latest.state}；完成后可恢复，不会重复已完成的批次。`, `Task is waiting: ${latest.waitReason ?? latest.state}. Resume later; completed batches are never repeated.`));
      }
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      abortRef.current = null;
      setBusy('idle');
      await refreshDocAndLists();
    }
  }

  async function handleStart() {
    if (!selectedProfile) { setError(mapError('NO_TRANSLATION_SERVICE', t)); return; }
    if (!preview) { setError(t('请先预览计划（字符数、批次数、费用与数据流向）再确认开始。', 'Preview the plan (chars, batches, cost, data flow) before confirming start.')); return; }
    if (!consent) { setError(t('请先确认数据流向与发送授权。', 'Confirm data flow and consent first.')); return; }
    if ((selectedProfile.cost.kind === 'metered' || selectedProfile.cost.kind === 'unknown') && !paidAuthorized) {
      setError(mapError('PAID_NOT_AUTHORIZED', t)); return;
    }
    setBusy('preview'); setError(''); setNotice('');
    try {
      const planned = await computePlan(selectedProfile);
      if (!planned.ok) { setError(mapError(planned.error.code, t)); return; }
      await ensureDocument();
      const authorizedTask = attachBinding(planned.value, selectedProfile);
      const committed = await commitTranslationTaskPlan(owner, authorizedTask);
      if (!committed.ok) { setError(mapError(committed.error.code, t)); return; }
      setCurrentTask(committed.value.task);
      setTasks((prev) => [committed.value.task, ...prev.filter((x) => x.id !== committed.value.task.id)]);
      if (committed.value.doc) setDoc(committed.value.doc);
      await runTask(committed.value.task);
    } catch (e) { setError(String(e instanceof Error ? e.message : e)); }
    finally { setBusy('idle'); }
  }

  async function handleCompareProviders() {
    if (!candidateProfile) { setError(mapError('NO_TRANSLATION_SERVICE', t)); return; }
    if (!preview) { setError(t('请先预览计划再发起候选对比。', 'Preview the plan before comparing providers.')); return; }
    if (!consent) { setError(t('请先确认数据流向与发送授权。', 'Confirm data flow and consent first.')); return; }
    if ((candidateProfile.cost.kind === 'metered' || candidateProfile.cost.kind === 'unknown') && !paidAuthorized) {
      setError(mapError('PAID_NOT_AUTHORIZED', t)); return;
    }
    setBusy('preview'); setError(''); setNotice('');
    try {
      const planned = await computePlan(candidateProfile, { intent: 'compare_candidate', purpose: 'compare_candidate' });
      if (!planned.ok) { setError(mapError(planned.error.code, t)); return; }
      await ensureDocument();
      const authorizedTask = attachBinding(planned.value, candidateProfile);
      const committed = await commitTranslationTaskPlan(owner, authorizedTask);
      if (!committed.ok) { setError(mapError(committed.error.code, t)); return; }
      setCurrentTask(committed.value.task);
      setTasks((prev) => [committed.value.task, ...prev.filter((x) => x.id !== committed.value.task.id)]);
      await runTask(committed.value.task, { isCompare: true });
    } catch (e) { setError(String(e instanceof Error ? e.message : e)); }
    finally { setBusy('idle'); }
  }

  async function handleRetranslateScope(selectionOverride: TranslationSelection) {
    if (!selectedProfile) { setError(mapError('NO_TRANSLATION_SERVICE', t)); return; }
    if (!consent) { setError(t('请先确认数据流向与发送授权。', 'Confirm data flow and consent first.')); return; }
    if ((selectedProfile.cost.kind === 'metered' || selectedProfile.cost.kind === 'unknown') && !paidAuthorized) {
      setError(mapError('PAID_NOT_AUTHORIZED', t)); return;
    }
    setBusy('preview'); setError(''); setNotice('');
    try {
      const planned = await computePlan(selectedProfile, { selectionOverride, intent: 'force_retranslate', purpose: 'retranslate' });
      if (!planned.ok) { setError(mapError(planned.error.code, t)); return; }
      await ensureDocument();
      const authorizedTask = attachBinding(planned.value, selectedProfile);
      const committed = await commitTranslationTaskPlan(owner, authorizedTask);
      if (!committed.ok) { setError(mapError(committed.error.code, t)); return; }
      setCurrentTask(committed.value.task);
      setTasks((prev) => [committed.value.task, ...prev.filter((x) => x.id !== committed.value.task.id)]);
      if ((committed.value.task.skippedProtectedSegmentIds?.length ?? 0) > 0 && committed.value.task.batches.length === 0) {
        setNotice(t('所选片段均已人工确认/编辑，受保护未重译。', 'Selected segments are user-confirmed/manual protected; not retranslated.'));
        return;
      }
      await runTask(committed.value.task);
    } catch (e) { setError(String(e instanceof Error ? e.message : e)); }
    finally { setBusy('idle'); }
  }

  async function handlePause() {
    const task = activeTask;
    if (!task) return;
    const r = await mutateTranslationTask(owner, task.id, (tk, now) => pauseTranslationTask(tk, now));
    if (r.ok) {
      setCurrentTask(r.value); setTasks((prev) => [r.value, ...prev.filter((x) => x.id !== r.value.id)]);
      abortRef.current?.abort();
      setNotice(t('已暂停；已完成批次保留，刷新后可恢复。', 'Paused. Completed batches are kept and can resume after refresh.'));
    } else setError(mapError(r.error.code, t));
  }
  async function handleResume() {
    const task = activeTask;
    if (!task) return;
    let toRun: TranslationTask = task;
    if (!['queued', 'processing'].includes(task.state)) {
      const resumed = await mutateTranslationTask(owner, task.id, (tk, now) => resumeTranslationTask(tk, now));
      if (!resumed.ok) { setError(mapError(resumed.error.code, t)); return; }
      toRun = resumed.value;
      setCurrentTask(toRun); setTasks((prev) => [toRun, ...prev.filter((x) => x.id !== toRun.id)]);
    }
    await runTask(toRun, { isCompare: toRun.purpose === 'compare_candidate' || toRun.intent === 'compare_candidate' });
  }
  async function handleRetryFailed() {
    const task = activeTask;
    if (!task) return;
    const retried = await mutateTranslationTask(owner, task.id, (tk, now) => retryFailedTranslationBatches(tk, now));
    if (!retried.ok) { setError(mapError(retried.error.code, t)); return; }
    setCurrentTask(retried.value); setTasks((prev) => [retried.value, ...prev.filter((x) => x.id !== retried.value.id)]);
    await runTask(retried.value);
  }
  async function handleCancel() {
    const task = activeTask;
    if (!task) return;
    const r = await mutateTranslationTask(owner, task.id, (tk, now) => cancelTranslationTask(tk, now));
    if (r.ok) { abortRef.current?.abort(); setCurrentTask(r.value); setTasks((prev) => [r.value, ...prev.filter((x) => x.id !== r.value.id)]); setNotice(t('任务已取消；已生成的译文保留且可继续使用。', 'Task cancelled. Existing translations remain usable.')); }
    else setError(mapError(r.error.code, t));
  }
  async function handleSwitchService() {
    const task = activeTask;
    if (!task || !switchProfile) return;
    // Replan unfinished work for the new protocol/model/prompt/batch limits; completed batches keep original provenance.
    const r = await mutateTranslationTask(owner, task.id, (tk, now) => switchTranslationTaskService(tk, translationBindingForProfile(switchProfile), now, { mode: forceRetranslate ? 'retranslate_unconfirmed' : 'continue_unfinished' }), Date.now(), { includeItems: true });
    if (r.ok) {
      let next = r.value;
      if (consent) {
        const { authorization: _oldAuth, ...taskWithoutAuth } = next; void _oldAuth;
        const bindingTask: TranslationTask = taskWithoutAuth;
        next = attachBinding(bindingTask, switchProfile);
        await saveTranslationAuthorization(owner, task.id, next.authorization!);
      }
      setCurrentTask(next); setTasks((prev) => [next, ...prev.filter((x) => x.id !== next.id)]);
      setError('');
      setNotice(t('未完成批次已切换到新服务并重新规划（协议/模型/提示词/批次限制与复用键已更新，并重新核验授权）；已完成批次保留原服务版本与结果。', 'Pending batches switched and replanned for the new service (protocol/model/prompt/batch limits/reuse keys updated and re-authorized); completed batches keep original service version and result.'));
    } else setError(mapError(r.error.code, t));
  }
  async function handleRevokeAuthorization() {
    const task = activeTask;
    if (!task) return;
    const r = await revokeTranslationTaskAuthorization(owner, task.id, 'user_revoked', Date.now());
    if (r.ok) {
      abortRef.current?.abort();
      setCurrentTask({ ...task, authorization: r.value });
      setTasks((prev) => prev.map((x) => (x.id === task.id ? { ...x, authorization: r.value } : x)));
      setNotice(t('已撤销当前任务授权；后续网络发送将被阻止，直到重新授权。', 'Current task authorization revoked; further sends are blocked until reauthorized.'));
    } else setError(mapError(r.error.code, t));
  }
  async function handleReauthorizeCurrent() {
    const task = activeTask;
    if (!task) return;
    const profile = translationServices.find((s) => s.id === task.service.serviceId) ?? selectedProfile;
    if (!profile) { setError(mapError('NO_TRANSLATION_SERVICE', t)); return; }
    if (!consent) { setError(t('请先确认数据流向与发送授权。', 'Confirm data flow and consent first.')); return; }
    const binding = createTranslationAuthorizationBinding({
      task, owner, workspace: owner || 'guest',
      ...(profile.endpointUrl !== undefined ? { endpointUrl: profile.endpointUrl } : {}),
      ...(profile.endpointHost !== undefined ? { endpointHost: profile.endpointHost } : {}),
      budgetLimits: getTranslationBudgetLimits(owner), now: Date.now(),
    });
    const saved = await saveTranslationAuthorization(owner, task.id, binding);
    if (saved.ok) {
      const next = { ...task, authorization: binding };
      setCurrentTask(next); setTasks((prev) => prev.map((x) => (x.id === task.id ? { ...x, authorization: binding } : x)));
      setNotice(t('已为当前任务重新授权（范围与版本已重新绑定）。', 'Task reauthorized with freshly bound scope/versions.'));
    } else setError(mapError(saved.error.code, t));
  }

  async function saveGlossaryChange(glossary: Glossary, changedTerms: readonly Readonly<{ source: string; variants?: readonly string[]; caseSensitive?: boolean }>[]) {
    await saveTranslationGlossary(owner, glossary);
    setGlossaries((prev) => [...prev.filter((g) => g.id !== glossary.id), glossary]);
    const fresh = await getTranslationDocument(owner, docId);
    if (!fresh) { setGlossaryNotice(t('术语表已保存；当前语言对尚未生成译文，无需标记受影响片段。', 'Glossary saved; no translation document yet for this pair.')); return; }
    let affected: readonly string[] = [];
    const res = await mutateTranslationDocument(owner, docId, (d, now) => {
      const inv = invalidateTranslationSegmentsForGlossary(d, changedTerms, now);
      affected = inv.affectedSegmentIds;
      return { ok: true, value: inv.doc };
    }, Date.now(), { expectedRevision: fresh.revision });
    if (!res.ok) {
      if (res.error.code === 'TRANSLATION_DOCUMENT_CONFLICT') { await refreshDocAndLists(); setError(mapError(res.error.code, t)); }
      else setError(mapError(res.error.code, t));
      return;
    }
    setDoc(res.value.doc);
    setAffectedIds(affected);
    setGlossaryNotice(t(`术语表已更新：仅 ${affected.length} 个受影响片段被标记（未受影响片段保持不变；已确认/人工译文仅提示复核，不会被覆盖）。`, `Glossary updated: only ${affected.length} affected segments were marked (unaffected ones untouched; confirmed/manual text flagged for review only, never overwritten).`));
  }
  function bookGlossary(): Glossary {
    return glossaries.find((g) => g.scope === 'book' && g.bookId === source.bookId) ?? {
      schemaVersion: 1, id: `book:${source.bookId}`, scope: 'book', bookId: source.bookId,
      name: t('本书术语表', 'Book glossary'), sourceLanguage, targetLanguage,
      version: 1, revision: 1, terms: [], createdAt: Date.now(), updatedAt: Date.now(),
    };
  }
  async function handleAddTerm() {
    const src = termSource.trim(), tgt = termTarget.trim();
    if (!src || !tgt) { setError(t('术语原文与译名不能为空', 'Glossary source and target are required')); return; }
    const existing = glossaries.find((g) => g.scope === 'book' && g.bookId === source.bookId) ?? bookGlossary();
    const term: Omit<GlossaryTerm, 'createdAt' | 'updatedAt'> = {
      id: 'term-' + crypto.randomUUID(), source: src, target: tgt, sourceLanguage, targetLanguage,
      category: termCategory, status: termStatus,
      userConfirmed: termStatus === 'forced' || termStatus === 'preferred',
    };
    const r = upsertGlossaryTerm(existing, term, Date.now());
    if (!r.ok) { setError(mapError(r.error.code, t)); return; }
    setTermSource(''); setTermTarget(''); setError('');
    await saveGlossaryChange(r.value, [{ source: src, caseSensitive: false }]);
  }
  async function handleDisableTerm(term: GlossaryTerm, glossary: Glossary) {
    const r = disableGlossaryTerm(glossary, term.id, Date.now());
    if (!r.ok) { setError(mapError(r.error.code, t)); return; }
    await saveGlossaryChange(r.value, [{ source: term.source, ...(term.variants ? { variants: term.variants } : {}), ...(term.caseSensitive !== undefined ? { caseSensitive: term.caseSensitive } : {}) }]);
  }
  async function handleDeleteTerm(term: GlossaryTerm, glossary: Glossary) {
    const r = deleteGlossaryTerm(glossary, term.id, Date.now());
    if (!r.ok) { setError(mapError(r.error.code, t)); return; }
    await saveGlossaryChange(r.value, [{ source: term.source, ...(term.variants ? { variants: term.variants } : {}), ...(term.caseSensitive !== undefined ? { caseSensitive: term.caseSensitive } : {}) }]);
  }
  async function handleImportGlossaryFile(file: File) {
    try {
      const parsed = importGlossaryJson(await file.text(), Date.now());
      if (!parsed.ok) { setError(mapError(parsed.error.code, t)); return; }
      const imported: Glossary = { ...parsed.value, ...(parsed.value.scope === 'book' ? { bookId: source.bookId } : {}) };
      await saveGlossaryChange(imported, imported.terms.map((x) => ({ source: x.source, ...(x.variants ? { variants: x.variants } : {}), ...(x.caseSensitive !== undefined ? { caseSensitive: x.caseSensitive } : {}) })));
    } catch (e) { setError(String(e instanceof Error ? e.message : e)); }
  }
  function handleExportGlossary() {
    const g = bookGlossary();
    downloadFile(`${safeFileName(source.title)}.glossary.json`, exportGlossaryJson(g), 'application/json;charset=utf-8');
    setNotice(t('已导出术语表 JSON（仅本机文件）。', 'Glossary JSON exported to local file.'));
  }

  async function handleImportBilingualFile(file: File) {
    try {
      const text = await file.text();
      const pairs = parseBilingualLines(text).filter((p) => p.targetText !== '【未翻译】');
      const current = await getTranslationDocument(owner, docId);
      if (!current) {
        const created = createTranslationDocument({
          id: docId, bookId: source.bookId, sourceKind: source.kind === 'original_text' ? 'original_text' : 'corrected_transcript',
          ...(source.kind === 'corrected_transcript' ? { transcriptId: source.transcript.id } : {}),
          sourceLanguage, targetLanguage, sourceSegments, sourceRevision: sourceRevisionValue, createdAt: Date.now(),
        });
        const imported = importTranslationPairsIntoDocument(created, pairs, Date.now());
        await saveTranslationDocument(owner, imported.doc);
        setDoc(imported.doc);
        setNotice(t(`已导入已有译文：匹配 ${imported.matched} 段，未匹配 ${imported.unmatched} 段（来源原文未改动）。`, `Imported existing translation: ${imported.matched} matched, ${imported.unmatched} unmatched (source text untouched).`));
      } else {
        let matched = 0, unmatched = 0;
        const res = await mutateTranslationDocument(owner, docId, (d, now) => {
          const imported = importTranslationPairsIntoDocument(d, pairs, now);
          matched = imported.matched; unmatched = imported.unmatched;
          return { ok: true, value: imported.doc };
        }, Date.now(), { expectedRevision: current.revision });
        if (!res.ok) { setError(mapError(res.error.code, t)); return; }
        setDoc(res.value.doc);
        if (matched === 0) setNotice(t('文档已有译文，未覆盖已有内容。', 'Document already has translations; existing content was not overwritten.'));
        else setNotice(t(`已导入已有译文：匹配 ${matched} 段，未匹配 ${unmatched} 段。`, `Imported existing translation: ${matched} matched, ${unmatched} unmatched.`));
      }
    } catch (e) { setError(String(e instanceof Error ? e.message : e)); }
  }
  function handleExportBilingual() {
    if (!doc) { setError(t('尚无可导出的译文', 'No translation document to export yet')); return; }
    const ordered = [...doc.segments].sort((a, b) => a.ordinal - b.ordinal);
    const lines: string[] = [];
    for (const seg of ordered) {
      lines.push(seg.sourceText);
      lines.push(seg.targetText && seg.targetText.trim() ? seg.targetText.trim() : '【未翻译】');
    }
    downloadFile(`${safeFileName(source.title)}.${targetLanguage}.bilingual.txt`, lines.join('\n') + '\n', 'text/plain;charset=utf-8');
    setNotice(t('已导出 UTF-8 双语 TXT（缺失译文显式标记为【未翻译】）。', 'Exported UTF-8 bilingual TXT (missing translations explicitly marked).'));
  }
  function handleExportBackup() {
    if (!doc) { setError(t('尚无译文文档可备份', 'No translation document to back up')); return; }
    const backup = { schemaVersion: 1, kind: 'glottoflux-translation-backup', exportedAt: Date.now(), document: doc, glossaries };
    downloadFile(`${safeFileName(source.title)}.translation-backup.json`, JSON.stringify(backup, null, 2), 'application/json;charset=utf-8');
    setNotice(t('已导出结构化译文备份（含文档与术语表，仅保存在本机）。', 'Exported structured translation backup (document + glossaries, local file only).'));
  }
  async function handleImportBackupFile(file: File) {
    try {
      const raw: unknown = JSON.parse(await file.text());
      if (!raw || typeof raw !== 'object') { setError(t('备份格式无效', 'Invalid backup')); return; }
      const b = raw as { schemaVersion?: unknown; kind?: unknown; document?: unknown; glossaries?: unknown };
      if (b.schemaVersion !== 1 || b.kind !== 'glottoflux-translation-backup' || !b.document || typeof b.document !== 'object') {
        setError(t('备份格式无效或版本不支持', 'Invalid or unsupported backup format')); return;
      }
      const importedDoc = b.document as TranslationDocument;
      if (typeof importedDoc.id !== 'string' || !Array.isArray(importedDoc.segments) || importedDoc.schemaVersion !== 1) {
        setError(t('备份文档结构无效', 'Invalid backup document structure')); return;
      }
      if (importedDoc.id !== docId) {
        setError(t('备份属于其他书籍/语言对/来源版本，未覆盖当前文档。', 'Backup belongs to a different book/language pair/source revision; current document was not overwritten.')); return;
      }
      await saveTranslationDocument(owner, { ...importedDoc, originalTextUnchanged: true });
      if (Array.isArray(b.glossaries)) {
        for (const g of b.glossaries as Glossary[]) {
          if (g && typeof g.id === 'string' && Array.isArray(g.terms)) await saveTranslationGlossary(owner, g);
        }
      }
      await refreshDocAndLists();
      setGlossaries(await listTranslationGlossaries(owner));
      setError(''); setNotice(t('已从结构化备份恢复译文与术语表。', 'Restored translation and glossaries from structured backup.'));
    } catch (e) { setError(String(e instanceof Error ? e.message : e)); }
  }

  async function mutateDoc(fn: (d: TranslationDocument, now: number) => Result<TranslationDocument>, okMessage?: string) {
    if (!doc) return;
    const res = await mutateTranslationDocument(owner, doc.id, fn, Date.now(), { expectedRevision: doc.revision });
    if (!res.ok) {
      setError(mapError(res.error.code, t));
      if (res.error.code === 'TRANSLATION_DOCUMENT_CONFLICT') await refreshDocAndLists();
      return;
    }
    setDoc(res.value.doc);
    setError('');
    if (okMessage) setNotice(okMessage);
  }
  async function handleSaveEdit(seg: TranslationSegment) {
    setEditingId(`${seg.id}:saving`);
    await mutateDoc((d, now) => editTranslationSegmentText(d, seg.id, editDraft, now));
    setEditingId('');
  }
  async function handleApplyCandidate(cand: TranslationCandidate) {
    if (!doc) return;
    await mutateDoc((d, now) => applyTranslationCandidate(d, cand, 'replace_unconfirmed', now), t('已接受候选：仅未确认/未人工编辑片段被替换，受保护译文保持不变。', 'Candidate accepted: only unconfirmed/non-manual segments replaced; protected text preserved.'));
  }

  const stats = doc ? translationStats(doc) : undefined;
  const orderedSegments = useMemo(() => (doc ? [...doc.segments].sort((a, b) => a.ordinal - b.ordinal) : []), [doc]);
  const pageSize = 40;
  const totalPages = Math.max(1, Math.ceil(orderedSegments.length / pageSize));
  const safePage = Math.min(page, totalPages - 1);
  const pageSegments = orderedSegments.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const selectedSegment = orderedSegments.find((s) => s.id === selectedSegmentId);
  const taskStats = activeTask ? (() => {
    const s = translationTaskStats(activeTask);
    return { total: s.totalBatches, done: s.doneBatches, failed: s.failedBatches, pending: s.pendingBatches + s.processingBatches, chars: s.estimatedChars, tokens: s.estimatedTokens, calls: s.serviceCalls };
  })() : undefined;
  const previewItems = preview ? preview.batches.reduce((n, b) => n + b.segmentIds.length, 0) + (preview.reusedSegments?.length ?? 0) : 0;
  const previewRunnable = preview ? preview.batches.filter((b) => b.state === 'pending').length : 0;
  const previewFailed = preview ? preview.batches.filter((b) => b.state === 'failed').length : 0;
  const needsPaidAuth = selectedProfile && (selectedProfile.cost.kind === 'metered' || selectedProfile.cost.kind === 'unknown');
  const leaves = selectedProfile ? serviceLeavesDevice(selectedProfile) : false;

  function renderGlossaries() {
    return (
      <div className="trwGlossary">
        <h4>{t('术语表（本机管理）', 'Glossary (local)')}</h4>
        <div className="trwTermList">
          {glossaries.length === 0 && <small>{t('尚无术语；可添加人物/地名/固定译名。', 'No terms yet; add characters/places/fixed translations.')}</small>}
          {glossaries.map((g) => (
            <div key={g.id} className="trwGlossaryGroup">
              <strong>{g.scope === 'book' ? t('本书优先术语表', 'Book glossary (priority)') : t('全局术语表', 'Global glossary')} · {g.terms.length}</strong>
              {g.terms.map((term) => (
                <div key={term.id} className="trwTermRow">
                  <span>{term.source} → {term.target} <small>[{term.category} · {term.status}{term.userConfirmed ? ' · ✓' : ''}]</small></span>
                  {term.status !== 'disabled' && (
                    <button type="button" aria-label={`Disable glossary term ${term.source}`} onClick={() => void handleDisableTerm(term, g)}>{t('停用', 'Disable')}</button>
                  )}
                  <button type="button" aria-label={`Delete glossary term ${term.source}`} onClick={() => void handleDeleteTerm(term, g)}>{t('删除', 'Delete')}</button>
                </div>
              ))}
            </div>
          ))}
        </div>
        <div className="trwTermForm">
          <input aria-label="Glossary term source" placeholder={t('原文术语', 'Source term')} value={termSource} onChange={(e) => setTermSource(e.target.value)} />
          <input aria-label="Glossary term target" placeholder={t('固定译名', 'Fixed translation')} value={termTarget} onChange={(e) => setTermTarget(e.target.value)} />
          <select aria-label="Glossary term category" value={termCategory} onChange={(e) => setTermCategory(e.target.value as GlossaryTermCategory)}>
            {CATS.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <select aria-label="Glossary term status" value={termStatus} onChange={(e) => setTermStatus(e.target.value as GlossaryTermStatus)}>
            {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
          <button type="button" aria-label="Add glossary term" onClick={() => void handleAddTerm()}>{t('添加术语', 'Add term')}</button>
        </div>
        <div className="trwRowButtons">
          <button type="button" aria-label="Export glossary JSON" onClick={handleExportGlossary}>{t('导出术语表 JSON', 'Export glossary JSON')}</button>
          <label className="trwFileButton">
            {t('导入术语表 JSON', 'Import glossary JSON')}
            <input type="file" accept=".json,application/json" aria-label="Import glossary JSON" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void handleImportGlossaryFile(f); }} />
          </label>
        </div>
        {glossaryNotice && <p role="status" className="trwNote">{glossaryNotice}{affectedIds.length > 0 ? ` (${affectedIds.length})` : ''}</p>}
      </div>
    );
  }

  function renderSegments() {
    if (!doc) return <p className="trwNote">{t('尚无译文文档。选择服务与范围，预览并确认后开始，或导入已有双语译文/备份。', 'No translation document yet. Preview and start, or import existing bilingual text/backup.')}</p>;
    return (
      <>
        <div className="trwDocToolbar">
          <label>{t('布局', 'Layout')}
            <select aria-label="Translation layout" value={layout} onChange={(e) => setLayout(e.target.value as typeof layout)}>
              <option value="vertical">{t('上下对照', 'Vertical split')}</option>
              <option value="left_right">{t('左右对照', 'Side by side')}</option>
              <option value="target_only">{t('仅译文', 'Translation only')}</option>
              <option value="native_full">{t('原文完整 + 译文', 'Full source + translation')}</option>
              <option value="on_demand">{t('按需查看', 'On demand')}</option>
            </select>
          </label>
          <button type="button" aria-label="Undo translation edit" disabled={!doc.undoStack?.length} onClick={() => void mutateDoc((d, now) => undoTranslationEdit(d, now), t('已撤销上一处本地编辑。', 'Undid last local edit.'))}>{t('撤销', 'Undo')}</button>
          <button type="button" aria-label="Export bilingual TXT" onClick={handleExportBilingual}>{t('导出双语 TXT', 'Export bilingual TXT')}</button>
          <button type="button" aria-label="Export translation backup" onClick={handleExportBackup}>{t('导出备份', 'Export backup')}</button>
        </div>
        {stats && (
          <p className="trwStats" role="status">
            {t('片段', 'Segments')} {stats.segments} · {t('已译', 'translated')} {stats.translated} · {t('缺失', 'missing')} {stats.missing} · {t('已确认', 'confirmed')} {stats.confirmed} · {t('人工编辑', 'manual')} {stats.manualEdits} · {t('待复核/过期', 'review/stale')} {stats.needsReview}/{stats.stale} · {t('失败', 'failed')} {stats.failed} · {t('导入', 'imported')} {stats.imported}
            {storeStats ? ` · ${t('本机逻辑存储', 'local logical bytes')} ${storeStats.logicalBytes}B` : ''}
          </p>
        )}
        {selectedSegment && (
          <section className="trwRelation" aria-label="Selected translation relation">
            <h4>{t('句子关系', 'Sentence relation')} #{selectedSegment.ordinal + 1}</h4>
            <p><strong>{t('原文', 'Source')}：</strong>{selectedSegment.sourceText}</p>
            <p><strong>{t('译文', 'Translation')}：</strong>{selectedSegment.targetText && selectedSegment.targetText.trim() ? selectedSegment.targetText : t('【缺少译文】', '[Missing translation]')}</p>
            <small>
              {t('图层', 'Layer')}: {selectedSegment.targetLayer ?? '—'} · {t('状态', 'Status')}: {selectedSegment.status}
              {selectedSegment.provenance?.modelId ? ` · ${t('模型', 'model')}: ${selectedSegment.provenance.modelId}` : ''}
              {selectedSegment.provenance?.promptVersion ? ` · prompt ${selectedSegment.provenance.promptVersion}` : ''}
              {selectedSegment.needsReview ? ` · ${t('待复核', 'needs review')}` : ''}
            </small>
            <div className="trwRowButtons">
              <button type="button" aria-label="Restore original translation" disabled={selectedSegment.originalTargetText === undefined} onClick={() => void mutateDoc((d, now) => restoreOriginalTranslationSegment(d, selectedSegment.id, now), t('已恢复原始机器译文。', 'Restored original machine translation.'))}>{t('恢复原始机器译文', 'Restore original machine text')}</button>
            </div>
          </section>
        )}
        {docCandidates.length > 0 && (
          <section className="trwCandidatePanel" aria-label="Translation candidates">
            <h4>{t('候选对比', 'Translation candidates')}</h4>
            {!doc && <small>{t('无文档', 'No document')}</small>}
            <label>{t('选择候选', 'Candidate')}
              <select aria-label="Select translation candidate" value={selectedCandidateId} onChange={(e) => { setSelectedCandidateId(e.target.value); setCompareView(false); }}>
                {docCandidates.map((c, i) => (
                  <option key={c.id} value={c.id}>
                    {new Date(c.createdAt).toLocaleString()} · {c.segments.length} {t('段', 'segments')} #{docCandidates.length - i}
                  </option>
                ))}
              </select>
            </label>
            {selectedCandidate && doc && (() => {
              const cmp = compareTranslationCandidate(doc, selectedCandidate);
              return (
                <>
                  <p role="status">
                    {t('可替换', 'replaceable')} {cmp.replaceableSegmentIds.length} · {t('受保护冲突', 'protected conflict')} {cmp.conflictProtectedIds.length} · {t('已过期', 'stale')} {cmp.staleCandidateIds.length} · {t('未知', 'unknown')} {cmp.unknownSegmentIds.length}
                  </p>
                  <div className="trwRowButtons">
                    <button type="button" aria-label="Keep existing translation" onClick={() => { setCompareView(false); setNotice(t('已保留旧译，候选未应用。', 'Kept existing translation; candidate not applied.')); }}>{t('保留旧译', 'Keep existing')}</button>
                    <button type="button" aria-label="Compare candidate only" onClick={() => setCompareView((v) => !v)}>{compareView ? t('收起候选对比', 'Hide candidate compare') : t('仅对比不应用', 'Compare only')}</button>
                    <button type="button" aria-label="Accept candidate translations" disabled={cmp.replaceableSegmentIds.length === 0 || cmp.staleCandidateIds.length > 0 || cmp.unknownSegmentIds.length > 0} onClick={() => void handleApplyCandidate(selectedCandidate)}>{t('接受候选替换未确认片段', 'Accept candidate (unconfirmed only)')}</button>
                    <button type="button" aria-label="Reject candidate" onClick={() => { setNotice(t('已拒绝候选，原译文保持。', 'Candidate rejected; existing translation kept.')); }}>{t('拒绝候选', 'Reject')}</button>
                  </div>
                  {compareView && (
                    <div className="trwCandidateCompare">
                      {selectedCandidate.segments.slice(0, 20).map((cs) => {
                        const old = doc.segments.find((s) => s.id === cs.segmentId);
                        return (
                          <div key={cs.segmentId} className="trwCandidateRow">
                            <small>{old?.sourceText ?? ''}</small>
                            <div><span>{t('旧译', 'Existing')}：{old?.targetText ?? t('【缺失】', '[missing]')}</span><span>{t('候选', 'Candidate')}：{cs.targetText}</span></div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              );
            })()}
          </section>
        )}
        <div className="trwPages">
          <button type="button" aria-label="Translation prev page" disabled={safePage <= 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>{t('上一页', 'Prev')}</button>
          <small aria-label="Translation page info">{orderedSegments.length ? `${safePage * pageSize + 1}–${Math.min(orderedSegments.length, (safePage + 1) * pageSize)} / ${orderedSegments.length}` : '0 / 0'}</small>
          <button type="button" aria-label="Translation next page" disabled={safePage + 1 >= totalPages} onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}>{t('下一页', 'Next')}</button>
        </div>
        <div className={`trwSegments layout-${layout}`} aria-label="Bilingual translation segments">
          {pageSegments.map((seg) => {
            const ordinal = seg.ordinal + 1;
            const missing = !seg.targetText || !seg.targetText.trim();
            const isEditing = editingId === seg.id;
            const isSelected = selectedSegmentId === seg.id;
            const affected = affectedIds.includes(seg.id);
            const cand = selectedCandidate?.segments.find((c) => c.segmentId === seg.id);
            const candidateHas = Boolean(cand);
            const isParagraphStart = orderedSegments.find((x) => x.paragraphKey === seg.paragraphKey && x.chapterIndex === seg.chapterIndex)?.id === seg.id;
            const showSource = layout !== 'target_only';
            const showTarget = layout !== 'native_full' || true;
            return (
              <article
                key={seg.id}
                data-segment-id={seg.id}
                data-segment-status={seg.status}
                className={`trwSegment${isSelected ? ' selected' : ''}${affected ? ' affected' : ''}${missing ? ' missing' : ''}`}
                onClick={() => setSelectedSegmentId(seg.id)}
              >
                <header>
                  <strong>#{ordinal}</strong>
                  <span className="trwBadge">{seg.status}</span>
                  {seg.targetLayer && <span className="trwBadge">{seg.targetLayer}</span>}
                  {seg.userConfirmed && <span className="trwBadge protected">{t('已确认受保护', 'confirmed/protected')}</span>}
                  {seg.manualEdit && <span className="trwBadge protected">{t('人工编辑受保护', 'manual/protected')}</span>}
                  {seg.needsReview && <span className="trwBadge review">{t('待复核', 'needs review')}</span>}
                  {affected && <span className="trwBadge affectedBadge">{t('术语表影响', 'glossary affected')}</span>}
                  {layout === 'on_demand' && <button type="button" aria-label={`Inspect relation ${ordinal}`} onClick={(e) => { e.stopPropagation(); setSelectedSegmentId(seg.id); }}>{t('查看关系', 'Relation')}</button>}
                </header>
                <div className="trwPairs">
                  {showSource && <div className="trwSource"><small>{t('原文', 'Source')}</small><p>{seg.sourceText}</p></div>}
                  {showTarget && (
                    <div className="trwTarget">
                      <small>{t('译文', 'Translation')}</small>
                      {layout === 'on_demand' && isSelected ? null : null}
                      {isEditing ? (
                        <>
                          <textarea aria-label={`Translation text editor ${ordinal}`} value={editDraft} onChange={(e) => setEditDraft(e.target.value)} />
                          <div className="trwRowButtons">
                            <button type="button" aria-label={`Save translation ${ordinal}`} disabled={editingId.endsWith(':saving')} onClick={(e) => { e.stopPropagation(); void handleSaveEdit(seg); }}>{t('保存', 'Save')}</button>
                            <button type="button" aria-label={`Cancel translation edit ${ordinal}`} onClick={(e) => { e.stopPropagation(); setEditingId(''); }}>{t('取消', 'Cancel')}</button>
                          </div>
                        </>
                      ) : missing ? (
                        <p className="trwMissing">{t('【缺少译文】', '[Missing translation]')}</p>
                      ) : (
                        <p>{seg.targetText}</p>
                      )}
                    </div>
                  )}
                </div>
                {compareView && candidateHas && (
                  <div className="trwInlineCandidate"><small>{t('候选', 'Candidate')}：{cand!.targetText}</small></div>
                )}
                <div className="trwRowButtons">
                  {!isEditing && (
                    <button type="button" aria-label={`Edit translation ${ordinal}`} onClick={(e) => { e.stopPropagation(); setEditingId(seg.id); setEditDraft(seg.targetText ?? ''); setSelectedSegmentId(seg.id); }}>{t('编辑', 'Edit')}</button>
                  )}
                  <button type="button" aria-label={`Confirm translation ${ordinal}`} disabled={missing} onClick={(e) => { e.stopPropagation(); void mutateDoc((d, now) => confirmTranslationSegment(d, seg.id, now), t('已确认并保护该译文，AI 不会覆盖。', 'Confirmed and protected; AI will not overwrite.')); }}>{t('确认', 'Confirm')}</button>
                  <button type="button" aria-label={`Mark translation needs review ${ordinal}`} disabled={missing} onClick={(e) => { e.stopPropagation(); void mutateDoc((d, now) => markTranslationSegmentNeedsReview(d, seg.id, now)); }}>{t('待复核', 'Needs review')}</button>
                  <button type="button" aria-label={`Retranslate sentence ${ordinal}`} onClick={(e) => { e.stopPropagation(); void handleRetranslateScope({ kind: 'sentence', chapterIndex: seg.chapterIndex, sentenceIndex: seg.sentenceIndex }); }}>{t('重译本句', 'Retranslate sentence')}</button>
                  {isParagraphStart && (
                    <button type="button" aria-label={`Retranslate paragraph ${ordinal}`} onClick={(e) => { e.stopPropagation(); void handleRetranslateScope({ kind: 'paragraph', chapterIndex: seg.chapterIndex, paragraphIndex: seg.paragraphIndex }); }}>{t('重译本段', 'Retranslate paragraph')}</button>
                  )}
                  {candidateHas && selectedCandidate && doc && (
                    <>
                      <button type="button" aria-label={`Accept candidate for sentence ${ordinal}`} disabled={seg.userConfirmed || seg.manualEdit} onClick={(e) => { e.stopPropagation(); void mutateDoc((d, now) => applyTranslationCandidate(d, selectedCandidate, 'replace_unconfirmed', now), t('已接受该句候选。', 'Accepted candidate for this sentence.')); }}>{t('接受候选（本句）', 'Accept candidate (this sentence)')}</button>
                      <button type="button" aria-label={`Keep existing for sentence ${ordinal}`} onClick={(e) => { e.stopPropagation(); setNotice(t('已保留该句旧译。', 'Kept existing translation for this sentence.')); }}>{t('保留旧译（本句）', 'Keep existing (this sentence)')}</button>
                    </>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </>
    );
  }

  return (
    <section className="trw" aria-label={t('双语翻译工作区', 'Bilingual translation workspace')}>
      <header className="trwHeader">
        <div>
          <span className="trwKicker">{t('本地优先 · 私人正文仅留存本机，不自动上传账户或外部服务', 'Local-first · private text stays local; never auto-uploaded to account or external services')}</span>
          <h2>{t('双语翻译工作区', 'Bilingual translation workspace')} · {source.title}</h2>
          <small>{t('源类型', 'Source')}: {source.kind === 'original_text' ? t('原文文本', 'Original text') : t('校订转写', 'Corrected transcript')} · {sourceSegments.length} {t('句', 'sentences')}</small>
        </div>
        {onClose && <button type="button" className="trwClose" aria-label="Close translation workspace" onClick={onClose}>{t('关闭', 'Close')}</button>}
      </header>
      {error && <p role="alert" className="trwError">{error}</p>}
      {notice && <p role="status" className="trwNote">{notice}</p>}
      <div className="trwGrid">
        <section className="trwPanel trwSetup" aria-label="Translation setup">
          <h3>{t('1 · 选择语言、服务、范围与术语表', '1 · Language, service, scope & glossary')}</h3>
          <div className="trwFields">
            <label>{t('源语言', 'Source language')}
              <select aria-label="Translation source language" value={sourceLanguage} onChange={(e) => setSourceLanguage(e.target.value)}>
                {LANGS.map((l) => <option key={l.value} value={l.value}>{t(l.zh, l.en)}</option>)}
              </select>
            </label>
            <label>{t('目标语言', 'Target language')}
              <select aria-label="Translation target language" value={targetLanguage} onChange={(e) => setTargetLanguage(e.target.value)}>
                {LANGS.map((l) => <option key={l.value} value={l.value}>{t(l.zh, l.en)}</option>)}
              </select>
            </label>
            <label>{t('翻译服务', 'Translation service')}
              <select aria-label="Translation service" value={selectedServiceId} onChange={(e) => setSelectedServiceId(e.target.value)}>
                {translationServices.length === 0 && <option value="">{t('无可用翻译服务', 'No translation service')}</option>}
                {translationServices.map((s) => (
                  <option key={s.id} value={s.id}>{s.instanceName} · {s.connection} · {s.cost.kind}</option>
                ))}
              </select>
            </label>
          </div>
          {translationServices.length === 0 && (
            <p role="note" className="trwWarn">
              {t('尚未配置可用的翻译服务；请前往 AI 服务中心手动添加本机/回环服务（不会自动外发）。', 'No translation service configured. Add a local/loopback service manually in AI Service Center (nothing auto-sends).')}{' '}
              <a href="#services">{t('前往 AI 服务中心', 'Open AI Service Center')}</a>
            </p>
          )}
          <div className="trwFields">
            <label>{t('翻译范围', 'Selection')}
              <select aria-label="Translation selection kind" value={selectionKind} onChange={(e) => setSelectionKind(e.target.value as typeof selectionKind)}>
                <option value="whole_book">{t('整本书', 'Whole book')}</option>
                <option value="current_chapter">{t('当前章节', 'Current chapter')}</option>
                <option value="chapters">{t('指定章节列表', 'Chapters list')}</option>
                <option value="paragraph">{t('单个段落', 'Paragraph')}</option>
                <option value="sentence">{t('单句', 'Sentence')}</option>
                <option value="range">{t('章节内字符范围', 'Range in chapter')}</option>
                <option value="missing_only">{t('仅缺失译文', 'Missing only')}</option>
                <option value="failed_only">{t('仅失败片段重试', 'Failed only')}</option>
              </select>
            </label>
            {(selectionKind === 'current_chapter' || selectionKind === 'paragraph' || selectionKind === 'sentence' || selectionKind === 'range') && (
              <label>{t('章节序号（从 0 开始）', 'Chapter index (0-based)')}
                <input type="number" min={0} aria-label="Translation chapter index" value={chapterIndex} onChange={(e) => setChapterIndex(Number(e.target.value))} />
              </label>
            )}
            {selectionKind === 'chapters' && (
              <label>{t('章节列表（1 开始，逗号分隔）', 'Chapters (1-based, comma separated)')}
                <input aria-label="Translation chapters list" value={chaptersInput} onChange={(e) => setChaptersInput(e.target.value)} />
              </label>
            )}
            {selectionKind === 'paragraph' && (
              <label>{t('段落序号', 'Paragraph index')}
                <input type="number" min={0} aria-label="Translation paragraph index" value={paragraphIndex} onChange={(e) => setParagraphIndex(Number(e.target.value))} />
              </label>
            )}
            {selectionKind === 'sentence' && (
              <label>{t('句子序号', 'Sentence index')}
                <input type="number" min={0} aria-label="Translation sentence index" value={sentenceIndex} onChange={(e) => setSentenceIndex(Number(e.target.value))} />
              </label>
            )}
            {selectionKind === 'range' && (
              <>
                <label>{t('起始字符', 'Start offset')}
                  <input type="number" min={0} aria-label="Translation range start" value={rangeStart} onChange={(e) => setRangeStart(Number(e.target.value))} />
                </label>
                <label>{t('结束字符（不含）', 'End offset (exclusive)')}
                  <input type="number" min={0} aria-label="Translation range end" value={rangeEnd} onChange={(e) => setRangeEnd(Number(e.target.value))} />
                </label>
              </>
            )}
          </div>
          <label className="trwCheck">
            <input type="checkbox" aria-label="Force retranslate" checked={forceRetranslate} onChange={(e) => setForceRetranslate(e.target.checked)} />
            {t('强制重译所选范围（已确认/人工编辑片段仍受保护，不会被覆盖）', 'Force retranslate selection (confirmed/manual edits remain protected)')}
          </label>
          <div className="trwFields">
            <label>{t('上下文模式', 'Context mode')}
              <select aria-label="Translation context mode" value={contextMode} onChange={(e) => setContextMode(e.target.value as TranslationContextMode)}>
                {CONTEXT_MODES.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </label>
            <label>{t('最大上下文字符数', 'Max context chars')}
              <input type="number" min={50} max={8000} aria-label="Max context chars" value={maxContextChars} onChange={(e) => setMaxContextChars(Number(e.target.value))} />
            </label>
          </div>
          <p className="trwHint">
            {t('上下文仅使用当前/此前内容，默认不使用全书背景，不泄露未来剧情；术语仅按当前句实际命中注入。', 'Context is bounded to current/previous content only; no whole-book or future spoilers; only matching glossary terms are injected.')}
          </p>
          <details className="trwAdvanced">
            <summary>{t('高级批处理设置（普通用户无需展开）', 'Advanced batch settings (collapsed by default)')}</summary>
            <div className="trwFields">
              <label>{t('每批最大片段', 'Max segments / batch')}<input type="number" min={1} max={200} aria-label="Max segments per batch" value={maxSegments} onChange={(e) => setMaxSegments(Number(e.target.value))} /></label>
              <label>{t('每批最大字符', 'Max chars / batch')}<input type="number" min={1} max={10000} aria-label="Max chars per batch" value={maxChars} onChange={(e) => setMaxChars(Number(e.target.value))} /></label>
              <label>{t('每批最大估算 token', 'Max tokens / batch')}<input type="number" min={1} max={8000} aria-label="Max tokens per batch" value={maxTokens} onChange={(e) => setMaxTokens(Number(e.target.value))} /></label>
              <label>{t('章节边界', 'Chapter boundary')}
                <select aria-label="Chapter boundary" value={chapterBoundary} onChange={(e) => setChapterBoundary(e.target.value as 'hard' | 'soft')}>
                  <option value="hard">hard</option><option value="soft">soft</option>
                </select>
              </label>
            </div>
            <small>{t('并发固定为单批次串行（受资源保护与单 worker 约束）；单片段超过服务限制会显式失败。', 'Sequential single-batch execution (resource guard / single-worker constraint); oversized segments fail explicitly.')}</small>
          </details>
          {renderGlossaries()}
          <div className="trwRowButtons">
            <label className="trwFileButton">
              {t('导入已有双语译文（TXT）', 'Import existing bilingual text')}
              <input type="file" accept=".txt,text/plain" aria-label="Import bilingual translation file" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void handleImportBilingualFile(f); }} />
            </label>
            <label className="trwFileButton">
              {t('导入结构化译文备份', 'Import translation backup')}
              <input type="file" accept=".json,application/json" aria-label="Import translation backup file" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void handleImportBackupFile(f); }} />
            </label>
          </div>
          <div className="trwPlanBox">
            <h4>{t('2 · 预览并确认数据流向', '2 · Preview & confirm data flow')}</h4>
            <div className="trwRowButtons">
              <button type="button" className="trwPrimary" aria-label="Preview translation plan" disabled={busy !== 'idle' || !selectedProfile} onClick={() => void handlePreview()}>{t('预览计划（字符/批次/费用）', 'Preview plan (chars/batches/cost)')}</button>
            </div>
            {preview && (
              <div className="trwPreview" role="status" aria-label="Translation plan preview">
                <p>
                  {t('所选片段', 'Selected segments')} {previewItems} · {t('待请求批次', 'runnable batches')} {previewRunnable} · {t('显式失败批次', 'failed batches')} {previewFailed} · {t('复用已有译文', 'reused')} {preview.reusedSegments?.length ?? 0} · {t('受保护跳过', 'protected skipped')} {preview.skippedProtectedSegmentIds?.length ?? 0}
                </p>
                <p>
                  {t('预计字符', 'estimated chars')} {preview.batches.reduce((n, b) => n + b.estimatedChars, 0) + (preview.reusedSegments?.length ?? 0)} · {t('预计 tokens', 'estimated tokens')} {preview.batches.reduce((n, b) => n + b.estimatedTokens, 0)}
                </p>
                <p><strong>{t('费用状态', 'Cost state')}:</strong> {costLabel(preview, t)}</p>
                <p><strong>{t('费用未知或仅估算时绝不显示为免费。', 'Unknown/estimated-only cost is never shown as free.')}</strong></p>
              </div>
            )}
            <p className="trwDataFlow" role="note">
              {!selectedProfile
                ? t('未选择服务', 'No service selected')
                : leaves
                  ? t(`数据流向：所选文本将发送给该服务的接口（${selectedProfile.connection}）；需要你明确授权，本轮真实外发授权为零，仅应使用隔离回环模拟或已授权本地服务。`, `Data flow: selected text is sent to this service endpoint (${selectedProfile.connection}); requires explicit consent. Real external outbound authorization is zero this round; use isolated loopback mock or authorized local services only.`)
                  : t('数据流向：仅本机回环/浏览器本地处理，不发送到任何真实外部服务，不进入账户同步。', 'Data flow: loopback/browser-local only; never sent to real external services or account sync.')}
            </p>
            <label className="trwCheck">
              <input type="checkbox" aria-label="Confirm translation data flow and consent" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
              {t('我已确认上述数据流向与授权范围（发送内容、付费、发布为独立选择）', 'I confirm the data flow and authorization scope (sending, payment and publishing are separate choices)')}
            </label>
            {needsPaidAuth && (
              <label className="trwCheck">
                <input type="checkbox" aria-label="Authorize paid translation" checked={paidAuthorized} onChange={(e) => setPaidAuthorized(e.target.checked)} />
                {t('单独确认可能产生费用（未确认不会调用）', 'Separately authorize possible charges (not called without this)')}
              </label>
            )}
            <div className="trwRowButtons">
              <button type="button" className="trwPrimary" aria-label="Start translation" disabled={busy !== 'idle' || !preview || !consent || (Boolean(needsPaidAuth) && !paidAuthorized)} onClick={() => void handleStart()}>{t('开始翻译', 'Start translation')}</button>
            </div>
            <div className="trwCompareProviders">
              <label>{t('对比服务', 'Compare service')}
                <select aria-label="Candidate comparison service" value={candidateServiceId} onChange={(e) => setCandidateServiceId(e.target.value)}>
                  {translationServices.map((s) => <option key={s.id} value={s.id}>{s.instanceName}</option>)}
                </select>
              </label>
              <button type="button" aria-label="Compare translation providers" disabled={busy !== 'idle' || !preview || !consent || translationServices.length === 0 || (candidateProfile ? candidateProfile.cost.kind === 'metered' || candidateProfile.cost.kind === 'unknown' : false) && !paidAuthorized} onClick={() => void handleCompareProviders()}>{t('对比候选（不覆盖原译）', 'Compare provider (no overwrite)')}</button>
            </div>
          </div>
        </section>
        <section className="trwPanel trwMain" aria-label="Translation progress and result">
          <h3>{t('3 · 任务进度与双语译文', '3 · Progress & bilingual translation')}</h3>
          {activeTask && (
            <div className="trwTaskBox" aria-label="Translation task progress">
              <p role="status">
                {t('任务状态', 'Task state')}: <strong>{activeTask.state}</strong>
                {activeTask.waitReason ? ` · ${t('等待原因', 'wait')}: ${activeTask.waitReason}` : ''}
                {activeTask.errorCode ? ` · ${t('错误', 'error')}: ${activeTask.errorCode}` : ''}
                {taskStats ? ` · ${t('批次', 'batches')} ${taskStats.done}/${taskStats.total} (${t('失败', 'failed')} ${taskStats.failed}) · ${t('服务调用次数', 'service calls')} ${taskStats.calls} · ${t('预计字符', 'est chars')} ${taskStats.chars} · ${t('预计 tokens', 'est tokens')} ${taskStats.tokens}` : ''}
              </p>
              <p><strong>{t('费用状态', 'Cost state')}:</strong> {costLabel(activeTask, t)}</p>
              <div className="trwRowButtons">
                <button type="button" aria-label="Pause translation" disabled={!['queued', 'processing', 'partially_complete'].includes(activeTask.state)} onClick={() => void handlePause()}>{t('暂停', 'Pause')}</button>
                <button type="button" aria-label="Resume translation" disabled={busy === 'running' || !['queued', 'processing', 'paused', 'waiting_external', 'waiting_authorization', 'waiting_budget', 'waiting_review', 'failed', 'partially_complete'].includes(activeTask.state)} onClick={() => void handleResume()}>{t('继续/恢复', 'Resume')}</button>
                <button type="button" aria-label="Cancel translation" disabled={!['queued', 'processing', 'paused', 'waiting_external', 'waiting_authorization', 'waiting_budget', 'waiting_review', 'partially_complete', 'failed'].includes(activeTask.state)} onClick={() => void handleCancel()}>{t('取消任务', 'Cancel task')}</button>
                <button type="button" aria-label="Revoke translation authorization" disabled={!activeTask.authorization || activeTask.authorization.revoked} onClick={() => void handleRevokeAuthorization()}>{t('撤销任务授权', 'Revoke authorization')}</button>
                {activeTask.authorization?.revoked && (
                  <button type="button" aria-label="Reauthorize translation task" onClick={() => void handleReauthorizeCurrent()}>{t('重新授权当前任务', 'Reauthorize task')}</button>
                )}
                <button type="button" aria-label="Retry failed translation batches" disabled={busy === 'running' || (taskStats?.failed ?? 0) === 0} onClick={() => void handleRetryFailed()}>{t('重试失败批次', 'Retry failed batches')}</button>
              </div>
              <div className="trwSwitchService">
                <label>{t('切换未完成批次服务', 'Switch pending batches to service')}
                  <select aria-label="Switch pending batches service" value={switchServiceId} onChange={(e) => setSwitchServiceId(e.target.value)}>
                    {translationServices.map((s) => <option key={s.id} value={s.id}>{s.instanceName}</option>)}
                  </select>
                </label>
                <button type="button" aria-label="Apply service switch" disabled={!switchProfile || busy === 'running' || activeTask.state === 'complete' || activeTask.state === 'cancelled'} onClick={() => void handleSwitchService()}>{t('切换服务', 'Switch service')}</button>
              </div>
            </div>
          )}
          {renderSegments()}
        </section>
      </div>
    </section>
  );
}
