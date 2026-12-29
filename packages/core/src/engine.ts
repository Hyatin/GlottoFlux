import { pathFor } from '@glottoflux/contracts';
import { leaf } from '@glottoflux/contracts';
import { descend, successor, spacing } from './hierarchy.ts';
import type {
  Checkpoint,
  Policy,
  Input,
  Session,
  SessionScheduler,
  SwitchRequest,
  AudioCommand,
  ExecutionToken,
  Job,
  Exposure,
  StoryLedgerEntry,
  DomainEvent,
  Range,
} from '@glottoflux/contracts';
import {
  canonical,
  validateSession,
  plausible,
  validateCheckpoint,
  validateSwitchRequest,
} from '@glottoflux/contracts';
import { Block, compile, first, preview, rate, type Book } from './plan.ts';

export type { Input, Session } from '@glottoflux/contracts';
type Gap = NonNullable<Checkpoint['gap']>;
export const scheduler: SessionScheduler = { transition: reduce };
export function initial(
  b: Book,
  p: Policy,
  journeyId: string,
  runId: string,
  start = 0,
  review = false,
): Session {
  compile(p, review);
  const cp: Checkpoint = {
    schemaVersion: 1,
    contextId: b.context.id,
    journeyId,
    journeyStart: start,
    storyCursor: start,
    revision: 0,
    runId,
    epoch: 0,
    activePolicy: p,
    status: 'ready',
    eventWatermark: 0,
    writerFence: 1,
  };
  if (!validateCheckpoint(cp, b.content.id, b.content.anchorCount).ok) throw new Block('INVALID_INITIAL');
  return {
    schemaVersion: 2,
    started: false,
    proofs: [],
    cp: structuredClone(cp),
    manifest: b.content.manifestDigest,
    context: structuredClone(b.context),
    continuous: true,
    sequence: 0,
    intent: 0,
    evidence: [],
  };
}
export function token(j: Job): ExecutionToken {
  const { runId, epoch, attemptId, logicalId, slice } = j;
  return { runId, epoch, attemptId, logicalId, digest: slice.digest };
}
function shape(p: Policy) {
  return canonical([
    p.hierarchy ?? null,
    p.grain,
    p.advancement,
    p.cycleCount,
    p.steps.map((s) => [s.id, s.selector, s.count]),
  ]);
}
function gapDepth(p: Policy, x: NonNullable<Checkpoint['cycle']>, k: Gap['kind']) {
  const frames = x.frames ?? [];
  if (k === 'repeat') return frames.length;
  if (k === 'step') return pathFor(p, x.stepIndex).filter((l) => l.lo < x.stepIndex).length;
  return (
    frames.findLastIndex((f, i) =>
      k === 'cycle' ? f.cycle > 0 : f.start > (frames[i - 1] ?? x.range).start,
    ) + 1
  );
}
export function effective(r: SwitchRequest) {
  return r.disposition === 'preserve_pending' ? 'next_cycle' : r.when;
}

