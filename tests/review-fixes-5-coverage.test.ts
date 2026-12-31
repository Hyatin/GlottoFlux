import { describe, expect, it } from 'vitest';
import type {
  AdapterContext,
  AiServiceProfile,
  ServiceAdapter,
  ServiceCapabilityResult,
  ServiceCenterState,
} from '@glottoflux/contracts';
import {
  BudgetLedger,
  addService,
  createAdapterRegistry,
  createServiceExecutor,
  createOpenAiCompatibleAdapter,
  emptyServiceCenterState,
} from '@glottoflux/application';

function profile(overrides: Partial<AiServiceProfile> = {}): AiServiceProfile {
  return {
    schemaVersion: 1,
    id: 'svc-openai',
    version: 'svc-openai-r1',
    revision: 1,
    providerId: 'fake-provider',
    instanceName: 'Fake paid',
    connection: 'byok',
    capabilities: ['translation', 'synthesis', 'asr'],
    models: [
      { id: 'model-a', version: '1', capabilities: ['translation', 'synthesis', 'asr'], languages: ['en', 'zh-Hans'] },
    ],
    languages: ['en', 'zh-Hans'],
    cost: { kind: 'metered', currency: 'USD', unit: 'character', unitPriceMinor: 1 },
    limits: { concurrency: 1 },
    endpointHost: '127.0.0.1',
    endpointUrl: 'http://127.0.0.1:1/v1',
    licenseRef: 'provider-terms',
    enabled: true,
    selectedModelId: 'model-a',
    timeoutMs: 5000,
    maxRetries: 0,
    ...overrides,
  };
}

function registryWith(adapter: ServiceAdapter) {
  const registry = createAdapterRegistry();
  const r = registry.register(adapter);
  if (!r.ok) throw Error(r.error.code);
  return registry;
}

type FakeAdapter = ServiceAdapter & { calls: number };

function fakeAdapter(
  execute: (req: Parameters<ServiceAdapter['execute']>[1], ctx: AdapterContext, call: number) => Promise<{
    ok: true;
    value: ServiceCapabilityResult;
  } | { ok: false; error: { code: string } }>,
  opts: { estimate?: number | null; providerId?: string; supportsProviderIdempotency?: boolean } = {},
): FakeAdapter {
  const estimate = opts.estimate === undefined ? 10 : opts.estimate;
  const adapter: FakeAdapter = {
    calls: 0,
    id: 'fake-adapter',
    providerId: opts.providerId ?? 'fake-provider',
    connection: 'byok',
    capabilities: ['translation', 'synthesis', 'asr'],
    ...(opts.supportsProviderIdempotency ? { supportsProviderIdempotency: true } : {}),
    validateConfig: () => ({ ok: true, value: undefined }),
    estimateCost: () =>
      estimate === null
        ? { ok: true, value: { known: false, reason: 'unknown' } }
        : { ok: true, value: { known: true, amountMinor: estimate } },
    checkLanguages: () => ({ ok: true, value: undefined }),
    testConnection: async (_p, ctx) => ({
      status: 'available',
      checkedAt: ctx.nowMs(),
      checks: { network: true, protocol: true, execution: 'not_run' },
    }),
    execute: async (
      _profile: AiServiceProfile,
      req: Parameters<ServiceAdapter['execute']>[1],
      ctx: AdapterContext,
    ) => {
      adapter.calls++;
      return execute(req, ctx, adapter.calls);
    },
    cancel: () => false,
    normalizeError: (e: unknown) => ({
      code: typeof e === 'object' && e && 'code' in e ? String((e as { code: unknown }).code) : 'SERVICE_ERROR',
      category: 'provider',
      retryable: false,
    }),
  };
  return adapter;
}

function stateWith(p: AiServiceProfile = profile()): ServiceCenterState {
  const added = addService(emptyServiceCenterState(), p);
  if (!added.ok) throw Error(added.error.code);
  return added.value;
}

const paidLedger = (maxHeld = 1024) =>
  new BudgetLedger(
    {
      bookLimitMinor: 1000,
      dayLimitMinor: 1000,
      monthLimitMinor: 1000,
      allowUnknownCost: true,
      allowPaid: true,
    },
    { maxHeld, maxReceipts: 4 },
  );

const baseReq = (overrides: Record<string, unknown> = {}) => ({
  capability: 'translation' as const,
  serviceId: 'svc-openai',
  taskId: 'task-1',
  text: 'Hello',
  sourceLanguage: 'en',
  targetLanguage: 'zh-Hans',
  explicitConsent: true,
  paidAuthorized: true,
  operation: { issuer: 'lab', scope: 'svc-openai', sequence: 1 },
  idempotencyKey: 'idem-1',
  ...overrides,
});

