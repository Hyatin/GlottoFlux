import { pathFor } from '@glottoflux/contracts';
import type {
  Book,
  Grain,
  Policy,
  Range,
  Selector,
  Resolution,
  StrategyNode,
  Step,
} from '@glottoflux/contracts';
import { validateRange, validateStrategyTree } from '@glottoflux/contracts';
import {
  matchingRepresentations,
  resolveSelectorTrack,
  selectAssetForRepresentation,
} from '@glottoflux/contracts';
import { selectPrimary } from './index.ts';

export type { Book } from '@glottoflux/contracts';
export class Block extends Error {
  constructor(
    message: string,
    readonly requested?: Range,
    readonly candidate?: Range,
  ) {
    super(message);
  }
}
export function compile(p: Policy, review = false) {
  const primary = selectPrimary(p);
  if (!primary.ok) throw new Block(primary.error.code);
  const id = primary.value.stepId;
  if (!id && !review) throw new Block('REVIEW_ONLY');
  function branch(lo: number, hi: number, d: number, grain: Grain, count: number): StrategyNode {
    const children: StrategyNode[] = [];
    for (let i = lo; i < hi;) {
      const l = pathFor(p, i)[d];
      if (l) {
        children.push(branch(i, l.hi, d + 1, l.grain, l.cycles));
        i = l.hi;
      } else {
        const step = p.steps[i++]!;
        children.push({
          kind: 'repeat',
          gap: 'repeat',
          count: step.count,
          child: { kind: 'play', step, intent: step.id === id ? 'primary_candidate' : 'nonadvancing' },
        });
      }
    }
    return {
      kind: 'partition',
      grain,
      child: { kind: 'repeat', gap: 'cycle', count, child: { kind: 'sequence', children } },
    };
  }
  const tree = branch(0, p.steps.length, 0, p.grain, p.cycleCount);
  if (!p.hierarchy) {
    const check = validateStrategyTree(tree);
    if (!check.ok) throw new Block(check.error.code);
  }
  return { tree, id, disposition: primary.value.disposition };
}
export function rate(p: Policy, s: Step) {
  return s.rate ?? (s.selector.role === 'target_full' ? p.rates.target : p.rates.native) ?? p.rates.default;
}

