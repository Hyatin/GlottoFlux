import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { ExternalAuthorizationGrant } from '@glottoflux/contracts';
import {
  BudgetLedger,
  RateLimitStore,
  rateLimitKey,
  runDirectTranslation,
  type DirectAdapter,
  type DirectResponse,
  type DirectTransport,
  type RunOptions,
} from '@glottoflux/application';

const sha = (s: string) => 'sha256:' + createHash('sha256').update(s).digest('hex');
const okBody = (translation: string) =>
  JSON.stringify({
    responseStatus: 200,
    quotaFinished: false,
    responseData: { translatedText: translation },
  });
const okResponse = (q: string): DirectResponse => ({
  status: 200,
  headers: {},
  body: okBody('译:' + q),
});
const adapter: DirectAdapter = {
  id: 'mock-free-v1',
  version: '2026-12-31',
  providerId: 'mock-free',
  endpointHost: 'api.example.org',
  unit: 'characters',
  maxSegmentBytes: 500,
  anonymousDailyLimit: 5000,
  buildRequest(segment, pair) {
    return {
      url: `https://api.example.org/get?q=${encodeURIComponent(segment)}&langpair=${encodeURIComponent(`${pair.source}|${pair.target}`)}`,
      method: 'GET',
      headers: { Accept: 'application/json' },
    };
  },
  parseResponse(response) {
    if (response.status !== 200)
      return { ok: false, error: { code: 'HTTP_STATUS', detail: String(response.status) } };
    const data = JSON.parse(response.body) as {
      responseStatus?: number;
      quotaFinished?: boolean;
      responseData?: { translatedText?: string };
    };
    if (data.quotaFinished === true || data.responseStatus !== 200)
      return { ok: false, error: { code: 'SERVICE_ERROR' } };
    const text = data.responseData?.translatedText;
    if (typeof text !== 'string' || !text.trim())
      return { ok: false, error: { code: 'EMPTY_TRANSLATION' } };
    return { ok: true, value: { translation: text } };
  },
};
const profile = {
  id: 'svc-free',
  version: 'v1',
  providerId: 'mock-free',
  cost: { kind: 'free_quota' as const, freeQuota: { amount: 5000, period: 'day' as const } },
  connection: 'client_direct' as const,
};
const grant = (): ExternalAuthorizationGrant => ({
  id: 'grant-1',
  version: 1,
  purpose: 'translation',
  serviceProfileId: 'svc-free',
  serviceProfileVersion: 'v1',
  providerId: 'mock-free',
  bookId: 'book-1',
  languages: [{ source: 'en', target: 'zh-Hans' }],
  fields: ['selected_passage'],
  bookRange: { contentVersionId: 'cv1', start: 0, end: 2 },
  expiresAtMs: 1_000_000,
  revoked: false,
});
const segment = (text: string, id = 's0') => ({
  id,
  chapterId: 'ch1',
  range: { contentVersionId: 'cv1', start: 0, end: 2 },
  text,
});
function transportMock(handler: (q: string, call: number) => DirectResponse | Promise<DirectResponse>) {
  let calls = 0;
  const transport: DirectTransport = async (req) => {
    calls++;
    const q = new URL(req.url).searchParams.get('q') ?? '';
    return handler(q, calls);
  };
  return {
    transport,
    get calls() {
      return calls;
    },
  };
}
function options(transport: DirectTransport, patch: Partial<RunOptions> = {}): RunOptions {
  return {
    adapter,
    transport,
    profile,
    grant: grant(),
    contentVersionId: 'cv1',
    bookId: 'book-1',
    nowMs: () => 0,
    sleep: async () => {},
    ...patch,
  };
}