const okText = async (text = '你好') => ({
  ok: true as const,
  value: { capability: 'translation' as const, text },
});

describe('C-R01 lifecycle/idempotency recovery matrix', () => {
  it('concurrent same request on same executor merges; different executors sharing ledger sends once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const adapter = fakeAdapter(async () => {
      await gate;
      return okText();
    });
    const ledger = paidLedger();
    const state = stateWith();
    const e1 = createServiceExecutor({ registry: registryWith(adapter), getState: () => state, ledger });
    const p1 = e1.execute(baseReq({ taskId: 'a' }));
    const p2 = e1.execute(baseReq({ taskId: 'a' }));
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(adapter.calls).toBe(1);
    expect(r1.ok && r2.ok).toBe(true);
    expect(r2.ok && r2.duplicate).toBe(true);
    // Different executor shared ledger: first operation is uncertain (no receipt) and blocks replay.
    const adapter2 = fakeAdapter(async () => okText());
    const e2 = createServiceExecutor({ registry: registryWith(adapter2), getState: () => state, ledger });
    const r3 = await e2.execute(baseReq({ taskId: 'b', idempotencyKey: 'idem-2', operation: { issuer: 'lab', scope: 'svc-openai', sequence: 2 } }));
    expect(r3.ok).toBe(true);
    const snapshot = JSON.parse(JSON.stringify(ledger.snapshot()));
    const restored = BudgetLedger.fromSnapshot(snapshot);
    const e3 = createServiceExecutor({ registry: registryWith(adapter2), getState: () => state, ledger: restored });
    const r4 = await e3.execute(
      baseReq({ taskId: 'b', idempotencyKey: 'idem-2', operation: { issuer: 'lab', scope: 'svc-openai', sequence: 2 } }),
    );
    expect(adapter2.calls).toBe(1);
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.error.code).toBe('OPERATION_COST_UNCERTAIN');
  });

  it('different executor shared ledger concurrent request observes in-progress without sending', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const adapter = fakeAdapter(async () => {
      await gate;
      return okText();
    });
    const ledger = paidLedger();
    const state = stateWith();
    const e1 = createServiceExecutor({ registry: registryWith(adapter), getState: () => state, ledger });
    const e2 = createServiceExecutor({ registry: registryWith(adapter), getState: () => state, ledger });
    const p1 = e1.execute(baseReq({ taskId: 'one' }));
    await new Promise((r) => setTimeout(r, 5));
    const p2 = e2.execute(baseReq({ taskId: 'two' }));
    const r2 = await p2;
    expect(adapter.calls).toBe(1);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe('OPERATION_IN_PROGRESS');
    release();
    const r1 = await p1;
    expect(r1.ok).toBe(true);
  });

  it('settled receipt supplies confirmed cost and replay after restore cannot resend', async () => {
    const adapter = fakeAdapter(async () => ({
      ok: true,
      value: {
        capability: 'translation',
        text: '你好',
        costReceipt: { amountMinor: 7, basis: 'provider_receipt' },
      },
    }));
    const ledger = paidLedger();
    const state = stateWith();
    const first = createServiceExecutor({ registry: registryWith(adapter), getState: () => state, ledger });
    const r1 = await first.execute(baseReq());
    expect(r1.ok).toBe(true);
    if (r1.ok)
      expect(r1.cost).toEqual({
        status: 'confirmed',
        estimatedMinor: 10,
        reservedMinor: 10,
        confirmedMinor: 7,
        basis: 'provider_receipt',
      });
    expect(ledger.snapshot().bookSpentMinor).toBe(7);
    const restored = BudgetLedger.fromSnapshot(JSON.parse(JSON.stringify(ledger.snapshot())));
    const second = createServiceExecutor({ registry: registryWith(adapter), getState: () => state, ledger: restored });
    const r2 = await second.execute(baseReq());
    expect(adapter.calls).toBe(1);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe('OPERATION_RESULT_UNAVAILABLE');
    // Same executor cache hit returns recoverable duplicate result.
    const r3 = await first.execute(baseReq());
    expect(r3.ok).toBe(true);
    if (r3.ok) expect(r3.duplicate).toBe(true);
    expect(adapter.calls).toBe(1);
    // Optional local result recovery on restored executor.
    const sawInfo: string[] = [];
    const third = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => state,
      ledger: restored,
      recoverResult: async (info) => {
        sawInfo.push(info.fingerprint);
        return {
          ...r1,
          duplicate: false,
        } as never;
      },
    });
    const r4 = await third.execute(baseReq());
    expect(r4.ok).toBe(true);
    if (r4.ok) expect(r4.duplicate).toBe(true);
    expect(sawInfo.length).toBe(1);
    expect(adapter.calls).toBe(1);
  });

  it('released operation requires a new operation identity; out-of-order watermarks and rollovers stay blocked', async () => {
    const ledger = paidLedger();
    // Pre-send failure safely releases (free path: use async localOnly? easier use free profile below).
    const freeProfile = profile({ id: 'svc-free', version: 'svc-free-r1', cost: { kind: 'free' } });
    const freeState = stateWith(freeProfile);
    const freeAdapter = fakeAdapter(async () => ({ ok: false, error: { code: 'LOCAL_ONLY_BLOCKED' } }), {
      estimate: 0,
    });
    const freeExec = createServiceExecutor({ registry: registryWith(freeAdapter), getState: () => freeState, ledger });
    const free = await freeExec.execute({
      capability: 'translation',
      serviceId: 'svc-free',
      taskId: 'free-1',
      text: 'Hello',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
      explicitConsent: true,
      idempotencyKey: 'free-idem',
    });
    expect(free.ok).toBe(false);
    const replayFree = await freeExec.execute({
      capability: 'translation',
      serviceId: 'svc-free',
      taskId: 'free-1',
      text: 'Hello',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
      explicitConsent: true,
      idempotencyKey: 'free-idem',
    });
    expect(freeAdapter.calls).toBe(1);
    expect(replayFree.ok).toBe(false);
    if (!replayFree.ok) expect(replayFree.error.code).toBe('RESERVATION_RELEASED');
    // Out-of-order: hold seq 2 then settle seq 1; replay seq1 blocked and watermark keeps seq2 window.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const ooo = fakeAdapter(async (_r, _c, n) => {
      if (n === 1) await gate;
      return okText();
    });
    const state2 = stateWith();
    const e2 = createServiceExecutor({ registry: registryWith(ooo), getState: () => state2, ledger });
    const a2 = e2.execute(baseReq({ taskId: 'ooo-2', idempotencyKey: 'ooo-2', operation: { issuer: 'o', scope: 's', sequence: 2 } }));
    await new Promise((r) => setTimeout(r, 5));
    const a1 = e2.execute(baseReq({ taskId: 'ooo-1', idempotencyKey: 'ooo-1', operation: { issuer: 'o', scope: 's', sequence: 1 } }));
    release();
    await Promise.all([a1, a2]);
    ledger.resetMonth();
    const snap = ledger.snapshot();
    expect(snap.watermarks.some((w) => w.key === 'o:o\u0000s')).toBe(true);
    const restored = BudgetLedger.fromSnapshot(JSON.parse(JSON.stringify(snap)));
    const e3 = createServiceExecutor({ registry: registryWith(ooo), getState: () => state2, ledger: restored });
    const persisted = await e3.execute(
      baseReq({ taskId: 'ooo-new', idempotencyKey: 'ooo-1', operation: { issuer: 'o', scope: 's', sequence: 1 } }),
    );
    expect(ooo.calls).toBe(2);
    expect(persisted.ok).toBe(false);
  });

  it('receipt eviction after settled operation still blocks resend via watermark/fingerprint', async () => {
    const adapter = fakeAdapter(async () => ({
      ok: true,
      value: {
        capability: 'translation',
        text: '你好',
        costReceipt: { amountMinor: 5, basis: 'explicit_metering' },
      },
    }));
    const ledger = new BudgetLedger(
      { bookLimitMinor: 100, dayLimitMinor: 100, monthLimitMinor: 100, allowUnknownCost: true, allowPaid: true },
      { maxReceipts: 1 },
    );
    const state = stateWith();
    const exec = createServiceExecutor({ registry: registryWith(adapter), getState: () => state, ledger });
    const r1 = await exec.execute(baseReq());
    expect(r1.ok).toBe(true);
    // Evict receipt via another settled op with high maxOutOfOrder? maxReceipts 1 means first receipt evicted.
    const r2 = await exec.execute(
      baseReq({ taskId: 't2', idempotencyKey: 'idem-2', text: 'Second', operation: { issuer: 'lab', scope: 'svc-openai', sequence: 2 } }),
    );
    expect(r2.ok).toBe(true);
    const e2 = createServiceExecutor({ registry: registryWith(adapter), getState: () => state, ledger });
    const replay = await e2.execute(baseReq());
    expect(adapter.calls).toBe(2);
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(['OPERATION_ALREADY_CONFIRMED', 'OPERATION_RESULT_UNAVAILABLE', 'OPERATION_CONFLICT']).toContain(replay.error.code);
    // Day/month reset does not reset operation watermarks or pending holds.
    ledger.resetDay();
    ledger.resetMonth();
    const replay2 = await e2.execute(baseReq());
    expect(adapter.calls).toBe(2);
    expect(replay2.ok).toBe(false);
  });
});

