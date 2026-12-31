import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  validateAiServiceProfile,
  validateAuthorizationGrant,
  validateBudgetLimits,
  validateExtensionManifest,
  validatePlaybackProfile,
  validateProcessingProfile,
  validateShareResource,
  type AiServiceProfile,
  type ExternalAuthorizationGrant,
  type PlaybackProfile,
  type Policy,
  type ProcessingProfile,
  type ShareLicense,
} from '@glottoflux/contracts';
import {
  BudgetLedger,
  assertFreeProfile,
  authorizeExtensionCall,
  authorizeOutbound,
  buildShareExport,
  checkShareCompatibility,
  resolveServiceRoute,
  SHARE_PUBLIC_FIELDS,
  withdrawResource,
} from '@glottoflux/application';

const sha = (s: string) => 'sha256:' + createHash('sha256').update(s).digest('hex');

const policy: Policy = {
  schemaVersion: 1,
  id: 'p',
  revision: 1,
  grain: { kind: 'sentence' },
  steps: [{ id: 's', selector: { role: 'target_full' }, count: 1 }],
  cycleCount: 1,
  rates: { default: 1, target: 1, native: 1 },
  repeatGapMs: 0,
  stepGapMs: 0,
  cycleGapMs: 0,
  unitGapMs: 0,
  advancement: { kind: 'auto' },
};
const freeService: AiServiceProfile = {
  schemaVersion: 1,
  id: 'svc-free',
  version: 'v1',
  revision: 1,
  providerId: 'mymemory',
  instanceName: 'MyMemory public',
  connection: 'client_direct',
  capabilities: ['translation'],
  models: [{ id: 'mt', version: '2026-12-31', capabilities: ['translation'], languages: ['en', 'zh-Hans'] }],
  languages: ['en', 'zh-Hans'],
  cost: { kind: 'free_quota', freeQuota: { amount: 5000, period: 'day' } },
  limits: { maxInputBytes: 500, concurrency: 1 },
  endpointHost: 'api.mymemory.translated.net',
  licenseRef: 'mymemory-terms',
};
const meteredService: AiServiceProfile = {
  ...freeService,
  id: 'svc-paid',
  version: 'v1',
  providerId: 'paid-provider',
  connection: 'byok',
  credentialRef: 'credref-local-only',
  cost: { kind: 'metered', currency: 'USD', unit: 'character', unitPriceMinor: 2 },
};
const processingProfile: ProcessingProfile = {
  schemaVersion: 1,
  id: 'proc-1',
  version: 'v1',
  revision: 1,
  languagePair: { source: 'en', target: 'zh-Hans', native: 'zh-Hans' },
  steps: [
    {
      capability: 'translation',
      serviceProfileRef: { id: 'svc-free', version: 'v1' },
      output: 'translation',
      range: 'chapter',
      modelRef: 'mt',
      paramsVersion: 'prompt-v1',
      budgetLimitMinor: 0,
    },
  ],
  contextPolicy: { maxContextAnchors: 2, exposeFuture: false },
  proofreading: false,
};
const playbackProfile: PlaybackProfile = {
  schemaVersion: 1,
  id: 'play-1',
  version: 'v1',
  revision: 1,
  policy,
};