export function reduce(b: Book, old: Session, input: Input) {
  const state = structuredClone(old),
    c = state.cp,
    n = b.content.anchorCount,
    v = b.content.id;
  if (!validateSession(old, b)) throw new Block('INCOMPATIBLE_CHECKPOINT');
  const events: DomainEvent[] = [],
    commands: AudioCommand[] = [],
    ledger: StoryLedgerEntry[] = [],
    exposures: Exposure[] = [];
  const id = () => canonical([c.journeyId, c.revision, c.eventWatermark]);
  const record = (kind: string, reason?: string) => {
    const sequence = ++c.eventWatermark;
    events.push({
      eventId: id(),
      journeyId: c.journeyId,
      sequence,
      runId: c.runId,
      epoch: c.epoch,
      contentVersionId: v,
      kind,
      ...(reason ? { reason } : {}),
      ...(kind === 'MEDIA_PROGRESS' && input.kind === 'media' ? { evidence: input.event } : {}),
    });
    return id();
  };
  c.revision++;
  let running = c.status === 'playing' || c.status === 'gap';
  // The committed input owns the device until the final command batch transfers it.
  const owner = old.cp.status === 'playing' ? old.cp.focus!.job : undefined;
  function checkFocus() {
    const f = c.focus;
    if (!f) return;
    const x = c.cycle;
    if (
      !x ||
      f.job.stepId !== c.activePolicy.steps[x.stepIndex]?.id ||
      x.cycleIndex !== f.job.cycleIndex ||
      x.repeatIndex !== f.job.repeatIndex ||
      canonical(leaf(x)) !== canonical(f.job.groupRange) ||
      (f.confirmedMediaMs > f.job.slice.startMs && !state.evidence.length && !state.prefix)
    )
      throw new Block('INCONSISTENT_FOCUS');
    const step = c.activePolicy.steps[x.stepIndex]!;
    const data = first(b, step.selector, { ...leaf(x), start: f.job.slice.range.start });
    if (
      state.proofs.some(
        (x) =>
          x.exposure.representationId !== data.r.id || x.exposure.representationVersion !== data.r.version,
      ) ||
      canonical(data.slice) !== canonical(f.job.slice)
    )
      throw new Block('ASSET_MISMATCH');
    return data.r;
  }
  function start() {
    if (c.gap) {
      c.status = running ? 'gap' : 'paused';
      return;
    }
    if (!c.focus) {
      c.status = c.storyCursor === n ? 'finished' : 'paused';
      return;
    }
    c.status = running ? 'playing' : 'paused';
    if (!running) return;
    const job = { ...c.focus.job, attemptId: id(), epoch: c.epoch, runId: c.runId };
    state.started = false;
    delete state.buffering;
    state.sequence = 0;
    c.focus = { ...c.focus, job };
    const t = token(job);
    commands.push({ kind: 'load', token: t, slice: job.slice, rate: job.rate });
    if (c.focus.confirmedMediaMs !== job.slice.startMs)
      commands.push({ kind: 'seek', token: t, mediaMs: c.focus.confirmedMediaMs });
    commands.push({ kind: 'play', token: t });
  }
  function prepare(at: number) {
    const p = c.activePolicy,
      x = c.cycle!,
      s = p.steps[x.stepIndex]!,
      plan = compile(p, true);
    const { slice } = first(b, s.selector, { ...leaf(x), start: at });
    const job: Job = {
      logicalId: canonical([
        c.journeyId,
        c.epoch,
        ...(x.frames?.map((z) => [z.start, z.cycle]) ?? []),
        x.range.start,
        x.cycleIndex,
        x.stepIndex,
        x.repeatIndex,
        at,
      ]),
      attemptId: id(),
      epoch: c.epoch,
      runId: c.runId,
      policyRevision: p.revision,
      groupRange: leaf(x),
      stepId: s.id,
      cycleIndex: x.cycleIndex,
      repeatIndex: x.repeatIndex,
      slice,
      primary: s.id === plan.id && !x.repeatIndex && !x.cycleIndex && !x.frames?.some((z) => z.cycle),
      rate: rate(p, s),
    };
    c.focus = { job, confirmedMediaMs: slice.startMs };
  }
  function wait(kind: Gap['kind'], depth = 0) {
    const totalMs = spacing(c.activePolicy, kind, c.cycle!.stepIndex, depth);
    if (totalMs) {
      c.gap = { kind, totalMs, remainingMs: totalMs };
      record('GAP_STARTED', kind);
    }
  }
  function group(request?: SwitchRequest, unit = false) {
    const p = request?.policy ?? c.activePolicy,
      f = c.storyCursor,
      prior = c.focus;
    let range: Range | undefined;
    if (f < n) {
      try {
        const result = preview(b, p, f, request?.approvedReplayPrefix, !request);
        if (result.failures.length) state.problem = result;
        else {
          range = result.actual;
          state.deviationMs = result.deviationMs;
        }
      } catch (e) {
        if (!(e instanceof Block)) throw e;
        state.problem = e.message;
      }
      if (!range) {
        c.status = 'blocked';
        state.boundaryBlocked = !!request;
        record('ASSET_MISSING');
        return;
      }
    }
    if (request) {
      if (c.cycle) record('OBLIGATIONS_CANCELED', request.id);
      c.activePolicy = p;
      c.epoch++;
      delete c.pending;
      record('POLICY_APPLIED', request.id);
    }
    delete state.problem;
    delete state.boundaryBlocked;
    delete state.resumeAt;
    delete c.gap;
    delete c.focus;
    delete c.cycle;
    const evidence = state.evidence,
      proofs = state.proofs,
      prefix = state.prefix;
    state.proofs = [];
    delete state.prefix;
    state.evidence = [];
    if (!range) {
      c.status = 'finished';
      return;
    }
    c.cycle = {
      ...(p.hierarchy ? { frames: descend(b, p, range, 0) } : {}),
      range,
      cycleIndex: 0,
      stepIndex: 0,
      repeatIndex: 0,
      sliceIndex: 0,
    };
    prepare(range.start);
    const next = (c as Checkpoint).focus!;
    if (range.start < f) record('REPLAY_PREFIX');
    if (prior && prior.confirmedMediaMs > prior.job.slice.startMs) {
      if (
        prior.job.primary &&
        next.job.primary &&
        canonical(prior.job.slice) === canonical(next.job.slice) &&
        old.cp.activePolicy.steps[old.cp.cycle!.stepIndex]!.selector.role === p.steps[0]!.selector.role
      ) {
        c.focus = { ...next, confirmedMediaMs: prior.confirmedMediaMs };
        state.evidence = evidence;
        state.proofs = proofs;
        if (prefix) state.prefix = prefix;
      } else record('SAFE_REPLAY');
    }
    if (unit) wait('unit');
    start();
  }
  function advance(end: number) {
    const x = { ...c.cycle! },
      p = c.activePolicy;
    delete c.focus;
    let gap: Gap['kind'] | undefined,
      depth = x.frames?.length ?? 0;
    if (end < leaf(x).end) x.sliceIndex++;
    else {
      record('STEP_COMPLETED');
      x.sliceIndex = 0;
      if (++x.repeatIndex < p.steps[x.stepIndex]!.count) gap = 'repeat';
      else {
        x.repeatIndex = 0;
        const next = successor(b, p, x);
        if (next) {
          gap = next.kind;
          depth = next.d;
          x.stepIndex = next.stepIndex;
          if (p.hierarchy) x.frames = next.frames;
          if (!depth && gap === 'cycle') x.cycleIndex++;
        } else {
          delete c.cycle;
          // An isolated review has no successor on the story timeline.
          if (p.advancement.kind === 'review_only') {
            c.status = 'paused';
            return;
          }
          if (!state.continuous && b.structures.some((s) => s.kind === 'chapter' && s.range.end === end))
            running = false;
          group(c.pending, true);
          return;
        }
      }
    }
    c.cycle = x;
    state.resumeAt = gap ? leaf(x).start : end;
    if (c.pending && effective(c.pending) === 'next_anchor') {
      group(c.pending);
      // Retain the old delay only when preflight failed and the user may resume the old plan.
      if (state.boundaryBlocked && gap) wait(gap, depth);
    } else {
      if (gap) wait(gap, depth);
      resume();
    }
  }
  function resume() {
    try {
      prepare(state.resumeAt!);
    } catch (e) {
      if (!(e instanceof Block)) throw e;
      c.status = 'blocked';
      state.problem = e.message;
      record('ASSET_MISSING', e.message);
      return;
    }
    delete state.resumeAt;
    delete state.problem;
    start();
  }
  function disposition(range: Range, kind: StoryLedgerEntry['disposition'], ids: string[]) {
    if (range.start !== c.storyCursor || range.end <= range.start) throw new Block('NON_CONTIGUOUS');
    ledger.push({
      id: record(kind === 'explicit_skip' ? 'SEEK_EXPLICIT' : 'ANCHOR_COMPLETED'),
      journeyId: c.journeyId,
      range,
      disposition: kind,
      evidenceEventIds: ids,
      policyRevision: c.activePolicy.revision,
    });
    c.storyCursor = range.end;
  }
  switch (input.kind) {
    case 'continuous':
      state.continuous = input.enabled;
      record('CONTINUOUS_CHANGED');
      break;
    case 'restore': {
      if (input.runId === c.runId) throw new Block('STALE_RUN');
      checkFocus();
      c.runId = input.runId;
      c.epoch++;
      if (c.focus)
        c.focus = {
          ...c.focus,
          job: {
            ...c.focus.job,
            runId: c.runId,
            epoch: c.epoch,
            ...(input.freshAttempt ? { attemptId: id() } : {}),
          },
        };
      c.status = 'paused';
      record('RESTORED');
      break;
    }
    case 'play':
    case 'retry': {
      if (running) throw new Block('ALREADY_RUNNING');
      running = input.kind === 'play';
      record('PLAY_REQUESTED');
      if (state.boundaryBlocked && c.pending) group(c.pending);
      else if (state.resumeAt !== undefined) resume();
      else if (!c.focus) group();
      else {
        checkFocus();
        start();
      }
      break;
    }
    case 'pause':
      c.status = 'paused';
      record('PAUSED');
      break;
    case 'elapsed': {
      if (
        c.status !== 'gap' ||
        input.revision !== old.cp.revision ||
        !Number.isSafeInteger(input.ms) ||
        input.ms <= 0
      )
        throw new Block('STALE_TIMER');
      const g = c.gap!,
        remainingMs = Math.max(0, g.remainingMs - input.ms);
      if (remainingMs) c.gap = { ...g, remainingMs };
      else {
        delete c.gap;
        record('GAP_ENDED');
        start();
      }
      break;
    }
    case 'cancel':
      if (c.pending?.id !== input.id) throw new Block('UNKNOWN_REQUEST');
      delete c.pending;
      delete state.boundaryBlocked;
      delete state.problem;
      if (c.status === 'blocked') c.status = 'paused';
      record('POLICY_CANCELED', input.id);
      break;
    case 'policy_request': {
      const parsed = validateSwitchRequest(input.request, v, n);
      if (!parsed.ok) throw new Block(parsed.error.code);
      const r = parsed.value,
        p = r.policy;
      compile(p);
      for (const saved of [c.activePolicy, c.pending?.policy]) {
        if (saved && saved.id === p.id && saved.revision === p.revision && canonical(saved) !== canonical(p))
          throw new Block('POLICY_VERSION_CONFLICT');
      }
      if (r.requestSequence <= state.intent) throw new Block('STALE_INTENT');
      state.intent = r.requestSequence;
      if (c.pending) record('POLICY_CANCELED', c.pending.id);
      delete state.boundaryBlocked;
      delete state.problem;
      c.pending = r;
      record('POLICY_REQUESTED', r.id);
      const when = effective(r);
      if (when === 'now' && shape(p) === shape(c.activePolicy) && c.focus && !r.approvedReplayPrefix) {
        checkFocus();
        c.activePolicy = p;
        delete c.pending;
        delete state.problem;
        delete state.boundaryBlocked;
        const i = c.cycle!.stepIndex,
          j = { ...c.focus.job, rate: rate(p, p.steps[i]!), policyRevision: p.revision };
        c.focus = { ...c.focus, job: j };
        if (c.status === 'playing') {
          state.started = false;
          commands.push({ kind: 'rate', token: token(j), rate: j.rate });
        }
        if (c.gap) {
          const g = c.gap,
            totalMs = spacing(p, g.kind, i, gapDepth(p, c.cycle!, g.kind)),
            remainingMs = Math.max(0, totalMs - g.totalMs + g.remainingMs);
          if (remainingMs) c.gap = { ...g, totalMs, remainingMs };
          else {
            delete c.gap;
            record('GAP_ENDED');
            start();
          }
        }
        record('POLICY_APPLIED', r.id);
      } else if (
        !c.cycle ||
        when === 'now' ||
        (when === 'next_anchor' && c.status !== 'playing') ||
        (c.gap?.kind === 'unit' && !c.cycle?.frames?.some((z) => z.start !== c.cycle!.range.start))
      )
        group(r);
      break;
    }
    case 'seek_explicit': {
      if (
        !Number.isSafeInteger(input.ordinal) ||
        input.ordinal <= c.storyCursor ||
        input.ordinal > n ||
        !input.reason.trim()
      )
        throw new Block('NEW_JOURNEY_OR_INVALID_SEEK');

      c.epoch++;
      delete c.pending;
      delete c.focus;
      delete c.cycle;
      delete c.gap;
      delete state.resumeAt;
      delete state.boundaryBlocked;
      state.evidence = [];
      state.proofs = [];
      delete state.prefix;
      disposition({ contentVersionId: v, start: c.storyCursor, end: input.ordinal }, 'explicit_skip', []);
      group();
      break;
    }
    case 'media': {
      const e = input.event,
        f = c.focus;
      if (
        !f ||
        c.status !== 'playing' ||
        !Number.isSafeInteger(e.sequence) ||
        e.sequence <= state.sequence ||
        Object.entries(token(f.job)).some(([k, x]) => e.token[k as keyof ExecutionToken] !== x)
      )
        throw new Block('STALE_CALLBACK');
      state.sequence = e.sequence;
      if (e.kind === 'started' || e.kind === 'buffering') {
        if (e.kind === 'started' && e.mediaMs !== f.confirmedMediaMs) throw new Block('START_OFFSET');
        state.started = e.kind === 'started';
        state.buffering = e.kind === 'buffering';
        record(e.kind === 'started' ? 'PLAY_STARTED' : 'BUFFERING');
        break;
      }
      if (e.kind !== 'progress') {
        c.status = e.kind === 'failed' && e.code === 'ASSET_MISSING' ? 'blocked' : 'error';
        record('PLAYBACK_FAILED', e.kind);
        break;
      }
      const j = f.job,
        a = j.slice;
      if (
        !state.started ||
        !plausible(e.fromMs, e.toMs, e.effectiveWallMs, j.rate) ||
        state.buffering ||
        e.fromMs !== f.confirmedMediaMs ||
        !Number.isSafeInteger(e.toMs) ||
        e.toMs <= e.fromMs ||
        e.toMs > a.endMs ||
        !Number.isSafeInteger(e.effectiveWallMs) ||
        e.effectiveWallMs <= 0
      )
        throw new Block('INVALID_EVIDENCE');
      // Bound cumulative rounding error as well as each sample.
      let expected = (state.prefix?.expected ?? 0) + (e.toMs - e.fromMs) / j.rate,
        observed = (state.prefix?.wall ?? 0) + e.effectiveWallMs;
      for (const proof of state.proofs) {
        expected += (proof.exposure.endMs - proof.exposure.startMs) / proof.rate;
        observed += proof.exposure.effectiveWallMs;
      }
      if (Math.abs(observed - expected) > 2 + 0.05 * expected) throw new Block('INVALID_EVIDENCE');
      const r = checkFocus()!,
        eventId = record('MEDIA_PROGRESS');
      exposures.push({
        id: eventId,
        journeyId: c.journeyId,
        attemptId: j.attemptId,
        representationId: r.id,
        representationVersion: r.version,
        role: r.role,
        assetDigest: a.digest,
        startMs: e.fromMs,
        endMs: e.toMs,
        effectiveWallMs: e.effectiveWallMs,
        review: !j.primary || a.range.end <= c.storyCursor,
      });
      state.evidence.push(eventId);
      state.proofs.push({
        event: structuredClone(events.at(-1)!),
        exposure: structuredClone(exposures.at(-1)!),
        rate: j.rate,
      });
      c.focus = { job: j, confirmedMediaMs: e.toMs };
      if (e.toMs === a.endMs) {
        if (j.primary && a.range.start > c.storyCursor) throw new Block('NON_CONTIGUOUS');
        if (j.primary && a.range.end > c.storyCursor) {
          const selected = compile(c.activePolicy).disposition;
          if (selected === 'review_only') throw new Block('REVIEW_ONLY');
          disposition({ ...a.range, start: c.storyCursor }, selected, state.evidence);
        }
        state.evidence = [];
        state.proofs = [];
        delete state.prefix;
        advance(a.range.end);
      }
      break;
    }
  }
  if (c.status !== 'playing') {
    state.started = false;
    delete state.buffering;
  }
  const next = c.status === 'playing' ? c.focus!.job : undefined;
  if (owner && next?.attemptId !== owner.attemptId) {
    const from = owner.slice,
      to = next?.slice;
    if (
      next &&
      to &&
      next.epoch === owner.epoch &&
      input.kind === 'media' &&
      input.event.kind === 'progress' &&
      input.event.toMs === from.endMs &&
      from.assetId === to.assetId &&
      from.assetVersion === to.assetVersion &&
      from.digest === to.digest &&
      from.endMs === to.startMs &&
      from.range.end === to.range.start
    ) {
      commands.splice(0, commands.length, {
        kind: 'handoff',
        previous: token(owner),
        token: token(next),
        slice: to,
        rate: next.rate,
      });
    } else commands.unshift({ kind: 'stop', token: token(owner) });
  }
  record('CHECKPOINT_SAVED');
  if (!validateSession(state, b)) throw new Block('INVALID_SESSION');
  return { state, commands, events, ledger, exposures };
}

