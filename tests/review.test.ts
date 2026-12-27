import { it, expect } from 'vitest';
import { initial, reduce, token, type Session, type Book, type Input } from '@glottoflux/core';
import {
  canonical,
  type AudioAdapter,
  type AudioCommand,
  type Policy,
  type ExecutionToken,
} from '@glottoflux/contracts';
import { MemoryJourney } from '@glottoflux/application';
import { loadFixture, sha256Text } from '@glottoflux/adapters';
import fa from '../fixtures/F-A.json';
const b = fa.manifest as Book;
const t = { id: 't', selector: { role: 'target_full' }, count: 1 } as const;
const n = { id: 'n', selector: { role: 'native_full' }, count: 1 } as const;
const p: Policy = {
  schemaVersion: 1,
  id: 'a',
  revision: 1,
  grain: { kind: 'sentence' },
  steps: [t],
  cycleCount: 1,
  rates: { default: 1, target: 1, native: 1 },
  repeatGapMs: 1000,
  stepGapMs: 0,
  cycleGapMs: 0,
  unitGapMs: 0,
  advancement: { kind: 'auto' },
};
const play: Input = { kind: 'play' };
const change: Input = {
  kind: 'policy_request',
  request: {
    id: 'r',
    policy: { ...p, revision: 2 },
    requestSequence: 1,
    when: 'next_anchor',
    disposition: 'cancel_pending',
  },
};
function started(s: Session): Input {
  return {
    kind: 'media',
    event: {
      kind: 'started',
      token: token(s.cp.focus!.job),
      sequence: s.sequence + 1,
      mediaMs: s.cp.focus!.confirmedMediaMs,
    },
  };
}
function progress(s: Session, ms = 2000, to = 2000): Input {
  return {
    kind: 'media',
    event: {
      kind: 'progress',
      sequence: s.sequence + 1,
      token: token(s.cp.focus!.job),
      fromMs: s.cp.focus!.confirmedMediaMs,
      toMs: to,
      effectiveWallMs: ms,
    },
  };
}
function run(policy = p, book = b) {
  const o = reduce(book, initial(book, policy, 'j', 'run'), play);
  return { commands: o.commands, state: reduce(book, o.state, started(o.state)).state };
}
class AudioMock implements AudioAdapter {
  owner: ExecutionToken | null = null;
  loaded: ExecutionToken | null = null;
  subscribe() {
    return () => {};
  }
  async execute(c: AudioCommand) {
    if (c.kind === 'load') {
      expect(this.owner).toBeNull();
      this.loaded = c.token;
    }
    if (c.kind === 'handoff') {
      expect(this.owner).toEqual(c.previous);
      this.loaded = this.owner = c.token;
    }
    if (c.kind === 'play') {
      expect(c.token).toEqual(this.loaded);
      this.owner = c.token;
    }
    if (c.kind === 'stop') {
      expect(c.token).toEqual(this.owner);
      this.owner = this.loaded = null;
    }
    if (c.kind === 'seek') expect(this.loaded).toEqual(c.token);
    if (c.kind === 'rate') expect(this.owner).toEqual(c.token);
    return { ok: true as const, value: undefined };
  }
  async batch(commands: AudioCommand[]) {
    for (const c of commands) await this.execute(c);
  }
}
it('R01 releases before gap', async () => {
  const a = run({ ...p, steps: [{ ...t, count: 2 }] });
  const mock = new AudioMock();
  await mock.batch(a.commands);
  const o = reduce(b, a.state, progress(a.state));
  expect(o.state.cp.status).toBe('gap');
  await mock.batch(o.commands);
  expect(mock.owner).toBeNull();
});
it('R02 stops old attempt before applying pending', async () => {
  const a = run({ ...p, stepGapMs: 300, steps: [t, n] });
  const s = reduce(b, a.state, change).state;
  const mock = new AudioMock();
  await mock.batch(a.commands);
  const o = reduce(b, s, progress(s));
  await mock.batch(o.commands);
  expect(o.events.some((event) => event.kind === 'GAP_STARTED')).toBe(false);
  expect(mock.owner).toEqual(token(o.state.cp.focus!.job));
});
it('R03 paragraph context survives evidence checks', async () => {
  const fixture = structuredClone(fa);
  const m = fixture.manifest;
  const r = m.representations[0]!;
  Object.assign(r, { contextRanges: [r.range] });
  m.content.manifestDigest = '';
  m.content.manifestDigest = await sha256Text(canonical(m));
  const loaded = await loadFixture(fixture);
  if (!loaded.ok) throw new Error(loaded.error.code);
  const book = loaded.value.manifest;
  const { state: s } = run({ ...p, grain: { kind: 'paragraph' } }, book);
  expect(reduce(book, s, progress(s)).state.cp.storyCursor).toBe(1);
});
it('R04 missing next step cannot roll back progress', () => {
  const { state: s } = run({ ...p, steps: [t, n] });
  const window = { ...b, assets: b.assets.filter((a) => !a.representationId.includes('native_full')) };
  const pending = reduce(b, s, change).state;
  expect(reduce(window, pending, progress(pending)).state.cp).toMatchObject({
    storyCursor: 1,
    status: 'playing',
  });
  const blocked = reduce(window, s, progress(s));
  expect(blocked.state.cp).toMatchObject({ storyCursor: 1, status: 'blocked' });
  expect(blocked.ledger).toHaveLength(1);
  expect(reduce(b, blocked.state, play).state.cp.focus?.job.stepId).toBe('n');
});
it('R05 requires started and plausible clock', () => {
  const s = reduce(b, initial(b, p, 'j', 'run'), play).state;
  expect(() => reduce(b, s, progress(s))).toThrow();
  const a = run().state;
  expect(() => reduce(b, a, progress(a, 1))).toThrow();
  expect(reduce(b, a, progress(a, 1980)).ledger).toHaveLength(1);
});
it('R06 scoped sequence with portable intent', () => {
  const rows = [
    ['j', 'd'],
    ['k', 'd'],
    ['j', 'e'],
  ].map(([j, d]) => {
    const db = new MemoryJourney(initial(b, p, j!, 'r'), d!);
    const expected = db.snapshot().cp;
    db.dispatch(b, expected, play);
    expect(() => db.dispatch(b, expected, play)).toThrow('CONFLICT');
    return db.history()[0]!;
  });
  expect(new Set(rows.map((r) => r.operation.operationId)).size).toBe(3);
  expect(rows[0]!.payload.data).toMatchObject({ intent: play, scope: 'device_journey' });
});
it('R07 structural equality', () => {
  const s = run().state;
  const context = Object.fromEntries(Object.entries(b.context).reverse()) as Book['context'];
  expect(reduce({ ...b, context }, s, progress(s)).ledger).toHaveLength(1);
});
it('R08 rejects poisoned watermarks', () => {
  const s = run().state;
  expect(() => reduce(b, { ...s, sequence: NaN }, progress(s))).toThrow();
});
it('R09 direct restore retires old owner', async () => {
  const a = run();
  const mock = new AudioMock();
  await mock.batch(a.commands);
  const o = reduce(b, a.state, { kind: 'restore', runId: 'new' });
  await mock.batch(o.commands);
  expect(mock.owner).toBeNull();
  expect(o.state.cp.status).toBe('paused');
});
it('R01 R02 continuous seam with fresh evidence, final release and pause', async () => {
  const a = run({ ...p, grain: { kind: 'chapter' } });
  const mock = new AudioMock();
  await mock.batch(a.commands);
  const o = reduce(b, a.state, progress(a.state));
  expect(o.commands).toEqual([
    expect.objectContaining({ kind: 'handoff', previous: mock.owner, token: token(o.state.cp.focus!.job) }),
  ]);
  await mock.batch(o.commands);
  expect(() => reduce(b, o.state, progress(o.state, 3000, 5000))).toThrow();
  await mock.batch(reduce(b, o.state, { kind: 'pause' }).commands);
  expect(mock.owner).toBeNull();
  const end = reduce(b, initial(b, p, 'j', 'run', 11), play);
  await mock.batch(end.commands);
  const s = reduce(b, end.state, started(end.state)).state;
  const f = s.cp.focus!.job.slice;
  const done = reduce(b, s, progress(s, f.endMs - f.startMs, f.endMs));
  await mock.batch(done.commands);
  expect(mock.owner).toBeNull();
  expect(done.state.cp.status).toBe('finished');
});
it('R04 failed replacement retains both frontier and old continuation', () => {
  const s = run({ ...p, steps: [t, n] }).state;
  const q: Policy = {
    ...p,
    revision: 2,
    steps: [t, { id: 's', count: 1, selector: { role: 'native_support', supportKind: 'summary' } }],
  };
  const pending = reduce(b, s, {
    kind: 'policy_request',
    request: { id: 'r', policy: q, requestSequence: 1, when: 'next_anchor', disposition: 'cancel_pending' },
  }).state;
  const o = reduce(b, pending, progress(pending));
  expect(o.state.cp).toMatchObject({ status: 'blocked', storyCursor: 1 });
  expect(o.commands).toEqual([{ kind: 'stop', token: token(s.cp.focus!.job) }]);
  const cancelled = reduce(b, o.state, { kind: 'cancel', id: 'r' }).state;
  expect(reduce(b, cancelled, play).state.cp.focus!.job.stepId).toBe('n');
});
it('R05 speed change requires clock rebase and invalid sample halts host', () => {
  const a = run().state;
  const s = reduce(b, a, {
    kind: 'policy_request',
    request: {
      id: 'r',
      requestSequence: 1,
      when: 'now',
      disposition: 'cancel_pending',
      policy: { ...p, revision: 2, rates: { ...p.rates, target: 2 } },
    },
  }).state;
  expect(() => reduce(b, s, progress(s, 1000))).toThrow();
  const active = reduce(b, s, started(s)).state;
  expect(() => reduce(b, active, progress(active, 2000))).toThrow();
  expect(reduce(b, active, progress(active, 1010)).ledger).toHaveLength(1);
  const db = new MemoryJourney(initial(b, p, 'j', 'run'), 'd');
  db.dispatch(b, db.snapshot().cp, play);
  const before = db.snapshot();
  expect(db.dispatch(b, before.cp, progress(before))).toMatchObject({
    kind: 'rejected',
    commands: [{ kind: 'stop' }],
  });
  expect(db.halted).toBe(true);
  expect(db.snapshot()).toEqual(before);
});
it('R06 R08 SessionStore concurrent CAS and tampered references', async () => {
  const { MemorySessionStore } = await import('@glottoflux/application');
  const seed = initial(b, p, 'j', 'r'),
    source = new MemoryJourney(seed, 'd');
  const store = new MemorySessionStore(seed, 'd', () => b);
  const send = (i: Input) => source.dispatch(b, source.snapshot().cp, i);
  send(play);
  send(started(source.snapshot()));
  send(progress(source.snapshot(), 500, 500));
  const [one, two, three] = source.history();
  const results = await Promise.all([store.commit(one!), store.commit(one!)]);
  expect(results.map((x) => x.kind)).toEqual(['committed', 'conflict']);
  expect((await store.commit(two!)).kind).toBe('committed');
  const tampered = structuredClone(three!);
  tampered.exposures = [];
  expect((await store.commit(tampered)).kind).toBe('conflict');
  expect((await store.commit(three!)).kind).toBe('committed');
  expect((await store.load('j')).value).toEqual(source.snapshot());
  const history = source.history();
  history[2]!.state.proofs[0]!.exposure = { ...history[2]!.state.proofs[0]!.exposure, id: 'bogus' };
  expect(() => MemoryJourney.replay(seed, 'd', history, () => b)).toThrow();
});
it('R07 reordered policy, slice and replay records', () => {
  const seed = initial(b, p, 'j', 'r');
  const db = new MemoryJourney(seed, 'd');
  db.dispatch(b, seed.cp, play);
  const reverse = <T extends object>(x: T) => Object.fromEntries(Object.entries(x).reverse()) as T;
  const row = reverse(db.history()[0]!);
  expect(MemoryJourney.replay(seed, 'd', [row], () => b).snapshot()).toEqual(db.snapshot());
  const s = db.snapshot(),
    f = s.cp.focus!;
  s.cp.focus = { ...f, job: { ...f.job, slice: reverse(f.job.slice) } };
  expect(
    reduce(b, s, {
      kind: 'policy_request',
      request: {
        id: 'r',
        requestSequence: 1,
        when: 'now',
        disposition: 'cancel_pending',
        policy: reverse(p),
      },
    }).commands[0]?.kind,
  ).toBe('rate');
});
it('R08 malformed session and partial evidence matrix', async () => {
  const { validateSession } = await import('@glottoflux/contracts');
  const a = run().state,
    s = reduce(b, a, progress(a, 500, 500)).state;
  expect(validateSession(s, b)).toBe(true);
  for (const x of [
    { schemaVersion: 3 },
    { sequence: Infinity },
    { intent: -1 },
    { evidence: ['fake'] },
    { proofs: [] },
    { started: 'yes' },
    { cp: { ...s.cp, eventWatermark: 0 } },
    { cp: { ...s.cp, cycle: undefined } },
    { cp: { ...s.cp, status: 'paused' } },
    { cp: { ...s.cp, focus: { ...s.cp.focus, confirmedMediaMs: 501 } } },
  ]) {
    expect(validateSession({ ...s, ...x }, b)).toBe(false);
  }
});
it('R06 same identity with diverging intent is a conflict', async () => {
  const { compareOperations } = await import('@glottoflux/contracts');
  const row = (device: string, input: Input) => {
    const seed = initial(b, p, 'j', 'run');
    return new MemoryJourney(seed, device).prepare(b, seed.cp, input).row;
  };
  const a = row('d', play);
  expect(compareOperations(a, structuredClone(a))).toBe('duplicate');
  expect(compareOperations(a, row('d', { kind: 'continuous', enabled: false }))).toBe('conflict');
  expect(compareOperations(a, row('other', play))).toBe('independent');
});
it('R05 wrong seek origin and cumulative time distortion', () => {
  const s = reduce(b, initial(b, p, 'j', 'r'), play).state;
  expect(() =>
    reduce(b, s, {
      kind: 'media',
      event: { kind: 'started', mediaMs: 5, sequence: 1, token: token(s.cp.focus!.job) },
    }),
  ).toThrow('START_OFFSET');
  const active = reduce(b, s, started(s)).state;
  const first = reduce(b, active, progress(active, 1, 3)).state;
  expect(() => reduce(b, first, progress(first, 1, 6))).toThrow('INVALID_EVIDENCE');
});
it('R08 standalone store roundtrip with proven partial progress', async () => {
  const { prepareTransaction, MemorySessionStore } = await import('@glottoflux/application');
  const seed = initial(b, p, 'j', 'run');
  const store = new MemorySessionStore(seed, 'd', () => b);
  async function commit(input: Input) {
    const state = (await store.load('j')).value!;
    const { row, commands } = prepareTransaction(b, state, input, 'd');
    expect((await store.commit(row)).kind).toBe('committed');
    return { state: (await store.load('j')).value!, commands };
  }
  const first = await commit(play);
  const active = await commit(started(first.state));
  await commit(progress(active.state, 500, 500));
  const paused = await commit({ kind: 'restore', runId: 'second' });
  expect(paused.state.cp.status).toBe('paused');
  const again = await commit(play);
  expect(again.commands[1]).toMatchObject({ kind: 'seek', mediaMs: 500 });
  const resumed = await commit(started(again.state));
  expect((await commit(progress(resumed.state, 1500))).state.cp.storyCursor).toBe(1);
});
