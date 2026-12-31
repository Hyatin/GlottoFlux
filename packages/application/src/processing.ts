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
  StageRequirement,
  StageCoverage,
  ProcessingProfile,
  PlaybackProfile,
} from '@glottoflux/contracts';
import {
  deriveStageRequirements,
  isWindowProductionComplete,
  requiredStageCoverage,
  resolveStageRequirements,
  validateProcessingArtifact,
  validateProcessingWindow,
  validateReuseKeyInput,
} from '@glottoflux/contracts';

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
function mergeRanges(ranges: readonly Range[]): Range[] {
  return [...ranges]
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .reduce<Range[]>((acc, r) => {
      const last = acc.at(-1);
      if (last && r.contentVersionId === last.contentVersionId && r.start <= last.end)
        acc[acc.length - 1] = {
          contentVersionId: last.contentVersionId,
          start: last.start,
          end: Math.max(last.end, r.end),
        };
      else acc.push({ ...r });
      return acc;
    }, []);
}
function coverageCovers(ranges: readonly Range[], target: Range): boolean {
  let next = target.start;
  for (const r of mergeRanges(ranges)) {
    if (r.contentVersionId !== target.contentVersionId) return false;
    if (r.start > next) return false;
    if (r.end > next) next = r.end;
    if (next >= target.end) return true;
  }
  return next >= target.end;
}
function afterStagesDone(w: ProcessingWindow, stages: readonly StageProgress[]) {
  if (isWindowProductionComplete(w)) return { state: 'complete' as const, stages };
  return { state: 'partial' as const, stages, verificationPending: true };
}
function initialStageCoverage(requirements: readonly StageRequirement[]): StageCoverage[] {
  return requirements.map((req) => ({
    stage: req.stage,
    artifactRanges: [],
    existingRanges: mergeRanges((req.satisfiedBy ?? []).flatMap((sat) => sat.ranges.map((r) => ({ ...r })))),
  }));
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
  languages?: Readonly<{ source: string; target: string; native: string }>;
  stageRequirements?: readonly StageRequirement[];
}>;

