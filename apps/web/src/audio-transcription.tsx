import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AsrChunk,
  AsrMediaRange,
  AsrSelection,
  AsrTask,
  AsrTaskState,
  ServiceCenterState,
  TranscriptDocument,
  TranscriptSegment,
} from '@glottoflux/contracts';
import { asrEnvironmentForConnection } from '@glottoflux/contracts';
import {
  adjustTranscriptSegmentTiming,
  applyReRecognizedTranscript,
  cancelAsrTask,
  compareTranscriptCandidate,
  confirmTranscriptSegment,
  createAsrTask,
  editTranscriptSegmentText,
  estimateAsrTaskCost,
  markTranscriptSegmentNeedsReview,
  mergeTranscriptSegments,
  pauseAsrTask,
  planAsrChunks,
  recoverInterruptedAsrTask,
  restoreOriginalTranscript,
  resumeAsrTask,
  retryFailedAsrChunks,
  splitTranscriptSegment,
  switchAsrTaskService,
  transcriptMediaGaps,
  transcriptSegmentTarget,
  transcriptStats,
  undoTranscriptEdit,
} from '@glottoflux/application';
import type { AudioAsset, StoredAudioChapter } from './audio-store.ts';
import { loadServiceCenter } from './service-store.ts';
import {
  deleteAsrTask, getAsrTask, getTranscript, listAsrTaskSummaries, listReusableAsrChunks,
  listTranscriptMetas, repairTranscriptsForTask, saveAsrTask, saveTranscript,
  type AsrTaskSummary,
} from './asr-store.ts';
import { bindingForProfile, buildCandidateTranscript, runAsrTaskLoop } from './asr-runner.ts';

const LazyTranslationWorkspace = lazy(() => import('./translation-workspace.tsx').then((m) => ({ default: m.TranslationWorkspace })));

type T = (zh: string, en: string) => string;

export type AudioTranscriptionPanelProps = Readonly<{
  t: T;
  owner: string;
  bookId: string;
  bookTitle: string;
  structureRevision?: number;
  chapters: readonly StoredAudioChapter[];
  assets: readonly AudioAsset[];
  currentChapterIndex: number;
  currentRangeIndex: number;
  onPlayRange: (assetId: string, startMs: number, endMs: number) => void | Promise<void>;
  onPauseRange?: () => void | Promise<void>;
}>;

const STATE_LABELS: Record<AsrTaskState, [string, string]> = {
  queued: ['排队中', 'Queued'],
  processing: ['正在处理', 'Processing'],
  waiting_external: ['等待外部服务', 'Waiting for service'],
  waiting_authorization: ['等待授权/凭据', 'Waiting for authorization'],
  waiting_budget: ['等待预算/费用确认', 'Waiting for budget confirmation'],
  waiting_review: ['等待人工复核', 'Waiting for review'],
  partially_complete: ['部分完成', 'Partially complete'],
  complete: ['已完成', 'Complete'],
  failed: ['失败', 'Failed'],
  cancelled: ['已取消', 'Cancelled'],
  paused: ['已暂停', 'Paused'],
};
const ENV_LABELS: Record<string, [string, string]> = {
  browser_local: ['浏览器本地处理', 'Browser local processing'],
  user_local_service: ['本机自选服务（不会外发到第三方）', 'Your local service (stays on this machine)'],
  authorized_provider_direct: ['外部供应商直连（需明确授权）', 'External provider direct (explicit consent required)'],
  platform_managed: ['平台托管（仅兼容架构，未建设）', 'Platform managed (architecture only, not built)'],
};
function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return false;
  try { const u = new URL(url); return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]'); } catch { return false; }
}
function msText(ms: number): string {
  const t = Math.max(0, Math.round(ms));
  const s = Math.floor(t / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60);
  return h ? `${h}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`;
}

