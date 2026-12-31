import { canonical } from '@glottoflux/contracts';
import type {
  ArtifactKind,
  ChapterAvailability,
  ProcessingArtifact,
  ProcessingArtifactRef,
  ProcessingStage,
  ProcessingWindow,
  Range,
  ReuseKeyInput,
  Result,
  SourceInputRef,
  StageProgress,
  ProcessingProfile,
  PlaybackProfile,
} from '@glottoflux/contracts';
import { validateProcessingWindow, validateReuseKeyInput } from '@glottoflux/contracts';

function bump(w: ProcessingWindow): string {
  const n = Number(w.version);
  return Number.isSafeInteger(n) && n >= 0 ? String(n + 1) : w.version + '+';
}
function stageIndex(w: ProcessingWindow, stage: ProcessingStage): number {
  const i = w.stages.findIndex((s) => s.stage === stage);
  return i;
}
function rebuild(
  w: ProcessingWindow,
  changes: Partial<ProcessingWindow> & { stages?: readonly StageProgress[] },
): Result<ProcessingWindow> {
  const next: ProcessingWindow = {
    ...w,
    ...changes,
    version: bump(w),
  };
  const valid = validateProcessingWindow(next);
  return valid.ok ? { ok: true, value: valid.value } : valid;
}
function allDone(stages: readonly StageProgress[]) {
  return stages.every((s) => s.status === 'done');
}

export type StageSeed = Readonly<{ stage: ProcessingStage; totalUnits: number }>;
export type OpenWindowInput = Readonly<{
  id: string;
  contentVersionId: string;
  chapterId: string;
  range: Range;
  inputRefs: readonly SourceInputRef[];
  processingProfile: Readonly<{ id: string; version: string }>;
  stages: readonly StageSeed[];
}>;

export function openWindow(input: OpenWindowInput): Result<ProcessingWindow> {
  const w: ProcessingWindow = {
    schemaVersion: 1,
    id: input.id,
    version: '1',
    contentVersionId: input.contentVersionId,
    chapterId: input.chapterId,
    range: { ...input.range },
    inputRefs: input.inputRefs.map((r) => ({ ...r })),
    processingProfile: { ...input.processingProfile },
    stages: input.stages.map((s) => ({
      stage: s.stage,
      status: 'pending',
      doneUnits: 0,
      totalUnits: s.totalUnits,
    })),
    state: 'queued',
    completedRanges: [],
  };
  return validateProcessingWindow(w);
}

export function startWindow(w: ProcessingWindow): Result<ProcessingWindow> {
  if (w.state !== 'queued' && w.state !== 'paused') {
    return { ok: false, error: { code: 'INVALID_WINDOW_TRANSITION', detail: w.state } };
  }
  const stages = w.stages.map((s, i) =>
    s.status === 'paused' || (w.state === 'queued' && i === 0 && s.status === 'pending')
      ? { ...s, status: 'running' as const }
      : s,
  );
  if (!stages.some((s) => s.status === 'running') && w.state === 'queued')
    return { ok: false, error: { code: 'EMPTY_SEQUENCE' } };
  return rebuild(w, { state: 'running', stages });
}

export function pauseWindow(w: ProcessingWindow): Result<ProcessingWindow> {
  if (w.state !== 'running' && w.state !== 'queued') {
    return { ok: false, error: { code: 'INVALID_WINDOW_TRANSITION', detail: w.state } };
  }
  const stages = w.stages.map((s) =>
    s.status === 'running' ? { ...s, status: 'paused' as const } : s,
  );
  return rebuild(w, { state: 'paused', stages, resumeToken: w.resumeToken ?? 'resume-' + w.id });
}

export function resumeWindow(w: ProcessingWindow): Result<ProcessingWindow> {
  if (w.state !== 'paused' && w.state !== 'partial' && w.state !== 'failed') {
    return { ok: false, error: { code: 'INVALID_WINDOW_TRANSITION', detail: w.state } };
  }
  const old = w.stages;
  const next = old.map((s) =>
    s.status === 'paused' || s.status === 'failed' ? { ...s, status: 'pending' as const } : s,
  ) as StageProgress[];
  const firstOpen = next.findIndex((s) => s.status === 'pending');
  if (firstOpen < 0) return rebuild(w, { state: 'complete', stages: next });
  next[firstOpen] = { ...next[firstOpen]!, status: 'running' };
  const { failureReason: _drop, ...rest } = w;
  void _drop;
  return rebuild(rest, { state: 'running', stages: next });
}

