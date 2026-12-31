import { describe, expect, it } from 'vitest';
import type { AdapterContext, AiServiceProfile, ServiceCenterState } from '@glottoflux/contracts';
import {
  createOpenAiCompatibleAdapter,
  emptyServiceCenterState,
  exportServiceConfig,
  importServiceConfig,
  setLocalOnly,
  addService,
} from '@glottoflux/application';

function profile(maxRetries = 0): AiServiceProfile {
  return {
    schemaVersion: 1,
    id: 'openai-1',
    version: 'openai-1-v1',
    revision: 1,
    providerId: 'openai-compatible',
    instanceName: 'OpenAI test',
    connection: 'byok',
    capabilities: ['translation'],
    models: [
      {
        id: 'chat-model',
        version: '1',
        capabilities: ['translation'],
        languages: ['en', 'zh-Hans'],
      },
    ],
    languages: ['en', 'zh-Hans'],
    cost: { kind: 'free' },
    limits: { concurrency: 1 },
    endpointHost: 'api.openai.com',
    endpointUrl: 'https://api.openai.com/v1',
    licenseRef: 'provider-terms',
    enabled: true,
    selectedModelId: 'chat-model',
    timeoutMs: 5000,
    maxRetries,
    credentialRef: 'cred-1',
  };
}

describe('B-R01 connection test must validate protocol, not only HTTP status', () => {
  it('does not mark a text/html login page as available', async () => {
    const adapter = createOpenAiCompatibleAdapter();
    const result = await adapter.testConnection(profile(), {
      nowMs: () => 0,
      credential: 'SECRET',
      explicitConsent: true,
      transport: async () => ({
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '<html><body>Login</body></html>',
      }),
    });
    expect(result.status).not.toBe('available');
    expect(result.error).toBeDefined();
  });
});

describe('B-R02 local-only mode must be re-checked before retries', () => {
  it('does not send the retry request after localOnly becomes true during backoff', async () => {
    const adapter = createOpenAiCompatibleAdapter();
    let calls = 0;
    const context: {
      nowMs: () => number;
      credential: string;
      explicitConsent: boolean;
      localOnly?: boolean;
      sleepMs: (ms: number) => Promise<void>;
      transport: NonNullable<AdapterContext['transport']>;
    } = {
      nowMs: () => 0,
      credential: 'SECRET',
      explicitConsent: true,
      localOnly: false,
      sleepMs: async () => {
        context.localOnly = true;
      },
      transport: async () => {
        calls++;
        return calls === 1
          ? { status: 500, headers: {}, body: '' }
          : { status: 200, headers: {}, body: '{"data":[]}' };
      },
    };
    const result = await adapter.testConnection(profile(1), context);
    expect(calls).toBe(1);
    expect(result.status).toBe('blocked');
    expect(result.error?.code).toBe('LOCAL_ONLY_BLOCKED');
  });
});

describe('B-R03 generic adapters must honor Retry-After', () => {
  it('waits according to Retry-After: 60 rather than a hardcoded short delay', async () => {
    const adapter = createOpenAiCompatibleAdapter();
    const waits: number[] = [];
    let calls = 0;
    const result = await adapter.testConnection(profile(1), {
      nowMs: () => 0,
      credential: 'SECRET',
      explicitConsent: true,
      sleepMs: async (ms) => {
        waits.push(ms);
      },
      transport: async () => {
        calls++;
        return calls === 1
          ? { status: 429, headers: { 'Retry-After': '60' }, body: '' }
          : { status: 200, headers: { 'content-type': 'application/json' }, body: '{"data":[{"id":"chat-model"}]}' };
      },
    });
    expect(waits).toEqual([60_000]);
    expect(calls).toBe(2);
    expect(result.status).toBe('available');
  });
});

describe('B-R04 import must never disable local-only mode', () => {
  it('keeps localOnly enabled after export/import roundtrip', () => {
    let state: ServiceCenterState = emptyServiceCenterState();
    state = setLocalOnly(state, true).ok ? (setLocalOnly(state, true) as { ok: true; value: ServiceCenterState }).value : state;
    const {
      endpointHost: _eh,
      endpointUrl: _eu,
      credentialRef: _cr,
      ...base
    } = profile();
    void _eh;
    void _eu;
    void _cr;
    const local: AiServiceProfile = {
      ...base,
      id: 'local-1',
      providerId: 'glottoflux-local-test',
      connection: 'local',
      version: 'local-1-v1',
    };
    const added = addService(state, local);
    if (!added.ok) throw Error(added.error.code);
    state = added.value;
    expect(state.localOnly).toBe(true);
    const exported = exportServiceConfig(state);
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    const imported = importServiceConfig(exported.value);
    expect(imported.ok).toBe(true);
    if (imported.ok) expect(imported.value.localOnly).toBe(true);
  });
});
