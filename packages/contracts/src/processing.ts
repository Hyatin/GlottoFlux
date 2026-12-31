/**
 * Phase II progressive processing contracts: versioned windows, chapter availability,
 * artifacts with dependency fingerprints and reuse keys independent of playback settings.
 */
import type { Digest, Id, Range, Role } from './model.ts';
import type { Result } from './ports.ts';
import { fail, rec, list, id, int, one, bool, lang, opt, unique, parse, range, schemaOne } from './guards.ts';
import type { AlignmentState, SourceInputRef, SourceLineage } from './sources.ts';
import { validateSourceLineage } from './sources.ts';

export type ProcessingStage =
  | 'import'
  | 'vad'
  | 'asr'
  | 'segmentation'
  | 'alignment'
  | 'translation'
  | 'auxiliary'
  | 'synthesis'
  | 'proofreading';
export type StageStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled' | 'paused';
export type StageProgress = Readonly<{
  stage: ProcessingStage;
  status: StageStatus;
  doneUnits: number;
  totalUnits: number;
  failure?: Id;
}>;
export type ProcessingWindowState =
  | 'queued'
  | 'running'
  | 'paused'
  | 'cancelled'
  | 'partial'
  | 'complete'
  | 'failed';
export type ProcessingWindow = Readonly<{
  schemaVersion: 1;
  id: Id;
  version: Id;
  contentVersionId: Id;
  chapterId: Id;
  range: Range;
  inputRefs: readonly SourceInputRef[];
  processingProfile: Readonly<{ id: Id; version: Id }>;
  stages: readonly StageProgress[];
  state: ProcessingWindowState;
  completedRanges: readonly Range[];
  /**
   * Global completion coverage: ranges where every REQUIRED stage requirement is satisfied.
   * Manual progress entries and single-stage artifacts never count as global completion.
   */
  verifiedCoverage?: readonly Range[];
  verificationPending?: boolean;
  /** Required/optional stage requirements and trusted existing-resource satisfaction. */
  stageRequirements?: readonly StageRequirement[];
  /** Per-stage artifact-proven and trusted-existing coverage (bounded, not event history). */
  stageCoverage?: readonly StageCoverage[];
  languages?: Readonly<{ source: string; target: string; native: string }>;
  resumeToken?: Id;
  failureReason?: Id;
}>;

export type ExistingResourceKind =
  | 'original_audio'
  | 'original_text'
  | 'existing_translation'
  | 'existing_alignment'
  | 'existing_speech'
  | 'existing_transcript';
export type ExistingResourceSatisfaction = Readonly<{
  resource: SourceInputRef;
  resourceKind: ExistingResourceKind;
  trust: 'trusted' | 'user_confirmed';
  evidenceRef: Id;
  ranges: readonly Range[];
}>;
export type StageRequirement = Readonly<{
  stage: ProcessingStage;
  necessity: 'required' | 'optional';
  /** Artifact kinds accepted as evidence for this stage (never shared across stages by default). */
  evidenceKinds: readonly ArtifactKind[];
  /** Trusted existing resources satisfying ranges without regeneration. */
  satisfiedBy?: readonly ExistingResourceSatisfaction[];
  /** Optional stage may be explicitly skipped; required stages may not. */
  skipped?: boolean;
}>;
export type StageCoverage = Readonly<{
  stage: ProcessingStage;
  artifactRanges: readonly Range[];
  existingRanges: readonly Range[];
}>;

export type ChapterAvailability = Readonly<{
  originalAudioPlayable: boolean;
  transcriptReady: boolean;
  alignmentTrusted: boolean;
  translationReadable: boolean;
  speechPlayable: boolean;
  failureReason?: Id;
}>;