export function advanceStage(
  w: ProcessingWindow,
  stage: ProcessingStage,
  doneUnits: number,
): Result<ProcessingWindow> {
  if (w.state !== 'running') return { ok: false, error: { code: 'INVALID_WINDOW_TRANSITION', detail: w.state } };
  const i = stageIndex(w, stage);
  if (i < 0) return { ok: false, error: { code: 'UNKNOWN_STAGE', detail: stage } };
  const s = w.stages[i]!;
  if (s.status !== 'running' && s.status !== 'pending')
    return { ok: false, error: { code: 'INVALID_STAGE_TRANSITION', detail: s.status } };
  const done = Math.max(s.doneUnits, doneUnits);
  if (!Number.isSafeInteger(done) || done < 0 || done > s.totalUnits)
    return { ok: false, error: { code: 'INVALID_INTEGER', detail: 'doneUnits' } };
  const stages = w.stages.map((x, j) =>
    j === i
      ? { ...x, status: done === x.totalUnits ? ('done' as const) : ('running' as const), doneUnits: done }
      : x,
  );
  if (allDone(stages)) return rebuild(w, { state: 'complete', stages });
  const running = stages.some((x) => x.status === 'running');
  let next = stages;
  if (!running) {
    const nextIdx = stages.findIndex((x) => x.status === 'pending');
    if (nextIdx >= 0) next = stages.map((x, j) => (j === nextIdx ? { ...x, status: 'running' as const } : x));
  }
  return rebuild(w, { state: 'running', stages: next });
}

export function failStage(
  w: ProcessingWindow,
  stage: ProcessingStage,
  failure: string,
): Result<ProcessingWindow> {
  if (w.state !== 'running' && w.state !== 'queued')
    return { ok: false, error: { code: 'INVALID_WINDOW_TRANSITION', detail: w.state } };
  const i = stageIndex(w, stage);
  if (i < 0) return { ok: false, error: { code: 'UNKNOWN_STAGE', detail: stage } };
  const stages = w.stages.map((x, j) =>
    j === i ? { ...x, status: 'failed' as const, failure } : x,
  );
  const anyDone = stages.some((x) => x.status === 'done');
  return rebuild(w, {
    state: anyDone ? 'partial' : 'failed',
    stages,
    failureReason: failure,
    resumeToken: w.resumeToken ?? 'resume-' + w.id,
  });
}

export function cancelWindow(w: ProcessingWindow, cancelledStage?: ProcessingStage): Result<ProcessingWindow> {
  if (w.state === 'complete' || w.state === 'cancelled')
    return { ok: false, error: { code: 'INVALID_WINDOW_TRANSITION', detail: w.state } };
  const stages = w.stages.map((x) =>
    x.status === 'done'
      ? x
      : { ...x, status: 'cancelled' as const },
  );
  void cancelledStage;
  return rebuild(w, { state: 'cancelled', stages });
}

export function recordCompletedRange(w: ProcessingWindow, range: Range): Result<ProcessingWindow> {
  if (range.contentVersionId !== w.contentVersionId)
    return { ok: false, error: { code: 'RANGE_VERSION_OR_BOUNDS' } };
  if (range.start < w.range.start || range.end > w.range.end)
    return { ok: false, error: { code: 'RANGE_VERSION_OR_BOUNDS' } };
  const completedRanges = [...w.completedRanges, { ...range }];
  return rebuild(w, { completedRanges });
}

/**
 * Compute per-chapter availability independently. Without a transcript, audio stays playable
 * through media position only; transcript/translation/speech flags remain false.
 */
export function chapterAvailability(input: Readonly<{
  hasOriginalAudio: boolean;
  hasTextSource: boolean;
  window?: ProcessingWindow;
}>): ChapterAvailability {
  const done = (stage: ProcessingStage) =>
    input.window?.stages.some((s) => s.stage === stage && s.status === 'done') ?? false;
  const transcriptReady = input.hasTextSource || done('asr');
  return {
    originalAudioPlayable: input.hasOriginalAudio,
    transcriptReady,
    alignmentTrusted: done('alignment'),
    translationReadable: done('translation'),
    speechPlayable: done('synthesis'),
    ...(input.window?.failureReason ? { failureReason: input.window.failureReason } : {}),
  };
}

