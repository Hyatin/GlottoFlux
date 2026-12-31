import type { Book as ContentManifest } from '@glottoflux/core';
import type { Step } from '@glottoflux/contracts';
import { floorIndex } from '@glottoflux/application';
export { referenceAxis as reference, type ReferenceAxis } from '@glottoflux/application';
export { floorIndex };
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