export function AudioTranscriptionPanel(props: AudioTranscriptionPanelProps) {
  const { t, owner, bookId, bookTitle, structureRevision, chapters, assets, currentChapterIndex, currentRangeIndex, onPlayRange, onPauseRange } = props;
  const [serviceState, setServiceState] = useState<ServiceCenterState>();
  const [selectedServiceId, setSelectedServiceId] = useState('');
  const [language, setLanguage] = useState('en');
  const [scopeKind, setScopeKind] = useState<AsrSelection['kind']>('current_chapter');
  const [scopeChapter, setScopeChapter] = useState(0);
  const [scopeChapterList, setScopeChapterList] = useState('1');
  const [scopeRangeIndex, setScopeRangeIndex] = useState(0);
  const [rangeStartMs, setRangeStartMs] = useState(0);
  const [rangeEndMs, setRangeEndMs] = useState(0);
  const [maxChunkSec, setMaxChunkSec] = useState(60);
  const [overlapSec, setOverlapSec] = useState(2);
  const [consent, setConsent] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [purpose, setPurpose] = useState<'transcribe' | 'rerecognize'>('transcribe');
  const [tasks, setTasks] = useState<AsrTaskSummary[]>([]);
  const [reusableChunks, setReusableChunks] = useState<AsrChunk[]>([]);
  const [currentTask, setCurrentTask] = useState<AsrTask>();
  const [transcript, setTranscript] = useState<TranscriptDocument>();
  const [translationOpen, setTranslationOpen] = useState(false);
  const [candidate, setCandidate] = useState<TranscriptDocument>();
  const [candidateTask, setCandidateTask] = useState<AsrTask>();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [statusNote, setStatusNote] = useState('');
  const [page, setPage] = useState(0);
  const [editingId, setEditingId] = useState<string>();
  const [editDraft, setEditDraft] = useState('');
  const [timeDraft, setTimeDraft] = useState<Record<string, { start: string; end: string }>>({});
  const [mergePick, setMergePick] = useState<string>();
  const [serviceRefresh, setServiceRefresh] = useState(0);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const stopRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; stopRef.current = true; abortRef.current?.abort(); };
  }, []);

  useEffect(() => {
    setScopeChapter(Math.max(0, Math.min(chapters.length - 1, currentChapterIndex)));
    setScopeRangeIndex(Math.max(0, currentRangeIndex));
    const ch = chapters[Math.max(0, Math.min(chapters.length - 1, currentChapterIndex))];
    const r = ch?.ranges[Math.max(0, currentRangeIndex)] ?? ch?.ranges[0];
    setRangeStartMs(r?.startMs ?? 0);
    setRangeEndMs(r?.endMs ?? 0);
  }, [bookId, chapters.length]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const [st, summaryList, reusable] = await Promise.all([
        loadServiceCenter(owner), listAsrTaskSummaries(owner, bookId), listReusableAsrChunks(owner, bookId),
      ]);
      // Local deterministic recovery after crash/partial commit: rebuild missing transcript from saved chunk results.
      for (const summary of summaryList) if (summary.doneChunks > 0) await repairTranscriptsForTask(owner, summary.id);
      const metas = await listTranscriptMetas(owner, bookId);
      const doc = metas.length ? await getTranscript(owner, metas[0]!.id) : undefined;
      const pickedSummary = summaryList.find((x) => !['complete', 'cancelled'].includes(x.state)) ?? summaryList[0];
      const pickedTask = pickedSummary ? await getAsrTask(owner, pickedSummary.id) : undefined;
      if (!alive) return;
      setServiceState(st);
      setTasks(summaryList);
      setReusableChunks(reusable);
      setTranscript(doc);
      setCurrentTask(pickedTask);
      const asrList = st.services.filter((s) => s.enabled !== false && s.capabilities.includes('asr'));
      if (!selectedServiceId || !asrList.some((s) => s.id === selectedServiceId)) {
        const def = st.defaults.find((d) => d.capability === 'asr');
        const pick = asrList.find((s) => s.id === def?.serviceId) ?? asrList[0];
        setSelectedServiceId(pick?.id ?? '');
      }
    })();
    return () => { alive = false; };
  }, [owner, bookId, serviceRefresh]);

  const asrServices = useMemo(() => (serviceState?.services ?? []).filter((s) => s.enabled !== false && s.capabilities.includes('asr')), [serviceState]);
  const selectedProfile = asrServices.find((s) => s.id === selectedServiceId);
  const selectedBinding = useMemo(() => (selectedProfile ? bindingForProfile(selectedProfile) : undefined), [selectedProfile]);
  const env = selectedProfile ? asrEnvironmentForConnection(selectedProfile.connection) : undefined;
  const isRemote = env === 'authorized_provider_direct' || env === 'platform_managed';
  const localOnlyBlocked = Boolean(serviceState?.localOnly && isRemote);
  const platformBlocked = env === 'platform_managed';
  const costKind = selectedProfile?.cost.kind ?? 'unknown';
  const costBlocked = costKind !== 'free' && costKind !== 'free_quota';
  const consentBlocked = Boolean(isRemote && !consent);
  const selectedChapter = chapters[Math.max(0, Math.min(chapters.length - 1, scopeChapter))];
  const selectedRange = selectedChapter?.ranges[Math.max(0, Math.min((selectedChapter?.ranges.length ?? 1) - 1, scopeRangeIndex))];
  const chaptersSource = useMemo(
    () => chapters.map((c, idx) => ({
      id: c.id, index: idx,
      ranges: c.ranges.map((r) => {
        const asset = assets.find((a) => a.id === r.assetId);
        return { assetId: r.assetId, ...(asset ? { assetVersion: asset.contentSha256 ?? asset.storageKey } : {}), startMs: r.startMs, endMs: r.endMs };
      }),
    })),
    [chapters, assets],
  );
  const selection = useMemo<AsrSelection>(() => {
    if (scopeKind === 'whole_book') return { kind: 'whole_book' };
    if (scopeKind === 'missing_only') return { kind: 'missing_only' };
    if (scopeKind === 'failed_only') return { kind: 'failed_only' };
    if (scopeKind === 'chapters') {
      const parsed = scopeChapterList.split(/[,，\s]+/).map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0).map((n) => n - 1);
      return { kind: 'chapters', chapterIndexes: [...new Set(parsed.length ? parsed : [scopeChapter])] };
    }
    if (scopeKind === 'range') return { kind: 'range', chapterIndex: scopeChapter, rangeIndex: scopeRangeIndex, startMs: Math.max(0, rangeStartMs), endMs: Math.max(0, rangeEndMs) };
    return { kind: 'current_chapter', chapterIndex: scopeChapter };
  }, [scopeKind, scopeChapter, scopeChapterList, scopeRangeIndex, rangeStartMs, rangeEndMs]);

  const coveredRanges = useMemo<AsrMediaRange[]>(() => {
    if (!transcript) return [];
    const out: AsrMediaRange[] = [];
    for (const s of transcript.segments) for (const m of s.media) out.push({
      assetId: m.assetId, ...(m.assetVersion !== undefined ? { assetVersion: m.assetVersion } : {}), startMs: m.startMs, endMs: m.endMs,
      ...(m.bookId !== undefined ? { bookId: m.bookId } : transcript.bookId ? { bookId: transcript.bookId } : {}),
      ...(m.structureRevision !== undefined ? { structureRevision: m.structureRevision } : structureRevision !== undefined ? { structureRevision } : {}),
      ...(m.chapterId !== undefined ? { chapterId: m.chapterId } : {}),
      ...(m.chapterOrder !== undefined ? { chapterOrder: m.chapterOrder } : {}),
      ...(m.rangeId !== undefined ? { rangeId: m.rangeId } : {}),
      ...(m.rangeOccurrence !== undefined ? { rangeOccurrence: m.rangeOccurrence } : {}),
      ...(transcript.language !== undefined ? { language: transcript.language } : {}),
      ...(s.provenance.serviceId !== undefined ? { serviceId: s.provenance.serviceId } : {}),
      ...(s.provenance.modelId !== undefined ? { modelId: s.provenance.modelId } : {}),
      transcriptDocumentId: transcript.id, segmentId: s.id,
    });
    return out;
  }, [transcript, structureRevision]);
  const estimatedPlan = useMemo(() => {
    if (!selectedBinding) return undefined;
    const res = planAsrChunks({
      chapters: chaptersSource, selection, service: selectedBinding, bookId,
      ...(structureRevision !== undefined ? { structureRevision } : {}),
      ...(language !== 'auto' ? { language } : {}),
      policy: { maxChunkMs: Math.round(maxChunkSec * 1000), overlapMs: Math.round(overlapSec * 1000) },
      intent: purpose === 'rerecognize' ? 'compare_candidate' : 'reuse_existing',
      coveredRanges, priorChunks: reusableChunks, failedChunks: currentTask?.chunks ?? [],
    });
    return res.ok ? { chunks: res.value.length, audioMs: res.value.reduce((n, c) => n + (c.coreEndMs - c.coreStartMs), 0), keys: res.value.map((c) => c.reuseKey) } : { error: res.error.code, chunks: 0, audioMs: 0, keys: [] as string[] };
  }, [selectedBinding, chaptersSource, selection, language, maxChunkSec, overlapSec, coveredRanges, reusableChunks, currentTask, purpose, bookId, structureRevision]);
  const cacheHits = useMemo(() => {
    if (!estimatedPlan || purpose === 'rerecognize') return 0;
    const priorKeys = new Set(reusableChunks.filter((c) => c.state === 'done' && c.result).map((c) => c.reuseKey));
    return estimatedPlan.keys.filter((k) => priorKeys.has(k)).length;
  }, [estimatedPlan, reusableChunks, purpose]);
  const costEstimate = useMemo(() => {
    if (!selectedBinding || !estimatedPlan) return undefined;
    const calls = purpose === 'rerecognize' ? estimatedPlan.chunks : Math.max(0, estimatedPlan.chunks - cacheHits);
    return estimateAsrTaskCost(selectedBinding, { audioMs: estimatedPlan.audioMs, requestCount: calls });
  }, [selectedBinding, estimatedPlan, cacheHits, purpose]);

  function summaryOfTask(task: AsrTask): AsrTaskSummary {
    let pending = 0, processing = 0, done = 0, failed = 0, cancelled = 0, cached = 0;
    for (const c of task.chunks) {
      if (c.state === 'done') { done++; if (c.attempts === 0) cached++; }
      else if (c.state === 'failed') failed++;
      else if (c.state === 'cancelled') cancelled++;
      else if (c.state === 'processing') processing++;
      else pending++;
    }
    const { chunks: _c, ...rest } = task; void _c;
    return { ...rest, chunkCount: task.chunks.length, pendingChunks: pending, processingChunks: processing, doneChunks: done, failedChunks: failed, cancelledChunks: cancelled, cachedChunks: cached };
  }
  async function persistTask(task: AsrTask) {
    await saveAsrTask(owner, task);
    if (!mountedRef.current) return;
    setCurrentTask(task);
    const summary = summaryOfTask(task);
    setTasks((old) => [summary, ...old.filter((x) => x.id !== task.id)]);
  }
  async function persistTranscript(doc: TranscriptDocument) {
    try {
      await saveTranscript(owner, doc);
    } catch (e) {
      if (String(e instanceof Error ? e.message : e) === 'TRANSCRIPT_CONFLICT') {
        const fresh = transcript ? await getTranscript(owner, transcript.id) : undefined;
        if (mountedRef.current) {
          if (fresh) setTranscript(fresh);
          setError(t('转写已被其他标签页或识别任务更新，已重新载入，请确认后重试', 'Transcript was updated by another tab or task; reloaded. Please review and retry'));
        }
        return;
      }
      throw e;
    }
    if (mountedRef.current) setTranscript(doc);
  }
  function mapError(code: string): string {
    const map: Record<string, [string, string]> = {
      NO_ASR_RANGES: ['没有可识别的音频范围', 'No audio range selected'],
      NO_MISSING_RANGES: ['没有缺失的转写范围', 'No missing transcription ranges'],
      NO_FAILED_RANGES: ['没有失败窗口可重试', 'No failed windows to retry'],
      RERECOGNIZE_RANGE_REQUIRED: ['重新识别需要先在“选中范围”中明确范围', 'Re-recognition requires an explicit selected range'],
      INVALID_CHUNK_POLICY: ['分块策略参数无效', 'Invalid chunk policy'],
      INVALID_AUDIO_RANGE: ['音频范围无效', 'Invalid audio range'],
      MISSING_AUDIO: ['原始音频文件缺失，无法读取该范围', 'Original audio missing for this range'],
      AUDIO_DECODE_LIMIT: ['该压缩格式超过有界直接解码上限（MP3 已支持分帧提取；其他格式请使用 WAV 原声或更短范围）', 'Compressed format exceeds bounded decode limit (MP3 uses frame slicing; use WAV or shorter range for others)'],
      MP3_DECODE_FAILED: ['MP3 分帧解码失败，文件可能损坏或编码不受支持', 'MP3 frame-slice decoding failed; file may be corrupt or unsupported'],
      CORRUPT_MP3: ['MP3 文件损坏或不包含有效帧', 'MP3 is corrupt or has no valid frames'],
      MP3_INCONSISTENT_SAMPLE_RATE: ['MP3 帧采样率不一致，无法安全定位范围', 'MP3 frame sample rate changes; cannot safely locate range'],
      MP3_TOO_MANY_FRAMES: ['MP3 帧数量超过有界索引上限', 'MP3 frame count exceeds bounded index limit'],
      BROWSER_AUDIO_DECODE_UNAVAILABLE: ['当前浏览器缺少有界音频解码能力', 'Browser lacks bounded audio decode capability'],
      SCOPE_PARTIAL_OVERLAP_CONFIRM_REQUIRED: ['所选范围与已有片段部分重叠，已保留完整旧片段并阻止破坏性替换；请扩大到覆盖完整旧片段的范围重新识别并确认', 'Selected range partially overlaps an existing segment; full old segment preserved and destructive replacement blocked. Expand range to cover full segment and confirm'],
      CANDIDATE_OUT_OF_SCOPE: ['候选片段超出选定范围，已拒绝应用', 'Candidate segment extends outside selected scope; application rejected'],
      SCOPE_CONSERVATION_VIOLATION: ['替换会破坏选定范围外内容，已中止', 'Replacement would alter content outside selected scope; aborted'],
      PROTECTED_SEGMENT_CONFLICT_REQUIRES_REVIEW: ['候选片段覆盖或横跨已确认/人工修订保护片段，无可信切点；已阻止自动应用，请缩小重识别范围或保留旧译文并人工比较', 'Candidate overlaps or spans protected confirmed/manual segments without a reliable cut point; automatic application blocked. Narrow the range or compare manually'],
      MULTI_ANCHOR_PROTECTED_CONFLICT: ['多锚点候选片段与受保护片段冲突，已阻止自动应用', 'Multi-anchor candidate conflicts with protected segments; automatic application blocked'],
      CANDIDATE_CONFLICTS_PROTECTED: ['候选片段与受保护片段冲突，未自动加入正文', 'Candidate conflicts with protected segments and was not auto-added'],
      CANCELLED: ['任务已取消', 'Cancelled'],
      TRANSCRIPT_CONFLICT: ['转写版本冲突，请重新载入', 'Transcript revision conflict; reload required'],
      AUDIO_CHUNK_TOO_LARGE: ['音频分块过大', 'Audio chunk too large'],
      UNSUPPORTED_AUDIO_FORMAT: ['当前音频格式不支持有界切片解码', 'Unsupported format for bounded slice decode'],
      LOCAL_ONLY_BLOCKED: ['完全本地模式已阻止外部服务', 'Local-only mode blocks external services'],
      EXPLICIT_CONSENT_REQUIRED: ['外发到外部服务前需要勾选明确授权', 'Explicit consent is required before sending externally'],
      EXTERNAL_ASR_NOT_AUTHORIZED: ['本阶段真实供应商 ASR 外发权限为零；仅允许隔离本地模拟端点', 'External ASR provider permission is zero; only isolated loopback mock endpoints are allowed'],
      AUTH_REQUIRED: ['服务缺少本机凭据', 'Service requires a local credential'],
      CREDENTIAL_REVOKED: ['本机凭据已撤销', 'Local credential revoked'],
      PAID_NOT_AUTHORIZED: ['收费或费用未知服务不会自动发起调用', 'Paid/unknown-cost services are not called automatically'],
      EMPTY_TRANSCRIPTION: ['识别返回空文本', 'Empty transcription returned'],
      INVALID_ASR_RESPONSE: ['识别服务返回格式无效', 'Invalid ASR response'],
      NO_LOCAL_ASR_SERVICE: ['未配置可用 ASR 服务', 'No ASR service configured'],
    };
    return map[code] ? t(map[code]![0], map[code]![1]) : code;
  }

  async function runTaskLoop(task: AsrTask) {
    if (!serviceState) return;
    setRunning(true);
    stopRef.current = false;
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const final = await runAsrTaskLoop(owner, task.id, {
        serviceState,
        assets,
        explicitConsent: isRemote ? consent : true,
        signal: controller.signal,
        shouldStop: () => stopRef.current,
        onTask: (updated) => { if (mountedRef.current) { setCurrentTask(updated); const summary = summaryOfTask(updated); setTasks((old) => [summary, ...old.filter((x) => x.id !== updated.id)]); } },
        onTranscript: (doc) => { if (mountedRef.current) setTranscript(doc); },
      });
      if (final && mountedRef.current) {
        const fresh = (await getAsrTask(owner, final.id)) ?? final;
        setCurrentTask(fresh);
        const summary = summaryOfTask(fresh);
        setTasks((old) => [summary, ...old.filter((x) => x.id !== fresh.id)]);
        setReusableChunks(await listReusableAsrChunks(owner, bookId));
        if (fresh.purpose === 'rerecognize' && fresh.state === 'complete') {
          setCandidate(buildCandidateTranscript(fresh, Date.now()));
          setCandidateTask(fresh);
        }
      }
    } catch (e) {
      if (mountedRef.current) setError(String(e instanceof Error ? e.message : e));
    } finally {
      abortRef.current = undefined;
      if (mountedRef.current) setRunning(false);
    }
  }

  async function startNewTask(wantPurpose: 'transcribe' | 'rerecognize') {
    setError(''); setStatusNote('');
    if (!serviceState) { setError(t('尚未加载服务中心', 'Service center not loaded')); return; }
    const why = blockReasonFor(wantPurpose);
    if (why) { setError(why); return; }
    if (!selectedProfile || !selectedBinding) return;
    const now = Date.now();
    const created = createAsrTask({
      id: 'asr-task-' + crypto.randomUUID(), bookId, selection, service: selectedBinding,
      ...(structureRevision !== undefined ? { structureRevision } : {}),
      ...(language !== 'auto' ? { language } : {}),
      policy: { maxChunkMs: Math.round(maxChunkSec * 1000), overlapMs: Math.round(overlapSec * 1000) },
      chapters: chaptersSource, coveredRanges, priorChunks: reusableChunks, failedChunks: currentTask?.chunks ?? [],
      purpose: wantPurpose,
      intent: wantPurpose === 'rerecognize' ? 'compare_candidate' : 'reuse_existing',
      ...(wantPurpose === 'rerecognize' && transcript ? { targetTranscriptId: transcript.id } : {}),
      now,
    });
    if (!created.ok) { setError(mapError(created.error.code)); return; }
    await persistTask(created.value);
    setCandidate(undefined); setCandidateTask(undefined);
    await runTaskLoop(created.value);
    const after = await getAsrTask(owner, created.value.id);
    if (after) setCurrentTask(after);
  }
  function blockReasonFor(wantPurpose: 'transcribe' | 'rerecognize'): string | undefined {
    if (!selectedProfile || !selectedBinding) return t('未配置 ASR 服务：请到 AI 服务中心添加“本机 ASR 服务”或其他 ASR 适配器', 'No ASR service configured: add a local ASR service or adapter in the AI Service Center');
    if (localOnlyBlocked) return t('完全本地模式已开启，不能发送到外部供应商', 'Local-only mode blocks external providers');
    if (platformBlocked) return t('平台托管推理后台未建设，仅保留兼容架构；请选择本机服务或本地能力', 'Platform-managed inference backend is not built; choose a local service or browser capability');
    if (env === 'authorized_provider_direct' && !isLoopbackUrl(selectedProfile.endpointUrl)) return t('本阶段真实供应商 ASR 外发权限为零；仅允许隔离本地模拟端点（loopback HTTP）', 'External ASR provider permission is zero in this phase; only isolated loopback mock endpoints are allowed');
    if (costBlocked) return t('当前配置为收费或费用未知：本阶段不允许自动调用收费/未知费用服务', 'Paid/unknown-cost service: automatic paid/unknown-cost calls are disabled in this phase');
    if (consentBlocked) return t('发送至外部供应商前必须勾选明确授权', 'Explicit consent is required before sending to an external provider');
    if (wantPurpose === 'rerecognize' && selection.kind !== 'range') return t('重新识别需要选择“选中范围”', 'Re-recognition requires selected range scope');
    if (!estimatedPlan || 'error' in estimatedPlan && estimatedPlan.error) return t('请选择有效音频范围', 'Choose a valid audio range');
    return undefined;
  }

  async function pauseCurrent() {
    if (!currentTask) return;
    stopRef.current = true;
    abortRef.current?.abort();
    const paused = pauseAsrTask(currentTask, Date.now());
    if (paused.ok) await persistTask(paused.value);
  }
  async function cancelCurrent() {
    if (!currentTask) return;
    stopRef.current = true;
    abortRef.current?.abort();
    const cancelled = cancelAsrTask(currentTask, Date.now());
    if (cancelled.ok) await persistTask(cancelled.value);
  }
  async function resumeCurrent() {
    if (!currentTask || running) return;
    setError(''); setStatusNote('');
    if (!serviceState) return;
    if (localOnlyBlocked || costBlocked || platformBlocked || consentBlocked) { setError(blockReasonFor(currentTask.purpose ?? 'transcribe') ?? ''); return; }
    let task = currentTask;
    const recovered = recoverInterruptedAsrTask(task, Date.now());
    if (recovered.ok) task = recovered.value;
    if (task.state === 'failed' || task.state === 'partially_complete') {
      const retried = retryFailedAsrChunks(task, Date.now());
      if (retried.ok) task = retried.value;
    }
    if (task.state === 'paused' || task.state === 'waiting_authorization' || task.state === 'waiting_budget' || task.state === 'waiting_external' || task.state === 'waiting_review') {
      const resumed = resumeAsrTask(task, Date.now());
      if (resumed.ok) task = resumed.value;
      else {
        const recovered2 = recoverInterruptedAsrTask(task, Date.now());
        if (recovered2.ok) task = recovered2.value;
      }
    }
    await persistTask(task);
    await runTaskLoop(task);
  }
  async function switchService() {
    if (!currentTask || !selectedBinding || running) return;
    const switched = switchAsrTaskService(currentTask, selectedBinding, Date.now());
    if (!switched.ok) { setError(switchError(switched.error.code)); return; }
    await persistTask(switched.value);
    await resumeCurrent();
  }
  function switchError(code: string) { return mapError(code); }
  async function removeCurrentTask() {
    if (!currentTask || running) return;
    await deleteAsrTask(owner, currentTask.id);
    const rest = tasks.filter((x) => x.id !== currentTask.id);
    setTasks(rest);
    setCurrentTask(rest[0] ? await getAsrTask(owner, rest[0].id) : undefined);
  }

  async function editSegment(id: string) {
    if (!transcript) return;
    const e = editTranscriptSegmentText(transcript, id, editDraft, Date.now());
    if (!e.ok) { setError(e.error.code === 'EMPTY_SEGMENT_TEXT' ? t('文本不能为空', 'Text cannot be empty') : e.error.code); return; }
    await persistTranscript(e.value);
    setEditingId(undefined); setEditDraft(''); setError('');
  }
  async function mutateTranscript(fn: (doc: TranscriptDocument) => ReturnType<typeof confirmTranscriptSegment>) {
    if (!transcript) return;
    const r = fn(transcript);
    if (!r.ok) { setError(r.error.code); return; }
    await persistTranscript(r.value); setError('');
  }
  function applyTime(doc: TranscriptDocument, seg: TranscriptSegment, anchorIndex = 0) {
    const draft = timeDraft[seg.id];
    const anchor = seg.media[anchorIndex];
    if (!anchor) return doc;
    const start = draft ? Number(draft.start) : anchor.startMs;
    const end = draft ? Number(draft.end) : anchor.endMs;
    const r = adjustTranscriptSegmentTiming(doc, seg.id, start, end, Date.now(), anchorIndex);
    if (!r.ok) { setError(r.error.code); return doc; }
    setTimeDraft((old) => { const next = { ...old }; delete next[seg.id]; return next; });
    return r.value;
  }
  function candidateScope(task: AsrTask): AsrMediaRange | undefined {
    if (task.selection.kind !== 'range') return undefined;
    const ch = chapters[task.selection.chapterIndex];
    const r = ch?.ranges[task.selection.rangeIndex];
    if (!ch || !r) return undefined;
    const asset = assets.find((a) => a.id === r.assetId);
    const firstChunk = task.chunks[0];
    const chapterOrder = firstChunk?.chapterOrder ?? ch.index;
    const rangeOccurrence = firstChunk?.rangeOccurrence;
    return {
      assetId: r.assetId, ...(asset ? { assetVersion: asset.contentSha256 ?? asset.storageKey } : {}),
      startMs: Math.max(r.startMs, task.selection.startMs), endMs: Math.min(r.endMs, task.selection.endMs),
      bookId, ...(structureRevision !== undefined ? { structureRevision } : {}), chapterId: ch.id, chapterOrder, ...(r.id !== undefined ? { rangeId: r.id } : {}),
      ...(rangeOccurrence !== undefined ? { rangeOccurrence } : {}),
    };
  }
  async function applyCandidate() {
    if (!transcript || !candidate || !candidateTask) return;
    const scope = candidateScope(candidateTask);
    if (!scope) { setError(t('重新识别候选缺少范围身份', 'Re-recognition candidate has no scope identity')); return; }
    const applied = applyReRecognizedTranscript(transcript, candidate.segments, scope, 'replace_pending_unconfirmed', Date.now());
    if (!applied.ok) {
      let msg = mapError(applied.error.code);
      if (applied.error.code === 'SCOPE_PARTIAL_OVERLAP_CONFIRM_REQUIRED' && applied.error.detail) {
        try {
          const d = JSON.parse(applied.error.detail) as { suggestedRange?: { startMs: number; endMs: number } };
          if (d.suggestedRange) msg += ` (${d.suggestedRange.startMs}–${d.suggestedRange.endMs}ms)`;
        } catch { /* ignore detail parse */ }
      }
      setError(msg);
      return;
    }
    await persistTranscript(applied.value);
    setCandidate(undefined); setCandidateTask(undefined);
    setStatusNote(t('已替换选中范围内未确认片段；已确认/人工修订/原始字幕保持不变', 'Replaced unconfirmed segments inside selected range; confirmed/manual/subtitle-original segments preserved'));
  }
  function applyTimeAndPersist(seg: TranscriptSegment) {
    if (!transcript) return;
    const next = applyTime(transcript, seg);
    if (next !== transcript) void persistTranscript(next);
  }

  const stats = transcript ? transcriptStats(transcript) : undefined;
  const taskStats = currentTask ? {
    total: currentTask.chunks.length,
    done: currentTask.chunks.filter((c) => c.state === 'done').length,
    failed: currentTask.chunks.filter((c) => c.state === 'failed').length,
    pending: currentTask.chunks.filter((c) => c.state === 'pending').length,
    processing: currentTask.chunks.filter((c) => c.state === 'processing').length,
    cached: currentTask.chunks.filter((c) => c.state === 'done' && c.attempts === 0).length,
  } : undefined;
  const pageSize = 50;
  const segments = transcript?.segments ?? [];
  const pageItems = segments.slice(page * pageSize, page * pageSize + pageSize);
  const gaps = useMemo(() => {
    if (!transcript || !selectedRange) return [];
    const asset = assets.find((a) => a.id === selectedRange.assetId);
    return transcriptMediaGaps(transcript, { assetId: selectedRange.assetId, ...(asset ? { assetVersion: asset.contentSha256 ?? asset.storageKey } : {}), startMs: selectedRange.startMs, endMs: selectedRange.endMs });
  }, [transcript, selectedRange, assets]);
  const candidateCompare = useMemo(() => {
    if (!transcript || !candidate || !candidateTask) return undefined;
    const scope = candidateScope(candidateTask);
    return scope ? compareTranscriptCandidate(transcript, candidate.segments, scope) : undefined;
  }, [transcript, candidate, candidateTask]);

  function playSegment(seg: TranscriptDocument['segments'][number]) {
    const anchor = transcriptSegmentTarget(seg);
    if (anchor?.assetId) void onPlayRange(anchor.assetId, anchor.startMs, anchor.endMs);
  }
  function adjacentPlayable(fromIndex: number, dir: 1 | -1) {
    for (let i = fromIndex + dir; i >= 0 && i < segments.length; i += dir) {
      const candidate = segments[i];
      if (!candidate) continue;
      const target = transcriptSegmentTarget(candidate);
      if (target?.assetId) return candidate;
    }
    return undefined;
  }

  const flowText = selectedProfile
    ? `${t('处理位置：', 'Processing: ')}${env ? t(ENV_LABELS[env]![0], ENV_LABELS[env]![1]) : env} · ${t('模型：', 'Model: ')}${selectedProfile.selectedModelId ?? selectedProfile.models[0]?.id ?? '—'} · ${t('识别语言：', 'Language: ')}${language === 'auto' ? t('自动', 'Auto') : language} · ${t('预计用量：', 'Estimated usage: ')}${estimatedPlan ? `${estimatedPlan.chunks} ${t('个窗口', 'window(s)')} / ${msText(estimatedPlan.audioMs)} / ${t('复用缓存', 'cache hits')} ${cacheHits}` : '—'} · ${t('费用：', 'Cost: ')}${costEstimate ? (costEstimate.known ? (costEstimate.display === 'free' ? t('免费', 'Free') : costEstimate.display === 'free_quota' ? t('免费额度（不自动付费）', 'Free quota (no auto-pay)') : `${costEstimate.amountMinor} minor`) : costBlocked ? t('费用未知/收费（当前阻止）', 'Unknown/paid (blocked)') : t('未知', 'Unknown')) : '—'}`
    : t('尚未选择 ASR 服务', 'No ASR service selected');

  return (
    <section className="awTranscription" aria-label={t('语音识别与转写', 'Speech recognition and transcript')}>
      <div className="awTrHeader">
        <h3>{t('语音识别与转写（本地优先，独立内容制作）', 'Speech recognition & transcript (local-first, separate from playback)')}</h3>
        <p className="awNote">
          {t(
            '识别只读取你选择的范围；不会上传到 GlottoFlux 账户同步，也不会推进故事游标或学习时长。ASR 时间仅为推测媒体时间，不是可信语义对齐；所有文字保存在本机，可校订与恢复。',
            'Recognition reads only your selected range; nothing is uploaded to GlottoFlux account sync and story cursor/learning time are never advanced. ASR timing is inferred media timing, not trusted semantic alignment; transcript stays local and editable.',
          )}
        </p>
      </div>
      <div className="awActions">
        <button aria-label="Open transcript translation workspace" disabled={!transcript} onClick={() => setTranslationOpen(true)}>
          {t('翻译校订转写（双语工作区）', 'Translate corrected transcript')}
        </button>
        {translationOpen && transcript && (
          <button aria-label="Close transcript translation workspace" onClick={() => setTranslationOpen(false)}>{t('收起翻译工作区', 'Close translation workspace')}</button>
        )}
      </div>
      {translationOpen && transcript && (
        <Suspense fallback={<p className="awNote">{t('正在加载双语翻译工作区…', 'Loading bilingual translation workspace…')}</p>}>
          <LazyTranslationWorkspace
            t={t}
            owner={owner}
            source={{ kind: 'corrected_transcript', bookId, title: bookTitle, transcript }}
            onClose={() => setTranslationOpen(false)}
          />
        </Suspense>
      )}
      <div className="awTrGrid">
        <label>
          {t('识别服务', 'ASR service')}
          <select aria-label="ASR service select" value={selectedServiceId} onChange={(e) => setSelectedServiceId(e.target.value)} disabled={running}>
            <option value="">{t('请选择 ASR 服务', 'Choose ASR service')}</option>
            {asrServices.map((s) => (
              <option key={s.id} value={s.id}>
                {s.instanceName} · {s.providerId} · {asrEnvironmentForConnection(s.connection) === 'user_local_service' ? t('本机服务', 'local') : asrEnvironmentForConnection(s.connection) === 'browser_local' ? t('浏览器本地', 'browser local') : t('外部/兼容', 'external/compat')} · {s.selectedModelId ?? s.models[0]?.id}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={() => setServiceRefresh((n) => n + 1)} disabled={running}>{t('刷新服务配置', 'Refresh services')}</button>
        <label>
          {t('识别语言', 'Language')}
          <select aria-label="ASR language" value={language} onChange={(e) => setLanguage(e.target.value)} disabled={running}>
            <option value="en">English</option>
            <option value="zh-Hans">简体中文</option>
            <option value="zh">中文 (zh)</option>
            <option value="auto">{t('自动检测', 'Auto detect')}</option>
          </select>
        </label>
        <label>
          {t('处理范围', 'Scope')}
          <select aria-label="ASR scope" value={scopeKind} onChange={(e) => setScopeKind(e.target.value as AsrSelection['kind'])} disabled={running}>
            <option value="current_chapter">{t('当前章节', 'Current chapter')}</option>
            <option value="whole_book">{t('整本', 'Whole book')}</option>
            <option value="chapters">{t('选择章节', 'Selected chapters')}</option>
            <option value="range">{t('选中范围', 'Selected range')}</option>
            <option value="missing_only">{t('仅处理缺失结果', 'Missing only')}</option>
            <option value="failed_only">{t('仅重试失败窗口', 'Failed windows only')}</option>
          </select>
        </label>
        {(scopeKind === 'current_chapter' || scopeKind === 'chapters' || scopeKind === 'range') && (
          <label>
            {t('章节', 'Chapter')}
            <select aria-label="ASR chapter" value={scopeChapter} onChange={(e) => { const ci = Number(e.target.value); setScopeChapter(ci); const rr = chapters[ci]?.ranges[0]; if (rr) { setRangeStartMs(rr.startMs); setRangeEndMs(rr.endMs); setScopeRangeIndex(0); } }} disabled={running}>
              {chapters.map((c, i) => <option key={c.id} value={i}>{i + 1}. {c.title}</option>)}
            </select>
          </label>
        )}
        {scopeKind === 'chapters' && (
          <label>
            {t('章节序号（逗号分隔）', 'Chapter numbers (comma separated)')}
            <input aria-label="ASR chapter list" value={scopeChapterList} onChange={(e) => setScopeChapterList(e.target.value)} disabled={running} />
          </label>
        )}
        {scopeKind === 'range' && (
          <>
            <label>
              {t('范围', 'Range')}
              <select aria-label="ASR range select" value={scopeRangeIndex} onChange={(e) => { const ri = Number(e.target.value); setScopeRangeIndex(ri); const rr = selectedChapter?.ranges[ri]; if (rr) { setRangeStartMs(rr.startMs); setRangeEndMs(rr.endMs); } }} disabled={running}>
                {(selectedChapter?.ranges ?? []).map((r, i) => <option key={r.id ?? i} value={i}>{i + 1}: {msText(r.startMs)}–{msText(r.endMs)}</option>)}
              </select>
            </label>
            <label>
              {t('开始 ms', 'Start ms')}
              <input aria-label="ASR range start ms" type="number" value={rangeStartMs} onChange={(e) => setRangeStartMs(Number(e.target.value) || 0)} disabled={running} />
            </label>
            <label>
              {t('结束 ms', 'End ms')}
              <input aria-label="ASR range end ms" type="number" value={rangeEndMs} onChange={(e) => setRangeEndMs(Number(e.target.value) || 0)} disabled={running} />
            </label>
          </>
        )}
        <label className="awTrCheck">
          <input type="checkbox" aria-label="ASR explicit consent" checked={consent} onChange={(e) => setConsent(e.target.checked)} disabled={running || !isRemote} />
          {isRemote ? t('我明确授权把所选音频范围发送给该外部服务（仅本次范围）', 'I explicitly authorize sending the selected audio range to this external service') : t('本地处理：不需要外部发送授权', 'Local processing: no external consent needed')}
        </label>
      </div>
      <p className="awNote awTrFlow" aria-label="ASR data flow and estimate">{flowText}</p>
      {selectedProfile?.providerId === 'glottoflux-local-asr' && <p className="awNote" aria-label="Local ASR experimental notice">{t('实验性本地小模型服务（如 Whisper Tiny）：中文准确率可能明显不足，时间仅为推测；结果需人工校核，不作为平台默认算力。', 'Experimental local small-model service (e.g. Whisper Tiny): Chinese accuracy may be limited; timing is inferred and requires review; not default platform compute.')}</p>}
      {transcript && <p className="awNote">{t('当前转写：', 'Transcript: ')}{stats?.segments ?? 0} {t('段', 'segments')} · {t('已确认', 'confirmed')} {stats?.confirmed ?? 0} · {t('待复核', 'needs review')} {stats?.needsReview ?? 0} · {t('人工编辑', 'manual edits')} {stats?.manualEdits ?? 0} · {t('ASR推测时间', 'ASR inferred timing')} {stats?.asrTiming ?? 0} · {t('人工确认时间', 'manual timing')} {stats?.manualTiming ?? 0} · {t('字幕时间', 'subtitle timing')} {stats?.subtitleTiming ?? 0} · {t('多锚点', 'multi-anchor')} {stats?.multiAnchor ?? 0} · {t('重叠关系', 'overlaps')} {stats?.overlappingMedia ?? 0} · {t('本范围空白/背景音缺口', 'gaps in selected range')} {gaps.length}</p>}
      {error && <p className="awError" role="alert">{error}</p>}
      {statusNote && <p className="awNote" role="status">{statusNote}</p>}
      <div className="awActions">
        <button
          className="awPrimary"
          aria-label={purpose === 'rerecognize' ? 'Start re-recognition' : 'Start transcription'}
          disabled={running || Boolean(blockReasonFor(purpose)) || (purpose === 'rerecognize' && !transcript)}
          onClick={() => void startNewTask(purpose)}
        >
          {purpose === 'rerecognize' ? t('开始重新识别所选范围', 'Start selected-range re-recognition') : t('开始生成转写', 'Generate transcript')}
        </button>
        {transcript && (
          <label className="awTrCheck">
            <input type="checkbox" aria-label="Re-recognize mode" checked={purpose === 'rerecognize'} onChange={(e) => setPurpose(e.target.checked ? 'rerecognize' : 'transcribe')} disabled={running} />
            {t('重新识别模式（需“选中范围”，新旧对比后由我决定是否替换）', 'Re-recognition mode (requires selected range; compare before replacing)')}
          </label>
        )}
        {purpose === 'rerecognize' && (
          <p className="awNote" aria-label="ASR re-recognition intent notice">
            {t('主动重新识别：将重新调用模型并强制不复用旧结果；选中范围：', 'Explicit re-recognition: will call the model again and force no reuse of prior results; selected range: ')}
            {selection.kind === 'range' ? `${selection.startMs}–${selection.endMs}ms` : selectedRange ? `${selectedRange.startMs}–${selectedRange.endMs}ms` : '—'} · {t('已有结果复用：否', 'Prior result reuse: no')} · {t('旧内容：', 'Existing transcript: ')}{transcript ? `${transcript.segments.length} ${t('段', 'segments')}` : '—'} · {t('预计窗口：', 'Estimated windows: ')}{estimatedPlan && 'chunks' in estimatedPlan ? estimatedPlan.chunks : '—'} · {t('预计费用：', 'Estimated cost: ')}{costEstimate ? (costEstimate.known ? costEstimate.display : 'unknown') : '—'} · {t('受保护片段：', 'Protected segments: ')}{transcript?.segments.filter((s) => s.userConfirmed || s.manualEdit || s.reviewStatus === 'confirmed' || s.timingTrust === 'manual_confirmed' || s.source === 'subtitle_import').length ?? 0}
          </p>
        )}
        {running && <button aria-label="Pause ASR task" onClick={() => void pauseCurrent()}>{t('暂停', 'Pause')}</button>}
        {running && <button aria-label="Cancel ASR task" onClick={() => void cancelCurrent()}>{t('取消', 'Cancel')}</button>}
        {!running && currentTask && !['complete', 'cancelled'].includes(currentTask.state) && (
          <button aria-label="Resume ASR task" onClick={() => void resumeCurrent()}>{t('继续上次任务', 'Continue last task')}</button>
        )}
        {!running && currentTask && currentTask.state === 'failed' && (
          <button aria-label="Retry failed ASR chunks" onClick={() => void resumeCurrent()}>{t('重试失败窗口', 'Retry failed windows')}</button>
        )}
        {!running && currentTask && selectedBinding && selectedBinding.serviceId !== currentTask.service.serviceId && !['complete', 'cancelled'].includes(currentTask.state) && (
          <button aria-label="Switch ASR service and continue" onClick={() => void switchService()}>{t('切换服务并继续', 'Switch service & continue')}</button>
        )}
        {!running && currentTask && !['complete'].includes(currentTask.state) && (
          <button onClick={() => void removeCurrentTask()}>{t('移除任务记录', 'Remove task record')}</button>
        )}
        <button onClick={() => setAdvanced((v) => !v)}>{advanced ? t('收起高级分块设置', 'Hide chunk settings') : t('高级分块设置', 'Advanced chunk settings')}</button>
      </div>
      {advanced && (
        <div className="awAdvanced awTrAdvanced">
          <p className="awNote">{t('原声保持完整不可变；窗口只引用资产与范围，临时转码输入在任务结束后回收。默认最多 60 秒窗口、2 秒重叠；不会整本加载为 PCM。', 'Original audio remains immutable; windows reference asset ranges and temporary decoded inputs are released after each task step; no whole-book PCM decode.')}</p>
          <label>
            {t('窗口上限（秒）', 'Max window (s)')}
            <input aria-label="ASR max chunk seconds" type="number" min={1} max={60} value={maxChunkSec} onChange={(e) => setMaxChunkSec(Math.max(1, Math.min(60, Number(e.target.value) || 60)))} disabled={running} />
          </label>
          <label>
            {t('重叠（秒）', 'Overlap (s)')}
            <input aria-label="ASR overlap seconds" type="number" min={0} max={30} value={overlapSec} onChange={(e) => setOverlapSec(Math.max(0, Math.min(30, Number(e.target.value) || 0)))} disabled={running} />
          </label>
          <small>{t('本地静音/能量边界 VAD 接口已实现，但仅为非语义能量静音检测，不等同语义 VAD 模型。', 'Local energy/silence VAD interface exists (non-semantic; not a semantic VAD model).')}</small>
        </div>
      )}
      {currentTask && (
        <div className="awTrTask" aria-label="ASR task progress">
          <strong>{t('当前任务：', 'Current task: ')}{t(STATE_LABELS[currentTask.state][0], STATE_LABELS[currentTask.state][1])}</strong>
          <small>
            {taskStats ? `${taskStats.done}/${taskStats.total} ${t('窗口完成', 'windows done')} · ${t('失败', 'failed')} ${taskStats.failed} · ${t('待处理', 'pending')} ${taskStats.pending} · ${t('处理中', 'processing')} ${taskStats.processing} · ${t('缓存复用', 'cached')} ${taskStats.cached}` : ''}
            {' · '}{t('范围：', 'scope: ')}{currentTask.selection.kind} · {t('服务：', 'service: ')}{currentTask.service.providerId} · {currentTask.service.modelId ?? '—'}
          </small>
          <progress value={taskStats?.done ?? 0} max={Math.max(1, taskStats?.total ?? 1)} aria-label="ASR task progress bar" />
          {currentTask.errorCode && <small>{t('最近错误：', 'Last error: ')}{mapError(currentTask.errorCode)}</small>}
          {currentTask.waitReason && <small>{t('等待原因：', 'Waiting reason: ')}{currentTask.waitReason}</small>}
          <div className="awTrChunks">
            {currentTask.chunks.slice(0, 20).map((c) => (
              <small key={c.id} data-chunk-state={c.state}>{msText(c.mediaStartMs)}–{msText(c.mediaEndMs)} · {c.state}{c.errorCode ? ` · ${c.errorCode}` : ''}{c.result?.noSpeech ? ' · noSpeech' : ''}</small>
            ))}
            {currentTask.chunks.length > 20 && <small>… {currentTask.chunks.length - 20} {t('更多窗口', 'more windows')}</small>}
          </div>
        </div>
      )}
      {candidate && candidateTask && (
        <div className="awTrCandidate" aria-label="ASR re-recognition candidate">
          <h4>{t('重新识别候选（尚未替换）', 'Re-recognition candidate (not applied yet)')}</h4>
          <p className="awNote">
            {t('候选段：', 'Candidate segments: ')}{candidate.segments.length} · {t('将保留的已确认/人工片段：', 'Protected confirmed/manual segments: ')}{candidateCompare?.preservedSegmentIds.length ?? 0} · {t('可替换未确认片段：', 'Replaceable unconfirmed segments: ')}{candidateCompare?.replaceableSegmentIds.length ?? 0} · {t('部分重叠需扩大范围：', 'Partial-overlap blocked: ')}{candidateCompare?.partialOverlapSegmentIds.length ?? 0} · {t('候选超出范围：', 'Out-of-scope candidates: ')}{candidateCompare?.candidateOutOfScopeIds.length ?? 0} · {t('与保护片段冲突将跳过：', 'Protected-conflict candidates skipped: ')}{candidateCompare?.protectedConflictCandidateIds.length ?? 0} · {t('与保护片段冲突需复核阻塞：', 'Protected-conflict candidates blocking: ')}{candidateCompare?.blockingProtectedConflictCandidateIds.length ?? 0}
          </p>
          <ul className="awTrList">
            {candidate.segments.slice(0, 10).map((s) => (
              <li key={s.id}><small>{s.media[0] ? `${msText(s.media[0].startMs)}–${msText(s.media[0].endMs)}` : '—'}</small> {s.text}</li>
            ))}
          </ul>
          <div className="awActions">
            <button aria-label="Apply re-recognition replacing unconfirmed" onClick={() => void applyCandidate()}>{t('替换范围内未确认片段（保留已确认/人工）', 'Replace unconfirmed in range (keep confirmed/manual)')}</button>
            <button aria-label="Discard re-recognition candidate" onClick={() => { setCandidate(undefined); setCandidateTask(undefined); }}>{t('保留原有转写', 'Keep existing transcript')}</button>
          </div>
        </div>
      )}
      {transcript && (
        <div className="awTrEditor" aria-label="Transcript editor">
          <div className="awActions">
            <h4>{t('转写文本与校订', 'Transcript & correction')}</h4>
            <button aria-label="Undo transcript edit" onClick={() => void mutateTranscript((d) => undoTranscriptEdit(d, Date.now()))} disabled={!transcript.undoStack?.length}>{t('撤销', 'Undo')}</button>
            <button aria-label="Restore original transcript" onClick={() => void mutateTranscript((d) => restoreOriginalTranscript(d, Date.now()))}>{t('恢复原始识别结果', 'Restore original recognition')}</button>
            <button aria-label="Transcript prev page" disabled={page <= 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>{t('上一页', 'Prev page')}</button>
            <small aria-label="Transcript page info">{segments.length ? `${page * pageSize + 1}–${Math.min(segments.length, (page + 1) * pageSize)} / ${segments.length}` : '0 / 0'}</small>
            <button aria-label="Transcript next page" disabled={(page + 1) * pageSize >= segments.length} onClick={() => setPage((p) => p + 1)}>{t('下一页', 'Next page')}</button>
          </div>
          <p className="awNote">{t('ASR 推测时间/字幕原始时间不会自动变成可信语义对齐或学习进度；拆分不平均分配时间，合并可产生多对多媒体锚点。', 'ASR/subtitle timing is never trusted semantic alignment or learning progress; split does not average time; merge creates many-to-many media anchors.')}</p>
          <ul className="awTrList">
            {pageItems.map((seg, pageIdx) => {
              const anchor = transcriptSegmentTarget(seg);
              const draft = timeDraft[seg.id];
              const globalIdx = page * pageSize + pageIdx;
              const prevSeg = adjacentPlayable(globalIdx, -1);
              const nextSeg = adjacentPlayable(globalIdx, 1);
              return (
                <li key={seg.id} data-segment-id={seg.id} data-timing-trust={seg.timingTrust} data-review-status={seg.reviewStatus}>
                  <div className="awTrSegMeta">
                    <small>{anchor ? `${msText(anchor.startMs)}–${msText(anchor.endMs)}` : t('无媒体锚点', 'no media anchor')} · {t('时间来源', 'timing')}: {seg.timingTrust} · {seg.timingGranularity} · {t('复核', 'review')}: {seg.reviewStatus}{seg.userConfirmed ? ' · ✓user' : ''}{seg.manualEdit ? ' · ✎edit' : ''}</small>
                    {anchor && anchor.assetId && (
                      <span className="awTrPlayback">
                        <button aria-label="Play segment" onClick={() => playSegment(seg)}>{t('听原声', 'Play audio')}</button>
                        {onPauseRange && <button aria-label="Pause segment playback" onClick={() => void onPauseRange()}>{t('暂停', 'Pause')}</button>}
                        <button aria-label="Repeat segment" onClick={() => playSegment(seg)}>{t('重复本句', 'Repeat')}</button>
                        <button aria-label="Previous segment" disabled={!prevSeg} onClick={() => { if (prevSeg) playSegment(prevSeg); }}>{t('上一句', 'Prev')}</button>
                        <button aria-label="Next segment" disabled={!nextSeg} onClick={() => { if (nextSeg) playSegment(nextSeg); }}>{t('下一句', 'Next')}</button>
                      </span>
                    )}
                  </div>
                  {editingId === seg.id ? (
                    <div className="awActions">
                      <textarea aria-label="Edit segment text" value={editDraft} onChange={(e) => setEditDraft(e.target.value)} rows={2} />
                      <button aria-label="Save segment text" onClick={() => void editSegment(seg.id)}>{t('保存修改', 'Save edit')}</button>
                      <button onClick={() => setEditingId(undefined)}>{t('取消', 'Cancel')}</button>
                    </div>
                  ) : anchor?.assetId ? (
                    <button type="button" className="awTrText awTrTextButton" aria-label="Play transcript text" onClick={() => playSegment(seg)}>{seg.text}</button>
                  ) : (
                    <p className="awTrText">{seg.text}</p>
                  )}
                  <div className="awActions">
                    <button aria-label="Edit segment" onClick={() => { setEditingId(seg.id); setEditDraft(seg.text); }}>{t('编辑文本', 'Edit text')}</button>
                    <button aria-label="Confirm segment" onClick={() => void mutateTranscript((d) => confirmTranscriptSegment(d, seg.id, Date.now()))}>{t('确认', 'Confirm')}</button>
                    <button aria-label="Mark segment needs review" onClick={() => void mutateTranscript((d) => markTranscriptSegmentNeedsReview(d, seg.id, Date.now()))}>{t('标记待复核', 'Needs review')}</button>
                    <button aria-label="Split segment" onClick={() => { const mid = Math.max(1, Math.min(seg.text.length - 1, Math.floor(seg.text.length / 2))); void mutateTranscript((d) => splitTranscriptSegment(d, seg.id, mid, Date.now())); }}>{t('拆分', 'Split')}</button>
                    <button aria-label="Merge with selected segment" onClick={() => { if (!mergePick || mergePick === seg.id) { setMergePick(seg.id); return; } const ids = [mergePick, seg.id]; void mutateTranscript((d) => mergeTranscriptSegments(d, ids, Date.now())); setMergePick(undefined); }}>{mergePick === seg.id ? t('取消合并选择', 'Cancel merge pick') : mergePick ? t('合并所选', 'Merge selected') : t('选择合并', 'Pick to merge')}</button>
                  </div>
                  {anchor && (
                    <div className="awActions awTrTime">
                      <label>
                        {t('开始 ms', 'Start ms')}
                        <input aria-label="Segment start ms" type="number" value={draft?.start ?? anchor.startMs} onChange={(e) => setTimeDraft((old) => ({ ...old, [seg.id]: { start: e.target.value, end: old[seg.id]?.end ?? String(anchor.endMs) } }))} />
                      </label>
                      <label>
                        {t('结束 ms', 'End ms')}
                        <input aria-label="Segment end ms" type="number" value={draft?.end ?? anchor.endMs} onChange={(e) => setTimeDraft((old) => ({ ...old, [seg.id]: { start: old[seg.id]?.start ?? String(anchor.startMs), end: e.target.value } }))} />
                      </label>
                      <button aria-label="Apply segment timing" onClick={() => applyTimeAndPersist(seg)}>{t('应用时间', 'Apply time')}</button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