// Explicit reread forks a journey. Retain the prior journey and its exposure history.
export function reread(b: Book, previous: Session, ordinal: number, journeyId: string, runId: string) {
  const c = previous.cp;
  if (
    ordinal > c.storyCursor ||
    c.journeyId === journeyId ||
    c.runId === runId ||
    previous.manifest !== b.content.manifestDigest
  )
    throw new Block('INVALID_REREAD');
  const state = initial(b, c.activePolicy, journeyId, runId, ordinal);
  state.cp.status = 'paused';
  state.cp.eventWatermark = 1;
  const event: DomainEvent = {
    kind: 'SEEK_EXPLICIT',
    eventId: canonical([journeyId, 0, 1]),
    journeyId,
    sequence: 1,
    runId,
    epoch: 0,
    contentVersionId: b.content.id,
    reason: 'reread',
  };
  return { state, event, previousJourneyId: c.journeyId };
}
export function coverage(rows: readonly Exposure[]) {
  const streams = new Map<string, Exposure[]>();
  let wallMs = 0,
    totalMs = 0,
    uniqueMs = 0;
  for (const x of rows) {
    const key = canonical([x.role, x.representationId, x.representationVersion, x.assetDigest]);
    const stream = streams.get(key) ?? [];
    stream.push(x);
    streams.set(key, stream);
    wallMs += x.effectiveWallMs;
    totalMs += x.endMs - x.startMs;
  }
  for (const stream of streams.values()) {
    let end = 0;
    for (const x of stream.sort((a, b) => a.startMs - b.startMs)) {
      uniqueMs += Math.max(0, x.endMs - Math.max(end, x.startMs));
      end = Math.max(end, x.endMs);
    }
  }
  return { wallMs, uniqueMs, repeatedMs: totalMs - uniqueMs };
}