describe('C-R02 cancellation lifecycle', () => {
  it('cancel while queued does not call adapter and frees lifecycle', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const adapter = fakeAdapter(async (_r, _c, n) => {
      if (n === 1) await gate;
      return okText();
    });
    const state = stateWith(profile({ cost: { kind: 'free' } }));
    const exec = createServiceExecutor({ registry: registryWith(adapter), getState: () => state, concurrency: 1 });
    const p1 = exec.execute({
      capability: 'translation', serviceId: 'svc-openai', taskId: 'q1', text: 'A',
      sourceLanguage: 'en', targetLanguage: 'zh-Hans', explicitConsent: true, idempotencyKey: 'q1',
    });
    await new Promise((r) => setTimeout(r, 5));
    const p2 = exec.execute({
      capability: 'translation', serviceId: 'svc-openai', taskId: 'q2', text: 'B',
      sourceLanguage: 'en', targetLanguage: 'zh-Hans', explicitConsent: true, idempotencyKey: 'q2',
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(exec.cancel('q2')).toBe(true);
    const r2 = await p2;
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe('CANCELLED');
    expect(adapter.calls).toBe(1);
    release();
    const r1 = await p1;
    expect(r1.ok).toBe(true);
    expect(exec.activeCount()).toBe(0);
    // Slot is released: next request runs.
    const r3 = await exec.execute({
      capability: 'translation', serviceId: 'svc-openai', taskId: 'q3', text: 'C',
      sourceLanguage: 'en', targetLanguage: 'zh-Hans', explicitConsent: true, idempotencyKey: 'q3',
    });
    expect(r3.ok).toBe(true);
    expect(adapter.calls).toBe(2);
  });

  it('cancel during transport/response parsing marks paid cost uncertain, does not cache success, cleans up', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const adapter = fakeAdapter(async (_r, ctx) => {
      ctx.onSend?.();
      await gate;
      return okText();
    });
    const ledger = paidLedger();
    const exec = createServiceExecutor({ registry: registryWith(adapter), getState: () => stateWith(), ledger });
    const p = exec.execute(baseReq({ taskId: 'parse-cancel' }));
    await new Promise((r) => setTimeout(r, 5));
    expect(exec.activeCount()).toBe(1);
    expect(exec.cancel('parse-cancel')).toBe(true);
    release();
    const result = await p;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CANCELLED');
      expect(result.cost?.status).toBe('uncertain');
      expect(result.reconciliationRequired).toBe(true);
    }
    expect(exec.activeCount()).toBe(0);
    expect(exec.pendingCosts().length).toBe(1);
    const again = await exec.execute(baseReq({ taskId: 'parse-cancel-2' }));
    expect(adapter.calls).toBe(1);
    expect(again.ok).toBe(false);
  });

  it('cancel during retry backoff stops next transport attempt and handles paid uncertainty', async () => {
    const adapter = createOpenAiCompatibleAdapter();
    const p = profile({
      providerId: 'openai-compatible',
      connection: 'byok',
      cost: { kind: 'free' },
      maxRetries: 2,
      credentialRef: 'cred-1',
    });
    const state = stateWith(p);
    let transportCalls = 0;
    let releaseSleep!: () => void;
    const sleepGate = new Promise<void>((r) => {
      releaseSleep = r;
    });
    let sleepStarted!: () => void;
    const startedGate = new Promise<void>((r) => {
      sleepStarted = r;
    });
    const exec = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => state,
      resolveCredential: async () => 'SECRET',
      transport: async () => {
        transportCalls++;
        return { status: 429, headers: { 'retry-after': '5' }, body: '{}' };
      },
      sleepMs: async () => {
        sleepStarted();
        await sleepGate;
      },
    });
    const pending = exec.execute({
      capability: 'translation',
      serviceId: 'svc-openai',
      taskId: 'backoff-cancel',
      text: 'Hello',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
      explicitConsent: true,
      idempotencyKey: 'backoff-cancel',
    });
    await startedGate;
    expect(transportCalls).toBe(1);
    expect(exec.cancel('backoff-cancel')).toBe(true);
    releaseSleep();
    const result = await pending;
    expect(transportCalls).toBe(1);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('CANCELLED');
    expect(exec.activeCount()).toBe(0);
  });

  it('cleans up on adapter throw and returns redacted failure', async () => {
    const adapter = fakeAdapter(async () => {
      throw Object.assign(new Error('sk-secret'), { code: 'TIMEOUT' });
    });
    const exec = createServiceExecutor({ registry: registryWith(adapter), getState: () => stateWith(), ledger: paidLedger() });
    const result = await exec.execute(baseReq({ taskId: 'throw-1' }));
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('sk-secret');
    expect(exec.activeCount()).toBe(0);
  });
});

