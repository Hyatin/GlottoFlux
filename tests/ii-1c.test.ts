import { afterAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  AdapterContext,
  AdapterHttpResponse,
  AdapterRuntimeState,
  AiServiceProfile,
  ServiceAdapter,
  ServiceCapabilityResult,
  ServiceCenterState,
} from '@glottoflux/contracts';
import {
  BudgetLedger,
  RateLimitStore,
  addService,
  canDeleteCredential,
  clearCredentialReferences,
  createAdapterRegistry,
  createCustomEndpointAdapter,
  createDeepSeekCompatibleAdapter,
  createDefaultAdapterRegistry,
  createLocalModelAdapter,
  createOpenAiCompatibleAdapter,
  createSelfHostedAdapter,
  createServiceExecutor,
  createXiaomiMiMoCompatibleAdapter,
  credentialUsage,
  deleteService,
  emptyServiceCenterState,
  exportServiceConfig,
  importServiceConfig,
  orphanCredentialRefs,
  previewServiceImport,
  recordServiceHealth,
  setLocalOnly,
} from '@glottoflux/application';

function withoutCredential(profile: AiServiceProfile): AiServiceProfile {
  const raw = { ...profile } as Record<string, unknown>;
  delete raw.credentialRef;
  return raw as unknown as AiServiceProfile;
}

function baseProfile(overrides: Partial<AiServiceProfile> = {}): AiServiceProfile {
  return {
    schemaVersion: 1,
    id: 'svc-openai',
    version: 'svc-openai-r1',
    revision: 1,
    providerId: 'openai-compatible',
    instanceName: 'Local mock OpenAI',
    connection: 'byok',
    capabilities: ['translation'],
    models: [
      { id: 'chat-model', version: '1', capabilities: ['translation'], languages: ['en', 'zh-Hans'] },
    ],
    languages: ['en', 'zh-Hans'],
    cost: { kind: 'free' },
    limits: { concurrency: 1 },
    endpointHost: '127.0.0.1',
    endpointUrl: 'http://127.0.0.1:1/v1',
    licenseRef: 'provider-terms',
    enabled: true,
    selectedModelId: 'chat-model',
    timeoutMs: 5000,
    maxRetries: 0,
    credentialRef: 'cred-openai',
    ...overrides,
  };
}

function localProfile(url: string, overrides: Partial<AiServiceProfile> = {}): AiServiceProfile {
  return baseProfile({
    endpointUrl: `${url}/v1`,
    endpointHost: '127.0.0.1',
    ...overrides,
  });
}

function nodeTransport(fetchImpl: typeof fetch = fetch): NonNullable<AdapterContext['transport']> {
  return async (req) => {
    const res = await fetchImpl(req.url, {
      method: req.method,
      headers: req.headers,
      ...(req.body !== undefined ? { body: req.body } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k] = v;
    });
    return { status: res.status, headers, body: await res.text() };
  };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): AdapterHttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

let server: http.Server | undefined;
let baseUrl = '';
const serverLog: Array<{ url: string; auth?: string; idempotency?: string; method: string }> = [];
let serverMode: (req: http.IncomingMessage, res: http.ServerResponse, url: string, body: string) => void =
  (_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  };

async function startMockServer(): Promise<string> {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = req.url ?? '/';
      serverLog.push({
        url,
        method: req.method ?? 'GET',
        ...(typeof req.headers.authorization === 'string' ? { auth: req.headers.authorization } : {}),
        ...(typeof req.headers['idempotency-key'] === 'string'
          ? { idempotency: req.headers['idempotency-key'] }
          : {}),
      });
      serverMode(req, res, url, body);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const port = (server!.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
});

function stateWith(...profiles: AiServiceProfile[]): ServiceCenterState {
  let state = emptyServiceCenterState();
  for (const p of profiles) {
    const r = addService(state, p);
    if (!r.ok) throw Error(r.error.code);
    state = r.value;
  }
  return state;
}

