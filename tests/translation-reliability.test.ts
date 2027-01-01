import { describe, expect, it } from 'vitest';
import * as app from '@glottoflux/application';
import type { TranslationServiceBinding } from '@glottoflux/contracts';

const service: TranslationServiceBinding = {
  serviceId: 'svc-rel', serviceVersion: 'v1', providerId: 'glottoflux-local-translation', connection: 'local',
  environment: 'user_local_service', modelId: 'mock-mt', modelVersion: '1', paramsVersion: 'p1', promptVersion: 'prompt-1',
  cost: { kind: 'free' }, protocol: 'structured', endpointIdentity: 'ep-local',
};
function makeTask(intent?: 'force_retranslate') {
  const sources = app.buildTranslationSourceSegments({ bookId: 'book-rel', sourceKind: 'original_text', revision: 1, language: 'zh', chapters: [{ id: 'c0', index: 0, text: '第一句话。第二句话。第三句话。' }] });
  const planned = app.planTranslationTask({
    id: 'task-rel', bookId: 'book-rel', documentId: 'doc-rel', sourceKind: 'original_text', sourceSegments: sources,
    selection: { kind: 'whole_book' }, service, sourceLanguage: 'zh', targetLanguage: 'en', sourceRevision: 1, now: 10,
    ...(intent ? { intent } : {}),
    policy: { maxSegmentsPerBatch: 2, chapterBoundary: 'soft' },
  });
  if (!planned.ok) throw Error(planned.error.code);
  return { task: planned.value, sources };
}
describe('Phase II-5-R reliability domain regressions (TR-R02/R03/R04/R06)', () => {
  it('TR-R02: valid lease cannot be reset by observer; second owner blocked; expired lease recoverable; paid sent becomes outcome_uncertain', () => {
    const { task } = makeTask();
    const batchId = task.batches[0]!.id;
    const claimed = app.claimTranslationBatchOwned(task, batchId, 'exec-a', 'owner-a', 30_000, 1000);
    expect(claimed.ok).toBe(true); if (!claimed.ok) return;
    expect(claimed.value.fence).toBe(1);
    expect(claimed.value.task.executionOwner).toBe('owner-a');
    expect(claimed.value.task.leaseExpiresAt).toBe(31_000);
    expect(claimed.value.task.batches[0]!.dispatchState).toBe('not_sent');
    expect(claimed.value.task.batches[0]!.operation).toBeTruthy();
    // Observer recovery at t=1001 keeps valid lease.
    const observer = app.recoverInterruptedTranslationTask(claimed.value.task, 1001);
    expect(observer.ok).toBe(true); if (!observer.ok) return;
    expect(observer.value.batches[0]!.state).toBe('processing');
    expect(observer.value.executionOwner).toBe('owner-a');
    // Second owner cannot claim while lease valid, nor repair reset it.
    const second = app.claimTranslationBatchOwned(claimed.value.task, batchId, 'exec-b', 'owner-b', 30_000, 1001, { allowTakeover: true });
    expect(second.ok).toBe(false); if (!second.ok) expect(second.error.code).toBe('TASK_LEASED_BY_OTHER');
    // Fence mismatch validation.
    expect(app.validateTranslationTaskOwnership(claimed.value.task, 'owner-a', 2, 1001).ok).toBe(false);
    expect(app.validateTranslationTaskOwnership(claimed.value.task, 'owner-b', 1, 1001).ok).toBe(false);
    expect(app.validateTranslationTaskOwnership(claimed.value.task, 'owner-a', 1, 1001).ok).toBe(true);
    // Heartbeat extends lease; dispatch state transitions are validated.
    const hb = app.heartbeatTranslationTask(claimed.value.task, 'owner-a', 1, 1200, 30_000);
    expect(hb.ok).toBe(true); if (!hb.ok) return;
    expect(hb.value.leaseExpiresAt).toBe(31_200);
    const sent = app.markTranslationBatchDispatch(hb.value, batchId, 'owner-a', 1, 'sent', 1210);
    expect(sent.ok).toBe(true); if (!sent.ok) return;
    expect(sent.value.batches[0]!.dispatchState).toBe('sent');
    // After expiry free pending work is recoverable to pending.
    const expired = app.recoverInterruptedTranslationTask(sent.value, 99_999);
    expect(expired.ok).toBe(true); if (!expired.ok) return;
    expect(expired.value.batches[0]!.state).toBe('pending');
    expect(expired.value.executionOwner).toBeUndefined();
    // Paid/unknown cost sent-but-uncommitted is not blindly reset; it becomes outcome_uncertain/waiting_review.
    const paidTask = { ...claimed.value.task, service: { ...service, cost: { kind: 'unknown' as const } } };
    const sentPaid = app.markTranslationBatchDispatch(paidTask, batchId, 'owner-a', 1, 'sent', 1500);
    expect(sentPaid.ok).toBe(true); if (!sentPaid.ok) return;
    const recoveredPaid = app.recoverInterruptedTranslationTask(sentPaid.value, 99_999);
    expect(recoveredPaid.ok).toBe(true); if (!recoveredPaid.ok) return;
    expect(recoveredPaid.value.state).toBe('waiting_review');
    expect(recoveredPaid.value.waitReason).toBe('OUTCOME_UNCERTAIN');
    expect(recoveredPaid.value.batches[0]!.state).toBe('failed');
    expect(recoveredPaid.value.batches[0]!.dispatchState).toBe('outcome_uncertain');
    expect(recoveredPaid.value.batches[0]!.operation).toEqual(claimed.value.task.batches[0]!.operation);
    const noResend = app.claimTranslationBatchOwned(recoveredPaid.value, batchId, 'exec-c', 'owner-c', 30_000, 100_000, { allowTakeover: true });
    expect(noResend.ok).toBe(false);
  });

  it('TR-R03: switching structured -> plain replans pending batches one segment each with new reuse keys/prompt and preserves completed provenance', () => {
    const { task } = makeTask();
    const b0 = task.batches[0]!;
    const b1 = task.batches[1]!;
    const c = app.claimTranslationBatchOwned(task, b0.id, 'exec-1', 'owner', 30_000, 100);
    expect(c.ok).toBe(true); if (!c.ok) return;
    const sent = app.markTranslationBatchDispatch(c.value.task, b0.id, 'owner', 1, 'sent', 101); expect(sent.ok).toBe(true); if (!sent.ok) return;
    const done = app.completeTranslationBatch(sent.value, b0.id, { result: { translations: b0.segmentIds.map((id) => ({ segmentId: id, text: 'Translated' })), costState: 'free' } }, 102);
    expect(done.ok).toBe(true); if (!done.ok) return;
    const plainService = { ...service, serviceId: 'svc-plain', modelId: 'plain-mt', promptVersion: 'prompt-plain-2', paramsVersion: 'params-2', protocol: 'plain' as const };
    const replanned = app.switchTranslationTaskService(done.value, plainService, 200);
    expect(replanned.ok).toBe(true); if (!replanned.ok) return;
    const rt = replanned.value;
    expect(rt.service.protocol).toBe('plain');
    expect(rt.service.promptVersion).toBe('prompt-plain-2');
    expect(rt.authorization).toBeUndefined();
    const doneBatch = rt.batches.find((b) => b.id === b0.id)!;
    expect(doneBatch.state).toBe('done');
    expect(doneBatch.promptVersion).toBe(task.service.promptVersion); // original provenance preserved
    const pending = rt.batches.filter((b) => b.state === 'pending');
    expect(pending.length).toBe(b1.segmentIds.length > 1 ? b1.segmentIds.length : 1);
    expect(pending.every((b) => b.mode === 'plain' && b.segmentIds.length === 1)).toBe(true);
    expect(pending.every((b) => b.promptVersion === 'prompt-plain-2' && b.paramsVersion === 'params-2')).toBe(true);
    expect(pending[0]!.reuseKey).not.toBe(b1.reuseKey);
    // Candidate compare creates separate task id/purpose and never mutates completed results.
    const cand = app.switchTranslationTaskService(done.value, { ...service, modelId: 'cand-mt' }, 300, { mode: 'candidate_compare' });
    expect(cand.ok).toBe(true); if (!cand.ok) return;
    expect(cand.value.id).not.toBe(done.value.id);
    expect(cand.value.purpose).toBe('compare_candidate');
    expect(cand.value.intent).toBe('compare_candidate');
    expect(cand.value.batches.every((b) => b.state === 'pending')).toBe(true);
    // Retranslate unconfirmed keeps protected skipped segments out.
    const protTask = { ...done.value, skippedProtectedSegmentIds: [b1.segmentIds[0]!] };
    const retrans = app.switchTranslationTaskService(protTask, { ...service, modelId: 'new-mt' }, 400, { mode: 'retranslate_unconfirmed' });
    expect(retrans.ok).toBe(true); if (!retrans.ok) return;
    expect(retrans.value.batches.flatMap((b) => b.segmentIds)).not.toContain(b1.segmentIds[0]!);
  });

  it('TR-R04: task-bound authorization validates scope/service/endpoint/model/protocol/cost/context/glossary/revocation/expiry and local-only/credential runtime', () => {
    const { task } = makeTask();
    expect(task.authorization).toBeUndefined();
    const binding = app.createTranslationAuthorizationBinding({ task, owner: 'acct-1', workspace: 'acct-1', endpointUrl: 'http://127.0.0.1:18766', budgetLimits: { bookLimitMinor: 100, dayLimitMinor: 50, monthLimitMinor: 200 }, now: 1000, ttlMs: 10_000 });
    const bound = app.attachTranslationAuthorization(task, binding);
    expect(bound.authorization?.purpose).toBe('translate');
    const base = { owner: 'acct-1', workspace: 'acct-1', now: 2000, endpointUrl: 'http://127.0.0.1:18766', identity: 'acct-1', localOnly: false, remote: false, enabled: true, credentialRequired: false, credentialPresent: true, budgetLimits: { bookLimitMinor: 100, dayLimitMinor: 50, monthLimitMinor: 200 } } as const;
    expect(app.validateTranslationAuthorization(bound, binding, base).ok).toBe(true);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ owner: 'acct-2' }, 'IDENTITY_CHANGED'],
      [{ workspace: 'other' }, 'IDENTITY_CHANGED'],
      [{ now: 11000 }, 'TRANSLATION_AUTHORIZATION_EXPIRED'],
      [{ endpointUrl: 'http://127.0.0.1:19999' }, 'TRANSLATION_AUTHORIZATION_ENDPOINT_CHANGED'],
      [{ providerId: 'other-provider' }, 'TRANSLATION_AUTHORIZATION_SERVICE_CHANGED'],
      [{ modelId: 'other-model' }, 'TRANSLATION_AUTHORIZATION_SERVICE_CHANGED'],
      [{ promptVersion: 'prompt-2' }, 'TRANSLATION_AUTHORIZATION_SERVICE_CHANGED'],
      [{ protocol: 'plain' }, 'TRANSLATION_AUTHORIZATION_SERVICE_CHANGED'],
      [{ serviceCostKind: 'metered' }, 'TRANSLATION_AUTHORIZATION_SERVICE_CHANGED'],
      [{ enabled: false }, 'SERVICE_DISABLED'],
      [{ localOnly: true, remote: true }, 'LOCAL_ONLY_BLOCKED'],
      [{ credentialRequired: true, credentialPresent: false }, 'AUTH_REQUIRED'],
      [{ credentialRevoked: true }, 'CREDENTIAL_REVOKED'],
      [{ budgetLimits: { bookLimitMinor: 99, dayLimitMinor: 50, monthLimitMinor: 200 } }, 'TRANSLATION_AUTHORIZATION_BUDGET_CHANGED'],
      [{ glossaryFingerprint: 'gvf-changed' }, 'TRANSLATION_AUTHORIZATION_GLOSSARY_CHANGED'],
    ];
    for (const [patch, code] of cases) {
      const res = app.validateTranslationAuthorization(bound, binding, { ...base, ...patch } as never);
      expect(res.ok, `${code}:${JSON.stringify(patch)}`).toBe(false);
      if (!res.ok) expect(res.error.code).toBe(code);
    }
    // Scope mismatch: different selection/book revision.
    const otherSelection = { ...bound, selection: { kind: 'current_chapter' as const, chapterIndex: 0 }, revision: 2 } as typeof bound;
    const selRes = app.validateTranslationAuthorization(otherSelection, binding, base);
    expect(selRes.ok).toBe(false); if (!selRes.ok) expect(selRes.error.code).toBe('TRANSLATION_AUTHORIZATION_SCOPE_MISMATCH');
    // Revoked binding cannot send.
    const revoked = app.revokeTranslationAuthorization(binding, 'user_revoked', 2500);
    const revRes = app.validateTranslationAuthorization(bound, revoked, { ...base, now: 2600 });
    expect(revRes.ok).toBe(false); if (!revRes.ok) expect(revRes.error.code).toBe('TRANSLATION_AUTHORIZATION_REVOKED');
    // Candidate authorization is separate purpose.
    const { task: candTask } = makeTask();
    const candBinding = app.createTranslationAuthorizationBinding({ task: { ...candTask, intent: 'compare_candidate', purpose: 'compare_candidate' }, owner: 'acct-1', endpointUrl: 'http://127.0.0.1:18766', now: 1000 });
    expect(candBinding.purpose).toBe('candidate_compare');
    expect(candBinding.id).not.toBe(binding.id);
  });

  it('TR-R06: operation identity sequence is stable for recovery and renewed for failed retry; claim allocates structured issuer/scope', () => {
    const { task } = makeTask();
    const claimed = app.claimTranslationBatchOwned(task, task.batches[0]!.id, 'exec', 'owner', 30_000, 1000);
    expect(claimed.ok).toBe(true); if (!claimed.ok) return;
    const op1 = claimed.value.task.batches[0]!.operation!;
    expect(op1.issuer).toBe('task-rel');
    expect(op1.scope).toContain('book-rel');
    expect(op1.sequence).toBe(1);
    expect(claimed.value.task.nextOperationSequence).toBe(2);
    // Re-recovery with pending batch reuses the exact same operation identity on reclaim.
    const lost = app.recoverInterruptedTranslationTask({ ...claimed.value.task, leaseExpiresAt: 1001 }, 5000);
    expect(lost.ok).toBe(true); if (!lost.ok) return;
    const re = app.claimTranslationBatchOwned(lost.value, lost.value.batches[0]!.id, 'exec-2', 'owner2', 30_000, 5001);
    expect(re.ok).toBe(true); if (!re.ok) return;
    expect(re.value.task.batches[0]!.operation).toEqual(op1);
    // Failed and retried batch clears operation/dispatch so a new sequence is allocated.
    const failed = app.failTranslationBatch(re.value.task, re.value.task.batches[0]!.id, 'HTTP_500', 6000);
    expect(failed.ok).toBe(true); if (!failed.ok) return;
    const retried = app.retryFailedTranslationBatches(failed.value, 7000);
    expect(retried.ok).toBe(true); if (!retried.ok) return;
    const b = retried.value.batches[0]!;
    expect(b.operation).toBeUndefined();
  });
});