describe('R3-01 paid operations require structured identity and cannot replay', () => {
  it('blocks paid requests without structured operation identity and protects paid structured replay', () => {
    const limits = {
      bookLimitMinor: null,
      dayLimitMinor: null,
      monthLimitMinor: null,
      allowUnknownCost: true,
      allowPaid: true,
    };
    const ledger = new BudgetLedger(limits);
    for (const id of ['book-chapter-first', 'chunk-1-end', 'r0']) {
      const denied = ledger.reserve({
        id,
        paid: true,
        estimate: { known: true, amountMinor: 1 },
      });
      expect(denied.ok).toBe(false);
      if (!denied.ok) expect(denied.error.code).toBe('OPERATION_IDENTITY_REQUIRED');
    }
    const ids = ['book-chapter-first', ...Array.from({ length: 128 }, (_, i) => `chunk-${i + 1}-end`)];
    const operation = (seq: number) => ({ issuer: 'paid-issuer', scope: 'book-1', sequence: seq });
    for (const [seq, id] of ids.entries()) {
      expect(
        ledger.reserve({
          id,
          operation: operation(seq),
          paid: true,
          estimate: { known: true, amountMinor: 1 },
        }).ok,
      ).toBe(true);
      expect(ledger.settle(id, 1).ok).toBe(true);
    }
    expect(ledger.snapshot().bookSpentMinor).toBe(129);
    const restored = BudgetLedger.fromSnapshot(ledger.snapshot());
    const replay = restored.reserve({
      id: ids[0]!,
      operation: operation(0),
      paid: true,
      estimate: { known: true, amountMinor: 1 },
    });
    expect(replay.ok).toBe(false);
    expect(restored.settle(ids[0]!, 1).ok).toBe(false);
    expect(restored.snapshot().bookSpentMinor).toBe(129);
    // Sanity: free legacy-style id remains accepted.
    const free = new BudgetLedger(limits);
    expect(free.reserve({ id: 'free-r0', estimate: { known: true, amountMinor: 1 } }).ok).toBe(true);
    expect(sha('a')).toMatch(/^sha256:/);
  });
});

describe('R3-02 final synchronous check at the real send site', () => {
  it('detects localOnly set by a nested microtask after async authorize', async () => {
    let local = false;
    let guardCalls = 0;
    const t = transportMock((q) => okResponse(q));
    const outcome = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, {
        localOnly: () => local,
        authorize: async () => {
          guardCalls++;
          if (guardCalls === 2) {
            // Nested microtask: runs after checkSend's internal sync check but before the
            // caller's await resumes.
            queueMicrotask(() => {
              queueMicrotask(() => {
                local = true;
              });
            });
          }
          return { ok: true, value: undefined };
        },
      }),
    );
    expect(t.calls).toBe(0);
    expect(outcome.error?.code).toBe('LOCAL_MODE');
  });
});

describe('R3-03 cancellation during budget reservation', () => {
  it('does not send after reserveBudget aborts and releases the reservation once', async () => {
    const controller = new AbortController();
    let released = 0;
    let reserved = 0;
    const t = transportMock((q) => okResponse(q));
    const outcome = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, {
        signal: controller.signal,
        reserveBudget: () => {
          reserved++;
          controller.abort();
          return { ok: true, value: undefined };
        },
        releaseBudget: () => {
          released++;
        },
      } as unknown as Partial<RunOptions>),
    );
    expect(reserved).toBe(1);
    expect(t.calls).toBe(0);
    expect(outcome.requests).toBe(0);
    expect(outcome.error?.code).toBe('CANCELLED');
    expect(released).toBe(1);
  });
});

describe('R3-04 unknown quota state on resume', () => {
  it('preserves unknown quota state and refuses automatic resume', async () => {
    const controller = new AbortController();
    const firstTransport = transportMock((q) => {
      controller.abort();
      return okResponse(q);
    });
    const first = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(firstTransport.transport, { signal: controller.signal }),
    );
    expect(first.error?.code).toBe('CANCELLED');
    expect(first.task.quotaUncertain).toBe(true);
    const secondTransport = transportMock((q) => okResponse(q));
    const resumed = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(secondTransport.transport),
      first.task,
    );
    expect(secondTransport.calls).toBe(0);
    expect(resumed.error?.code).toBe('QUOTA_RECONCILIATION_REQUIRED');
    expect(resumed.task.quotaUncertain).toBe(true);
  });
});