export type ArtifactKind = 'transcript' | 'translation' | 'auxiliary' | 'speech' | 'alignment';
export type ProcessingArtifactRef = Readonly<{ artifactId: Id; artifactVersion: Id; fingerprint: string }>;
export type ProcessingArtifact = Readonly<{
  id: Id;
  version: Id;
  kind: ArtifactKind;
  contentVersionId: Id;
  range: Range;
  language?: string;
  role?: Role;
  sourceRefs: readonly SourceInputRef[];
  dependencies: readonly ProcessingArtifactRef[];
  serviceProfile?: Readonly<{ id: Id; version: Id }>;
  processingProfile: Readonly<{ id: Id; version: Id }>;
  processorRef: Id;
  paramsVersion: Id;
  promptRef?: Id;
  glossaryRef?: Id;
  voiceRef?: Id;
  modelRef?: Id;
  fingerprint: string;
  state: 'ready' | 'stale';
  lineage: SourceLineage;
  manualEdit?: boolean;
  /** Required for alignment artifacts; only trusted/user_confirmed can be published. */
  alignmentState?: AlignmentState;
}>;

/** Reuse key inputs. Playback rate/grain/repetition/theme/device are deliberately absent. */
export type ReuseKeyInput = Readonly<{
  kind: ArtifactKind;
  inputs: readonly Readonly<{ ref: Id; version: Id; digest?: Digest; range?: Range }>[];
  range: Range;
  languagePair?: Readonly<{ source: string; target: string }>;
  targetLanguage?: string;
  role?: Role;
  contextRefs?: readonly Id[];
  algorithm: Id;
  processorRef: Id;
  paramsVersion: Id;
  promptRef?: Id;
  glossaryRef?: Id;
  voiceRef?: Id;
  modelRef?: Id;
  processingProfile?: Readonly<{ id: Id; version: Id }>;
  serviceProfile?: Readonly<{ id: Id; version: Id }>;
}>;

const STAGES: readonly ProcessingStage[] = [
  'import', 'vad', 'asr', 'segmentation', 'alignment', 'translation', 'auxiliary', 'synthesis', 'proofreading',
];
const WINDOW_STATES: readonly ProcessingWindowState[] = [
  'queued', 'running', 'paused', 'cancelled', 'partial', 'complete', 'failed',
];
const ARTIFACT_KINDS: readonly ArtifactKind[] = ['transcript', 'translation', 'auxiliary', 'speech', 'alignment'];
const ROLES: readonly Role[] = ['target_full', 'native_full', 'native_support'];

function sourceInputRef(x: unknown, p: string): SourceInputRef {
  const o = rec(x, p, ['assetId', 'assetVersion', 'digest']);
  id(o.assetId, p + '.assetId');
  id(o.assetVersion, p + '.assetVersion');
  opt(o, 'digest', (v, q) => {
    if (typeof v !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(v)) fail('INVALID_DIGEST', q);
    return v;
  }, p);
  return o as SourceInputRef;
}
function profileRef(x: unknown, p: string): { id: Id; version: Id } {
  const o = rec(x, p, ['id', 'version']);
  id(o.id, p + '.id');
  id(o.version, p + '.version');
  return o as { id: Id; version: Id };
}
function rangeWithin(x: unknown, p: string, version: string, start: number, end: number): void {
  const r = range(x, p);
  if (r.contentVersionId !== version || r.start < start || r.end > end)
    fail('RANGE_VERSION_OR_BOUNDS', p);
}

