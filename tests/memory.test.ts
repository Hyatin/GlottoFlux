import { expect, it } from 'vitest';
import { MemoryJourney } from '@glottoflux/application';
import { initial, token, type Book, type Input } from '@glottoflux/core';
import { LocalOnlySync } from '@glottoflux/adapters';
import type { Policy } from '@glottoflux/contracts';
import fa from '../fixtures/F-A.json';
const b = fa.manifest as Book;
const p: Policy = {
  schemaVersion: 1,
  id: 'a',
  revision: 1,
  grain: { kind: 'sentence' },
  steps: [{ id: 't', selector: { role: 'target_full' }, count: 1 }],
  cycleCount: 1,
  rates: { default: 1, target: 1, native: 1 },
  repeatGapMs: 0,
  stepGapMs: 0,
  cycleGapMs: 0,
  unitGapMs: 0,
  advancement: { kind: 'auto' },
};
const seed = initial(b, p, 'journey', 'run');
it('T31–33 T45–46 T53–55 T60 failed CAS, takeover, outbox, replay', async () => {
  const db = new MemoryJourney(seed, 'device');
  const send = (input: Input) => db.dispatch(b, db.snapshot().cp, input);
  send({ kind: 'play' });
  const before = db.snapshot();
  const policy: Input = {
    kind: 'policy_request',
    request: {
      id: 'r',
      when: 'next_cycle',
      disposition: 'preserve_pending',
      policy: { ...p, revision: 2, grain: { kind: 'chapter' } },
      requestSequence: 1,
    },
  };
  db.failNext = true;
  expect(send(policy)).toMatchObject({ kind: 'unavailable', commands: [{ kind: 'stop' }] });
  expect(db.snapshot()).toEqual(before);
  expect(db.history()).toHaveLength(1);
  expect(() => send({ kind: 'play' })).toThrow('RESTORE_REQUIRED');
  send({ kind: 'restore', runId: 'second' });
  send({ kind: 'play' });
  send(policy);
  const prior = db.snapshot();
  expect(() => db.takeover(false)).toThrow();
  db.takeover(true);
  expect(() => db.dispatch(b, prior.cp, { kind: 'pause' })).toThrow('CONFLICT');
  send({ kind: 'restore', runId: 'third' });
  expect(db.snapshot().cp.pending).toBeDefined();
  send({ kind: 'play' });
  const j = db.snapshot().cp.focus!.job;
  send({ kind: 'media', event: { kind: 'started', token: token(j), sequence: 1, mediaMs: 0 } });
  const e: Input = {
    kind: 'media',
    event: { kind: 'progress', sequence: 2, token: token(j), fromMs: 0, toMs: 2000, effectiveWallMs: 2000 },
  };
  send(e);
  expect(() => send(e)).toThrow();
  const rows = db.history();
  expect(rows.flatMap((r) => r.ledger)).toHaveLength(1);
  expect(rows.flatMap((r) => r.exposures)).toHaveLength(1);
  expect(await new LocalOnlySync().exchange(rows.map((r) => r.operation))).toEqual({
    kind: 'local_only',
    pendingCount: rows.length,
  });
  expect(rows.every((r) => r.payload.id === r.operation.payloadRef)).toBe(true);
  expect(JSON.stringify(rows)).not.toContain(fa.texts[fa.manifest.source.textRef as keyof typeof fa.texts]);
  const replay = MemoryJourney.replay(seed, 'device', rows, () => b);
  expect(replay.snapshot()).toEqual(db.snapshot());
  expect(replay.halted).toBe(true);
  rows.at(-1)!.ledger = [];
  expect(() => MemoryJourney.replay(seed, 'device', rows, () => b)).toThrow('INCONSISTENT_HISTORY');
});
it('T40 T54 committed resource failure and randomized write faults', () => {
  const db = new MemoryJourney(seed, 'device');
  const send = (input: Input) => db.dispatch(b, db.snapshot().cp, input);
  send({ kind: 'play' });
  send({
    kind: 'media',
    event: { kind: 'failed', sequence: 1, token: token(db.snapshot().cp.focus!.job), code: 'ASSET_MISSING' },
  });
  expect(db.snapshot().cp.status).toBe('blocked');
  let x = 43;
  for (let i = 0; i < 100; i++) {
    const before = db.snapshot();
    db.failNext = (x = (x * 16807) % 2147483647) % 4 === 0;
    const o = send({ kind: before.cp.status === 'playing' ? 'pause' : 'play' });
    if (o.kind === 'unavailable') {
      expect(db.snapshot()).toEqual(before);
      send({ kind: 'restore', runId: 'retry' + i });
    }
  }
  expect(db.snapshot().cp.storyCursor).toBe(0);
});
