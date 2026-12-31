import {checkFrames} from './validation.ts'
import type { Policy, Session, Checkpoint } from './index.ts';
import { validatePolicy } from './validation.ts';
import { canonical } from './session.ts';
export const opaque = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
export const identity = (id: unknown): id is string =>
  opaque(id) || (typeof id === 'string' && /^F-[A-Z](?:-[a-zA-Z0-9-]{1,40})?$/.test(id));
export function requireField(x: unknown): asserts x {
  if (!x) throw Error('INVALID_STAMP');
}
export function only(o: unknown, keys: string) {
  requireField(
    o &&
      typeof o === 'object' &&
      !Array.isArray(o) &&
      Object.keys(o).every((k) => keys.split(' ').includes(k)),
  );
}
export function uint(x: unknown, max = Number.MAX_SAFE_INTEGER - 1): asserts x is number {
  requireField(Number.isSafeInteger(x) && Number(x) >= 0 && Number(x) <= max);
}
export type Totals = [number, number, number];
export function totals(t: unknown): asserts t is Totals {
  requireField(Array.isArray(t) && t.length === 3);
  for (const n of t) uint(n);
}
export function safePolicy(p: Policy) {
  requireField(validatePolicy(p).ok);
  for (const id of [p.id, ...p.steps.map((s) => s.id)])
    requireField(opaque(id) || /^(custom|bench|one|s[0-9]{1,4})$/.test(id));
  for (const step of p.steps) {
    requireField(
      step.selector.representationVersion === undefined || opaque(step.selector.representationVersion),
    );
    const trackVersion = 'trackVersion' in step.selector ? step.selector.trackVersion : undefined;
    requireField(trackVersion === undefined || opaque(trackVersion));
    requireField(
      step.selector.media === undefined ||
        (opaque(step.selector.media.assetId) && opaque(step.selector.media.assetVersion)),
    );
  }
}
export type Stamp = {
  schema: 1|2;
  b: string;
  edition: string;
  media: string;
  j: string;
  cursor: number;
  active: Policy;
  continuous: boolean;
  intent: number;
  pending?: { id: string; when: string; disposition: string; policy: Policy; prefix?: number };
  group?: {
    frames?:import('./model.ts').Frame[];
    start: number;
    end: number;
    cycle: number;
    step: number;
    repeat: number;
    slice: number;
    at: number;
    offset?: number;
    expected?: number;
    wall?: number;
  };
  gap?: Checkpoint['gap'];
  blocked?: boolean;
};
export function checkStamp(x: Stamp) {
  only(x, 'schema b edition media j cursor active continuous intent pending group gap blocked');
  requireField(
    x.schema === (x.active.hierarchy||x.pending?.policy.hierarchy?2:1) &&
      identity(x.b) &&
      identity(x.edition) &&
      identity(x.media) &&
      opaque(x.j) &&
      typeof x.continuous === 'boolean',
  );
  if (opaque(x.b)) requireField(opaque(x.edition) && opaque(x.media));
  uint(x.cursor);
  uint(x.intent);
  safePolicy(x.active);
  if (x.pending !== undefined) {
    const p = x.pending;
    only(p, 'id when disposition policy prefix');
    safePolicy(p.policy);
    requireField(
      opaque(p.id) &&
        ['now', 'next_anchor', 'next_cycle'].includes(p.when) &&
        ['cancel_pending', 'preserve_pending'].includes(p.disposition) &&
        x.intent > 0,
    );
    if (p.prefix !== undefined) uint(p.prefix, x.cursor);
  }
  if (x.blocked !== undefined) requireField(x.blocked === true && x.pending);
  if (x.group !== undefined) {
    const g = x.group;
    only(g, 'start end cycle step repeat slice at offset expected wall frames');
    uint(g.start, x.cursor);
    uint(g.end);
    uint(g.at, g.end - 1);
    uint(g.slice, g.end - g.start - 1);
    uint(g.cycle, x.active.cycleCount - 1);
    uint(g.step, x.active.steps.length - 1);
    checkFrames(x.active,g.step,g,g.frames)
    const leaf=g.frames?.at(-1)??g
    requireField(g.at>=leaf.start&&g.at<leaf.end)
    uint(g.repeat, x.active.steps[g.step]!.count - 1);
    requireField(g.start < g.end && g.end >= x.cursor && g.at >= g.start);
    if (g.offset !== undefined) uint(g.offset);
    if (g.expected !== undefined || g.wall !== undefined) {
      uint(g.wall);
      requireField(
        g.offset !== undefined &&
          typeof g.expected === 'number' &&
          Number.isFinite(g.expected) &&
          g.expected > 0 &&
          Math.abs(g.wall - g.expected) <= 2 + 0.05 * g.expected,
      );
    }
  }
  if (x.gap !== undefined) {
    const g = x.gap;
    only(g, 'kind remainingMs totalMs');
    requireField(x.group && ['repeat', 'step', 'cycle', 'unit'].includes(g.kind));
    uint(g.totalMs, 86400000);
    uint(g.remainingMs, g.totalMs);
  }
  requireField(new TextEncoder().encode(canonical(x)).length <= 131072);
  return x;
}
export function pack(s: Session, b: string, edition: string, media: string): Stamp {
  const c = s.cp,
    x = c.cycle,
    p = c.pending,
    f = c.focus;
  const st: Stamp = {
    schema: c.activePolicy.hierarchy||p?.policy.hierarchy?2:1,
    b,
    edition,
    media,
    j: c.journeyId,
    cursor: c.storyCursor,
    active: c.activePolicy,
    continuous: s.continuous,
    intent: s.intent,
  };
  if (p)
    st.pending = {
      id: p.id,
      when: p.when,
      disposition: p.disposition,
      policy: p.policy,
      ...(p.approvedReplayPrefix ? { prefix: p.approvedReplayPrefix.start } : {}),
    };
  if (s.boundaryBlocked) st.blocked = true;
  if (x) {
    st.group = {
      ...(x.frames?{frames:x.frames}:{}),
      start: x.range.start,
      end: x.range.end,
      cycle: x.cycleIndex,
      step: x.stepIndex,
      repeat: x.repeatIndex,
      slice: x.sliceIndex,
      at: f?.job.slice.range.start ?? s.resumeAt!,
    };
    if (f) {
      st.group.offset = f.confirmedMediaMs;
      if (f.confirmedMediaMs > f.job.slice.startMs) {
        let expected = s.prefix?.expected ?? 0,
          wall = s.prefix?.wall ?? 0;
        for (const a of s.proofs) {
          expected += (a.exposure.endMs - a.exposure.startMs) / a.rate;
          wall += a.exposure.effectiveWallMs;
        }
        Object.assign(st.group, { expected, wall });
      }
    }
  }
  if (c.gap) st.gap = c.gap;
  return checkStamp(st);
}