export const STAGE_EVIDENCE_KINDS: Readonly<Record<ProcessingStage, readonly ArtifactKind[]>> = {
  import: [],
  vad: [],
  asr: ['transcript'],
  segmentation: [],
  alignment: ['alignment'],
  translation: ['translation'],
  auxiliary: ['auxiliary'],
  synthesis: ['speech'],
  proofreading: ['transcript', 'translation'],
};
const DEFAULT_OPTIONAL_STAGES: readonly ProcessingStage[] = [
  'import', 'vad', 'segmentation', 'auxiliary',
];
const STAGE_RESOURCE_KINDS: Readonly<Record<ProcessingStage, readonly ExistingResourceKind[]>> = {
  import: ['original_audio', 'original_text', 'existing_translation', 'existing_speech', 'existing_transcript', 'existing_alignment'],
  vad: ['original_audio', 'existing_alignment'],
  asr: ['original_text', 'existing_transcript'],
  segmentation: ['original_text', 'existing_transcript'],
  alignment: ['existing_alignment'],
  translation: ['existing_translation'],
  auxiliary: ['existing_translation', 'existing_transcript', 'original_text'],
  synthesis: ['original_audio', 'existing_speech'],
  proofreading: ['existing_translation', 'existing_transcript', 'original_text'],
};
export const EXISTING_RESOURCE_KINDS: readonly ExistingResourceKind[] = [
  'original_audio', 'original_text', 'existing_translation', 'existing_alignment', 'existing_speech',
  'existing_transcript',
];

export function deriveStageRequirements(stages: readonly ProcessingStage[]): readonly StageRequirement[] {
  return stages.map((stage) => ({
    stage,
    necessity:
      DEFAULT_OPTIONAL_STAGES.includes(stage) || STAGE_EVIDENCE_KINDS[stage].length === 0
        ? 'optional'
        : 'required',
    evidenceKinds: [...STAGE_EVIDENCE_KINDS[stage]],
  }));
}
export function resolveStageRequirements(
  window: Pick<ProcessingWindow, 'stages' | 'stageRequirements'>,
): readonly StageRequirement[] {
  return window.stageRequirements ?? deriveStageRequirements(window.stages.map((s) => s.stage));
}
export function mergeRanges(ranges: readonly Range[]): Range[] {
  return [...ranges]
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .reduce<Range[]>((acc, r) => {
      const last = acc.at(-1);
      if (last && last.contentVersionId === r.contentVersionId && r.start <= last.end)
        acc[acc.length - 1] = {
          contentVersionId: last.contentVersionId,
          start: last.start,
          end: Math.max(last.end, r.end),
        };
      else acc.push({ ...r });
      return acc;
    }, []);
}
function intersectRanges(a: readonly Range[], b: readonly Range[]): Range[] {
  const out: Range[] = [];
  const left = mergeRanges(a),
    right = mergeRanges(b);
  let i = 0,
    j = 0;
  while (i < left.length && j < right.length) {
    const l = left[i]!,
      r = right[j]!;
    if (l.contentVersionId !== r.contentVersionId) {
      if (l.contentVersionId < r.contentVersionId) i++;
      else j++;
      continue;
    }
    const start = Math.max(l.start, r.start),
      end = Math.min(l.end, r.end);
    if (start < end) {
      const last = out.at(-1);
      if (last && last.contentVersionId === l.contentVersionId && start <= last.end)
        out[out.length - 1] = {
          contentVersionId: last.contentVersionId,
          start: last.start,
          end: Math.max(last.end, end),
        };
      else out.push({ contentVersionId: l.contentVersionId, start, end });
    }
    if (l.end < r.end) i++;
    else j++;
  }
  return out;
}
export function stageSatisfiedRanges(
  window: Pick<ProcessingWindow, 'stages' | 'range' | 'stageRequirements' | 'stageCoverage'>,
  stage: ProcessingStage,
): Range[] {
  const req = resolveStageRequirements(window).find((r) => r.stage === stage);
  if (!req) return [];
  const cov = window.stageCoverage?.find((c) => c.stage === stage);
  const existing = (req.satisfiedBy ?? []).flatMap((s) => s.ranges);
  const ranges = mergeRanges([...(cov?.artifactRanges ?? []), ...existing]);
  return ranges.filter((r) => r.start >= window.range.start && r.end <= window.range.end);
}
/**
 * Intersection of satisfied ranges across all REQUIRED stage requirements. Empty when any
 * required stage has no proof or when required stages cover disjoint ranges.
 */