describe('II-0 three independent profiles and version boundaries', () => {
  it('validates AI Service, Processing and Playback profiles independently', () => {
    expect(validateAiServiceProfile(freeService).ok).toBe(true);
    expect(validateAiServiceProfile(meteredService).ok).toBe(true);
    expect(validateProcessingProfile(processingProfile).ok).toBe(true);
    expect(validatePlaybackProfile(playbackProfile).ok).toBe(true);
  });

  it('rejects cross-kind fields, secrets and invalid capabilities', () => {
    for (const [r, code] of [
      [validateAiServiceProfile({ ...freeService, grain: { kind: 'sentence' } }), 'UNKNOWN_FIELD'],
      [validateAiServiceProfile({ ...freeService, apiKey: 'secret' }), 'UNKNOWN_FIELD'],
      [validateAiServiceProfile({ ...freeService, endpointHost: 'https://evil.example/path?k=v' }), 'INVALID_ENDPOINT_HOST'],
      [
        validateAiServiceProfile({
          ...freeService,
          models: [{ id: 'm', version: '1', capabilities: ['synthesis'] }],
        }),
        'MODEL_CAPABILITY_OUTSIDE_SERVICE',
      ],
      [validateAiServiceProfile({ ...freeService, cost: { kind: 'metered' } }), 'INVALID_ID'],
      [validateAiServiceProfile({ ...freeService, cost: { kind: 'free_quota' } }), 'MISSING_FREE_QUOTA'],
      [validateProcessingProfile({ ...processingProfile, rates: { default: 1 } }), 'UNKNOWN_FIELD'],
      [validateProcessingProfile({ ...processingProfile, steps: [] }), 'EMPTY_SEQUENCE'],
      [validatePlaybackProfile({ ...playbackProfile, credentialRef: 'x' }), 'UNKNOWN_FIELD'],
      [validatePlaybackProfile({ ...playbackProfile, policy: { ...policy, grain: { kind: 'nope' } } }), 'INVALID_ENUM'],
    ] as const) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe(code);
    }
  });

  it('routes only to the explicitly configured service and never falls back automatically', () => {
    const alt: AiServiceProfile = { ...freeService, id: 'svc-alt', version: 'v1', providerId: 'alt' };
    const profiles = [freeService, alt, meteredService];
    const exact = resolveServiceRoute(profiles, {
      capability: 'translation',
      profileRef: { id: 'svc-free', version: 'v1' },
    });
    expect(exact.ok && exact.value.id).toBe('svc-free');
    const missing = resolveServiceRoute(profiles, {
      capability: 'translation',
      profileRef: { id: 'svc-free', version: 'v2' },
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('SERVICE_UNAVAILABLE');
    const capability = resolveServiceRoute(profiles, {
      capability: 'synthesis',
      profileRef: { id: 'svc-free', version: 'v1' },
    });
    expect(capability.ok).toBe(false);
    if (!capability.ok) expect(capability.error.code).toBe('CAPABILITY_NOT_SUPPORTED');
    const { credentialRef: _credRef, ...paidWithoutCredential } = meteredService;
    void _credRef;
    const byokNoCredential = resolveServiceRoute(
      [paidWithoutCredential],
      { capability: 'translation', profileRef: { id: 'svc-paid', version: 'v1' } },
    );
    expect(byokNoCredential.ok).toBe(false);
  });

  it('blocks automatic paid or unknown-cost service use unless explicitly authorized', () => {
    expect(assertFreeProfile(freeService, false).ok).toBe(true);
    for (const cost of [
      { kind: 'metered' as const, currency: 'USD', unit: 'character' as const, unitPriceMinor: 1 },
      { kind: 'unknown' as const },
    ]) {
      const denied = assertFreeProfile({ cost }, false);
      expect(denied.ok).toBe(false);
      if (!denied.ok) expect(denied.error.code).toBe('PAID_NOT_AUTHORIZED');
      expect(assertFreeProfile({ cost }, true).ok).toBe(true);
    }
  });
});

describe('II-0 budget pre-reservation, settlement, revocation and zero-budget guard', () => {
  const limits = {
    bookLimitMinor: 100,
    dayLimitMinor: 150,
    monthLimitMinor: 1000,
    allowUnknownCost: false,
    allowPaid: false,
  };
  it('reserves concurrently without overcommitting and settles/releases correctly', async () => {
    const ledger = new BudgetLedger(limits);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        (async () => ledger.reserve({ id: `r${i}`, estimate: { known: true, amountMinor: 30 } }))(),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    const failed = results.filter((r) => !r.ok);
    expect(failed.every((r) => !r.ok && r.error.code === 'BUDGET_EXCEEDED')).toBe(true);
    expect(ledger.heldMinor()).toBe(90);
    expect(ledger.remainingMinor()).toEqual({ book: 10, day: 60, month: 910 });
    // Duplicate response for the same reservation id is idempotent and does not double hold.
    expect(ledger.reserve({ id: 'r0', estimate: { known: true, amountMinor: 30 } })).toEqual({
      ok: true,
      value: { reservationId: 'r0', duplicate: true },
    });
    expect(ledger.heldMinor()).toBe(90);
    const conflict = ledger.reserve({ id: 'r0', estimate: { known: true, amountMinor: 10 } });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('RESERVATION_CONFLICT');
    const settled = ledger.settle('r0', 25);
    expect(settled).toEqual({ ok: true, value: { spentMinor: 25 } });
    expect(ledger.remainingMinor()).toEqual({ book: 15, day: 65, month: 915 });
    const overSettle = ledger.settle('r1', 1000);
    expect(overSettle.ok).toBe(false);
    if (!overSettle.ok) expect(overSettle.error.code).toBe('BUDGET_EXCEEDED');
    expect(ledger.snapshot().bookSpentMinor).toBe(25);
    expect(ledger.release('r1').ok).toBe(true);
    expect(ledger.release('r1').ok).toBe(false);
    expect(ledger.revoke('r2').ok).toBe(true);
    expect(ledger.heldMinor()).toBe(0);
    expect(ledger.settle('r1', 10).ok).toBe(false);
    const restored = BudgetLedger.fromSnapshot(ledger.snapshot());
    expect(restored.remainingMinor()).toEqual(ledger.remainingMinor());
  });

  it('rejects unknown costs under zero budget and unknown-incompatible modes', () => {
    const zero = new BudgetLedger({ ...limits, bookLimitMinor: 0, allowUnknownCost: true });
    const unknownZero = zero.reserve({ id: 'u1', estimate: { known: false } });
    expect(unknownZero.ok).toBe(false);
    if (!unknownZero.ok) expect(unknownZero.error.code).toBe('ZERO_BUDGET_UNKNOWN_COST');
    const zeroKnown = zero.reserve({ id: 'k1', estimate: { known: true, amountMinor: 0 } });
    expect(zeroKnown.ok).toBe(true);
    const zeroPaid = zero.reserve({ id: 'k2', estimate: { known: true, amountMinor: 1 } });
    expect(zeroPaid.ok).toBe(false);
    if (!zeroPaid.ok) expect(zeroPaid.error.path).toBe('book');
    const strict = new BudgetLedger({ ...limits, bookLimitMinor: null, dayLimitMinor: null, monthLimitMinor: null });
    const unknownStrict = strict.reserve({ id: 'u2', estimate: { known: false } });
    expect(unknownStrict.ok).toBe(false);
    if (!unknownStrict.ok) expect(unknownStrict.error.code).toBe('UNKNOWN_COST_NOT_ALLOWED');
    const permissive = new BudgetLedger({
      bookLimitMinor: null,
      dayLimitMinor: null,
      monthLimitMinor: null,
      allowUnknownCost: true,
      allowPaid: false,
    });
    expect(permissive.reserve({ id: 'u3', estimate: { known: false } }).ok).toBe(true);
    expect(permissive.settle('u3', 42)).toEqual({ ok: true, value: { spentMinor: 42 } });
  });

  it('never starts metered work without explicit paid authorization; validates limits', () => {
    const freeLedger = new BudgetLedger(limits);
    const paid = freeLedger.reserve({
      id: 'p1',
      estimate: { known: true, amountMinor: 5 },
      service: meteredService,
    });
    expect(paid.ok).toBe(false);
    if (!paid.ok) expect(paid.error.code).toBe('PAID_NOT_AUTHORIZED');
    const paidLedger = new BudgetLedger({ ...limits, allowPaid: true });
    // R3-01 product-rule hardening: potentially charged requests require structured operation
    // identity (original unpinned assertion expected success for a paid request without it).
    expect(
      paidLedger.reserve({
        id: 'p2',
        estimate: { known: true, amountMinor: 5 },
        service: meteredService,
      }).ok,
    ).toBe(false);
    expect(
      paidLedger.reserve({
        id: 'p2',
        operation: { issuer: 'actor', scope: 'book-1', sequence: 0 },
        estimate: { known: true, amountMinor: 5 },
        service: meteredService,
      }).ok,
    ).toBe(true);
    expect(validateBudgetLimits(limits).ok).toBe(true);
    expect(validateBudgetLimits({ ...limits, bookLimitMinor: -1 }).ok).toBe(false);
    expect(validateBudgetLimits({ ...limits, allowPaid: 'yes' }).ok).toBe(false);
  });
});

describe('II-0 outbound authorization grant and isolation', () => {
  const grant: ExternalAuthorizationGrant = {
    id: 'grant-1',
    version: 1,
    purpose: 'translation',
    serviceProfileId: 'svc-free',
    serviceProfileVersion: 'v1',
    providerId: 'mymemory',
    bookId: 'book-1',
    languages: [{ source: 'en', target: 'zh-Hans' }],
    fields: ['selected_passage'],
    bookRange: { contentVersionId: 'cv1', start: 0, end: 6 },
    expiresAtMs: 10_000,
    revoked: false,
  };
  const request = {
    grantId: 'grant-1',
    grantVersion: 1,
    purpose: 'translation' as const,
    serviceProfileId: 'svc-free',
    serviceProfileVersion: 'v1',
    providerId: 'mymemory',
    bookId: 'book-1',
    language: { source: 'en', target: 'zh-Hans' },
    fields: ['selected_passage'],
    range: { contentVersionId: 'cv1', start: 0, end: 2 },
  };
  it('authorizes only the exact granted scope and rejects expired/revoked/expanded requests', () => {
    expect(validateAuthorizationGrant(grant).ok).toBe(true);
    expect(authorizeOutbound(grant, request, 5000)).toEqual({ ok: true, value: { grantId: 'grant-1' } });
    const cases: Array<[Parameters<typeof authorizeOutbound>[1], number, string]> = [
      [{ ...request, grantVersion: 2 }, 5000, 'GRANT_VERSION_MISMATCH'],
      [{ ...request, purpose: 'asr' }, 5000, 'PURPOSE_NOT_AUTHORIZED'],
      [{ ...request, serviceProfileVersion: 'v2' }, 5000, 'SERVICE_MISMATCH'],
      [{ ...request, bookId: 'other' }, 5000, 'BOOK_NOT_AUTHORIZED'],
      [{ ...request, language: { source: 'en', target: 'ja' } }, 5000, 'LANGUAGE_NOT_AUTHORIZED'],
      [{ ...request, fields: ['selected_passage', 'private_library'] }, 5000, 'FIELD_NOT_AUTHORIZED'],
      [{ ...request, fields: [] }, 5000, 'FIELD_NOT_AUTHORIZED'],
      [{ ...request, range: { contentVersionId: 'cv1', start: 0, end: 7 } }, 5000, 'RANGE_NOT_AUTHORIZED'],
      [request, 10_000, 'GRANT_EXPIRED'],
    ];
    const { range: _range, ...requestWithoutRange } = request;
    void _range;
    const noRange = authorizeOutbound(grant, requestWithoutRange, 5000);
    expect(noRange.ok).toBe(false);
    if (!noRange.ok) expect(noRange.error.code).toBe('RANGE_NOT_AUTHORIZED');
    for (const [req, now, code] of cases) {
      const r = authorizeOutbound(grant, req, now);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe(code);
    }
    const revoked = authorizeOutbound({ ...grant, revoked: true }, request, 5000);
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.error.code).toBe('GRANT_REVOKED');
    const staleService = authorizeOutbound({ ...grant, serviceProfileVersion: 'v0' }, request, 5000);
    expect(staleService.ok).toBe(false);
    if (!staleService.ok) expect(staleService.error.code).toBe('SERVICE_MISMATCH');
  });
  it('rejects malformed grants', () => {
    expect(validateAuthorizationGrant({ ...grant, revoked: 'no' }).ok).toBe(false);
    expect(validateAuthorizationGrant({ ...grant, fields: [] }).ok).toBe(false);
    expect(validateAuthorizationGrant({ ...grant, credential: 'secret' }).ok).toBe(false);
  });
});