describe('R3 extended paid identity and final send-site checks', () => {
  it('requires structured operation for cost-based paid profiles but keeps free compatibility', () => {
    const limits = {
      bookLimitMinor: null,
      dayLimitMinor: null,
      monthLimitMinor: null,
      allowUnknownCost: true,
      allowPaid: true,
    };
    const metered = {
      kind: 'metered' as const,
      currency: 'USD',
      unit: 'character' as const,
      unitPriceMinor: 2,
    };
    const ledger = new BudgetLedger(limits);
    const denied = ledger.reserve({
      id: 'paid-r0',
      service: { cost: metered },
      estimate: { known: true, amountMinor: 1 },
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('OPERATION_IDENTITY_REQUIRED');
    // Free legacy IDs without trailing numbers still use bounded receipts.
    expect(ledger.reserve({ id: 'free-no-digits', estimate: { known: true, amountMinor: 1 } }).ok).toBe(true);
    expect(ledger.settle('free-no-digits', 1).ok).toBe(true);
  });

  it('rejects realtime state changes in microtasks between internal check and caller send', async () => {
    const scenarios: Array<{
      name: string;
      build: () => { patch: Partial<RunOptions>; expected: string };
    }> = [
      {
        name: 'local mode',
        build: () => {
          let local = false;
          return {
            patch: {
              localOnly: () => local,
              authorize: async () => {
                authorizeCalls++;
                if (authorizeCalls === 2)
                  queueMicrotask(() => queueMicrotask(() => (local = true)));
                return { ok: true, value: undefined };
              },
            },
            expected: 'LOCAL_MODE',
          };
        },
      },
      {
        name: 'service disabled',
        build: () => {
          let enabled = true;
          return {
            patch: {
              serviceEnabled: () => enabled,
              authorize: async () => {
                authorizeCalls++;
                if (authorizeCalls === 2)
                  queueMicrotask(() => queueMicrotask(() => (enabled = false)));
                return { ok: true, value: undefined };
              },
            },
            expected: 'SERVICE_DISABLED',
          };
        },
      },
      {
        name: 'cancelled',
        build: () => {
          const controller = new AbortController();
          return {
            patch: {
              signal: controller.signal,
              authorize: async () => {
                authorizeCalls++;
                if (authorizeCalls === 2)
                  queueMicrotask(() => queueMicrotask(() => controller.abort()));
                return { ok: true, value: undefined };
              },
            },
            expected: 'CANCELLED',
          };
        },
      },
      {
        name: 'revoked',
        build: () => {
          const g = grant();
          return {
            patch: {
              grant: g,
              authorize: async () => {
                authorizeCalls++;
                if (authorizeCalls === 2)
                  queueMicrotask(() => queueMicrotask(() => ((g as { revoked: boolean }).revoked = true)));
                return { ok: true, value: undefined };
              },
            },
            expected: 'GRANT_REVOKED',
          };
        },
      },
      {
        name: 'expired',
        build: () => {
          let clock = 0;
          return {
            patch: {
              grant: { ...grant(), expiresAtMs: 500 },
              nowMs: () => clock,
              authorize: async () => {
                authorizeCalls++;
                if (authorizeCalls === 2)
                  queueMicrotask(() => queueMicrotask(() => (clock = 1000)));
                return { ok: true, value: undefined };
              },
            },
            expected: 'GRANT_EXPIRED',
          };
        },
      },
      {
        name: 'grant version',
        build: () => {
          const g = grant();
          return {
            patch: {
              grant: g,
              authorize: async () => {
                authorizeCalls++;
                if (authorizeCalls === 2)
                  queueMicrotask(() => queueMicrotask(() => ((g as { version: number }).version = 2)));
                return { ok: true, value: undefined };
              },
            },
            expected: 'GRANT_VERSION_MISMATCH',
          };
        },
      },
      {
        name: 'profile version',
        build: () => {
          const p = { ...profile };
          return {
            patch: {
              profile: p,
              authorize: async () => {
                authorizeCalls++;
                if (authorizeCalls === 2)
                  queueMicrotask(() => queueMicrotask(() => ((p as { version: string }).version = 'v2')));
                return { ok: true, value: undefined };
              },
            },
            expected: 'SERVICE_MISMATCH',
          };
        },
      },
      {
        name: 'shared rate limit',
        build: () => {
          const store = new RateLimitStore();
          const key = rateLimitKey(profile.providerId, adapter);
          return {
            patch: {
              rateLimitStore: store,
              authorize: async () => {
                authorizeCalls++;
                if (authorizeCalls === 2)
                  queueMicrotask(() => queueMicrotask(() => store.record(key, 60_000, 0)));
                return { ok: true, value: undefined };
              },
            },
            expected: 'RATE_LIMITED',
          };
        },
      },
    ];
    let authorizeCalls = 0;
    for (const scenario of scenarios) {
      authorizeCalls = 0;
      const t = transportMock((q) => okResponse(q));
      const built = scenario.build();
      const outcome = await runDirectTranslation(
        [segment('The rain stopped.')],
        options(t.transport, built.patch),
      );
      expect(t.calls, scenario.name).toBe(0);
      expect(outcome.requests, scenario.name).toBe(0);
      expect(outcome.error?.code, scenario.name).toBe(built.expected);
    }
  });

  it('releases reservation once on post-reservation final failure and never on sent transport errors', async () => {
    // Handle-based release preferred over releaseBudget.
    const controller = new AbortController();
    let handleReleased = 0;
    let fallbackReleased = 0;
    const t1 = transportMock((q) => okResponse(q));
    const first = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t1.transport, {
        signal: controller.signal,
        reserveBudget: () => {
          controller.abort();
          return { ok: true, value: { release: () => void handleReleased++ } };
        },
        releaseBudget: () => void fallbackReleased++,
      }),
    );
    expect(t1.calls).toBe(0);
    expect(first.error?.code).toBe('CANCELLED');
    expect(handleReleased).toBe(1);
    expect(fallbackReleased).toBe(0);
    // Release hook failure does not allow sending.
    const controller2 = new AbortController();
    let releaseCalls = 0;
    const t2 = transportMock((q) => okResponse(q));
    const second = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t2.transport, {
        signal: controller2.signal,
        reserveBudget: () => {
          controller2.abort();
          return { ok: true, value: undefined };
        },
        releaseBudget: () => {
          releaseCalls++;
          throw Error('release failed');
        },
      }),
    );
    expect(t2.calls).toBe(0);
    expect(second.error?.code).toBe('CANCELLED');
    expect(releaseCalls).toBe(1);
    // A request actually sent and then failed does not release (cost may exist).
    let sentRelease = 0;
    const t3 = transportMock(() => {
      throw Error('offline');
    });
    const third = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t3.transport, {
        maxRetries: 0,
        reserveBudget: () => ({ ok: true, value: undefined }),
        releaseBudget: () => void sentRelease++,
      }),
    );
    expect(t3.calls).toBe(1);
    expect(third.error?.code).toBe('NETWORK_ERROR');
    expect(sentRelease).toBe(0);
  });
});