export function requiredStageCoverage(
  window: Pick<ProcessingWindow, 'stages' | 'range' | 'stageRequirements' | 'stageCoverage'>,
): Range[] {
  const required = resolveStageRequirements(window).filter((r) => r.necessity === 'required');
  if (!required.length) return [];
  let result: Range[] = [{ ...window.range }];
  for (const req of required) {
    result = intersectRanges(result, stageSatisfiedRanges(window, req.stage));
    if (!result.length) break;
  }
  return result;
}
export function isWindowProductionComplete(
  window: Pick<ProcessingWindow, 'stages' | 'range' | 'stageRequirements' | 'stageCoverage'>,
): boolean {
  const required = resolveStageRequirements(window).filter((r) => r.necessity === 'required');
  if (!required.length) return false;
  return coverageCovers(requiredStageCoverage(window), window.range);
}

function coverageCovers(ranges: readonly Range[], target: Range): boolean {
  let next = target.start;
  for (const r of [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (r.start > next) return false;
    if (r.end > next) next = r.end;
    if (next >= target.end) return true;
  }
  return next >= target.end;
}

export function validateProcessingWindow(x: unknown): Result<ProcessingWindow> {
  return parse(x, (v) => {
    const p = 'processingWindow',
      o = rec(v, p, [
        'schemaVersion', 'id', 'version', 'contentVersionId', 'chapterId', 'range', 'inputRefs',
        'processingProfile', 'stages', 'state', 'completedRanges', 'verifiedCoverage',
        'verificationPending', 'stageRequirements', 'stageCoverage', 'languages',
        'resumeToken', 'failureReason',
      ]);
    schemaOne(o.schemaVersion, p + '.schemaVersion');
    id(o.id, p + '.id');
    id(o.version, p + '.version');
    const cv = id(o.contentVersionId, p + '.contentVersionId');
    id(o.chapterId, p + '.chapterId');
    const r = range(o.range, p + '.range');
    if (r.contentVersionId !== cv) fail('RANGE_VERSION_OR_BOUNDS', p + '.range');
    const inputs = list(o.inputRefs, p + '.inputRefs', 64).map((x, i) =>
      sourceInputRef(x, p + '.inputRefs.' + i),
    );
    if (!inputs.length) fail('EMPTY_INPUTS', p + '.inputRefs');
    unique(inputs.map((i) => i.assetId + '@' + i.assetVersion), p + '.inputRefs');
    profileRef(o.processingProfile, p + '.processingProfile');
    const stages = list(o.stages, p + '.stages', STAGES.length).map((s, i) => {
      const q = p + '.stages.' + i,
        so = rec(s, q, ['stage', 'status', 'doneUnits', 'totalUnits', 'failure']);
      one(so.stage, STAGES, q + '.stage');
      const status = one(so.status, ['pending', 'running', 'done', 'failed', 'cancelled', 'paused'], q + '.status');
      const total = int(so.totalUnits, q + '.totalUnits', 1);
      const done = int(so.doneUnits, q + '.doneUnits', 0, total);
      if (status === 'done' && done !== total) fail('INCOMPLETE_STAGE_UNITS', q + '.doneUnits');
      if (status === 'pending' && done !== 0) fail('PENDING_STAGE_HAS_PROGRESS', q + '.doneUnits');
      if (status === 'failed') {
        if (!Object.hasOwn(so, 'failure')) fail('MISSING_STAGE_FAILURE', q + '.failure');
        id(so.failure, q + '.failure');
      } else if (Object.hasOwn(so, 'failure')) fail('UNEXPECTED_STAGE_FAILURE', q + '.failure');
      return { stage: so.stage, status } as StageProgress;
    });
    if (!stages.length) fail('EMPTY_SEQUENCE', p + '.stages');
    unique(stages.map((s) => s.stage), p + '.stages');
    const stageNames = stages.map((s) => s.stage as ProcessingStage);
    let stageRequirements: StageRequirement[] | undefined;
    if (Object.hasOwn(o, 'stageRequirements')) {
      const rawReqs = list(o.stageRequirements, p + '.stageRequirements', STAGES.length);
      if (rawReqs.length !== stageNames.length)
        fail('STAGE_REQUIREMENTS_MISMATCH', p + '.stageRequirements');
      const seenStages = new Set<string>();
      stageRequirements = rawReqs.map((x, i) => {
        const q = p + '.stageRequirements.' + i;
        const so = rec(x, q, ['stage', 'necessity', 'evidenceKinds', 'satisfiedBy', 'skipped']);
        const st = one(so.stage, STAGES, q + '.stage');
        if (!stageNames.includes(st)) fail('STAGE_REQUIREMENTS_MISMATCH', q + '.stage');
        if (seenStages.has(st)) fail('DUPLICATE_STAGE_REQUIREMENT', q + '.stage');
        seenStages.add(st);
        const necessity = one(so.necessity, ['required', 'optional'], q + '.necessity');
        const kinds = list(so.evidenceKinds, q + '.evidenceKinds', ARTIFACT_KINDS.length).map((w, j) =>
          one(w, ARTIFACT_KINDS, q + '.evidenceKinds.' + j),
        );
        unique(kinds, q + '.evidenceKinds');
        if (necessity === 'required' && !kinds.length)
          fail('REQUIRED_STAGE_WITHOUT_EVIDENCE', q + '.evidenceKinds');
        let skipped = false;
        if (Object.hasOwn(so, 'skipped')) {
          skipped = bool(so.skipped, q + '.skipped');
          if (skipped && necessity === 'required') fail('CANNOT_SKIP_REQUIRED_STAGE', q + '.skipped');
        }
        let satisfiedBy: ExistingResourceSatisfaction[] | undefined;
        if (Object.hasOwn(so, 'satisfiedBy')) {
          satisfiedBy = list(so.satisfiedBy, q + '.satisfiedBy', 16).map((w, j) => {
            const sq = q + '.satisfiedBy.' + j;
            const sat = rec(w, sq, ['resource', 'resourceKind', 'trust', 'evidenceRef', 'ranges']);
            const resource = sourceInputRef(sat.resource, sq + '.resource');
            const matched = inputs.some(
              (inp) =>
                inp.assetId === resource.assetId &&
                inp.assetVersion === resource.assetVersion &&
                (inp.digest ?? '') === (resource.digest ?? ''),
            );
            if (!matched) fail('SATISFACTION_RESOURCE_MISMATCH', sq + '.resource');
            const resourceKind = one(sat.resourceKind, EXISTING_RESOURCE_KINDS, sq + '.resourceKind');
            if (!STAGE_RESOURCE_KINDS[st].includes(resourceKind))
              fail('INCOMPATIBLE_RESOURCE_SATISFACTION', sq + '.resourceKind');
            const trust = one(
              sat.trust,
              ['trusted', 'user_confirmed', 'approximate', 'untrusted', 'rejected'],
              sq + '.trust',
            );
            if (trust !== 'trusted' && trust !== 'user_confirmed')
              fail('UNTRUSTED_RESOURCE_SATISFACTION', sq + '.trust');
            id(sat.evidenceRef, sq + '.evidenceRef');
            const ranges = list(sat.ranges, sq + '.ranges', 100_000).map((rr, ri) => {
              rangeWithin(rr, sq + '.ranges.' + ri, cv, r.start, r.end);
              return rr as Range;
            });
            if (!ranges.length) fail('EMPTY_SATISFACTION_RANGES', sq + '.ranges');
            let lastEnd = r.start;
            for (const rr of [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)) {
              if (rr.start < lastEnd) fail('OVERLAPPING_SATISFACTION_RANGES', sq + '.ranges');
              lastEnd = rr.end;
            }
            return {
              resource,
              resourceKind,
              trust,
              evidenceRef: sat.evidenceRef as string,
              ranges,
            } as ExistingResourceSatisfaction;
          });
        }
        return {
          stage: st,
          necessity,
          evidenceKinds: kinds,
          ...(satisfiedBy ? { satisfiedBy } : {}),
          ...(skipped ? { skipped: true } : {}),
        } as StageRequirement;
      });
      if (seenStages.size !== stageNames.length)
        fail('STAGE_REQUIREMENTS_MISMATCH', p + '.stageRequirements');
    }
    const requirementsForCheck = stageRequirements ?? deriveStageRequirements(stageNames);
    let stageCoverage: StageCoverage[] | undefined;
    if (Object.hasOwn(o, 'stageCoverage')) {
      const seenCoverage = new Set<string>();
      stageCoverage = list(o.stageCoverage, p + '.stageCoverage', STAGES.length).map((x, i) => {
        const q = p + '.stageCoverage.' + i;
        const co = rec(x, q, ['stage', 'artifactRanges', 'existingRanges']);
        const st = one(co.stage, STAGES, q + '.stage');
        if (!stageNames.includes(st)) fail('STAGE_COVERAGE_UNKNOWN_STAGE', q + '.stage');
        if (seenCoverage.has(st)) fail('DUPLICATE_STAGE_COVERAGE', q + '.stage');
        seenCoverage.add(st);
        const readRanges = (w: unknown, wp: string) => {
          const ranges = list(w, wp, 100_000).map((rr, ri) => {
            rangeWithin(rr, wp + '.' + ri, cv, r.start, r.end);
            return rr as Range;
          });
          let lastEnd = r.start;
          for (const rr of [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)) {
            if (rr.start < lastEnd) fail('OVERLAPPING_STAGE_COVERAGE', wp);
            lastEnd = rr.end;
          }
          return ranges;
        };
        const artifactRanges = readRanges(co.artifactRanges, q + '.artifactRanges');
        const existingRanges = readRanges(co.existingRanges, q + '.existingRanges');
        const req = requirementsForCheck.find((rr) => rr.stage === st);
        const expectedExisting = mergeRanges((req?.satisfiedBy ?? []).flatMap((sat) => sat.ranges));
        const norm = (rs: readonly Range[]) =>
          JSON.stringify(
            [...rs]
              .sort((a, b) => a.start - b.start || a.end - b.end)
              .map((x) => [x.start, x.end]),
          );
        if (norm(existingRanges) !== norm(expectedExisting))
          fail('STAGE_COVERAGE_MISMATCH', q + '.existingRanges');
        return { stage: st, artifactRanges, existingRanges } as StageCoverage;
      });
    }
    const requirementCoverage = requiredStageCoverage({
      stages: stages as unknown as StageProgress[],
      range: r,
      stageRequirements: requirementsForCheck,
      stageCoverage: stageCoverage ?? [],
    });
    const state = one(o.state, WINDOW_STATES, p + '.state');
    const verified = Object.hasOwn(o, 'verifiedCoverage')
      ? list(o.verifiedCoverage, p + '.verifiedCoverage', 100_000).map((c, i) => {
          rangeWithin(c, p + '.verifiedCoverage.' + i, cv, r.start, r.end);
          return c as Range;
        })
      : undefined;
    if (verified) {
      let lastEnd = r.start;
      for (const rr of [...verified].sort((a, b) => a.start - b.start || a.end - b.end)) {
        if (rr.start < lastEnd) fail('OVERLAPPING_VERIFIED_RANGE', p + '.verifiedCoverage');
        lastEnd = rr.end;
      }
      const legacySnapshotShape =
        !Object.hasOwn(o, 'stageRequirements') && !Object.hasOwn(o, 'stageCoverage');
      if (!legacySnapshotShape) {
        const norm = (rs: readonly Range[]) =>
          JSON.stringify(
            [...rs]
              .sort((a, b) => a.start - b.start || a.end - b.end)
              .map((x) => [x.start, x.end]),
          );
        if (norm(verified) !== norm(requirementCoverage))
          fail('VERIFIED_COVERAGE_MISMATCH', p + '.verifiedCoverage');
      }
    }
    if (state === 'queued' && stages.some((s) => s.status !== 'pending')) fail('INVALID_WINDOW_STATE', p + '.state');
    if (state === 'running' && stages.some((s) => s.status === 'cancelled' || s.status === 'failed'))
      fail('INVALID_WINDOW_STATE', p + '.state');
    if (state === 'running' && !stages.some((s) => s.status === 'running')) fail('INVALID_WINDOW_STATE', p + '.state');
    if (state === 'paused' && stages.some((s) => s.status === 'running')) fail('INVALID_WINDOW_STATE', p + '.state');
    if (state === 'complete') {
      if (!coverageCovers(requirementCoverage, r)) fail('UNVERIFIED_COMPLETION', p + '.stageCoverage');
    }
    if (state === 'partial' && !stages.some((s) => s.status === 'done'))
      fail('INVALID_WINDOW_STATE', p + '.state');
    if (state === 'failed' && !(Object.hasOwn(o, 'failureReason') || stages.some((s) => s.status === 'failed')))
      fail('MISSING_FAILURE_REASON', p + '.failureReason');
    opt(o, 'resumeToken', id, p);
    opt(o, 'failureReason', id, p);
    opt(o, 'verificationPending', bool, p);
    if (state === 'complete' && o.verificationPending === true)
      fail('INVALID_WINDOW_STATE', p + '.verificationPending');
    if (Object.hasOwn(o, 'languages')) {
      const langs = rec(o.languages, p + '.languages', ['source', 'target', 'native']);
      lang(langs.source, p + '.languages.source');
      lang(langs.target, p + '.languages.target');
      lang(langs.native, p + '.languages.native');
    }
    const completed = list(o.completedRanges, p + '.completedRanges', 100_000).map((c, i) =>
      (rangeWithin(c, p + '.completedRanges.' + i, cv, r.start, r.end), c),
    );
    let lastEnd = r.start;
    for (const c of [...completed].sort((a, b) => (a as Range).start - (b as Range).start)) {
      const rr = c as Range;
      if (rr.start < lastEnd) fail('OVERLAPPING_COMPLETED_RANGE', p + '.completedRanges');
      lastEnd = rr.end;
    }
  });
}

export function validateProcessingArtifact(x: unknown): Result<ProcessingArtifact> {
  return parse(x, (v) => {
    const p = 'artifact',
      o = rec(v, p, [
        'id', 'version', 'kind', 'contentVersionId', 'range', 'language', 'role', 'sourceRefs',
        'dependencies', 'serviceProfile', 'processingProfile', 'processorRef', 'paramsVersion',
        'promptRef', 'glossaryRef', 'voiceRef', 'modelRef', 'fingerprint', 'state', 'lineage',
        'manualEdit', 'alignmentState',
      ]);
    id(o.id, p + '.id');
    id(o.version, p + '.version');
    one(o.kind, ARTIFACT_KINDS, p + '.kind');
    const cv = id(o.contentVersionId, p + '.contentVersionId');
    const r = range(o.range, p + '.range');
    if (r.contentVersionId !== cv) fail('RANGE_VERSION_OR_BOUNDS', p + '.range');
    opt(o, 'language', lang, p);
    opt(o, 'role', (w, q) => one(w, ROLES, q), p);
    const sourceRefs = list(o.sourceRefs, p + '.sourceRefs', 64).map((s, i) =>
      sourceInputRef(s, p + '.sourceRefs.' + i),
    );
    if (!sourceRefs.length) fail('EMPTY_SOURCE_REFS', p + '.sourceRefs');
    const deps = list(o.dependencies, p + '.dependencies', 64).map((d, i) => {
      const q = p + '.dependencies.' + i,
        d_o = rec(d, q, ['artifactId', 'artifactVersion', 'fingerprint']);
      id(d_o.artifactId, q + '.artifactId');
      id(d_o.artifactVersion, q + '.artifactVersion');
      if (typeof d_o.fingerprint !== 'string' || !d_o.fingerprint.trim() || d_o.fingerprint.length > 4096)
        fail('INVALID_FINGERPRINT', q + '.fingerprint');
      return d_o;
    });
    unique(deps.map((d) => (d.artifactId as string) + '@' + d.artifactVersion), p + '.dependencies');
    if (Object.hasOwn(o, 'serviceProfile')) profileRef(o.serviceProfile, p + '.serviceProfile');
    profileRef(o.processingProfile, p + '.processingProfile');
    id(o.processorRef, p + '.processorRef');
    id(o.paramsVersion, p + '.paramsVersion');
    for (const k of ['promptRef', 'glossaryRef', 'voiceRef', 'modelRef']) opt(o, k, id, p);
    if (typeof o.fingerprint !== 'string' || !o.fingerprint.trim() || o.fingerprint.length > 4096)
      fail('INVALID_FINGERPRINT', p + '.fingerprint');
    one(o.state, ['ready', 'stale'], p + '.state');
    opt(o, 'manualEdit', bool, p);
    const lineageValid = validateSourceLineage(o.lineage);
    if (!lineageValid.ok)
      fail(lineageValid.error.code, p + '.lineage' + (lineageValid.error.path ? '.' + lineageValid.error.path : ''), lineageValid.error.detail);
    if (Object.hasOwn(o, 'alignmentState')) {
      one(
        o.alignmentState,
        ['trusted', 'approximate', 'audio_only', 'text_only', 'ambiguous', 'unalignable', 'user_confirmed'],
        p + '.alignmentState',
      );
    }
  });
}

export function validateReuseKeyInput(x: unknown): Result<ReuseKeyInput> {
  return parse(x, (v) => {
    const p = 'reuseKey',
      o = rec(v, p, [
        'kind', 'inputs', 'range', 'languagePair', 'targetLanguage', 'role', 'contextRefs', 'algorithm',
        'processorRef', 'paramsVersion', 'promptRef', 'glossaryRef', 'voiceRef', 'modelRef',
        'processingProfile', 'serviceProfile',
      ]);
    one(o.kind, ARTIFACT_KINDS, p + '.kind');
    const inputs = list(o.inputs, p + '.inputs', 64);
    if (!inputs.length) fail('EMPTY_INPUTS', p + '.inputs');
    inputs.forEach((i, ix) => {
      const q = p + '.inputs.' + ix,
        io = rec(i, q, ['ref', 'version', 'digest', 'range']);
      id(io.ref, q + '.ref');
      id(io.version, q + '.version');
      opt(io, 'digest', (w, wq) => {
        if (typeof w !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(w)) fail('INVALID_DIGEST', wq);
        return w;
      }, q);
      opt(io, 'range', (w, wq) => range(w, wq), q);
    });
    range(o.range, p + '.range');
    if (Object.hasOwn(o, 'languagePair')) {
      const lp = rec(o.languagePair, p + '.languagePair', ['source', 'target']);
      lang(lp.source, p + '.languagePair.source');
      lang(lp.target, p + '.languagePair.target');
    }
    opt(o, 'targetLanguage', lang, p);
    opt(o, 'role', (w, q) => one(w, ROLES, q), p);
    if (Object.hasOwn(o, 'contextRefs')) {
      const refs = list(o.contextRefs, p + '.contextRefs', 64).map((w, i) => id(w, p + '.contextRefs.' + i));
      unique(refs, p + '.contextRefs');
    }
    for (const k of ['algorithm', 'processorRef', 'paramsVersion']) id(o[k], p + '.' + k);
    for (const k of ['promptRef', 'glossaryRef', 'voiceRef', 'modelRef']) opt(o, k, id, p);
    if (Object.hasOwn(o, 'processingProfile')) profileRef(o.processingProfile, p + '.processingProfile');
    if (Object.hasOwn(o, 'serviceProfile')) profileRef(o.serviceProfile, p + '.serviceProfile');
  });
}