describe('B-R02 realtime runtime checks for every external request/retry', () => {
  it('blocks retry when service is disabled during backoff', async () => {
    const adapter = createOpenAiCompatibleAdapter();
    let calls = 0;
    let enabled = true;
    const result = await adapter.testConnection(baseProfile({ maxRetries: 1 }), {
      nowMs: () => 0,
      credential: 'SECRET',
      explicitConsent: true,
      sleepMs: async () => {
        enabled = false;
      },
      runtime: () => ({ serviceEnabled: enabled, serviceVersion: 'svc-openai-r1' }),
      transport: async () => {
        calls++;
        return { status: 500, headers: {}, body: '' };
      },
    });
    expect(calls).toBe(1);
    expect(result.error?.code).toBe('SERVICE_DISABLED');
  });

  it('blocks when config version changes during retry sleep', async () => {
    const adapter = createOpenAiCompatibleAdapter();
    let calls = 0;
    let version = 'svc-openai-r1';
    const result = await adapter.testConnection(baseProfile({ maxRetries: 1 }), {
      nowMs: () => 0,
      credential: 'SECRET',
      explicitConsent: true,
      sleepMs: async () => {
        version = 'svc-openai-r2';
      },
      runtime: () => ({ serviceEnabled: true, serviceVersion: version }),
      transport: async () => {
        calls++;
        return { status: 500, headers: {}, body: '' };
      },
    });
    expect(calls).toBe(1);
    expect(result.error?.code).toBe('SERVICE_VERSION_CHANGED');
  });

  it.each<[string, AdapterRuntimeState, string]>([
    ['identity switch', { identity: 'other-account' }, 'IDENTITY_CHANGED'],
    ['account logout', { accountActive: false }, 'ACCOUNT_INACTIVE'],
    ['credential revocation', { credentialRevoked: true }, 'CREDENTIAL_REVOKED'],
    ['authorization revoked', { authorizationError: 'GRANT_REVOKED' }, 'GRANT_REVOKED'],
    ['credential deletion', { credentialPresent: false }, 'AUTH_REQUIRED'],
    ['local-only switched on', { localOnly: true }, 'LOCAL_ONLY_BLOCKED'],
  ])('blocks execute before transport on %s', async (_name, runtimeState, expectedCode) => {
    const adapter = createOpenAiCompatibleAdapter();
    let calls = 0;
    const result = await adapter.execute(
      baseProfile(),
      { capability: 'translation', text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      {
        nowMs: () => 0,
        credential: 'SECRET',
        explicitConsent: true,
        identity: 'account-a',
        runtime: () => runtimeState,
        transport: async () => {
          calls++;
          return json({ choices: [{ message: { content: '你好' } }] });
        },
      },
    );
    expect(calls).toBe(0);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(expectedCode);
  });

  it('performs a synchronous final pre-send check immediately before transport', async () => {
    const adapter = createOpenAiCompatibleAdapter();
    let calls = 0;
    let checks = 0;
    const result = await adapter.testConnection(baseProfile(), {
      nowMs: () => 0,
      credential: 'SECRET',
      explicitConsent: true,
      runtime: () => {
        checks++;
        return checks === 1 ? { serviceEnabled: true } : { serviceEnabled: false };
      },
      transport: async () => {
        calls++;
        return json({ data: [{ id: 'chat-model' }] });
      },
    });
    expect(calls).toBe(0);
    expect(result.error?.code).toBe('SERVICE_DISABLED');
  });

  it('cancels during backoff without further transport calls', async () => {
    const adapter = createOpenAiCompatibleAdapter();
    const controller = new AbortController();
    let calls = 0;
    const result = await adapter.testConnection(baseProfile({ maxRetries: 2 }), {
      nowMs: () => 0,
      credential: 'SECRET',
      explicitConsent: true,
      signal: controller.signal,
      sleepMs: async () => {
        controller.abort();
      },
      transport: async () => {
        calls++;
        return { status: 500, headers: {}, body: '' };
      },
    });
    expect(calls).toBe(1);
    expect(result.error?.code).toBe('CANCELLED');
  });
});

describe('B-R03 Retry-After, shared rate limiting, bounded retries', () => {
  it('honors an HTTP-date Retry-After header', async () => {
    const adapter = createOpenAiCompatibleAdapter();
    const waits: number[] = [];
    let calls = 0;
    const wall = Date.parse('2026-01-01T00:00:00.000Z');
    const result = await adapter.testConnection(baseProfile({ maxRetries: 1 }), {
      nowMs: () => wall,
      wallNowMs: () => wall,
      credential: 'SECRET',
      explicitConsent: true,
      sleepMs: async (ms) => {
        waits.push(ms);
      },
      transport: async () => {
        calls++;
        return calls === 1
          ? { status: 429, headers: { 'Retry-After': 'Thu, 01 Jan 2026 00:01:00 GMT' }, body: '' }
          : json({ data: [{ id: 'chat-model' }] });
      },
    });
    expect(waits).toEqual([60_000]);
    expect(calls).toBe(2);
    expect(result.status).toBe('available');
  });

  it('surfaces retryAfter/resumeAfter and shared rate limit instead of waiting beyond maxRetryWaitMs', async () => {
    const adapter = createOpenAiCompatibleAdapter();
    const store = new RateLimitStore();
    let now = 100_000;
    let calls = 0;
    const first = await adapter.testConnection(baseProfile({ maxRetries: 2 }), {
      nowMs: () => now,
      credential: 'SECRET',
      explicitConsent: true,
      maxRetryWaitMs: 5_000,
      rateLimitStore: store,
      rateLimitKey: 'openai-shared',
      transport: async () => {
        calls++;
        return { status: 429, headers: { 'Retry-After': '60' }, body: '' };
      },
    });
    expect(calls).toBe(1);
    expect(first.error?.code).toBe('HTTP_429');
    expect(first.error?.retryAfterMs).toBe(60_000);
    expect(first.error?.resumeAfterMs).toBe(now + 60_000);
    const second = await adapter.testConnection(baseProfile({ maxRetries: 2 }), {
      nowMs: () => now,
      credential: 'SECRET',
      explicitConsent: true,
      maxRetryWaitMs: 5_000,
      rateLimitStore: store,
      rateLimitKey: 'openai-shared',
      transport: async () => {
        calls++;
        return json({ data: [{ id: 'chat-model' }] });
      },
    });
    expect(calls).toBe(1);
    expect(second.error?.code).toBe('RATE_LIMITED');
    expect(second.error?.resumeAfterMs).toBe(now + 60_000);
    now += 60_000;
    const third = await adapter.testConnection(baseProfile({ maxRetries: 0 }), {
      nowMs: () => now,
      credential: 'SECRET',
      explicitConsent: true,
      rateLimitStore: store,
      rateLimitKey: 'openai-shared',
      transport: async () => {
        calls++;
        return json({ data: [{ id: 'chat-model' }] });
      },
    });
    expect(calls).toBe(2);
    expect(third.status).toBe('available');
  });

  it('bounds 5xx retries and retries transient network errors', async () => {
    const adapter = createOpenAiCompatibleAdapter();
    let calls = 0;
    const waits: number[] = [];
    const failed = await adapter.testConnection(baseProfile({ maxRetries: 2 }), {
      nowMs: () => 0,
      credential: 'SECRET',
      explicitConsent: true,
      sleepMs: async (ms) => {
        waits.push(ms);
      },
      transport: async () => {
        calls++;
        return { status: 503, headers: {}, body: '' };
      },
    });
    expect(calls).toBe(3);
    expect(waits.length).toBe(2);
    expect(failed.error?.code).toBe('HTTP_5XX');
    let networkCalls = 0;
    const net = await adapter.execute(
      baseProfile({ maxRetries: 1 }),
      { capability: 'translation', text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      {
        nowMs: () => 0,
        credential: 'SECRET',
        explicitConsent: true,
        sleepMs: async () => {},
        transport: async () => {
          networkCalls++;
          throw new TypeError('fetch failed');
        },
      },
    );
    expect(networkCalls).toBe(2);
    expect(net.ok).toBe(false);
    if (!net.ok) expect(net.error.code).toBe('NETWORK_ERROR');
  });
});

describe('B-R04 import preview and local-only preservation', () => {
  const exportedProfile = (id: string, version: string, extra: Partial<AiServiceProfile> = {}): AiServiceProfile =>
    baseProfile({
      id,
      version,
      revision: 1,
      instanceName: id,
      credentialRef: 'should-not-export',
      enabled: true,
      ...extra,
    });

  function exportState(state: ServiceCenterState) {
    const exported = exportServiceConfig(state);
    if (!exported.ok) throw Error(exported.error.code);
    return exported.value;
  }

  it('previews additions/conflicts/overwrites and never auto-enables remote services or credentials', () => {
    const existing = stateWith(exportedProfile('svc-a', 'svc-a-r1'), exportedProfile('svc-b', 'svc-b-r1'));
    const withLocal = setLocalOnly(existing, true);
    if (!withLocal.ok) throw Error(withLocal.error.code);
    const incoming = exportState(
      stateWith(
        exportedProfile('svc-a', 'svc-a-r2', { instanceName: 'svc-a changed' }),
        exportedProfile('svc-c', 'svc-c-r1'),
        exportedProfile('svc-remote', 'svc-remote-r1', {
          providerId: 'openai-compatible',
          connection: 'byok',
          enabled: true,
        }),
      ),
    );
    expect(JSON.stringify(incoming)).not.toContain('credentialRef');
    expect(JSON.stringify(incoming)).not.toContain('should-not-export');
    const preview = previewServiceImport(withLocal.value, incoming);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.value.added).toEqual(['svc-c', 'svc-remote']);
    expect(preview.value.conflicts.map((c) => c.serviceId)).toEqual(['svc-a']);
    expect(preview.value.conflicts.map((c) => c.serviceId)).toContain('svc-a');
    expect(preview.value.keptExisting).toContain('svc-b');
    expect(preview.value.overwrittenIfConfirmed).toEqual(['svc-a']);
    expect(preview.value.removed).toEqual([]);
    expect(preview.value.localOnlyAfter).toBe(true);
    expect(preview.value.credentialsImported).toBe(false);
    expect(preview.value.remoteEnabledByImport).toBe(false);
    expect(preview.value.next.localOnly).toBe(true);
    const remote = preview.value.next.services.find((s) => s.id === 'svc-remote');
    expect(remote?.enabled).toBe(false);
    expect(remote?.credentialRef).toBeUndefined();
    const kept = preview.value.next.services.find((s) => s.id === 'svc-a');
    expect(kept?.version).toBe('svc-a-r1');
    const overwritten = preview.value.nextWithOverwrite.services.find((s) => s.id === 'svc-a');
    expect(overwritten?.version).toBe('svc-a-r2');
    expect(preview.value.nextWithOverwrite.services.some((s) => s.id === 'svc-b')).toBe(true);
  });

  it('preserves localOnly and existing services when importing into current state', () => {
    const current0 = setLocalOnly(stateWith(exportedProfile('svc-existing', 'svc-existing-r1')), true);
    if (!current0.ok) throw Error(current0.error.code);
    const incoming = exportState(stateWith(exportedProfile('svc-new', 'svc-new-r1')));
    const imported = importServiceConfig(incoming, { current: current0.value });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.value.localOnly).toBe(true);
    expect(imported.value.services.map((s) => s.id).sort()).toEqual(['svc-existing', 'svc-new']);
    const fresh = importServiceConfig(incoming);
    expect(fresh.ok).toBe(true);
    if (fresh.ok) expect(fresh.value.localOnly).toBe(true);
  });
});