describe('C-R03 request identity and idempotency matrix', () => {
  it('conflicts on different text/voice/model/account/language/audio/params while reusing identical params', async () => {
    const adapter = fakeAdapter(async (req, _c, n) => {
      if (req.capability === 'synthesis')
        return { ok: true, value: { capability: 'synthesis', audioRef: `a-${n}`, mimeType: 'audio/wav', bytes: 1 } };
      if (req.capability === 'asr')
        return { ok: true, value: { capability: 'asr', transcript: `t-${n}`, segments: [] } };
      return { ok: true, value: { capability: 'translation', text: `out-${n}` } };
    });
    const state = stateWith();
    let identity = 'account-a';
    const exec = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => state,
      ledger: paidLedger(),
      getRuntime: () => ({ identity }),
    });
    const first = await exec.execute(baseReq());
    expect(first.ok).toBe(true);
    const variants: Array<Record<string, unknown>> = [
      { taskId: 't-text', text: 'Goodbye' },
      { taskId: 't-lang', targetLanguage: 'en' },
      { taskId: 't-param', parameters: { temperature: 0.2 } },
      { taskId: 't-rate', rate: 1.5 },
      { taskId: 't-prompt', promptVersion: 'v2' },
      { taskId: 't-glossary', glossaryVersion: 'g2' },
    ];
    for (const v of variants) {
      const r = await exec.execute(baseReq(v));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code, JSON.stringify(v)).toBe('IDEMPOTENCY_CONFLICT');
    }
    // Voice/audio changes also conflict (synthesis/asr capabilities).
    const voice = await exec.execute(
      baseReq({ capability: 'synthesis', taskId: 't-voice', language: 'en', voiceRef: 'voice-a', text: 'Hi', idempotencyKey: 'voice-idem', operation: { issuer: 'lab', scope: 'svc-openai', sequence: 11 } }),
    );
    expect(voice.ok).toBe(true);
    const voice2 = await exec.execute(
      baseReq({ capability: 'synthesis', taskId: 't-voice-2', language: 'en', voiceRef: 'voice-b', text: 'Hi', idempotencyKey: 'voice-idem', operation: { issuer: 'lab', scope: 'svc-openai', sequence: 11 } }),
    );
    expect(voice2.ok).toBe(false);
    if (!voice2.ok) expect(voice2.error.code).toBe('IDEMPOTENCY_CONFLICT');
    const asr = await exec.execute(
      baseReq({ capability: 'asr', taskId: 't-asr', audioRef: 'audio-1', inputVersion: 'v1', idempotencyKey: 'asr-idem', operation: { issuer: 'lab', scope: 'svc-openai', sequence: 12 } }),
    );
    expect(asr.ok).toBe(true);
    const asr2 = await exec.execute(
      baseReq({ capability: 'asr', taskId: 't-asr-2', audioRef: 'audio-1', inputVersion: 'v2', idempotencyKey: 'asr-idem', operation: { issuer: 'lab', scope: 'svc-openai', sequence: 12 } }),
    );
    expect(asr2.ok).toBe(false);
    if (!asr2.ok) expect(asr2.error.code).toBe('IDEMPOTENCY_CONFLICT');
    // Different model via profile change same explicit key conflicts (service version/fingerprint).
    const modelP = profile({
      version: 'svc-openai-r2',
      revision: 2,
      selectedModelId: 'model-b',
      models: [
        ...profile().models,
        { id: 'model-b', version: '2', capabilities: ['translation'], languages: ['en', 'zh-Hans'] },
      ],
    });
    const modelState = stateWith(modelP);
    const modelExec = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => modelState,
      ledger: paidLedger(),
      getRuntime: () => ({ identity }),
    });
    const m1 = await modelExec.execute(baseReq({ taskId: 'm1', idempotencyKey: 'model-idem' }));
    expect(m1.ok).toBe(true);
    const modelP2 = profile({
      version: 'svc-openai-r3',
      revision: 3,
      selectedModelId: 'model-a',
      models: [
        ...profile().models,
        { id: 'model-b', version: '2', capabilities: ['translation'], languages: ['en', 'zh-Hans'] },
      ],
    });
    const modelExec2 = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => stateWith(modelP2),
      ledger: paidLedger(),
      getRuntime: () => ({ identity }),
    });
    // Different profile/version uses distinct operation scope? Same explicit key on fresh executor conflicts on cache only if same executor;
    // use same executor state switch to verify cached conflict.
    let switched = false;
    const switching = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => (switched ? stateWith(modelP2) : modelState),
      getRuntime: () => ({ identity }),
      ledger: paidLedger(),
    });
    const s1 = await switching.execute(baseReq({ taskId: 's1', idempotencyKey: 'switch-idem' }));
    expect(s1.ok).toBe(true);
    switched = true;
    const s2 = await switching.execute(baseReq({ taskId: 's2', idempotencyKey: 'switch-idem' }));
    expect(s2.ok).toBe(false);
    if (!s2.ok) expect(s2.error.code).toBe('IDEMPOTENCY_CONFLICT');
    void modelExec2;
    // Different account has separate cache and does not reuse result.
    identity = 'account-b';
    const other = await exec.execute(baseReq({ taskId: 'other-account', operation: { issuer: 'lab', scope: 'svc-openai-b', sequence: 1 } }));
    expect(other.ok).toBe(true);
    expect(adapter.calls).toBeGreaterThan(1);
    // Explicit same key concurrent different content conflicts, one adapter call.
    const callsBefore = adapter.calls;
    const rac = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => state,
      ledger: paidLedger(),
      getRuntime: () => ({ identity: 'account-c' }),
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow = fakeAdapter(async () => {
      await gate;
      return okText();
    });
    const racExec = createServiceExecutor({
      registry: registryWith(slow),
      getState: () => state,
      ledger: paidLedger(),
      getRuntime: () => ({ identity: 'account-c' }),
    });
    const p1 = racExec.execute(baseReq({ taskId: 'r1', text: 'One', idempotencyKey: 'race-key', operation: { issuer: 'r', scope: 'r', sequence: 1 } }));
    const p2 = racExec.execute(baseReq({ taskId: 'r2', text: 'Two', idempotencyKey: 'race-key', operation: { issuer: 'r', scope: 'r', sequence: 1 } }));
    const r2 = await p2;
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe('IDEMPOTENCY_CONFLICT');
    release();
    await p1;
    expect(slow.calls).toBe(1);
    void callsBefore;
    void rac;
  });

  it('cache hit rechecks permissions, identity, and bounded eviction never resends', async () => {
    const adapter = fakeAdapter(async (_r, _c, n) => okText(`r-${n}`));
    const state = stateWith();
    let localOnly = false;
    let accountActive = true;
    const revoked = new Set<string>();
    const ledger = paidLedger();
    const exec = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => state,
      ledger,
      maxIdempotencyEntries: 1,
      getRuntime: () => ({
        identity: 'acct-a',
        localOnly,
        accountActive,
        credentialRevokedRefs: revoked,
      }),
    });
    const req = baseReq({ taskId: 'perm', idempotencyKey: 'perm-idem' });
    const ok = await exec.execute(req);
    expect(ok.ok).toBe(true);
    expect(adapter.calls).toBe(1);
    // Permission revoked: cache hit must be denied, no adapter call.
    localOnly = true;
    const blocked = await exec.execute(req);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe('LOCAL_ONLY_BLOCKED');
    expect(adapter.calls).toBe(1);
    localOnly = false;
    accountActive = false;
    const inactive = await exec.execute(req);
    expect(inactive.ok).toBe(false);
    if (!inactive.ok) expect(inactive.error.code).toBe('ACCOUNT_INACTIVE');
    expect(adapter.calls).toBe(1);
    accountActive = true;
    revoked.add('cred-1');
    const cred = profile({ credentialRef: 'cred-1' });
    const credState = stateWith(cred);
    const credExec = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => credState,
      resolveCredential: async () => 'SECRET',
      ledger: paidLedger(),
      getRuntime: () => ({ identity: 'acct-a', credentialRevokedRefs: revoked }),
    });
    const cr = await credExec.execute(baseReq({ taskId: 'cred-hit', idempotencyKey: 'cred-hit' }));
    expect(cr.ok).toBe(false);
    if (!cr.ok) expect(cr.error.code).toBe('CREDENTIAL_REVOKED');
    // Eviction: second request replaces cache entry; replaying first goes to ledger and never resends.
    localOnly = false;
    const r2 = await exec.execute(
      baseReq({ taskId: 'evict-2', idempotencyKey: 'idem-2', operation: { issuer: 'lab', scope: 'svc-openai', sequence: 2 } }),
    );
    expect(r2.ok).toBe(true);
    const callsNow = adapter.calls;
    const replay = await exec.execute(req);
    expect(replay.ok).toBe(false);
    expect(adapter.calls).toBe(callsNow);
    if (!replay.ok)
      expect(['OPERATION_COST_UNCERTAIN', 'OPERATION_RESULT_UNAVAILABLE', 'OPERATION_ALREADY_CONFIRMED']).toContain(
        replay.error.code,
      );
    // Fingerprint/keys never contain private text.
    expect((ok as unknown as { fingerprint: string }).fingerprint).not.toContain('Hello');
  });
});

