import type { Book as ContentManifest } from '@glottoflux/core';
import type { Range, Step } from '@glottoflux/contracts';
export function seconds(value: string) {
  if (value === '') return undefined;
  if (!/^\d+([.,]\d{1,3})?$/.test(value)) throw Error('seconds');
  const [a, b = ''] = value.split(/[.,]/);
  const n = Number(a) * 1000 + Number(b.padEnd(3, '0'));
  if (n > 60000) throw Error('seconds');
  return n;
}
export function clock(ms: number) {
  const s = Math.floor(ms / 1000),
    m = Math.floor(s / 60),
    pad = (n: number) => String(n).padStart(2, '0');
  return (m >= 60 ? Math.floor(m / 60) + ':' + pad(m % 60) : m) + ':' + pad(s % 60);
}
export function display(step: Step, repeat: number, rule: string, after: number, reveal: boolean) {
  const native = step.selector.role !== 'target_full',
    tap = step.display ? step.display === 'tap' : rule === 'tap';
  const visible = tap
    ? reveal
    : step.display
      ? ['both', 'native'].includes(step.display)
      : rule === 'always' ||
        (rule !== 'never' &&
          (native ||
            ((rule === 'first' || rule === 'after') && repeat + 1 >= (rule === 'first' ? 2 : after))));
  return { target: step.display !== 'none' && step.display !== 'native', native: visible, tap };
}
export function floorIndex(a: number[], n: number) {
  let l = 0,
    h = a.length;
  while (l < h) {
    const mid = (l + h) >>> 1;
    if (a[mid]! <= n) l = mid + 1;
    else h = mid;
  }
  return Math.max(0, l - 1);
}
export function reference(book: ContentManifest, r: Range) {
  const edges = new Map<number, [number, number]>();
  const reps = new Map(
    book.representations
      .filter(
        (x) =>
          x.role === 'target_full' &&
          x.kind === 'full' &&
          x.range.end > r.start &&
          x.range.start < r.end &&
          x.quality === 'reviewed' &&
          x.trackVersion === book.context.targetTrackVersion &&
          x.range.contentVersionId === r.contentVersionId,
      )
      .map((x) => [x.id, x]),
  );
  for (const asset of book.assets) {
    const rep = reps.get(asset.representationId);
    if (
      !rep ||
      asset.representationVersion !== rep.version ||
      asset.contentVersionId !== r.contentVersionId ||
      asset.textDigest !== rep.textDigest ||
      rep.contextRanges.some((x) => x.end > r.end)
    )
      continue;
    let last = -1;
    if (
      rep.spans.some((s) => {
        const prev = last;
        last = s.range.start;
        return s.range.start < prev;
      })
    )
      continue;
    let i = 0,
      spanning = -1;
    const cuts = asset.boundaries.filter((x) => {
      if (x.status !== 'trusted') return false;
      while (rep.spans[i] && rep.spans[i]!.range.start < x.ordinal)
        spanning = Math.max(spanning, rep.spans[i++]!.range.end);
      return spanning <= x.ordinal;
    });
    for (let j = 1; j < cuts.length; j++) {
      const a = cuts[j - 1]!,
        z = cuts[j]!;
      if (a.status !== 'trusted' || z.status !== 'trusted') continue;
      if (
        a.ordinal < r.start ||
        z.ordinal > r.end ||
        a.ordinal < rep.range.start ||
        z.ordinal > rep.range.end ||
        z.ordinal <= a.ordinal ||
        z.mediaMs > asset.durationMs ||
        a.mediaMs < 0 ||
        z.mediaMs <= a.mediaMs ||
        edges.has(a.ordinal)
      )
        continue;
      edges.set(a.ordinal, [z.ordinal, z.mediaMs - a.mediaMs]);
    }
  }
  const times = [0],
    at = [r.start];
  let n = r.start,
    total = 0;
  while (n < r.end) {
    const edge = edges.get(n);
    if (!edge || !Number.isSafeInteger(total + edge[1])) break;
    n = edge[0];
    total += edge[1];
    times.push(total);
    at.push(n);
  }
  const timed = n === r.end && total > 0;
  if (!timed) total = r.end - r.start;
  return {
    timed,
    total,
    at,
    times,
    locate: (v: number) =>
      timed
        ? at[Math.min(at.length - 2, floorIndex(times, v))]!
        : Math.max(r.start, Math.min(r.end - 1, r.start + Math.floor(v))),
    time: (a: number) => (timed ? times[floorIndex(at, a)]! : Math.max(0, Math.min(total, a - r.start))),
  };
}

// Page replacement changes the array key, allowing the entire old window to be reclaimed.
type Rows = ContentManifest['structures'];
function byKind(rows: Rows, kind: string) {
  const list = rows.filter((x) => x.kind === kind).sort((a, b) => a.range.start - b.range.start);
  const starts = list.map((x) => x.range.start),
    ends = list.map((x) => x.range.end);
  const index = (n: number) => {
    const i = floorIndex(starts, n);
    return n >= starts[i]! && n < ends[i]! ? i : -1;
  };
  return {
    list,
    index,
    at: (n: number) => list[index(n)],
    previous: (n: number) => (n < ends[0]! ? undefined : list[floorIndex(ends, n)]),
  };
}
function build(rows: Rows) {
  return {
    sentence: byKind(rows, 'sentence'),
    chapter: byKind(rows, 'chapter'),
    paragraph: byKind(rows, 'paragraph'),
  };
}
const windows = new WeakMap<Rows, ReturnType<typeof build>>();
export function cues(rows: Rows) {
  const cached = windows.get(rows);
  if (cached) return cached;
  const fresh = build(rows);
  windows.set(rows, fresh);
  return fresh;
}