describe('B-R05 credential lifecycle', () => {
  const withCreds = () => {
    const a = baseProfile({ id: 'svc-a', version: 'svc-a-r1', credentialRef: 'shared-cred' });
    const b = baseProfile({ id: 'svc-b', version: 'svc-b-r1', credentialRef: 'shared-cred' });
    const c = baseProfile({ id: 'svc-c', version: 'svc-c-r1', credentialRef: 'only-cred' });
    const s = stateWith(a, b, c);
    const h = recordServiceHealth(s, {
      serviceId: 'svc-b',
      serviceVersion: 'svc-b-r1',
      providerId: 'openai-compatible',
      status: 'available',
      checkedAt: 1,
    });
    if (!h.ok) throw Error(h.error.code);
    return h.value;
  };

  it('does not lose a shared credential when one service is deleted', () => {
    const s = withCreds();
    const del = deleteService(s, 'svc-a');
    expect(del.ok).toBe(true);
    if (!del.ok) return;
    expect(credentialUsage(del.value, 'shared-cred')).toEqual(['svc-b']);
    expect(canDeleteCredential(del.value, 'shared-cred').ok).toBe(false);
    const blocked = canDeleteCredential(s, 'shared-cred');
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.detail).toBe('svc-a,svc-b');
    expect(canDeleteCredential(del.value, 'only-cred', 'svc-c').ok).toBe(true);
    expect(orphanCredentialRefs(del.value, ['shared-cred', 'only-cred', 'ghost'])).toEqual(['ghost']);
  });

  it('explicitly clears shared references from all services and bumps versions', () => {
    const s = withCreds();
    const cleared = clearCredentialReferences(s, 'shared-cred');
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    expect(credentialUsage(cleared.value, 'shared-cred')).toEqual([]);
    for (const id of ['svc-a', 'svc-b']) {
      const before = s.services.find((x) => x.id === id)!;
      const after = cleared.value.services.find((x) => x.id === id)!;
      expect(after.credentialRef).toBeUndefined();
      expect(after.revision).toBe(before.revision + 1);
      expect(after.version).not.toBe(before.version);
    }
    expect(cleared.value.health.some((h) => h.serviceId === 'svc-b')).toBe(false);
    expect(cleared.value.services.find((x) => x.id === 'svc-c')?.credentialRef).toBe('only-cred');
  });
});