// Resolve just one evidence block. Inputs come from verified immutable chapter manifests.
export function first(b: Book, s: Selector, q: Range) {
  const c = b.context;
  if (c.contentVersionId !== b.content.id || !validateRange(q, b.content.id, b.content.anchorCount).ok)
    throw new Block('incompatible', q);
  let trackVersion: string | undefined;
  if (s.role !== 'native_support') {
    const resolved = resolveSelectorTrack(b, s, q);
    if (!resolved.ok) throw new Block('incompatible', q);
    trackVersion = resolved.value.trackVersion;
  }
  let failure = new Block('missing_representation', q);
  const candidates = matchingRepresentations(b, s, q, trackVersion)
    .filter((r) => r.range.start <= q.start && r.range.end > q.start)
    .sort((a, z) => a.range.start - z.range.start || a.id.localeCompare(z.id));
  if (s.representationVersion !== undefined && !candidates.length) {
    const { representationVersion: _rv, ...restSelector } = s;
    void _rv;
    const anyVersion = matchingRepresentations(b, restSelector as Selector, q, trackVersion).filter(
      (r) => r.range.start <= q.start && r.range.end > q.start,
    );
    if (anyVersion.length) failure = new Block('incompatible', q);
  }
  for (const r of candidates) {
    if (
      r.quality !== 'reviewed' ||
      r.range.contentVersionId !== c.contentVersionId ||
      r.contextRanges.some((x) => x.end > q.end)
    ) {
      failure = new Block('incompatible', q);
      continue;
    }
    failure = new Block('missing_audio', q);
    const selected = selectAssetForRepresentation(b, r, s.media);
    if (!selected.ok) {
      failure = new Block('incompatible', q);
      continue;
    }
    const a = selected.value;
    if (!a) continue;
    // A timestamp cannot prove a semantic cut through a spanning or reordered text mapping.
    const cuts = a.boundaries
      .filter((x) => x.status === 'trusted')
      .filter(({ ordinal }) => {
        let right = false;
        for (const span of r.spans) {
          if (span.range.start >= ordinal) right = true;
          else if (right || span.range.end > ordinal) return false;
        }
        return true;
      });
    const lo = cuts.findLast((x) => x.ordinal <= q.start),
      hi = cuts.find((x) => x.ordinal > q.start);
    if (
      !lo ||
      !hi ||
      lo.ordinal !== q.start ||
      hi.ordinal > q.end ||
      hi.mediaMs <= lo.mediaMs ||
      hi.mediaMs > a.durationMs
    ) {
      failure = new Block(
        'unsafe_boundary',
        q,
        lo && hi ? { ...q, start: lo.ordinal, end: hi.ordinal } : undefined,
      );
      continue;
    }
    return {
      r,
      slice: {
        assetId: a.id,
        assetVersion: a.version,
        digest: a.mediaDigest,
        range: { ...q, end: hi.ordinal },
        startMs: lo.mediaMs,
        endMs: hi.mediaMs,
      },
    };
  }
  throw failure;
}
export function resolve(b: Book, s: Selector, q: Range): Resolution {
  const representations = [],
    slices = [];
  try {
    let start = q.start;
    do {
      const { r, slice } = first(b, s, { ...q, start });
      representations.push(r);
      slices.push(slice);
      start = slice.range.end;
    } while (start < q.end);
    return { kind: 'ready', representations, slices };
  } catch (e) {
    if (!(e instanceof Block)) throw e;
    return {
      kind: e.message.startsWith('missing')
        ? 'missing'
        : e.message === 'unsafe_boundary'
          ? 'unsafe_boundary'
          : 'incompatible',
      reason: e.message,
      requested: q,
      ...(e.candidate ? { candidate: e.candidate } : {}),
    };
  }
}
export function partition(b: Book, start: number, g: Grain, limit = b.content.anchorCount) {
  const at = (kind: string, i: number) => {
    const x = b.structures.find((x) => x.kind === kind && x.range.start <= i && i < x.range.end);
    if (!x || x.range.contentVersionId !== b.content.id) throw new Block('missing_' + kind);
    return x.range.end;
  };
  const cap = Math.min(limit, at('chapter', start));
  const range = (end: number) => ({ contentVersionId: b.content.id, start, end: Math.min(end, cap) });
  if (g.kind === 'count') {
    if (!Number.isInteger(g.sentences) || g.sentences < 1 || g.sentences > 1000) throw new Block('COUNT');
    let i = start;
    for (let n = 0; n < g.sentences && i < cap; n++) i = at('sentence', i);
    return range(i);
  }
  if (g.kind !== 'duration') return range(at(g.kind, start));
  if (!Number.isInteger(g.targetMs) || g.targetMs < 1000 || g.targetMs > 3600000) throw new Block('DURATION');
  let ms = 0,
    i = start,
    best = start,
    diff = Infinity,
    strength = 0;
  while (i < cap) {
    const { slice } = first(b, { role: 'target_full' }, { ...range(cap), start: i });
    ms += slice.endMs - slice.startMs;
    i = slice.range.end;
    const score = b.structures.reduce(
      (n, x) =>
        x.range.end === i
          ? Math.max(n, x.kind === 'paragraph' ? 3 : x.kind === 'sentence' ? 2 : x.kind === 'phrase' ? 1 : 0)
          : n,
      0,
    );
    if (!score && i !== cap) continue;
    const d = Math.abs(ms - g.targetMs);
    if (d < diff || (d === diff && score > strength)) {
      best = i;
      diff = d;
      strength = score;
    }
    if (ms >= g.targetMs) break;
  }
  return range(best);
}
export function preview(b: Book, p: Policy, f: number, prefix?: Range, review = false) {
  compile(p, review);
  const requested = partition(b, f, p.grain);
  if (
    prefix &&
    (prefix.end !== f ||
      prefix.start >= f ||
      prefix.contentVersionId !== requested.contentVersionId ||
      partition(b, prefix.start, { kind: 'chapter' }).end <= f)
  )
    throw new Block('INVALID_PREFIX');
  const actual = prefix ? { ...requested, start: prefix.start } : requested;
  const failures = [];
  for (const [i, s] of p.steps.entries()) {
    try {
      const path = pathFor(p, i);
      function visit(r: Range, d: number) {
        let start = r.start;
        while (start < r.end) {
          const q = path[d]
            ? partition(b, start, path[d]!.grain, r.end)
            : first(b, s.selector, { ...r, start }).slice.range;
          if (q.end <= start) throw new Block('EMPTY_CHILD');
          if (path[d]) visit(q, d + 1);
          start = q.end;
        }
      }
      visit(actual, 0);
    } catch (e) {
      if (!(e instanceof Block)) throw e;
      failures.push({ step: s.id, reason: e.message, candidate: e.candidate });
    }
  }
  let deviationMs = 0;
  if (p.grain.kind === 'duration') {
    deviationMs = -p.grain.targetMs;
    let start = f;
    while (start < requested.end) {
      const { slice } = first(b, { role: 'target_full' }, { ...requested, start });
      deviationMs += slice.endMs - slice.startMs;
      start = slice.range.end;
    }
  }
  return { requested, actual, failures, deviationMs };
}

// Navigation is a preview only. A host must explicitly request a skip or a new journey.
export function navigation(b: Book, p: Policy, at: number) {
  compile(p);
  const n = b.content.anchorCount;
  if (!Number.isSafeInteger(at) || at < 0 || at > n) throw new Block('INVALID_POSITION');
  const chapter = b.structures.find(
    (s) => s.kind === 'chapter' && s.range.start <= Math.min(at, n - 1) && Math.min(at, n - 1) < s.range.end,
  )?.range;
  if (!chapter) throw new Block('missing_chapter');
  let previous: Range | undefined;
  if (at > 0) {
    const parent = b.structures.find((s) => s.kind === 'chapter' && s.range.start < at && at <= s.range.end);
    if (!parent) throw new Block('missing_previous_chapter');
    let i = parent.range.start;
    while (i < at) {
      previous = partition(b, i, p.grain);
      i = previous.end;
    }
  }
  return {
    chapter,
    bookFraction: at / n,
    chapterFraction: (at - chapter.start) / (chapter.end - chapter.start),
    previous,
    current: at < n ? partition(b, at, p.grain) : undefined,
  };
}
