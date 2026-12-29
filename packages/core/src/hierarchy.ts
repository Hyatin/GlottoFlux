import {
  pathFor,
  type Policy,
  type Range,
  type Frame,
  type Book,
  type Checkpoint,
} from '@glottoflux/contracts';
import { Block, partition } from './plan.ts';
type Kind = NonNullable<Checkpoint['gap']>['kind'];
export function spacing(p: Policy, k: Kind, next: number, depth: number) {
  const key = `${k}GapMs` as const;
  if (k === 'step' && p.steps[next - 1]?.gapAfterMs !== undefined) return p.steps[next - 1]!.gapAfterMs!;
  if (k === 'repeat' && p.steps[next]?.repeatGapMs !== undefined) return p.steps[next]!.repeatGapMs!;
  return (
    pathFor(p, next)
      .slice(0, depth)
      .reverse()
      .find((x) => x[key] !== undefined)?.[key] ?? p[key]
  );
}
export function descend(b: Book, p: Policy, r: Range, i: number, keep: Frame[] = [], from?: number) {
  const frames = keep.slice();
  for (const layer of pathFor(p, i).slice(frames.length)) {
    const parent = frames.at(-1) ?? r,
      start = from ?? parent.start;
    const { end } = partition(b, start, layer.grain, parent.end);
    if (end <= start) throw new Block('EMPTY_CHILD');
    frames.push({ start, end, cycle: 0 });
    from = undefined;
  }
  return frames;
}
export function verifyStack(b: Book, p: Policy, x: NonNullable<Checkpoint['cycle']>) {
  let parent = x.range;
  for (const [d, f] of (x.frames ?? []).entries()) {
    const layer = pathFor(p, x.stepIndex)[d]!;
    let pos = parent.start;
    while (pos < f.start) {
      const n = partition(b, pos, layer.grain, parent.end).end;
      if (n <= pos) throw new Block('INVALID_FRAME');
      pos = n;
    }
    if (pos !== f.start || partition(b, pos, layer.grain, parent.end).end !== f.end)
      throw new Block('INVALID_FRAME');
    parent = { ...parent, start: f.start, end: f.end };
  }
}
// Only visit a successor. Ascend completed levels without appending delays.
export function successor(b: Book, p: Policy, x: NonNullable<Checkpoint['cycle']>) {
  const path = pathFor(p, x.stepIndex),
    frames = x.frames ?? [];
  for (let d = frames.length; d > 0; d--) {
    const l = path[d - 1]!,
      f = frames[d - 1]!,
      parent = frames[d - 2] ?? x.range;
    if (x.stepIndex + 1 < l.hi)
      return {
        stepIndex: x.stepIndex + 1,
        frames: descend(b, p, x.range, x.stepIndex + 1, frames.slice(0, d)),
        kind: 'step' as const,
        d,
      };
    if (f.cycle + 1 < l.cycles)
      return {
        stepIndex: l.lo,
        frames: descend(b, p, x.range, l.lo, [...frames.slice(0, d - 1), { ...f, cycle: f.cycle + 1 }]),
        kind: 'cycle' as const,
        d,
      };
    if (f.end < parent.end)
      return {
        stepIndex: l.lo,
        frames: descend(b, p, x.range, l.lo, frames.slice(0, d - 1), f.end),
        kind: 'unit' as const,
        d,
      };
  }
  const i = x.stepIndex + 1;
  if (i < p.steps.length)
    return { stepIndex: i, frames: descend(b, p, x.range, i), kind: 'step' as const, d: 0 };
  if (x.cycleIndex + 1 < p.cycleCount)
    return { stepIndex: 0, frames: descend(b, p, x.range, 0), kind: 'cycle' as const, d: 0 };
}

import { compile, first, rate } from './plan.ts';
// Fold complete repetitions arithmetically. Calculate both the original and the
// unplayed duration in one traversal so that later cycles include earlier leaves.
export function estimate(b: Book, p: Policy, at: number, c?: Checkpoint) {
  try {
    compile(p);
    let budget = 2048;
    const x = c?.cycle;
    const root = x?.range ?? partition(b, at, p.grain);
    let unit = 0;
    function fold(r: Range, lo: number, hi: number, d: number, cycles: number, current: boolean) {
      let full = 0,
        left = 0;
      const idx = current && x ? x.stepIndex : lo;
      for (let i = lo; i < hi;) {
        const l = pathFor(p, i)[d],
          end = l?.hi ?? i + 1,
          active = current && idx >= i && idx < end;
        const step = p.steps[i]!;
        if (i > lo) {
          const gap = spacing(p, 'step', i, d);
          full += gap;
          if (i > idx) left += gap;
        }
        if (l) {
          const frame = active ? x?.frames?.[d] : undefined;
          for (let a = r.start; a < r.end;) {
            if (--budget < 0) throw Error();
            const sub = partition(b, a, l.grain, r.end);
            const row = fold(sub, i, end, d + 1, l.cycles, active && a === (frame?.start ?? r.start));
            const gap = a === r.start ? 0 : spacing(p, 'unit', i, d + 1);
            full += gap + row.full;
            if (idx < i || (active && a > (frame?.start ?? r.start))) left += gap + row.full;
            else if ((active && frame?.start === a) || (active && !frame && a === r.start)) left += row.left;
            a = sub.end;
          }
        } else {
          let ms = 0,
            done = 0;
          for (let a = r.start; a < r.end;) {
            if (--budget < 0) throw Error();
            const { slice } = first(b, step.selector, { ...r, start: a });
            ms += (slice.endMs - slice.startMs) / rate(p, step);
            if (active && x) {
              if (slice.range.start < (c?.focus?.job.slice.range.start ?? r.start)) done = ms;
              else if (c?.focus && slice.range.start === c.focus.job.slice.range.start)
                done += (c.focus.confirmedMediaMs - slice.startMs) / rate(p, step);
            }
            a = slice.range.end;
          }
          const gap = spacing(p, 'repeat', i, d),
            total = ms * step.count + gap * (step.count - 1);
          full += total;
          if (i >= idx) left += total;
          if (active) {
            unit = ms - done;
            left -= done + (x?.repeatIndex ?? 0) * (ms + gap);
          }
        }
        i = end;
      }
      const gap = spacing(p, 'cycle', lo, d),
        cycle = current && x ? (d ? x.frames![d - 1]!.cycle : x.cycleIndex) : 0;
      return { full: full * cycles + gap * (cycles - 1), left: left + (full + gap) * (cycles - cycle - 1) };
    }
    const group = fold(root, 0, p.steps.length, 0, p.cycleCount, true).left + (c?.gap?.remainingMs ?? 0);
    if (!Number.isSafeInteger(Math.ceil(group))) return;
    let chapter = group;
    try {
      const cap = partition(b, root.start, { kind: 'chapter' }).end;
      for (let a = root.end; a < cap;) {
        const r = partition(b, a, p.grain);
        chapter += p.unitGapMs + fold(r, 0, p.steps.length, 0, p.cycleCount, false).full;
        a = r.end;
      }
      if (Number.isSafeInteger(Math.ceil(chapter))) return { unit, group, chapter };
    } catch {
      /* the rest of the chapter may not be resident */
    }
    return { unit, group };
  } catch {
    return;
  }
}