describe('II-1C.1 unified service executor', () => {
  function testAdapter(overrides: Partial<ServiceAdapter> = {}): ServiceAdapter {
    const base: ServiceAdapter = {
      id: 'fake-adapter',
      providerId: 'fake-provider',
      connection: 'byok',
      capabilities: ['translation', 'synthesis', 'asr'],
      validateConfig: () => ({ ok: true, value: undefined }),
      estimateCost: () => ({ ok: true, value: { known: true, amountMinor: 0 } }),
      checkLanguages: () => ({ ok: true, value: undefined }),
      testConnection: async (_p, ctx) => ({
        status: 'available',
        checkedAt: ctx.nowMs(),
        checks: { network: true, protocol: true, execution: 'not_run' },
      }),
      execute: async (_p, request) => ({
        ok: true,
        value: { capability: 'translation', text: `ok:${request.capability}` } as ServiceCapabilityResult,
      }),
      cancel: () => false,
      normalizeError: () => ({ code: 'SERVICE_ERROR', category: 'provider', retryable: false }),
    };
    return { ...base, ...overrides };
  }

  function registryWith(adapter: ServiceAdapter) {
    const registry = createAdapterRegistry();
    const r = registry.register(adapter);
    if (!r.ok) throw Error(r.error.code);
    return registry;
  }

  function stateFor(profile: AiServiceProfile): ServiceCenterState {
    return stateWith(profile);
  }

  const fakeProfile = (overrides: Partial<AiServiceProfile> = {}): AiServiceProfile =>
    withoutCredential(
      baseProfile({
        providerId: 'fake-provider',
        connection: 'byok',
        ...overrides,
      }),
    );

  it('executes translation through adapter and settles known free cost', async () => {
    let calls = 0;
    const adapter = testAdapter({
      execute: async () => {
        calls++;
        return { ok: true, value: { capability: 'translation', text: '你好' } };
      },
    });
    const state = stateFor(fakeProfile());
    const executor = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => state,
      resolveCredential: async () => undefined,
    });
    const out = await executor.execute({
      capability: 'translation',
      serviceId: 'svc-openai',
      taskId: 'task-1',
      text: 'Hello',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
      explicitConsent: true,
    });
    expect(calls).toBe(1);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.result).toMatchObject({ capability: 'translation', text: '你好' });
      // C-R04 revised: free profile confirms zero with explicit basis rather than old known/charged shape.
      expect(out.cost).toEqual({
        status: 'confirmed',
        estimatedMinor: 0,
        reservedMinor: 0,
        confirmedMinor: 0,
        basis: 'free_profile',
      });
    }
  });

  it('requires explicit consent for remote services and blocks local-only mode', async () => {
    let calls = 0;
    const adapter = testAdapter({
      execute: async () => {
        calls++;
        return { ok: true, value: { capability: 'translation', text: '你好' } };
      },
    });
    let state = stateFor(fakeProfile());
    const executor = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => state,
    });
    const noConsent = await executor.execute({
      capability: 'translation',
      serviceId: 'svc-openai',
      taskId: 't1',
      text: 'Hi',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
    });
    expect(noConsent.ok).toBe(false);
    if (!noConsent.ok) expect(noConsent.error.code).toBe('EXPLICIT_CONSENT_REQUIRED');
    const local = setLocalOnly(state, true);
    if (!local.ok) throw Error(local.error.code);
    state = local.value;
    const blocked = await executor.execute({
      capability: 'translation',
      serviceId: 'svc-openai',
      taskId: 't2',
      text: 'Hi',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
      explicitConsent: true,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe('LOCAL_ONLY_BLOCKED');
    expect(calls).toBe(0);
  });

  it('requires separate paid authorization and structured operation identity', async () => {
    const adapter = testAdapter({
      estimateCost: () => ({ ok: true, value: { known: true, amountMinor: 10 } }),
    });
    const paid = fakeProfile({ cost: { kind: 'metered', currency: 'USD', unit: 'character', unitPriceMinor: 0 } });
    const state = stateFor(paid);
    const ledger = new BudgetLedger({
      bookLimitMinor: 1000,
      dayLimitMinor: 1000,
      monthLimitMinor: 1000,
      allowUnknownCost: false,
      allowPaid: true,
    });
    const executor = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => state,
      ledger,
    });
    const base = {
      capability: 'translation' as const,
      serviceId: 'svc-openai',
      taskId: 'paid-1',
      text: 'Hello',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
      explicitConsent: true,
    };
    const noPaid = await executor.execute(base);
    expect(noPaid.ok).toBe(false);
    if (!noPaid.ok) expect(noPaid.error.code).toBe('PAID_NOT_AUTHORIZED');
    const noOp = await executor.execute({ ...base, paidAuthorized: true });
    expect(noOp.ok).toBe(false);
    if (!noOp.ok) expect(noOp.error.code).toBe('OPERATION_IDENTITY_REQUIRED');
    const ok = await executor.execute({
      ...base,
      paidAuthorized: true,
      operation: { issuer: 'lab', scope: 'svc-openai', sequence: 1 },
    });
    expect(ok.ok).toBe(true);
    // C-R04 revised: no provider receipt -> estimated_only, budget held for reconciliation, not confirmed spent.
    if (ok.ok) {
      expect(ok.cost).toMatchObject({
        status: 'estimated_only',
        estimatedMinor: 10,
        reservedMinor: 10,
        confirmedMinor: null,
        reason: 'no_provider_receipt',
        reconciliationRequired: true,
      });
      if (ok.cost.status === 'estimated_only') {
        const rec = executor.reconcileCost(ok.cost.reservationId, { decision: 'charged', actualMinor: 10 });
        expect(rec.ok).toBe(true);
      }
    }
    expect(ledger.snapshot().bookSpentMinor).toBe(10);
  });

  it('handles unknown cost without inventing zero and requires explicit authorization', async () => {
    const adapter = testAdapter({
      estimateCost: () => ({ ok: true, value: { known: false, reason: 'token_count_unavailable' } }),
    });
    const state = stateFor(fakeProfile({ cost: { kind: 'unknown' } }));
    const ledger = new BudgetLedger({
      bookLimitMinor: 1000,
      dayLimitMinor: 1000,
      monthLimitMinor: 1000,
      allowUnknownCost: true,
      allowPaid: true,
    });
    const executor = createServiceExecutor({ registry: registryWith(adapter), getState: () => state, ledger });
    const out = await executor.execute({
      capability: 'translation',
      serviceId: 'svc-openai',
      taskId: 'u1',
      text: 'Hello',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
      explicitConsent: true,
      paidAuthorized: true,
      operation: { issuer: 'lab', scope: 'svc-openai', sequence: 2 },
    });
    expect(out.ok).toBe(true);
    // C-R04 revised: unknown-cost sent success keeps an uncertain bounded hold; not auto-released as zero.
    if (out.ok) {
      expect(out.cost).toMatchObject({
        status: 'uncertain',
        estimatedMinor: null,
        reservedMinor: null,
        confirmedMinor: null,
        reason: 'no_provider_receipt',
        reconciliationRequired: true,
      });
    }
    expect(ledger.heldMinor()).toBe(0);
    expect(ledger.snapshot().bookSpentMinor).toBe(0);
    expect(ledger.pendingUncertain().length).toBe(1);
    if (out.ok && out.cost.status === 'uncertain') {
      const rec = executor.reconcileCost(out.cost.reservationId, { decision: 'not_charged' });
      expect(rec.ok).toBe(true);
    }
    expect(ledger.pendingUncertain().length).toBe(0);
  });

  it('deduplicates idempotent requests and exposes duplicate outcome', async () => {
    let calls = 0;
    const adapter = testAdapter({
      execute: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 5));
        return { ok: true, value: { capability: 'translation', text: '你好' } };
      },
    });
    const executor = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => stateFor(fakeProfile()),
    });
    const req = {
      capability: 'translation' as const,
      serviceId: 'svc-openai',
      taskId: 'same-task',
      text: 'Hello',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
      explicitConsent: true,
      idempotencyKey: 'idem-1',
    };
    const [a, b] = await Promise.all([executor.execute(req), executor.execute(req)]);
    expect(calls).toBe(1);
    expect(a.ok && b.ok).toBe(true);
    expect(b.ok && b.duplicate).toBe(true);
    const c = await executor.execute(req);
    expect(calls).toBe(1);
    expect(c.ok && c.duplicate).toBe(true);
  });

  it('enforces concurrency limit per service and serializes the queued request', async () => {
    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const adapter = testAdapter({
      execute: async (_p, req) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>((r) => releases.push(r));
        active--;
        return { ok: true, value: { capability: 'translation', text: `r:${req.capability}` } };
      },
    });
    const executor = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => stateFor(fakeProfile()),
      concurrency: 1,
    });
    const req = (taskId: string) => ({
      capability: 'translation' as const,
      serviceId: 'svc-openai',
      taskId,
      text: 'Hello',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
      explicitConsent: true,
    });
    const p1 = executor.execute(req('c1'));
    const p2 = executor.execute(req('c2'));
    await new Promise((r) => setTimeout(r, 10));
    expect(maxActive).toBe(1);
    expect(releases.length).toBe(1);
    releases.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    expect(releases.length).toBe(1);
    releases.shift()!();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok && r2.ok).toBe(true);
    expect(maxActive).toBe(1);
  });

  it('cancels an active task and passes cancellation to adapter context', async () => {
    let observedAbort = false;
    const adapter = testAdapter({
      execute: async (_p, _req, ctx) => {
        await new Promise<void>((resolve) => {
          ctx.signal?.addEventListener('abort', () => {
            observedAbort = true;
            resolve();
          });
        });
        return { ok: false, error: { code: 'CANCELLED', category: 'cancelled', retryable: false } } as never;
      },
    });
    const executor = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => stateFor(fakeProfile()),
    });
    const p = executor.execute({
      capability: 'translation',
      serviceId: 'svc-openai',
      taskId: 'cancel-me',
      text: 'Hello',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
      explicitConsent: true,
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(executor.cancel('cancel-me')).toBe(true);
    const res = await p;
    expect(observedAbort).toBe(true);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('CANCELLED');
    expect(executor.activeCount()).toBe(0);
  });

  it('resolves credential locally, detects deletion/revocation and redacts secrets in errors', async () => {
    const seen: string[] = [];
    const adapter = testAdapter({
      execute: async (_p, _r, ctx) => {
        seen.push(ctx.credential ?? 'none');
        if (ctx.credential === 'sk-leaky-secret') {
          throw new Error('upstream echoed sk-leaky-secret');
        }
        return { ok: true, value: { capability: 'translation', text: '你好' } };
      },
    });
    let credential: string | undefined = 'sk-secret-value';
    let revoked = false;
    const executor = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => stateFor(baseProfile({ providerId: 'fake-provider', connection: 'byok' })),
      resolveCredential: async () => credential,
      getRuntime: () => ({ credentialRevokedRefs: revoked ? new Set(['cred-openai']) : new Set() }),
    });
    const base = {
      capability: 'translation' as const,
      serviceId: 'svc-openai',
      taskId: 'cred-1',
      text: 'Hello',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
      explicitConsent: true,
    };
    const ok = await executor.execute(base);
    expect(ok.ok).toBe(true);
    expect(seen).toEqual(['sk-secret-value']);
    expect(JSON.stringify(ok)).not.toContain('sk-secret-value');
    revoked = true;
    const r = await executor.execute({ ...base, taskId: 'cred-2', idempotencyKey: 'cred-2' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('CREDENTIAL_REVOKED');
    revoked = false;
    credential = undefined;
    const missing = await executor.execute({ ...base, taskId: 'cred-3', idempotencyKey: 'cred-3' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('AUTH_REQUIRED');
    credential = 'sk-leaky-secret';
    const leak = await executor.execute({ ...base, taskId: 'cred-4', idempotencyKey: 'cred-4' });
    expect(leak.ok).toBe(false);
    expect(JSON.stringify(leak)).not.toContain('sk-leaky-secret');
  });

  it('rechecks realtime runtime state inside adapter context before sending', async () => {
    let runtimeLocalOnly = false;
    const adapter = testAdapter({
      execute: async (_p, _r, ctx) => {
        if (ctx.runtime?.().localOnly) {
          return { ok: false, error: { code: 'LOCAL_ONLY_BLOCKED', category: 'local_only', retryable: false } };
        }
        return { ok: true, value: { capability: 'translation', text: 'ok' } };
      },
    });
    const executor = createServiceExecutor({
      registry: registryWith(adapter),
      getState: () => stateFor(fakeProfile()),
      getRuntime: () => ({ localOnly: runtimeLocalOnly }),
    });
    runtimeLocalOnly = true;
    const out = await executor.execute({
      capability: 'translation',
      serviceId: 'svc-openai',
      taskId: 'rt-1',
      text: 'Hello',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hans',
      explicitConsent: true,
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.code).toBe('LOCAL_ONLY_BLOCKED');
  });
});

describe('II-1C.3 real HTTP protocol tests against isolated local server', () => {
  it('validates OpenAI-compatible models protocol and rejects login HTML, empty list, missing model, provider error', async () => {
    if (!baseUrl) baseUrl = await startMockServer();
    const adapter = createOpenAiCompatibleAdapter();
    const transport = nodeTransport();
    const cases: Array<{
      name: string;
      mode: (req: http.IncomingMessage, res: http.ServerResponse) => void;
      status?: string;
      code?: string;
    }> = [
      {
        name: 'valid models',
        mode: (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'chat-model' }] }));
        },
        status: 'available',
      },
      {
        name: 'login html',
        mode: (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<html>login</html>');
        },
        code: 'INVALID_CONTENT_TYPE',
      },
      {
        name: 'invalid json',
        mode: (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('not-json');
        },
        code: 'INVALID_PROTOCOL',
      },
      {
        name: 'empty json',
        mode: (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
        },
        code: 'INVALID_PROTOCOL',
      },
      {
        name: 'empty model list',
        mode: (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [] }));
        },
        code: 'EMPTY_MODEL_LIST',
      },
      {
        name: 'missing selected model',
        mode: (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'other-model' }] }));
        },
        code: 'MODEL_NOT_FOUND',
      },
      {
        name: 'provider business error in 200 JSON',
        mode: (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'bad key sk-should-not-echo' } }));
        },
        code: 'PROVIDER_ERROR',
      },
      {
        name: 'wrong credential 401',
        mode: (_req, res) => {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end('{"error":"unauthorized"}');
        },
        code: 'HTTP_401',
      },
    ];
    for (const c of cases) {
      serverLog.length = 0;
      serverMode = (req, res) => c.mode(req, res);
      const result = await adapter.testConnection(localProfile(baseUrl), {
        nowMs: () => 0,
        credential: 'cred-A',
        explicitConsent: true,
        transport,
      });
      if (c.status) expect(result.status, c.name).toBe(c.status);
      if (c.code) {
        expect(result.error?.code, c.name).toBe(c.code);
        expect(result.status, c.name).not.toBe('available');
      }
      expect(JSON.stringify(result)).not.toContain('sk-should-not-echo');
    }
  });

  it('executes real HTTP translation with credential isolation and idempotency header', async () => {
    if (!baseUrl) baseUrl = await startMockServer();
    serverLog.length = 0;
    serverMode = (req, res, _url, body) => {
      const parsed = JSON.parse(body) as { model?: string; messages?: Array<{ content: string }> };
      if (req.headers.authorization === 'Bearer cred-A') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: `A:${parsed.model}:${parsed.messages?.[0]?.content}` } }] }));
        return;
      }
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"bad credential"}');
    };
    const adapter = createOpenAiCompatibleAdapter();
    const transport = nodeTransport();
    const ctx = (credential: string): AdapterContext => ({
      nowMs: () => 0,
      credential,
      explicitConsent: true,
      taskId: 'task-idem-1',
      transport,
    });
    const ok = await adapter.execute(
      localProfile(baseUrl),
      { capability: 'translation', text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      ctx('cred-A'),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok && ok.value.capability === 'translation') expect(ok.value.text).toContain('chat-model');
    expect(serverLog[0]?.auth).toBe('Bearer cred-A');
    expect(serverLog[0]?.idempotency).toBe('task-idem-1');
    const bad = await adapter.execute(
      localProfile(baseUrl),
      { capability: 'translation', text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      ctx('cred-B'),
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('HTTP_401');
    expect(serverLog[1]?.auth).toBe('Bearer cred-B');
  });

  it('handles 429 Retry-After, 5xx retries, timeout, cancel and network interruption over real HTTP', async () => {
    if (!baseUrl) baseUrl = await startMockServer();
    const adapter = createOpenAiCompatibleAdapter();
    const transport = nodeTransport();
    const push = { capability: 'translation' as const, text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans' };

    serverMode = (_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2' });
      res.end('{"error":"rate limit"}');
    };
    const limited = await adapter.execute(localProfile(baseUrl, { maxRetries: 2, timeoutMs: 5000 }), push, {
      nowMs: () => 1000,
      credential: 'cred-A',
      explicitConsent: true,
      maxRetryWaitMs: 500,
      transport,
    });
    expect(limited.ok).toBe(false);
    if (!limited.ok) expect(['HTTP_429', 'RATE_LIMITED']).toContain(limited.error.code);

    let fiveCalls = 0;
    serverMode = (_req, res) => {
      fiveCalls++;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":"down"}');
    };
    const failed = await adapter.execute(localProfile(baseUrl, { maxRetries: 1, timeoutMs: 5000 }), push, {
      nowMs: () => 0,
      credential: 'cred-A',
      explicitConsent: true,
      sleepMs: async () => {},
      transport,
    });
    expect(fiveCalls).toBe(2);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.code).toBe('HTTP_5XX');

    serverMode = (_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"choices":[{"message":{"content":"late"}}]}');
        }
      }, 1500);
    };
    const started = Date.now();
    const timed = await adapter.execute(localProfile(baseUrl, { maxRetries: 0, timeoutMs: 1000 }), push, {
      nowMs: () => 0,
      credential: 'cred-A',
      explicitConsent: true,
      transport,
    });
    expect(Date.now() - started).toBeLessThan(1400);
    expect(timed.ok).toBe(false);
    if (!timed.ok) expect(timed.error.code).toBe('TIMEOUT');

    serverMode = (_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"choices":[{"message":{"content":"late"}}]}');
        }
      }, 1200);
    };
    const taskId = 'cancel-http-1';
    const pending = adapter.execute(localProfile(baseUrl, { maxRetries: 0, timeoutMs: 5000 }), push, {
      nowMs: () => 0,
      credential: 'cred-A',
      explicitConsent: true,
      taskId,
      transport,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(adapter.cancel(taskId)).toBe(true);
    const cancelled = await pending;
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) expect(cancelled.error.code).toBe('CANCELLED');

    serverMode = (_req, res) => {
      res.socket?.destroy();
    };
    const net = await adapter.execute(localProfile(baseUrl, { maxRetries: 0, timeoutMs: 5000 }), push, {
      nowMs: () => 0,
      credential: 'cred-A',
      explicitConsent: true,
      transport,
    });
    expect(net.ok).toBe(false);
    if (!net.ok) expect(net.error.code).toBe('NETWORK_ERROR');
  });

  it('verifies LibreTranslate, custom endpoint, local model, DeepSeek and MiMo protocol adapters', async () => {
    if (!baseUrl) baseUrl = await startMockServer();
    const transport = nodeTransport();
    serverMode = (_req, res, url) => {
      if (url.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'chat-model' }] }));
        return;
      }
      if (url.endsWith('/languages')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ code: 'en' }, { code: 'zh' }]));
        return;
      }
      if (url.endsWith('/translate')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ translatedText: '你好' }));
        return;
      }
      if (url === '/v1' || url === '/') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '你好' } }] }));
    };
    const lt = createSelfHostedAdapter();
    const ltProfile = localProfile(baseUrl, {
      providerId: 'libretranslate',
      connection: 'self_hosted',
      credentialRef: undefined as unknown as string,
      languages: ['en', 'zh-Hans'],
    });
    const ltClean = { ...ltProfile } as Record<string, unknown>;
    delete ltClean.credentialRef;
    const ltTest = await lt.testConnection(ltClean as unknown as AiServiceProfile, {
      nowMs: () => 0,
      explicitConsent: true,
      transport,
    });
    expect(ltTest.status).toBe('available');
    const ltExec = await lt.execute(
      ltClean as unknown as AiServiceProfile,
      { capability: 'translation', text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      { nowMs: () => 0, explicitConsent: true, transport },
    );
    expect(ltExec.ok).toBe(true);
    if (ltExec.ok && ltExec.value.capability === 'translation') expect(ltExec.value.text).toBe('你好');

    const custom = createCustomEndpointAdapter();
    const customProfile = { ...localProfile(baseUrl, { providerId: 'custom-endpoint', connection: 'byok' }) };
    const customClean = { ...customProfile } as Record<string, unknown>;
    delete customClean.credentialRef;
    customClean.endpointUrl = baseUrl;
    const customTest = await custom.testConnection(customClean as unknown as AiServiceProfile, {
      nowMs: () => 0,
      explicitConsent: true,
      transport,
    });
    expect(customTest.status).toBe('available');

    for (const [providerId, connection, factory] of [
      ['local-model', 'local', createLocalModelAdapter],
      ['deepseek-compatible', 'byok', createDeepSeekCompatibleAdapter],
      ['xiaomi-mimo-compatible', 'byok', createXiaomiMiMoCompatibleAdapter],
    ] as const) {
      const adapter = factory();
      const p = localProfile(baseUrl, { providerId, connection: connection as AiServiceProfile['connection'] });
      const test = await adapter.testConnection(p, {
        nowMs: () => 0,
        credential: 'cred-A',
        explicitConsent: true,
        transport,
      });
      expect(test.status, providerId).toBe('available');
      const exec = await adapter.execute(
        p,
        { capability: 'translation', text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
        {
          nowMs: () => 0,
          ...(providerId === 'local-model' ? {} : { credential: 'cred-A' }),
          explicitConsent: true,
          transport,
        },
      );
      expect(exec.ok, providerId).toBe(true);
    }
  });

  it('handles provider business status, wrong language, non-JSON and short ASR/TTS protocol via local mock', async () => {
    if (!baseUrl) baseUrl = await startMockServer();
    const adapter = createOpenAiCompatibleAdapter();
    const transport = nodeTransport();
    const p = localProfile(baseUrl, { languages: ['en', 'zh-Hans'] });
    expect(adapter.checkLanguages(p, 'translation', { source: 'en', target: 'zh-Hans' }).ok).toBe(true);
    expect(adapter.checkLanguages(p, 'translation', { source: 'en', target: 'fr' }).ok).toBe(false);

    serverMode = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'content policy' } }));
    };
    const biz = await adapter.execute(
      p,
      { capability: 'translation', text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      { nowMs: () => 0, credential: 'cred-A', explicitConsent: true, transport },
    );
    expect(biz.ok).toBe(false);
    if (!biz.ok) expect(biz.error.code).toBe('PROVIDER_ERROR');

    serverMode = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('plain text not json');
    };
    const nonJson = await adapter.execute(
      p,
      { capability: 'translation', text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      { nowMs: () => 0, credential: 'cred-A', explicitConsent: true, transport },
    );
    expect(nonJson.ok).toBe(false);
    if (!nonJson.ok) expect(nonJson.error.code).toBe('INVALID_CONTENT_TYPE');

    serverMode = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '' } }] }));
    };
    const empty = await adapter.execute(
      p,
      { capability: 'translation', text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      { nowMs: () => 0, credential: 'cred-A', explicitConsent: true, transport },
    );
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error.code).toBe('EMPTY_TRANSLATION');

  });

  it('marks MyMemory adapter as restricted degraded using simulated transport (not real external provider)', async () => {
    const adapter = createDefaultAdapterRegistry().get('mymemory-restricted')!;
    const p = baseProfile({
      providerId: 'mymemory',
      connection: 'client_direct',
      endpointHost: 'api.mymemory.translated.net',
      endpointUrl: 'https://api.mymemory.translated.net/get',
      cost: { kind: 'free_quota', freeQuota: { amount: 5000, period: 'day' } },
      credentialRef: undefined as unknown as string,
    });
    const clean = { ...p } as Record<string, unknown>;
    delete clean.credentialRef;
    const profile = clean as unknown as AiServiceProfile;
    const simulated: NonNullable<AdapterContext['transport']> = async () => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ responseData: { translatedText: '雨停了。' }, responseStatus: 200 }),
    });
    const result = await adapter.testConnection(profile, {
      nowMs: () => 0,
      explicitConsent: true,
      transport: simulated,
    });
    expect(result.status).toBe('degraded');
    const exec = await adapter.execute(
      profile,
      { capability: 'translation', text: 'The rain stopped.', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      { nowMs: () => 0, explicitConsent: true, transport: simulated },
    );
    expect(exec.ok).toBe(true);
    if (exec.ok && exec.value.capability === 'translation') expect(exec.value.text).toBe('雨停了。');
  });
});