describe('R3-04 extended unknown quota reconciliation', () => {
  const makeUncertain = async (patch: Partial<RunOptions> = {}) => {
    const controller = new AbortController();
    const t = transportMock((q) => {
      controller.abort();
      return okResponse(q);
    });
    const first = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport, { ...patch, signal: controller.signal }),
    );
    expect(first.error?.code).toBe('CANCELLED');
    expect(first.task.quotaUncertain).toBe(true);
    expect(first.task.quotaUncertainSegments).toEqual(['s0']);
    return first;
  };
  it('preserves unknown state through snapshot roundtrip and supports free finite quota reconciliation', async () => {
    const first = await makeUncertain();
    const reloaded = JSON.parse(JSON.stringify(first.task)) as typeof first.task;
    const t = transportMock((q) => okResponse(q));
    const blocked = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t.transport),
      reloaded,
    );
    expect(t.calls).toBe(0);
    expect(blocked.error?.code).toBe('QUOTA_RECONCILIATION_REQUIRED');
    expect(blocked.task.blocked).toBe('RECONCILE');
    expect(blocked.task.quotaUncertain).toBe(true);
    expect(blocked.task.quotaUncertainSegments).toEqual(['s0']);
    // Explicit not_charged reconciliation releases the block without metering extra quota.
    const t2 = transportMock((q) => okResponse(q));
    const resumed = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t2.transport, { reconcileUnknown: { state: 'not_charged' } }),
      blocked.task,
    );
    expect(resumed.error).toBeUndefined();
    expect(t2.calls).toBe(1);
    expect(resumed.task.quotaUncertain).toBeUndefined();
    expect(resumed.task.quotaUsed).toBe([...'The rain stopped.'].length);
    // Conservative charging adds one conservative usage for the uncertain segment.
    const firstCharged = await makeUncertain();
    const t3 = transportMock((q) => okResponse(q));
    const charged = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t3.transport, { reconcileUnknown: { state: 'charged' } }),
      firstCharged.task,
    );
    expect(charged.error).toBeUndefined();
    expect(charged.task.quotaUsed).toBe([...'The rain stopped.'].length * 2);
    expect(charged.task.quotaUncertain).toBeUndefined();
    // A second resume does not re-add the conservative charge.
    const again = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(t3.transport),
      charged.task,
    );
    expect(again.requests).toBe(0);
    expect(again.task.quotaUsed).toBe([...'The rain stopped.'].length * 2);
  });

  it('auto-recovers definite no-cost/no-quota services and requires paid confirmation otherwise', async () => {
    const freeProfile = { ...profile, cost: { kind: 'free' as const } };
    const freeAdapter = { ...adapter, anonymousDailyLimit: null };
    const controller = new AbortController();
    const firstTransport = transportMock((q) => {
      controller.abort();
      return okResponse(q);
    });
    const first = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(firstTransport.transport, {
        profile: freeProfile,
        adapter: freeAdapter,
        signal: controller.signal,
      }),
    );
    expect(first.task.quotaUncertain).toBe(true);
    const secondTransport = transportMock((q) => okResponse(q));
    const auto = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(secondTransport.transport, { profile: freeProfile, adapter: freeAdapter }),
      first.task,
    );
    expect(secondTransport.calls).toBe(1);
    expect(auto.error).toBeUndefined();
    expect(auto.task.quotaUncertain).toBeUndefined();

    const paidProfile = {
      ...profile,
      cost: { kind: 'metered' as const, currency: 'USD', unit: 'character' as const, unitPriceMinor: 2 },
    };
    const paidFirst = await makeUncertain({ profile: paidProfile, allowPaid: true });
    const tBlocked = transportMock((q) => okResponse(q));
    const missingConfirm = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(tBlocked.transport, {
        profile: paidProfile,
        allowPaid: true,
        reconcileUnknown: { state: 'charged', chargedMinor: 12 },
      }),
      paidFirst.task,
    );
    expect(tBlocked.calls).toBe(0);
    expect(missingConfirm.error?.code).toBe('QUOTA_RECONCILIATION_REQUIRED');
    expect(missingConfirm.task.quotaUncertain).toBe(true);
    const tPaid = transportMock((q) => okResponse(q));
    const paidResumed = await runDirectTranslation(
      [segment('The rain stopped.')],
      options(tPaid.transport, {
        profile: paidProfile,
        allowPaid: true,
        reconcileUnknown: { state: 'charged', chargedMinor: 12, userConfirmed: true },
      }),
      paidFirst.task,
    );
    expect(paidResumed.error).toBeUndefined();
    expect(tPaid.calls).toBe(1);
    expect(paidResumed.task.reconciledMinor).toBe(12);
    expect(paidResumed.task.quotaUncertain).toBeUndefined();
  });
});