import { BudgetLedger } from '@glottoflux/application';
import { PRODUCTION_INVALIDATION_RULES, PRODUCTION_PRIORITY_ORDER, PROGRESSIVE_AUTHORIZATION_BOUNDARY } from '@glottoflux/contracts';
import { registerPrivateLifecycleHandler, unregisterPrivateLifecycleHandler, eraseOwnerPrivateData, abortOwnerInFlight, runOwnerLogoutHooks } from '../apps/web/src/private-lifecycle.ts';

describe('Phase II-5-R lifecycle registry, TR-R06 ledger hook and II-6.0 contract boundaries', () => {
  it('TR-R01 lifecycle registry retries failed erase handlers, aborts in-flight for delete/logout and isolates failures', async () => {
    const order: string[] = [];
    let attempts = 0;
    let aborted: Array<[string, string]> = [];
    let logoutCalls = 0;
    registerPrivateLifecycleHandler({
      id: 'test-retry',
      abortInFlight: (owner, reason) => { aborted.push([owner, reason]); },
      erase: async (owner) => { order.push(`retry:${owner}`); attempts++; if (attempts < 2) throw Error('TEST_DB_BLOCKED'); },
    });
    registerPrivateLifecycleHandler({
      id: 'test-fail',
      erase: async () => { throw Error('PERMANENT_BLOCK'); },
    });
    registerPrivateLifecycleHandler({
      id: 'test-logout',
      logout: () => { logoutCalls++; },
    });
    const result = await eraseOwnerPrivateData('acct-lifecycle', { retries: 2, retryDelayMs: 1 });
    expect(result.ok).toBe(false);
    expect(result.erased).toContain('test-retry');
    expect(result.failed).toEqual([{ id: 'test-fail', code: 'PERMANENT_BLOCK' }]);
    expect(attempts).toBe(2);
    expect(order).toEqual(['retry:acct-lifecycle', 'retry:acct-lifecycle']);
    expect(aborted.some(([o, r]) => o === 'acct-lifecycle' && r === 'delete')).toBe(true);
    aborted = [];
    await runOwnerLogoutHooks('acct-lifecycle');
    expect(aborted.some(([o, r]) => o === 'acct-lifecycle' && r === 'logout')).toBe(true);
    expect(logoutCalls).toBe(1);
    abortOwnerInFlight('acct-lifecycle', 'identity_change');
    expect(aborted.some(([o, r]) => o === 'acct-lifecycle' && r === 'identity_change')).toBe(true);
    unregisterPrivateLifecycleHandler('test-retry');
    unregisterPrivateLifecycleHandler('test-fail');
    unregisterPrivateLifecycleHandler('test-logout');
  });
  it('TR-R06 BudgetLedger onChange hook emits bounded snapshots after mutations and preserves unknown reservations across rollover', () => {
    const snaps: unknown[] = [];
    const ledger = BudgetLedger.fromSnapshot({
      schemaVersion: 1, limits: { bookLimitMinor: 100, dayLimitMinor: 100, monthLimitMinor: 100, allowPaid: true, allowUnknownCost: true },
      bookSpentMinor: 0, daySpentMinor: 0, monthSpentMinor: 0, reservations: [], watermarks: [],
    }, { onChange: (s) => snaps.push(s) });
    const op = { issuer: 'task', scope: 'book:task:translate', sequence: 0 };
    const reserved = ledger.reserve({ id: 'op-1', estimate: { known: false }, service: { cost: { kind: 'unknown' } }, paid: true, operation: op });
    expect(reserved.ok).toBe(true);
    expect(snaps.length).toBe(1);
    const uncertain = ledger.markUncertain('op-1');
    expect(uncertain.ok).toBe(true);
    expect(snaps.length).toBe(2);
    expect(snaps.at(-1)).toMatchObject({ reservations: [{ id: 'op-1', state: 'uncertain', known: false }] });
    ledger.rollover('month');
    expect(snaps.length).toBe(3);
    expect(ledger.pendingUncertain()).toHaveLength(1);
    const rec = ledger.reconcileUncertain('op-1', { decision: 'not_charged' });
    expect(rec.ok && rec.value.state).toBe('released');
    expect(snaps.length).toBe(4);
    expect(ledger.pendingUncertain()).toHaveLength(0);
  });
  it('II-6.0 contract invalidation rules distinguish playback-only changes from translation/voice/model invalidation', () => {
    expect(PROGRESSIVE_AUTHORIZATION_BOUNDARY).toMatchObject({ defaultStorageClient: true, accountSyncPrivateText: false, shareRequiresSeparateOptIn: true, ttsVendorCallsThisRound: 0 });
    expect(PRODUCTION_PRIORITY_ORDER).toEqual(['user_explicit_request', 'playback_current_and_imminent_gap', 'next_chapter_prefetch_window', 'user_selected_scope', 'background_remaining']);
    for (const cause of ['playback_grain_changed', 'repeat_count_changed', 'language_order_changed', 'playback_gap_changed', 'playback_rate_changed'] as const) {
      expect(PRODUCTION_INVALIDATION_RULES[cause]).toEqual([]);
    }
    expect(PRODUCTION_INVALIDATION_RULES.translation_text_edited.every((r) => r.startsWith('tts_'))).toBe(true);
    expect(PRODUCTION_INVALIDATION_RULES.voice_changed.every((r) => r.startsWith('tts_'))).toBe(true);
    expect(PRODUCTION_INVALIDATION_RULES.voice_changed.length).toBeGreaterThan(0);
    expect(PRODUCTION_INVALIDATION_RULES.model_changed).toContain('machine_translation');
    expect(PRODUCTION_INVALIDATION_RULES.source_revision_changed).toContain('source_original_text');
  });
});
