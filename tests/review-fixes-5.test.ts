import { describe, expect, it } from 'vitest';
import type {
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
    capabilities: ['translation'],
    models: [
      { id: 'model-a', version: '1', capabilities: ['translation'], languages: ['en', 'zh-Hans'] },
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

function fakeAdapter(
  execute: ServiceAdapter['execute'],
  estimateAmount: number | null = 10,
): ServiceAdapter & { calls: number } {
  const adapter = {
    calls: 0,
    id: 'fake-adapter',
    providerId: 'fake-provider',
    connection: 'byok' as const,
    capabilities: ['translation'] as const,
    validateConfig: () => ({ ok: true as const, value: undefined }),
    estimateCost: () =>
      estimateAmount === null
        ? { ok: true as const, value: { known: false as const, reason: 'unknown' } }
        : { ok: true as const, value: { known: true as const, amountMinor: estimateAmount } },
    checkLanguages: () => ({ ok: true as const, value: undefined }),
    testConnection: async (_p: AiServiceProfile, ctx: { nowMs: () => number }) => ({
      status: 'available' as const,
      checkedAt: ctx.nowMs(),
      checks: { network: true, protocol: true, execution: 'not_run' as const },
    }),
    execute: async (
      p: AiServiceProfile,
      req: Parameters<ServiceAdapter['execute']>[1],
      ctx: Parameters<ServiceAdapter['execute']>[2],
    ) => {
      adapter.calls++;
      return execute(p, req, ctx);
    },
    cancel: () => false,
    normalizeError: (e: unknown) => ({
      code: typeof e === 'object' && e && 'code' in e ? String((e as { code: unknown }).code) : 'SERVICE_ERROR',
      category: 'provider' as const,
      retryable: false,
    }),
  };
  return adapter;
}

function stateWith(profileValue: AiServiceProfile): ServiceCenterState {
  const added = addService(emptyServiceCenterState(), profileValue);
  if (!added.ok) throw Error(added.error.code);
  return added.value;
}

const ledgerWithPaid = () =>
  new BudgetLedger({
    bookLimitMinor: 1000,
    dayLimitMinor: 1000,
    monthLimitMinor: 1000,
    allowUnknownCost: false,
    allowPaid: true,
  });

const baseRequest = {
  capability: 'translation' as const,
  serviceId: 'svc-openai',
  taskId: 'paid-task-1',
  text: 'Hello',
  sourceLanguage: 'en',
  targetLanguage: 'zh-Hans',
  explicitConsent: true,
  paidAuthorized: true,
  operation: { issuer: 'lab', scope: 'svc-openai', sequence: 1 },
  idempotencyKey: 'idem-1',
};

describe('C-R01 restored executor must not resend a confirmed operation', () => {
  it('replaying the same paid request after ledger snapshot restore does not call adapter again', async () => {
    const adapter = fakeAdapter(async () => ({
      ok: true,
      value: { capability: 'translation', text: '你好' } as ServiceCapabilityResult,
    }));
    const ledger = ledgerWithPaid();
    const state = stateWith(profile());
    const first = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => state,
      ledger,
    });
    const r1 = await first.execute(baseRequest);
    expect(r1.ok).toBe(true);
    expect(adapter.calls).toBe(1);
    const snapshot = ledger.snapshot();
    const restored = BudgetLedger.fromSnapshot(snapshot);
    const second = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => state,
      ledger: restored,
    });
    const r2 = await second.execute(baseRequest);
    expect(adapter.calls).toBe(1);
    expect(r2.ok).toBe(false);
  });
});

describe('C-R02 cancel while credential resolution is pending', () => {
  it('does not call adapter when cancel happens before credential promise resolves', async () => {
    const adapter = fakeAdapter(async () => ({
      ok: true,
      value: { capability: 'translation', text: '你好' } as ServiceCapabilityResult,
    }));
    let release!: (value: string | undefined) => void;
    const credentialPromise = new Promise<string | undefined>((resolve) => {
      release = resolve;
    });
    const p = profile({ credentialRef: 'cred-1' });
    const executor = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => stateWith(p),
      resolveCredential: () => credentialPromise,
      ledger: new BudgetLedger({
        bookLimitMinor: 1000,
        dayLimitMinor: 1000,
        monthLimitMinor: 1000,
        allowUnknownCost: false,
        allowPaid: true,
      }),
    });
    const pending = executor.execute({ ...baseRequest, taskId: 'cred-cancel' });
    await Promise.resolve();
    executor.cancel('cred-cancel');
    release('SECRET-VALUE');
    const result = await pending;
    expect(adapter.calls).toBe(0);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('CANCELLED');
  });
});

describe('C-R03 same idempotency key with different input must conflict', () => {
  it('returns explicit conflict instead of first cached result and does not call adapter', async () => {
    const adapter = fakeAdapter(async (_p, req) => ({
      ok: true,
      value: {
        capability: 'translation',
        text: req.capability === 'translation' ? `out:${req.text}` : 'x',
      } as ServiceCapabilityResult,
    }));
    const executor = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => stateWith(profile()),
      ledger: ledgerWithPaid(),
    });
    const r1 = await executor.execute(baseRequest);
    expect(r1.ok).toBe(true);
    const r2 = await executor.execute({ ...baseRequest, text: 'Goodbye' });
    expect(adapter.calls).toBe(1);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});

describe('C-R04 estimated cost must not be reported as confirmed actual cost', () => {
  it('successful paid call without provider receipt keeps cost unconfirmed', async () => {
    const adapter = fakeAdapter(async () => ({
      ok: true,
      value: { capability: 'translation', text: '你好' } as ServiceCapabilityResult,
    }));
    const executor = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => stateWith(profile()),
      ledger: ledgerWithPaid(),
    });
    const result = await executor.execute(baseRequest);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const cost = result.cost as unknown as {
        status?: string;
        confirmedMinor?: number | null;
        chargedMinor?: number | null;
      };
      expect(cost.status === 'confirmed').toBe(false);
      expect(cost.confirmedMinor ?? cost.chargedMinor ?? null).toBe(null);
    }
  });

  it('sent paid request failure with unknown outcome does not release budget for reuse', async () => {
    const adapter = fakeAdapter(async (_p, _r, ctx) => {
      ctx.onSend?.();
      throw new TypeError('socket hang up');
    });
    const ledger = ledgerWithPaid();
    const executor = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => stateWith(profile()),
      ledger,
    });
    const result = await executor.execute(baseRequest);
    expect(result.ok).toBe(false);
    const reservations = ledger.snapshot().reservations.filter((r) => r.purpose === 'service:translation');
    expect(reservations.length).toBe(1);
    expect(['held', 'uncertain']).toContain(reservations[0]!.state);
  });
});