/** Deterministic reuse key; playback-only settings are rejected by the allowlisted validator. */
export function reuseKey(input: ReuseKeyInput): Result<string> {
  const valid = validateReuseKeyInput(input);
  if (!valid.ok) return valid;
  const v = valid.value;
  const sortedInputs = [...v.inputs].sort((a, z) =>
    canonical([a.ref, a.version, a.range ? canonical(a.range) : '', a.digest ?? '']).localeCompare(
      canonical([z.ref, z.version, z.range ? canonical(z.range) : '', z.digest ?? '']),
    ),
  );
  return {
    ok: true,
    value: canonical({
      kind: v.kind,
      inputs: sortedInputs,
      range: v.range,
      languagePair: v.languagePair ?? null,
      targetLanguage: v.targetLanguage ?? null,
      role: v.role ?? null,
      contextRefs: v.contextRefs ?? [],
      algorithm: v.algorithm,
      processorRef: v.processorRef,
      paramsVersion: v.paramsVersion,
      promptRef: v.promptRef ?? null,
      glossaryRef: v.glossaryRef ?? null,
      voiceRef: v.voiceRef ?? null,
      modelRef: v.modelRef ?? null,
      processingProfile: v.processingProfile ?? null,
      serviceProfile: v.serviceProfile ?? null,
    }),
  };
}

export type ContentChange =
  | Readonly<{ kind: 'playback_profile'; policy?: PlaybackProfile['policy'] }>
  | Readonly<{ kind: 'translation_edit'; contentVersionId: string; range: Range }>
  | Readonly<{ kind: 'text_revision'; contentVersionId: string; range: Range }>
  | Readonly<{
      kind: 'voice_change';
      contentVersionId: string;
      fromVoiceRef: string;
      toVoiceRef: string;
      range?: Range;
    }>
  | Readonly<{ kind: 'glossary_change'; contentVersionId: string; fromGlossaryRef: string; toGlossaryRef: string }>
  | Readonly<{ kind: 'prompt_change'; contentVersionId: string; fromPromptRef: string; toPromptRef: string }>;

export type InvalidationPlan = Readonly<{
  stale: readonly ProcessingArtifactRef[];
  preserved: readonly ProcessingArtifactRef[];
  automaticGenerationCalls: number;
  reason: string;
}>;

const refOf = (a: ProcessingArtifact): ProcessingArtifactRef => ({
  artifactId: a.id,
  artifactVersion: a.version,
  fingerprint: a.fingerprint,
});
const intersects = (a: Range, b: Range) => a.start < b.end && b.start < a.end;

/**
 * Pure invalidation planning. Playback profile changes NEVER invalidate content or request
 * generation. A manual translation edit only marks that range and its transitive dependents.
 */
export function planInvalidation(artifacts: readonly ProcessingArtifact[], change: ContentChange): InvalidationPlan {
  if (change.kind === 'playback_profile') {
    return {
      stale: [],
      preserved: artifacts.map(refOf),
      automaticGenerationCalls: 0,
      reason: 'PLAYBACK_ONLY',
    };
  }
  const roots = new Set<string>();
  for (const a of artifacts) {
    if (a.contentVersionId !== change.contentVersionId) continue;
    if (change.kind === 'translation_edit') {
      if (a.kind === 'translation' && intersects(a.range, change.range)) roots.add(a.id);
    } else if (change.kind === 'text_revision') {
      if (intersects(a.range, change.range)) roots.add(a.id);
    } else if (change.kind === 'voice_change') {
      if (
        a.kind === 'speech' &&
        a.voiceRef === change.fromVoiceRef &&
        (!change.range || intersects(a.range, change.range))
      )
        roots.add(a.id);
    } else if (change.kind === 'glossary_change') {
      if (a.glossaryRef === change.fromGlossaryRef) roots.add(a.id);
    } else if (change.kind === 'prompt_change') {
      if (a.promptRef === change.fromPromptRef) roots.add(a.id);
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const a of artifacts) {
      if (roots.has(a.id)) continue;
      if (a.dependencies.some((d) => roots.has(d.artifactId))) {
        roots.add(a.id);
        grew = true;
      }
    }
  }
  const stale: ProcessingArtifactRef[] = [];
  const preserved: ProcessingArtifactRef[] = [];
  for (const a of artifacts) {
    // Manual revisions are protected from automatic invalidation; only their explicit edit roots them.
    if (roots.has(a.id) && !(a.manualEdit && change.kind === 'translation_edit' && a.kind !== 'translation'))
      stale.push(refOf(a));
    else preserved.push(refOf(a));
  }
  return { stale, preserved, automaticGenerationCalls: 0, reason: change.kind.toUpperCase() };
}

export type ProcessingResult = Readonly<{
  taskId: string;
  windowId: string;
  windowVersion: string;
  inputRefs: readonly SourceInputRef[];
  processingProfile: Readonly<{ id: string; version: string }>;
  range: Range;
  artifacts: readonly ProcessingArtifact[];
}>;

const sameRefs = (a: readonly SourceInputRef[], b: readonly SourceInputRef[]) =>
  canonical(
    [...a]
      .map((x) => [x.assetId, x.assetVersion, x.digest ?? ''])
      .sort((x, y) => canonical(x).localeCompare(canonical(y))),
  ) ===
  canonical(
    [...b]
      .map((x) => [x.assetId, x.assetVersion, x.digest ?? ''])
      .sort((x, y) => canonical(x).localeCompare(canonical(y))),
  );

