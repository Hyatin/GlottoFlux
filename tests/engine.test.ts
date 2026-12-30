import { VirtualClock } from '@glottoflux/adapters';
import { it, expect } from 'vitest';
import type { Policy, Step, SwitchRequest } from '@glottoflux/contracts';
import { initial, reduce, token, effective, type Input, type Book, type Session } from '@glottoflux/core';
import fa from '../fixtures/F-A.json';
import bad from '../fixtures/F-A-unaligned.json';
const b = fa.manifest as Book,
  t: Step = { id: 't', selector: { role: 'target_full' }, count: 1 },
  n: Step = { id: 'n', selector: { role: 'native_full' }, count: 1 },
  s: Step = { id: 's', selector: { role: 'native_support', supportKind: 'summary' }, count: 1 };
const p: Policy = {
  schemaVersion: 1,
  id: 'a',
  revision: 1,
  grain: { kind: 'sentence' },
  steps: [t],
  cycleCount: 1,
  rates: { default: 1, target: 1, native: 1.5 },
  repeatGapMs: 500,
  stepGapMs: 1000,
  cycleGapMs: 300,
  unitGapMs: 0,
  advancement: { kind: 'auto' },
};
const para: Policy = {
  ...p,
  revision: 2,
  grain: { kind: 'paragraph' },
  steps: [{ ...t, count: 2 }, n, s, { ...t, id: 'last' }],
  cycleCount: 2,
};
function progress({ cp }: Session, to?: number, sequence = 1): Input {
  const f = cp.focus!;
  return {
    kind: 'media',
    event: {
      kind: 'progress',
      sequence,
      token: token(f.job),
      fromMs: f.confirmedMediaMs,
      toMs: to ?? f.job.slice.endMs,
      effectiveWallMs: Math.round(((to ?? f.job.slice.endMs) - f.confirmedMediaMs) / f.job.rate),
    },
  };
}
function run(policy = p, start = 0, book = b) {
  let state = initial(book, policy, 'j', 'run', start);
  const send = (i: Input) => {
    const o = reduce(book, state, i);
    state = o.state;
    return o;
  };
  send({ kind: 'play' });
  function confirm() {
    const f = state.cp.focus;
    if (f && state.cp.status === 'playing' && !state.started && !state.buffering)
      send({
        kind: 'media',
        event: {
          kind: 'started',
          token: token(f.job),
          sequence: state.sequence + 1,
          mediaMs: f.confirmedMediaMs,
        },
      });
  }
  return {
    confirm,
    send,
    get cp() {
      return state.cp;
    },
    get state() {
      return state;
    },
    step: (to?: number) => {
      confirm();
      return send(
        state.cp.gap
          ? { kind: 'elapsed', revision: state.cp.revision, ms: 60000 }
          : progress(state, to, state.sequence + 1),
      );
    },
    change: (
      policy: Policy,
      when: SwitchRequest['when'] = 'now',
      keep = false,
      approvedReplayPrefix?: SwitchRequest['approvedReplayPrefix'],
    ) =>
      send({
        kind: 'policy_request',
        request: {
          id: 'r',
          requestSequence: state.intent + 1,
          when,
          policy: { ...policy, revision: state.intent + 100 },
          disposition: keep ? 'preserve_pending' : 'cancel_pending',
          ...(approvedReplayPrefix ? { approvedReplayPrefix } : {}),
        },
      }),
  };
}
it('T06–09 T49 virtual wall time', () => {
  const a = run({ ...p, steps: [{ ...t, count: 2 }, n], unitGapMs: 2000 });
  const clock = new VirtualClock();
  for (let i = 0; i < 6; i++) {
    const gap = a.cp.gap;
    const o = a.step();
    clock.advance(gap?.remainingMs ?? o.exposures[0]!.effectiveWallMs);
  }
  expect(clock.nowMs()).toBe(9500);
  expect(a.cp.storyCursor).toBe(1);
});
it('T48–50 independent repeats and final obligations', () => {
  const a = run(para, 9),
    steps = [],
    gaps = [],
    ledger = [];
  while (a.cp.status !== 'finished') {
    if (a.cp.gap) gaps.push(a.cp.gap.kind);
    else if (!a.cp.cycle!.sliceIndex) steps.push(a.cp.focus!.job.stepId);
    ledger.push(...a.step().ledger);
    if (steps.length === 1 && ledger.length === 3) expect(a.cp.status).not.toBe('finished');
  }
  expect(steps).toEqual(['t', 't', 'n', 's', 'last', 't', 't', 'n', 's', 'last']);
  expect(gaps).toEqual(['repeat', 'step', 'step', 'step', 'cycle', 'repeat', 'step', 'step', 'step']);
  expect(ledger).toHaveLength(3);
});
it('T10–12 T15 T20 T51 T58 stale callback, rate and cross-role restart', () => {
  const a = run(p, 1);
  a.step(3000);
  const old = progress(a.state, 4000, 2);
  expect(a.change({ ...p, revision: 2, rates: { ...p.rates, target: 1.4 } }).commands[0]?.kind).toBe('rate');
  expect(a.cp.focus?.confirmedMediaMs).toBe(3000);
  a.change({ ...p, revision: 3, steps: [n, t] });
  expect(a.cp.focus?.confirmedMediaMs).toBe(a.cp.focus?.job.slice.startMs);
  expect(() => a.send(old)).toThrow();
  const d = run(p, 1);
  d.change({ ...p, grain: { kind: 'chapter' } }, 'next_anchor');
  d.step();
  expect(d.cp.cycle?.range).toMatchObject({ start: 2, end: 6 });
});
it('T13–15 T56 cancel / preserve / invalid replacement', () => {
  for (const keep of [true, false]) {
    const a = run(para);
    a.step();
    a.step();
    a.step();
    a.step();
    a.change({ ...p, steps: [n] }, 'next_cycle');
    a.change(p, 'next_anchor', keep);
    expect(() => a.change({ ...p, steps: [] })).toThrow();
    expect(effective(a.cp.pending!)).toBe(keep ? 'next_cycle' : 'next_anchor');
    let i = 0;
    while (a.cp.pending && i++ < 60) a.step();
    expect(i > 1).toBe(keep);
    expect(a.cp.storyCursor).toBe(3);
    expect(a.cp.cycle?.range.start).toBe(3);
  }
});
it('T17 T23 T59 blocked retains old policy and pause', () => {
  const a = run();
  a.send({ kind: 'pause' });
  expect(a.change({ ...p, steps: [t, s] }).commands.some((x) => x.kind === 'play')).toBe(false);
  expect(a.cp.status).toBe('blocked');
  expect(a.cp.activePolicy).toEqual(p);
  a.send({ kind: 'cancel', id: 'r' });
  expect(a.cp.status).toBe('paused');
});
it('T18 T19 T27 native, skip, reduced', () => {
  const a = run({ ...p, steps: [n] });
  a.send({ kind: 'continuous', enabled: false });
  expect(a.send({ kind: 'seek_explicit', ordinal: 5, reason: 'next' }).ledger[0]?.disposition).toBe(
    'explicit_skip',
  );
  expect(a.step().ledger[0]?.disposition).toBe('full_native');
  expect(a.cp.status).toBe('paused');
  const d = run({
    ...p,
    grain: { kind: 'paragraph' },
    steps: [s],
    advancement: { kind: 'explicit', stepId: 's', allowReduced: true },
  });
  expect(d.step().ledger[0]).toMatchObject({ disposition: 'reduced', range: { start: 0, end: 3 } });
});
it('T31 T32 T52 paused gap recovery and elapsed adjustment', () => {
  const a = run(para);
  a.step();
  a.step();
  a.step();
  a.send({ kind: 'elapsed', ms: 200, revision: a.cp.revision });
  a.send({ kind: 'pause' });
  a.send({ kind: 'restore', runId: 'new' });
  a.change({ ...para, repeatGapMs: 400, revision: 3 });
  expect(a.cp.gap?.remainingMs).toBe(200);
  expect(a.cp.status).toBe('paused');
});
it('T58 approved prefix on unavailable boundary', () => {
  const a = run({ ...p, steps: [n] }, 4, bad.manifest as Book);
  const next: Policy = { ...p, grain: { kind: 'paragraph' } };
  a.change(next);
  expect(a.cp.status).toBe('blocked');
  a.change(next, 'now', false, { contentVersionId: a.state.context.contentVersionId, start: 3, end: 4 });
  a.send({ kind: 'play' });
  expect(a.step().ledger[0]?.range).toMatchObject({ start: 4, end: 5 });
});
it('T16 T21 seeded policy and callback replay', () => {
  let seed = 217;
  const rand = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
  for (let k = 0; k < 32; k++) {
    const a = run();
    for (let i = 0; i < 50 && a.cp.status !== 'finished'; i++) {
      const f = a.cp.storyCursor;
      if (rand(4) === 0) {
        const grain = (
          [
            { kind: 'chapter' },
            { kind: 'count', sentences: 1 + rand(5) },
            { kind: 'paragraph' },
            { kind: 'sentence' },
          ] as const
        )[rand(4)]!;
        a.change(
          {
            ...p,
            revision: 10 + i,
            grain,
            cycleCount: 1 + rand(3),
            steps: [{ ...(rand(2) ? t : n), count: 1 + rand(3) }],
          },
          rand(2) ? 'now' : 'next_anchor',
        );
      } else {
        a.confirm();
        const before = a.state;
        const input: Input = a.cp.gap
          ? { kind: 'elapsed', ms: 60000, revision: a.cp.revision }
          : progress(before, undefined, before.sequence + 1);
        const o = a.send(input);
        expect(reduce(b, before, input)).toEqual(o);
        if (o.ledger.length) expect(o.ledger[0]?.range.start).toBe(f);
      }
      expect([f, f + 1]).toContain(a.cp.storyCursor);
    }
  }
});
it('T20 T32 T34 T40 T51 no credit on ended, wrong token, discontinuity or pause', () => {
  const a = run(),
    j = a.cp.focus!.job;
  const e = { kind: 'ended', token: token(j), sequence: 1, mediaMs: j.slice.endMs } as const;
  expect(() => a.send({ kind: 'media', event: { ...e, token: { ...e.token, digest: 'wrong' } } })).toThrow();
  expect(() =>
    a.send({ kind: 'media', event: { ...e, kind: 'progress', fromMs: 1, toMs: 2000, effectiveWallMs: 1 } }),
  ).toThrow();
  expect(a.send({ kind: 'media', event: e }).ledger).toHaveLength(0);
  a.send({ kind: 'play' });
  a.step(500);
  const old = progress(a.state, 600, 2);
  a.send({ kind: 'pause' });
  expect(() => a.send(old)).toThrow();
  const restore = { kind: 'restore', runId: 'new' } as const;
  expect(() =>
    reduce({ ...b, assets: b.assets.map((x) => ({ ...x, mediaDigest: 'changed' })) }, a.state, restore),
  ).toThrow();
  a.send(restore);
  expect(a.cp.focus?.confirmedMediaMs).toBe(500);
  a.send({ kind: 'play' });
  expect(() => a.send(old)).toThrow();
  expect(a.step().ledger[0]?.evidenceEventIds).toHaveLength(2);
});
it('T19 T40 buffering and independent journey history', async () => {
  const { coverage, reread } = await import('@glottoflux/core');
  const a = run({ ...p, steps: [{ ...t, count: 2 }] });
  const j = a.cp.focus!.job;
  const callback = { token: token(j), mediaMs: 0, sequence: 1 };
  a.send({ kind: 'media', event: { ...callback, kind: 'buffering' } });
  expect(() => a.step()).toThrow();
  a.send({ kind: 'media', event: { ...callback, sequence: 2, kind: 'started' } });
  const rows = a.step().exposures;
  a.step();
  rows.push(...a.step().exposures);
  expect(coverage(rows)).toEqual({ uniqueMs: 2000, repeatedMs: 2000, wallMs: 4000 });
  expect(reread(b, a.state, 0, 'other', 'new').state.cp.storyCursor).toBe(0);
  expect(a.cp.storyCursor).toBe(1);
});
it('T04 T22 T24 T25 T44 T47 duration deviation, support variants and reordered spans', async () => {
  const { preview, resolve } = await import('@glottoflux/core');
  expect(preview(b, { ...p, grain: { kind: 'duration', targetMs: 1000 } }, 0).deviationMs).toBe(1000);
  for (const sourceLanguage of ['zh', 'en', 'fr']) {
    const book = { ...b, content: { ...b.content, sourceLanguage } };
    const steps: Step[] = [
      t,
      n,
      ...(['simplified', 'explanation'] as const).map((supportKind) => ({
        id: supportKind,
        selector: { role: 'native_support' as const, supportKind },
        count: 1,
      })),
    ];
    expect(preview(book, { ...p, steps }, 1).failures).toEqual([]);
  }
  const r = b.representations[0]!;
  const book = { ...b, representations: [{ ...r, spans: [...r.spans].reverse() }] };
  expect(resolve(book, t.selector, { ...r.range, end: 1 }).kind).toBe('unsafe_boundary');
  expect(resolve(book, t.selector, r.range).kind).toBe('ready');
  const a = run(),
    d = run(p, 0, { ...b, assets: b.assets.map((x) => x.origin === 'original' ? x : ({ ...x, voiceRef: 'alternative' })) });
  expect(a.step().ledger).toEqual(d.step().ledger);
});
it('T06 T08 T13 T14 T16 T22 T38 cancel from summary, no phantom jobs', () => {
  const a = run(para);
  const digest = b.assets.map((x) => x.mediaDigest);
  for (let i = 0; i < 20 && a.cp.focus!.job.stepId !== 's'; i++) a.step();
  if (a.cp.gap) a.step();
  expect(a.cp.focus?.job.stepId).toBe('s');
  a.change({ ...p, revision: 4, steps: [{ ...t, rate: 1.25 }] });
  expect(a.cp.focus?.job).toMatchObject({ rate: 1.25, groupRange: { start: 3, end: 4 } });
  expect(a.cp.gap).toBeUndefined();
  expect(b.assets.map((x) => x.mediaDigest)).toEqual(digest);
  const d = run({ ...p, steps: [t, { ...t, id: 'again' }, n, { ...t, id: 'last' }], stepGapMs: 0 });
  const executions = Array.from({ length: 4 }, () => d.step());
  expect(executions.flatMap((x) => x.exposures.map((e) => e.role))).toEqual([
    'target_full',
    'target_full',
    'native_full',
    'target_full',
  ]);
  expect(executions.flatMap((x) => x.ledger)).toHaveLength(1);
});
it('T15 T20 T51 same attempt duplicates, invalid progress and stale timer', () => {
  const a = run(para);
  a.confirm();
  const first = progress(a.state, 500, 2);
  a.send(first);
  expect(() => a.send(first)).toThrow();
  expect(() => a.send(progress(a.state, 1000, 1))).toThrow();
  a.step();
  a.step();
  a.step();
  const revision = a.cp.revision;
  a.send({ kind: 'pause' });
  expect(() => a.send({ kind: 'elapsed', revision, ms: 100 })).toThrow();
});
it('T49 no gap at asset seam, final target-only book traversal', () => {
  const a = run({ ...p, grain: { kind: 'chapter' } });
  for (let i = 0; i < 12; i++) {
    expect(a.cp.focus?.job.slice.range).toMatchObject({ start: i, end: i + 1 });
    expect(a.cp.gap).toBeUndefined();
    expect(a.step().ledger).toHaveLength(1);
  }
  expect(a.cp.status).toBe('finished');
});
it('T18 T19 previous and next semantic range at chapter seam, immutable policy revision', async () => {
  const { navigation } = await import('@glottoflux/core');
  expect(navigation(b, para, 6)).toMatchObject({
    previous: { start: 3, end: 6 },
    current: { start: 6, end: 9 },
    bookFraction: 0.5,
    chapterFraction: 0,
  });
  const a = run();
  expect(() =>
    a.send({
      kind: 'policy_request',
      request: {
        id: 'collision',
        policy: { ...p, steps: [n] },
        when: 'now',
        requestSequence: 1,
        disposition: 'cancel_pending',
      },
    }),
  ).toThrow('POLICY_VERSION_CONFLICT');
});