export function openWindow(input: OpenWindowInput): Result<ProcessingWindow> {
  const stages = input.stages.map((s) => ({
    stage: s.stage,
    status: 'pending' as const,
    doneUnits: 0,
    totalUnits: s.totalUnits,
  }));
  const base: ProcessingWindow = {
    schemaVersion: 1,
    id: input.id,
    version: '1',
    contentVersionId: input.contentVersionId,
    chapterId: input.chapterId,
    range: { ...input.range },
    inputRefs: input.inputRefs.map((r) => ({ ...r })),
    processingProfile: { ...input.processingProfile },
    stages,
    state: 'queued',
    completedRanges: [],
    ...(input.languages ? { languages: { ...input.languages } } : {}),
  };
  if (!input.stageRequirements) return validateProcessingWindow(base);
  const requirements = structuredClone(input.stageRequirements);
  const coverage = initialStageCoverage(requirements);
  const withRequirements: ProcessingWindow = {
    ...base,
    completedRanges: mergeRanges(coverage.flatMap((c) => c.existingRanges)),
    stageRequirements: requirements,
    stageCoverage: coverage,
  };
  const required = requiredStageCoverage(withRequirements);
  const complete = required.length > 0 && coverageCovers(required, withRequirements.range);
  const w: ProcessingWindow = {
    ...withRequirements,
    ...(required.length ? { verifiedCoverage: required } : {}),
    state: complete ? 'complete' : 'queued',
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
  if (firstOpen < 0) return rebuild(w, afterStagesDone(w, next));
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
  if (allDone(stages)) return rebuild(w, afterStagesDone(w, stages));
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

/**
 * Legacy manual progress entry. It records progress only and never marks the window complete
 * or writes artifact-verified coverage; acceptProcessingResult ignores it for confirmation.
 */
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
  const covered = (stage: ProcessingStage) => {
    const w = input.window;
    if (!w) return false;
    const cov = w.stageCoverage?.find((c) => c.stage === stage);
    if (cov && [...cov.artifactRanges, ...cov.existingRanges].length > 0) return true;
    const req = (w.stageRequirements ?? deriveStageRequirements(w.stages.map((s) => s.stage))).find(
      (r) => r.stage === stage,
    );
    return (req?.satisfiedBy ?? []).some((sat) => sat.ranges.length > 0);
  };
  const ready = (stage: ProcessingStage) => done(stage) || covered(stage);
  const originalFromExisting = input.window
    ? (input.window.stageRequirements ?? []).some(
        (r) =>
          r.stage === 'synthesis' &&
          (r.satisfiedBy ?? []).some(
            (sat) => (sat.resourceKind === 'original_audio' || sat.resourceKind === 'existing_speech') && sat.ranges.length > 0,
          ),
      )
    : false;
  const transcriptReady = input.hasTextSource || ready('asr');
  return {
    originalAudioPlayable: input.hasOriginalAudio || originalFromExisting,
    transcriptReady,
    alignmentTrusted: ready('alignment'),
    translationReadable: ready('translation'),
    speechPlayable: ready('synthesis'),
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
    const protectedManual =
      a.manualEdit === true && !(change.kind === 'translation_edit' && a.kind === 'translation');
    if (protectedManual) continue;
    if (change.kind === 'translation_edit') {
      if (a.kind === 'translation' && intersects(a.range, change.range)) roots.add(a.id);
    } else if (change.kind === 'text_revision') {
      if (
        (a.kind === 'transcript' || a.kind === 'translation' || a.kind === 'alignment') &&
        intersects(a.range, change.range)
      )
        roots.add(a.id);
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
    // Manual revisions are protected from automatic invalidation; only an explicit edit of that
    // translation roots it and its dependents.
    if (roots.has(a.id) && !(a.manualEdit && change.kind !== 'translation_edit'))
      stale.push(refOf(a));
    else if (roots.has(a.id) && a.manualEdit && change.kind === 'translation_edit' && a.kind === 'translation')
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
  stage?: ProcessingStage;
  languages?: Readonly<{ source: string; target: string; native: string }>;
}>;
export type AcceptedProcessingResult = Readonly<{
  window: ProcessingWindow;
  published: readonly ProcessingArtifact[];
  confirmedRanges: readonly Range[];
  incomplete: boolean;
}>;

const KIND_LINEAGE: Readonly<Record<ArtifactKind, readonly string[]>> = {
  transcript: ['asr', 'human_revision', 'import'],
  translation: ['translation', 'human_revision'],
  auxiliary: ['auxiliary', 'human_revision'],
  speech: ['synthesis', 'human_revision'],
  alignment: ['alignment', 'vad', 'segmentation', 'human_revision'],
};
const PROCESSING_STAGES: readonly ProcessingStage[] = [
  'import', 'vad', 'asr', 'segmentation', 'alignment', 'translation', 'auxiliary', 'synthesis', 'proofreading',
];
const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
function validRangeShape(x: unknown): x is Range {
  return (
    isRecord(x) &&
    typeof x.contentVersionId === 'string' &&
    x.contentVersionId.trim().length > 0 &&
    Number.isSafeInteger(x.start) &&
    Number.isSafeInteger(x.end) &&
    (x.start as number) >= 0 &&
    (x.end as number) > (x.start as number)
  );
}
function validRef(x: unknown): x is SourceInputRef {
  return (
    isRecord(x) &&
    typeof x.assetId === 'string' &&
    x.assetId.trim().length > 0 &&
    typeof x.assetVersion === 'string' &&
    x.assetVersion.trim().length > 0 &&
    (x.digest === undefined || typeof x.digest === 'string')
  );
}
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
const refMatchesInput = (ref: SourceInputRef, input: SourceInputRef) =>
  ref.assetId === input.assetId &&
  ref.assetVersion === input.assetVersion &&
  (ref.digest ?? '') === (input.digest ?? '');
const validLanguages = (x: unknown): x is { source: string; target: string; native: string } =>
  isRecord(x) &&
  typeof x.source === 'string' &&
  !!x.source &&
  typeof x.target === 'string' &&
  !!x.target &&
  typeof x.native === 'string' &&
  !!x.native;

/**
 * Validate and atomically publish a result into the current window version.
 * Completion is proven only by validated, stage-appropriate artifacts whose union coverage
 * confirms the actual range; caller-declared ranges are never trusted on their own.
 */
export function acceptProcessingResult(
  window: ProcessingWindow,
  resultInput: ProcessingResult,
): Result<AcceptedProcessingResult> {
  if (window.state === 'cancelled' || window.state === 'complete')
    return { ok: false, error: { code: 'STALE_RESULT' } };
  if (!isRecord(resultInput)) return { ok: false, error: { code: 'INVALID_RESULT' } };
  const result = resultInput as unknown as Record<string, unknown>;
  if (
    typeof result.taskId !== 'string' ||
    typeof result.windowId !== 'string' ||
    typeof result.windowVersion !== 'string' ||
    !isRecord(result.processingProfile) ||
    typeof result.processingProfile.id !== 'string' ||
    typeof result.processingProfile.version !== 'string'
  )
    return { ok: false, error: { code: 'INVALID_RESULT' } };
  if (result.windowId !== window.id || result.taskId !== window.id)
    return { ok: false, error: { code: 'STALE_TASK' } };
  if (result.windowVersion !== window.version)
    return { ok: false, error: { code: 'STALE_RESULT' } };
  if (
    result.processingProfile.id !== window.processingProfile.id ||
    result.processingProfile.version !== window.processingProfile.version
  )
    return { ok: false, error: { code: 'PROFILE_VERSION_CHANGED' } };
  if (
    !Array.isArray(result.inputRefs) ||
    !result.inputRefs.every(validRef) ||
    !sameRefs(result.inputRefs, window.inputRefs)
  )
    return { ok: false, error: { code: 'INPUT_VERSION_CHANGED' } };
  if (!validRangeShape(result.range))
    return { ok: false, error: { code: 'RANGE_MISMATCH' } };
  if (
    result.range.contentVersionId !== window.contentVersionId ||
    result.range.start < window.range.start ||
    result.range.end > window.range.end
  )
    return { ok: false, error: { code: 'RANGE_MISMATCH' } };
  if (result.stage !== undefined) {
    if (
      typeof result.stage !== 'string' ||
      !PROCESSING_STAGES.includes(result.stage as ProcessingStage)
    )
      return { ok: false, error: { code: 'UNKNOWN_STAGE' } };
    if (!window.stages.some((s) => s.stage === result.stage))
      return { ok: false, error: { code: 'UNKNOWN_STAGE' } };
  }
  if (result.languages !== undefined && !validLanguages(result.languages))
    return { ok: false, error: { code: 'INVALID_LANGUAGE' } };
  if (window.languages && result.languages && canonical(window.languages) !== canonical(result.languages))
    return { ok: false, error: { code: 'LANGUAGE_MISMATCH' } };
  const languages =
    window.languages ?? (result.languages as { source: string; target: string; native: string } | undefined);
  if (!Array.isArray(result.artifacts))
    return { ok: false, error: { code: 'INVALID_RESULT' } };
  if (result.artifacts.length === 0)
    return { ok: false, error: { code: 'EMPTY_RESULT' } };
  const artifacts: ProcessingArtifact[] = [];
  const requirementList = resolveStageRequirements(window);
  const assignedStages: ProcessingStage[] = [];
  const ids = new Set<string>();
  const groups = new Map<string, Range[]>();
  const canonicalStageForKind: Readonly<Record<ArtifactKind, ProcessingStage>> = {
    transcript: 'asr',
    alignment: 'alignment',
    translation: 'translation',
    speech: 'synthesis',
    auxiliary: 'auxiliary',
  };
  for (const raw of result.artifacts) {
    const checked = validateProcessingArtifact(raw);
    if (!checked.ok) return { ok: false, error: checked.error };
    const art = checked.value;
    if (art.state !== 'ready')
      return { ok: false, error: { code: 'STALE_ARTIFACT', path: art.id } };
    if (ids.has(art.id))
      return { ok: false, error: { code: 'DUPLICATE_ARTIFACT', path: art.id } };
    ids.add(art.id);
    if (art.contentVersionId !== window.contentVersionId)
      return { ok: false, error: { code: 'STALE_ARTIFACT', path: art.id } };
    if (
      art.range.contentVersionId !== window.contentVersionId ||
      art.range.start < window.range.start ||
      art.range.end > window.range.end
    )
      return { ok: false, error: { code: 'ARTIFACT_RANGE_MISMATCH', path: art.id } };
    if (art.range.start < result.range.start || art.range.end > result.range.end)
      return { ok: false, error: { code: 'ARTIFACT_RANGE_MISMATCH', path: art.id } };
    if (
      art.processingProfile.id !== result.processingProfile.id ||
      art.processingProfile.version !== result.processingProfile.version
    )
      return { ok: false, error: { code: 'ARTIFACT_PROFILE_MISMATCH', path: art.id } };
    for (const ref of art.sourceRefs) {
      if (!window.inputRefs.some((input) => refMatchesInput(ref, input)))
        return { ok: false, error: { code: 'ARTIFACT_INPUT_MISMATCH', path: art.id } };
    }
    for (const ref of art.lineage.inputs) {
      const input = window.inputRefs.find(
        (x) => x.assetId === ref.assetId && x.assetVersion === ref.assetVersion,
      );
      if (!input || (ref.digest !== undefined && (input.digest ?? '') !== ref.digest))
        return { ok: false, error: { code: 'ARTIFACT_INPUT_MISMATCH', path: art.id } };
    }
    if (!KIND_LINEAGE[art.kind].includes(art.lineage.kind))
      return { ok: false, error: { code: 'INVALID_LINEAGE_KIND', path: art.id } };
    if (art.kind === 'alignment') {
      if (art.alignmentState !== 'trusted' && art.alignmentState !== 'user_confirmed')
        return { ok: false, error: { code: 'UNTRUSTED_ALIGNMENT', path: art.id } };
    } else if (art.alignmentState !== undefined) {
      return { ok: false, error: { code: 'UNEXPECTED_ALIGNMENT_STATE', path: art.id } };
    }
    if (
      (art.kind === 'translation' || art.kind === 'speech' || art.kind === 'auxiliary') &&
      !art.language
    )
      return { ok: false, error: { code: 'MISSING_LANGUAGE', path: art.id } };
    let assignedStage: ProcessingStage | undefined;
    if (result.stage !== undefined) {
      const req = requirementList.find((r) => r.stage === result.stage);
      if (!req || !req.evidenceKinds.includes(art.kind))
        return { ok: false, error: { code: 'UNEXPECTED_ARTIFACT_KIND', path: art.id } };
      assignedStage = req.stage;
    } else {
      const candidates = requirementList.filter((r) => r.evidenceKinds.includes(art.kind));
      const preferred = candidates.find((r) => r.stage === canonicalStageForKind[art.kind]);
      assignedStage = (preferred ?? candidates[0])?.stage;
      if (!assignedStage)
        return { ok: false, error: { code: 'UNEXPECTED_ARTIFACT_KIND', path: art.id } };
    }
    if (languages) {
      const expected =
        art.kind === 'translation' || art.kind === 'speech'
          ? languages.target
          : art.kind === 'auxiliary'
            ? languages.native
            : languages.source;
      if (art.language !== expected)
        return { ok: false, error: { code: 'LANGUAGE_MISMATCH', path: art.id } };
    }
    artifacts.push(art);
    assignedStages.push(assignedStage);
    const group = `${art.kind}|${art.language ?? ''}|${art.role ?? ''}`;
    const list = groups.get(group) ?? [];
    for (const other of list) {
      if (other.start < art.range.end && art.range.start < other.end)
        return { ok: false, error: { code: 'OVERLAPPING_ARTIFACT_RANGE', path: art.id } };
    }
    list.push(art.range);
    groups.set(group, list);
  }
  const byId = new Map(artifacts.map((a) => [a.id, a]));
  for (const art of artifacts) {
    for (const dep of art.dependencies) {
      const target = byId.get(dep.artifactId);
      if (
        dep.artifactId === art.id ||
        !target ||
        target.version !== dep.artifactVersion ||
        target.fingerprint !== dep.fingerprint
      )
        return { ok: false, error: { code: 'INVALID_DEPENDENCY', path: art.id } };
    }
  }
  const visiting = new Set<string>(),
    visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visited.has(id)) return false;
    if (visiting.has(id)) return true;
    visiting.add(id);
    const art = byId.get(id)!;
    for (const dep of art.dependencies) if (visit(dep.artifactId)) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  for (const art of artifacts) {
    if (visit(art.id)) return { ok: false, error: { code: 'INVALID_DEPENDENCY', path: art.id } };
  }
  const confirmedRanges = mergeRanges(artifacts.map((a) => a.range));
  const artifactByStage = new Map<ProcessingStage, Range[]>();
  for (const req of requirementList) artifactByStage.set(req.stage, []);
  for (const cov of window.stageCoverage ?? []) {
    if (!artifactByStage.has(cov.stage)) continue;
    artifactByStage.set(
      cov.stage,
      mergeRanges([...(artifactByStage.get(cov.stage) ?? []), ...cov.artifactRanges]),
    );
  }
  for (const [i, art] of artifacts.entries()) {
    const stage = assignedStages[i]!;
    artifactByStage.set(stage, mergeRanges([...(artifactByStage.get(stage) ?? []), art.range]));
  }
  const nextCoverage: StageCoverage[] = requirementList.map((req) => ({
    stage: req.stage,
    artifactRanges: mergeRanges(artifactByStage.get(req.stage) ?? []),
    existingRanges: mergeRanges(
      (req.satisfiedBy ?? []).flatMap((sat) => sat.ranges.map((r) => ({ ...r }))),
    ),
  }));
  const completedRanges = mergeRanges(
    nextCoverage.flatMap((cov) => [...cov.artifactRanges, ...cov.existingRanges]),
  );
  const nextRequirements = requirementList;
  const required = requiredStageCoverage({
    stages: window.stages,
    range: window.range,
    stageRequirements: nextRequirements,
    stageCoverage: nextCoverage,
  });
  const stagesDone = allDone(window.stages);
  const complete = required.length > 0 && coverageCovers(required, window.range);
  let nextState: ProcessingWindow['state'] = window.state;
  let verificationPending = window.verificationPending;
  if (complete) {
    nextState = 'complete';
    verificationPending = undefined;
  } else if (stagesDone) {
    nextState = 'partial';
    verificationPending = true;
  } else if (window.state !== 'failed') {
    verificationPending = true;
  }
  const {
    verificationPending: _oldPending,
    verifiedCoverage: _oldVerified,
    ...windowBase
  } = window;
  void _oldPending;
  void _oldVerified;
  const next: ProcessingWindow = {
    ...windowBase,
    stageRequirements: nextRequirements,
    stageCoverage: nextCoverage,
    completedRanges,
    ...(required.length ? { verifiedCoverage: required } : {}),
    ...(verificationPending !== undefined ? { verificationPending } : {}),
    state: nextState,
    version: bump(window),
  };
  const valid = validateProcessingWindow(next);
  return valid.ok
    ? {
        ok: true,
        value: {
          window: valid.value,
          published: artifacts.map((a) => ({ ...a, state: 'ready' as const })),
          confirmedRanges,
          incomplete: !coverageCovers(confirmedRanges, result.range),
        },
      }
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
    if (
      !a.manualEdit &&
      processingChanged &&
      before &&
      a.processingProfile.id === before.id &&
      a.processingProfile.version === before.version
    )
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
