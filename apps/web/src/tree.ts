import type { Policy, Step, Layer } from '@glottoflux/contracts';
export type Branch = { group: Layer; items: Item[] };
export type Item = Step | Branch;
export function toTree(p: Policy) {
  const root: Item[] = [];
  const stack: Branch[] = [];
  p.steps.forEach((s, i) => {
    while (stack.length && stack.at(-1)!.group.hi <= i) stack.pop();
    for (const group of p.hierarchy?.layers.filter((x) => x.lo === i) ?? []) {
      const b: Branch = { group, items: [] };
      (stack.at(-1)?.items ?? root).push(b);
      stack.push(b);
    }
    (stack.at(-1)?.items ?? root).push(s);
  });
  return root;
}
export function flatten(p: Policy, root: Item[]) {
  const steps: Step[] = [],
    layers: Layer[] = [];
  function walk(items: Item[]) {
    for (const n of items) {
      if (!('group' in n)) {
        steps.push(n);
        continue;
      }
      if (!n.items.length) continue;
      const l = { ...n.group, lo: steps.length };
      layers.push(l);
      walk(n.items);
      l.hi = steps.length;
      if (l.hi === l.lo) layers.splice(layers.indexOf(l), 1);
    }
  }
  walk(root);
  const q = { ...p, steps };
  if (layers.length) q.hierarchy = { version: 1, layers };
  else delete q.hierarchy;
  if (q.advancement.kind === 'explicit') {
    const id = q.advancement.stepId;
    if (!steps.some((s) => s.id === id)) q.advancement = { kind: 'auto' };
  }
  return q;
}