/**
 * Validate and atomically publish a result into the current window version.
 * Late callbacks from older window/profile/input versions are rejected without changes.
 */
export function acceptProcessingResult(
  window: ProcessingWindow,
  result: ProcessingResult,
): Result<{ window: ProcessingWindow; published: readonly ProcessingArtifact[] }> {
  if (window.state === 'cancelled' || window.state === 'complete')
    return { ok: false, error: { code: 'STALE_RESULT' } };
  if (result.windowId !== window.id || result.taskId !== window.id)
    return { ok: false, error: { code: 'STALE_TASK' } };
  if (result.windowVersion !== window.version)
    return { ok: false, error: { code: 'STALE_RESULT' } };
  if (result.processingProfile.id !== window.processingProfile.id ||
      result.processingProfile.version !== window.processingProfile.version)
    return { ok: false, error: { code: 'PROFILE_VERSION_CHANGED' } };
  if (!sameRefs(result.inputRefs, window.inputRefs))
    return { ok: false, error: { code: 'INPUT_VERSION_CHANGED' } };
  if (
    result.range.contentVersionId !== window.contentVersionId ||
    result.range.start < window.range.start ||
    result.range.end > window.range.end
  )
    return { ok: false, error: { code: 'RANGE_MISMATCH' } };
  const published: ProcessingArtifact[] = [];
  for (const a of result.artifacts) {
    if (a.contentVersionId !== window.contentVersionId)
      return { ok: false, error: { code: 'STALE_ARTIFACT' } };
    if (a.range.start < result.range.start || a.range.end > result.range.end)
      return { ok: false, error: { code: 'ARTIFACT_RANGE_MISMATCH' } };
    if (!a.sourceRefs.every((r) => window.inputRefs.some((i) => i.assetId === r.assetId && i.assetVersion === r.assetVersion)))
      return { ok: false, error: { code: 'ARTIFACT_INPUT_MISMATCH' } };
    if (a.processingProfile.id !== result.processingProfile.id ||
        a.processingProfile.version !== result.processingProfile.version)
      return { ok: false, error: { code: 'ARTIFACT_PROFILE_MISMATCH' } };
    published.push({ ...a, state: 'ready' });
  }
  const merged = [...window.completedRanges, { ...result.range }]
    .sort((a, z) => a.start - z.start || a.end - z.end)
    .reduce<Range[]>((acc, r) => {
      const last = acc.at(-1);
      if (last && r.start <= last.end)
        acc[acc.length - 1] = {
          contentVersionId: r.contentVersionId,
          start: last.start,
          end: Math.max(last.end, r.end),
        };
      else acc.push({ ...r });
      return acc;
    }, []);
  const next: ProcessingWindow = { ...window, completedRanges: merged, version: bump(window) };
  const valid = validateProcessingWindow(next);
  return valid.ok
    ? { ok: true, value: { window: valid.value, published } }
    : { ok: false, error: valid.error };
}

/** Reuse an existing ready artifact with identical reuse key; otherwise report a cache miss. */
export function reuseArtifact(
  artifacts: readonly ProcessingArtifact[],
  key: string,
): ProcessingArtifact | undefined {
  return artifacts.find((a) => a.fingerprint === key && a.state === 'ready');
}

export type ProfileChangeContext = Readonly<{
  playbackProfile?: { before?: PlaybackProfile; after?: PlaybackProfile };
  processingProfile?: { before?: ProcessingProfile; after?: ProcessingProfile };
  artifacts: readonly ProcessingArtifact[];
}>;

/**
 * Profile boundary audit: playback profile changes never request generation; processing
 * profile version changes invalidate only artifacts bound to the previous profile version.
 */
export function applyProfileChange(ctx: ProfileChangeContext): InvalidationPlan {
  const stale: ProcessingArtifactRef[] = [];
  const preserved: ProcessingArtifactRef[] = [];
  const before = ctx.processingProfile?.before;
  const after = ctx.processingProfile?.after;
  const processingChanged =
    !!before && !!after && canonical(before) !== canonical(after);
  for (const a of ctx.artifacts) {
    if (processingChanged && before && a.processingProfile.id === before.id && a.processingProfile.version === before.version)
      stale.push(refOf(a));
    else preserved.push(refOf(a));
  }
  return {
    stale,
    preserved,
    automaticGenerationCalls: 0,
    reason: processingChanged ? 'PROCESSING_PROFILE_CHANGED' : 'PLAYBACK_ONLY',
  };
}

export type { ArtifactKind };