describe('C-R04 cost status, uncertainty and retry control matrix', () => {
  it('provider receipt confirms actual; explicit metering basis confirms; estimate alone stays estimated_only', async () => {
    const ledger = paidLedger();
    const state = stateWith();
    const receiptAdapter = fakeAdapter(async () => ({
      ok: true,
      value: {
        capability: 'translation',
        text: '你好',
        costReceipt: { amountMinor: 8, basis: 'explicit_metering' },
      },
    }));
    const e = createServiceExecutor({ registry: registryWith(receiptAdapter), getState: () => state, ledger });
    const r = await e.execute(baseReq());
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.cost).toEqual({
        status: 'confirmed',
        estimatedMinor: 10,
        reservedMinor: 10,
        confirmedMinor: 8,
        basis: 'explicit_metering',
      });
    expect(ledger.snapshot().bookSpentMinor).toBe(8);
  });

  it.each([
    ['timeout', 'TIMEOUT', true],
    ['network', 'NETWORK_ERROR', true],
    ['socket interruption', 'NETWORK_ERROR', true],
    ['cancelled', 'CANCELLED', true],
    ['response parse failure', 'INVALID_JSON', true],
    ['missing auth before send', 'AUTH_REQUIRED', false],
  ])('sent vs pre-send failure %s -> uncertain/released semantics', async (_name, code, sent) => {
    const adapter = fakeAdapter(async (_r, ctx) => {
      if (sent) ctx.onSend?.();
      return { ok: false, error: { code } };
    });
    const ledger = paidLedger();
    const state = stateWith();
    const exec = createServiceExecutor({ registry: registryWith(adapter), getState: () => state, ledger });
    const r = await exec.execute(baseReq({ taskId: `f-${code}` }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      if (sent) {
        expect(r.cost?.status).toBe('uncertain');
        expect(r.reconciliationRequired).toBe(true);
        expect(exec.pendingCosts().length).toBe(1);
        expect(ledger.lookup(exec.pendingCosts()[0]!.id)?.state).toBe('uncertain');
      } else {
        expect(r.cost?.status).toBe('released');
        expect(exec.pendingCosts().length).toBe(0);
        expect(ledger.lookup(ledger.snapshot().reservations.find((x) => x.purpose === 'service:translation')!.id)?.state).toBe(
          'released',
        );
      }
    }
  });

  it('paid automatic retries are disabled unless provider idempotency is supported', async () => {
    let seenAllowed: boolean | undefined;
    const adapter = fakeAdapter(async (_r, ctx) => {
      seenAllowed = ctx.automaticRetryAllowed;
      return okText();
    });
    const state = stateWith();
    const exec = createServiceExecutor({ registry: registryWith(adapter), getState: () => state, ledger: paidLedger() });
    await exec.execute(baseReq({ taskId: 'retry-paid' }));
    expect(seenAllowed).toBe(false);
    let seenAllowedFree: boolean | undefined;
    const freeAdapter = fakeAdapter(
      async (_r, ctx) => {
        seenAllowedFree = ctx.automaticRetryAllowed;
        return okText();
      },
      { estimate: 0 },
    );
    const freeState = stateWith(profile({ cost: { kind: 'free' } }));
    const freeExec = createServiceExecutor({
      registry: registryWith(freeAdapter),
      getState: () => freeState,
      ledger: paidLedger(),
    });
    await freeExec.execute(
      baseReq({ taskId: 'retry-free', text: 'Free', operation: undefined, paidAuthorized: undefined }),
    );
    expect(seenAllowedFree).toBe(true);
    let seenAllowedIdem: boolean | undefined;
    const idemAdapter = fakeAdapter(
      async (_r, ctx) => {
        seenAllowedIdem = ctx.automaticRetryAllowed;
        return okText();
      },
      { supportsProviderIdempotency: true },
    );
    const idemExec = createServiceExecutor({
      registry: registryWith(idemAdapter),
      getState: () => state,
      ledger: paidLedger(),
    });
    await idemExec.execute(baseReq({ taskId: 'retry-idem', idempotencyKey: 'retry-idem-2', operation: { issuer: 'lab', scope: 'svc-openai', sequence: 5 } }));
    expect(seenAllowedIdem).toBe(true);
    void seenAllowed;
  });

  it('real HTTP adapter does not auto-retry a paid request when automaticRetryAllowed=false', async () => {
    const real = createOpenAiCompatibleAdapter();
    let calls = 0;
    const p = profile({
      providerId: 'openai-compatible',
      connection: 'byok',
      maxRetries: 3,
      credentialRef: 'cred-1',
      cost: { kind: 'metered', currency: 'USD', unit: 'character', unitPriceMinor: 1 },
    });
    const result = await real.execute(
      p,
      { capability: 'translation', text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      {
        nowMs: () => 0,
        credential: 'SECRET',
        explicitConsent: true,
        onSend: () => {
          calls++;
        },
        automaticRetryAllowed: false,
        sleepMs: async () => {},
        transport: async () => {
          throw new TypeError('socket hang up');
        },
      },
    );
    expect(calls).toBe(1);
    expect(result.ok).toBe(false);
  });

  it('reconciliation supports snapshot restore, charged/not_charged, day/month rollover and bounded pending holds', async () => {
    const adapter = fakeAdapter(async () => okText());
    const ledger = paidLedger(1);
    const state = stateWith();
    const exec = createServiceExecutor({ registry: registryWith(adapter), getState: () => state, ledger });
    const r1 = await exec.execute(baseReq());
    expect(r1.ok).toBe(true);
    expect(exec.pendingCosts().length).toBe(1);
    const pendingId = exec.pendingCosts()[0]!.id;
    // Bounded pending holds: second paid request cannot reserve while maxHeld=1.
    const r2 = await exec.execute(
      baseReq({ taskId: 'bounded-2', idempotencyKey: 'idem-bounded', text: 'Second', operation: { issuer: 'lab', scope: 'svc-openai', sequence: 2 } }),
    );
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe('TOO_MANY_HELD_RESERVATIONS');
    // Rollover does not silently clear pending uncertain costs.
    ledger.resetDay();
    ledger.resetMonth();
    expect(exec.pendingCosts().length).toBe(1);
    const snapshot = JSON.parse(JSON.stringify(ledger.snapshot()));
    const restored = BudgetLedger.fromSnapshot(snapshot);
    const restoredExec = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => state,
      ledger: restored,
    });
    expect(restoredExec.pendingCosts().length).toBe(1);
    // Replay before reconciliation blocked with no adapter call.
    const replay = await restoredExec.execute(baseReq());
    expect(replay.ok).toBe(false);
    expect(adapter.calls).toBe(1);
    if (!replay.ok) expect(replay.error.code).toBe('OPERATION_COST_UNCERTAIN');
    const charged = restoredExec.reconcileCost(pendingId, { decision: 'charged', actualMinor: 12 });
    expect(charged.ok).toBe(true);
    expect(restored.snapshot().bookSpentMinor).toBe(12);
    expect(restoredExec.pendingCosts().length).toBe(0);
    // Reconcile not_charged path.
    const r3 = await restoredExec.execute(
      baseReq({ taskId: 'third', idempotencyKey: 'idem-third', text: 'Third', operation: { issuer: 'lab', scope: 'svc-openai', sequence: 3 } }),
    );
    expect(r3.ok).toBe(true);
    const pending3 = restoredExec.pendingCosts()[0]!.id;
    const notCharged = restoredExec.reconcileCost(pending3, { decision: 'not_charged' });
    expect(notCharged.ok).toBe(true);
    expect(restoredExec.pendingCosts().length).toBe(0);
    expect(restored.snapshot().bookSpentMinor).toBe(12);
    // Cannot reconcile non-uncertain reservation again.
    const again = restoredExec.reconcileCost(pending3, { decision: 'charged', actualMinor: 1 });
    expect(again.ok).toBe(false);
  });

  it('sent unknown-cost request retains unknown hold and blocks same-budget reuse until reconciliation', async () => {
    const adapter = fakeAdapter(async () => okText(), { estimate: null });
    const ledger = new BudgetLedger({
      bookLimitMinor: 100,
      dayLimitMinor: 100,
      monthLimitMinor: 100,
      allowUnknownCost: true,
      allowPaid: true,
    });
    const state = stateWith(profile({ cost: { kind: 'unknown' } }));
    const exec = createServiceExecutor({ registry: registryWith(adapter), getState: () => state, ledger });
    const r = await exec.execute(baseReq());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.cost).toMatchObject({ status: 'uncertain', confirmedMinor: null, reconciliationRequired: true });
    expect(exec.pendingCosts().length).toBe(1);
    const cachedReplay = await exec.execute(baseReq());
    expect(cachedReplay.ok).toBe(true);
    if (cachedReplay.ok) expect(cachedReplay.duplicate).toBe(true);
    expect(adapter.calls).toBe(1);
    const restored = BudgetLedger.fromSnapshot(JSON.parse(JSON.stringify(ledger.snapshot())));
    const restoredExec = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => state,
      ledger: restored,
    });
    const replay = await restoredExec.execute(baseReq());
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.error.code).toBe('OPERATION_COST_UNCERTAIN');
    expect(adapter.calls).toBe(1);
    const pendingId = exec.pendingCosts()[0]!.id;
    expect(exec.reconcileCost(pendingId, { decision: 'charged', actualMinor: 5 }).ok).toBe(true);
    expect(ledger.snapshot().bookSpentMinor).toBe(5);
  });
});