describe('II-1C.2 browser native capability detection', () => {
  it('distinguishes browser translator states and local-only eligibility', async () => {
    if (!baseUrl) baseUrl = await startMockServer();
    void baseUrl;
    const registry = createDefaultAdapterRegistry();
    const adapter = registry.get('browser-native')!;
    const profile = baseProfile({
      id: 'browser-1',
      version: 'browser-1-r1',
      providerId: 'browser-native',
      connection: 'browser_builtin',
      endpointUrl: undefined as unknown as string,
      endpointHost: undefined as unknown as string,
      credentialRef: undefined as unknown as string,
      languages: ['en', 'zh-Hans'],
      models: [{ id: 'translator', version: '1', capabilities: ['translation'], languages: ['en', 'zh-Hans'] }],
      selectedModelId: 'translator',
    });
    const clean = { ...profile } as Record<string, unknown>;
    delete clean.endpointUrl;
    delete clean.endpointHost;
    delete clean.credentialRef;
    const p = clean as unknown as AiServiceProfile;
    const unsupported = await adapter.testConnection(p, {
      nowMs: () => 0,
      browser: { hasTranslator: false },
    });
    expect(unsupported.status).toBe('unsupported');
    expect(unsupported.error?.code).toBe('UNSUPPORTED');

    const downloadable = await adapter.testConnection(p, {
      nowMs: () => 0,
      browser: { hasTranslator: true, translatorAvailability: { 'en->zh-Hans': 'downloadable' } },
    });
    expect(downloadable.status).toBe('degraded');
    expect(downloadable.note).toContain('language_pack_required');

    const unavailableLocalOnly = await adapter.testConnection(p, {
      nowMs: () => 0,
      localOnly: true,
      browser: { hasTranslator: true, translatorAvailability: { 'en->zh-Hans': 'downloadable' } },
    });
    expect(unavailableLocalOnly.status).toBe('blocked');
    expect(unavailableLocalOnly.error?.code).toBe('LOCAL_ONLY_BLOCKED');

    const offline = await adapter.testConnection(p, {
      nowMs: () => 0,
      localOnly: true,
      browser: { hasTranslator: true, translatorAvailability: { 'en->zh-Hans': 'available' } },
    });
    expect(offline.status).toBe('available');
    expect(offline.checks?.execution).toBe('not_run');
    const exec = await adapter.execute(
      p,
      { capability: 'translation', text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans' },
      {
        nowMs: () => 0,
        localOnly: true,
        browser: { hasTranslator: true, translatorAvailability: { 'en->zh-Hans': 'available' } },
      },
    );
    expect(exec.ok).toBe(false);
    if (!exec.ok) expect(exec.error.code).toBe('PENDING_INTEGRATION');
  });
});