describe('II-0 community sharing whitelist and compatibility contracts', () => {
  const license: ShareLicense = {
    id: 'cc-by-4',
    name: 'CC BY 4.0',
    redistributionAllowed: true,
    attribution: 'Sample Author',
  };
  const depLicense: ShareLicense = {
    id: 'mit',
    name: 'MIT',
    redistributionAllowed: true,
    attribution: 'Dependency Author',
  };
  const candidate = {
    schemaVersion: 1,
    id: 'res-1',
    version: 'v1',
    kind: 'translation',
    contentVersionId: 'cv1',
    language: 'zh-Hans',
    author: 'alice',
    contributors: ['bob'],
    licenseRef: 'cc-by-4',
    rightsRef: 'user-grant',
    provenanceRef: 'prov-1',
    digest: sha('public translation'),
    dependencies: [],
    compatibility: { clientContract: 1, contentSchema: 1 },
    credentialRef: 'cred-local-secret',
    localPath: '/home/user/private/book.gflux',
    fileName: 'private-novel.txt',
    privateNotes: 'SECRET-PRIVATE-SENTINEL',
    apiKey: 'should-never-leak',
  };
  const whitelist = [...SHARE_PUBLIC_FIELDS];

  it('produces a whitelisted copy that drops private fields and secrets', () => {
    const out = buildShareExport({
      candidate,
      whitelist,
      license,
      dependencyCandidates: [],
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const text = JSON.stringify(out.value.resource);
    for (const sentinel of [
      'cred-local-secret',
      '/home/user/private/book.gflux',
      'private-novel.txt',
      'SECRET-PRIVATE-SENTINEL',
      'should-never-leak',
      'credentialRef',
      'localPath',
      'fileName',
      'privateNotes',
      'apiKey',
    ])
      expect(text).not.toContain(sentinel);
    expect(out.value.droppedFields).toEqual(
      expect.arrayContaining(['credentialRef', 'localPath', 'fileName', 'privateNotes', 'apiKey']),
    );
    expect(validateShareResource(out.value.resource).ok).toBe(true);
    expect(out.value.attribution).toEqual(['Sample Author']);
  });

  it('rejects forbidden whitelist fields, nested private keys and missing rights', () => {
    const { digest: _digest, ...noDigest } = candidate;
    const { compatibility: _compat, ...noCompat } = candidate;
    void _digest;
    void _compat;
    const attempts: Array<[Parameters<typeof buildShareExport>[0], string]> = [
      [{ candidate, whitelist: ['id', 'credentialRef'], license, dependencyCandidates: [] }, 'FORBIDDEN_WHITELIST_FIELD'],
      [{ candidate, whitelist: [...whitelist, 'apiKey'], license, dependencyCandidates: [] }, 'FORBIDDEN_WHITELIST_FIELD'],
      [{ candidate, whitelist: [], license, dependencyCandidates: [] }, 'EMPTY_WHITELIST'],
      [{ candidate, whitelist, dependencyCandidates: [] }, 'MISSING_LICENSE'],
      [{ candidate, whitelist, license: { ...license, redistributionAllowed: false }, dependencyCandidates: [] }, 'REDISTRIBUTION_NOT_ALLOWED'],
      [{ candidate, whitelist, license: { ...license, id: 'other' }, dependencyCandidates: [] }, 'LICENSE_MISMATCH'],
      [{ candidate: { ...candidate, rightsRef: '' }, whitelist, license, dependencyCandidates: [] }, 'MISSING_RIGHTS'],
      [{ candidate: noDigest, whitelist, license, dependencyCandidates: [] }, 'MISSING_REQUIRED_FIELD'],
      [{ candidate: noCompat, whitelist, license, dependencyCandidates: [] }, 'MISSING_REQUIRED_FIELD'],
      [
        {
          candidate: {
            ...candidate,
            withdrawal: { status: 'active', credentialRef: 'nested-secret' },
          },
          whitelist,
          license,
          dependencyCandidates: [],
        },
        'PRIVATE_FIELD',
      ],
    ];
    for (const [input, code] of attempts) {
      const r = buildShareExport(input);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe(code);
    }
  });

  it('requires licensed, compatible, whitelisted dependencies', () => {
    const dep = {
      resourceId: 'dep-1',
      resourceVersion: 'v1',
      digest: sha('dep'),
      licenseRef: 'mit',
      rightsRef: 'dep-rights',
      compatible: true,
    };
    const ok = buildShareExport({
      candidate,
      whitelist,
      license,
      licenses: [depLicense],
      dependencyCandidates: [dep],
    });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.value.resource.dependencies).toEqual([dep]);
    expect(ok.value.attribution).toEqual(['Sample Author', 'Dependency Author']);
    const depAttempts: Array<[Readonly<Record<string, unknown>>, readonly ShareLicense[], string]> = [
      [{ ...dep, compatible: false }, [depLicense], 'INCOMPATIBLE_DEPENDENCY'],
      [{ ...dep, licenseRef: '' }, [depLicense], 'UNLICENSED_DEPENDENCY'],
      [{ ...dep, licenseRef: 'unknown' }, [depLicense], 'UNKNOWN_DEPENDENCY_LICENSE'],
      [{ ...dep, licenseRef: 'no-redistribute' }, [depLicense, { ...depLicense, id: 'no-redistribute', redistributionAllowed: false }], 'DEPENDENCY_REDISTRIBUTION_NOT_ALLOWED'],
      [{ ...dep, credentialRef: 'secret' }, [depLicense], 'PRIVATE_FIELD'],
      [{ ...dep, extra: 'x' }, [depLicense], 'UNKNOWN_DEPENDENCY_FIELD'],
    ];
    for (const [dependency, licenses, code] of depAttempts) {
      const r = buildShareExport({
        candidate,
        whitelist,
        license,
        licenses,
        dependencyCandidates: [dependency],
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe(code);
    }
  });

  it('supports withdrawal and checks client/content compatibility before import', () => {
    const built = buildShareExport({ candidate, whitelist, license, dependencyCandidates: [] });
    if (!built.ok) throw Error('build');
    const resource = built.value.resource;
    expect(checkShareCompatibility(resource, 1, 1).ok).toBe(true);
    const oldClient = checkShareCompatibility(resource, 0, 1);
    expect(oldClient.ok).toBe(false);
    if (!oldClient.ok) expect(oldClient.error.code).toBe('CLIENT_INCOMPATIBLE');
    const oldSchema = checkShareCompatibility(resource, 1, 0);
    expect(oldSchema.ok).toBe(false);
    if (!oldSchema.ok) expect(oldSchema.error.code).toBe('CONTENT_SCHEMA_INCOMPATIBLE');
    const withdrawn = withdrawResource(resource, 'rights revoked', 'res-2');
    expect(withdrawn.ok).toBe(true);
    if (!withdrawn.ok) return;
    expect(withdrawn.value.withdrawal).toEqual({
      status: 'withdrawn',
      reason: 'rights revoked',
      replacedBy: 'res-2',
    });
    const after = checkShareCompatibility(withdrawn.value, 1, 1);
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.error.code).toBe('RESOURCE_WITHDRAWN');
    expect(withdrawResource(resource, ' ').ok).toBe(false);
  });
});

describe('II-0 browser extension and local assistant boundary', () => {
  const manifest = {
    schemaVersion: 1 as const,
    id: 'ext-1',
    version: 'v1',
    kind: 'browser_extension' as const,
    permissions: ['read_selected_passage', 'network_request'] as const,
    explicitConsentPerCall: true as const,
    maxInputBytes: 1024,
    allowedOrigins: ['api.example.org'],
  };
  it('validates minimal permission manifest and enforces per-call consent, size and origin', () => {
    expect(validateExtensionManifest(manifest).ok).toBe(true);
    expect(validateExtensionManifest({ ...manifest, explicitConsentPerCall: false }).ok).toBe(false);
    const { allowedOrigins: _origins, ...withoutOrigins } = manifest;
    void _origins;
    expect(
      validateExtensionManifest({
        ...withoutOrigins,
        permissions: ['network_request'],
      }).ok,
    ).toBe(true); // origin list is checked per call when network_request is used
    const call = { permission: 'read_selected_passage' as const, bytes: 100 };
    const noConsent = authorizeExtensionCall(manifest, call, false);
    expect(noConsent.ok).toBe(false);
    if (!noConsent.ok) expect(noConsent.error.code).toBe('CONSENT_REQUIRED');
    expect(authorizeExtensionCall(manifest, call, true).ok).toBe(true);
    const denied = authorizeExtensionCall(manifest, { permission: 'local_compute', bytes: 100 }, true);
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('PERMISSION_DENIED');
    const tooLarge = authorizeExtensionCall(manifest, { permission: 'read_selected_passage', bytes: 1025 }, true);
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.error.code).toBe('INPUT_TOO_LARGE');
    const badOrigin = authorizeExtensionCall(
      manifest,
      { permission: 'network_request', bytes: 10, originHost: 'evil.example' },
      true,
    );
    expect(badOrigin.ok).toBe(false);
    if (!badOrigin.ok) expect(badOrigin.error.code).toBe('ORIGIN_NOT_ALLOWED');
    expect(
      authorizeExtensionCall(
        manifest,
        { permission: 'network_request', bytes: 10, originHost: 'api.example.org' },
        true,
      ).ok,
    ).toBe(true);
  });
});
