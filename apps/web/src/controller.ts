export function countHost(k:string){const probe=(globalThis as {__gfAudit?:Record<string,number>}).__gfAudit;if(probe)probe[k]=(probe[k]??0)+1}
import type { ContentSource } from './content.ts';
import { windowFor } from './paging.ts';
import {
  canonical,
  type SessionStore,
  type SessionTransaction,
  type Result,
  type SwitchRequest,
  type Policy,
  type PlaybackSnapshot,
} from '@glottoflux/contracts';
import { prepareTransaction, type PlaybackController } from '@glottoflux/application';
import { initial, preview, token, type Session, type Input, type Book } from '@glottoflux/core';
import { Speech } from './audio.ts';

export class Controller implements PlaybackController {
  private queue = Promise.resolve();
  private generation = 0;
  private requestClock = 0;
  nextIntent() {
    const cp = this.state.cp;
    this.requestClock =
      Math.max(
        this.requestClock,
        this.state.intent,
        cp.activePolicy.revision,
        cp.pending?.policy.revision ?? 0,
      ) + 1;
    return this.requestClock;
  }
  private timer: number;
  private since = 0;
  private alarm: number | undefined;
  private dead = false;
  private listeners = new Set<(s: PlaybackSnapshot) => void>();
  error = '';
  mode = 'idle';
  audio: Speech;
  constructor(
    readonly book: Book,
    public state: Session,
    private device: string,
    private store: SessionStore & { review(before: Session, tx: SessionTransaction): Promise<void> },
    path: ContentSource,
    private notify: () => void,
  ) {
    countHost("controllers")
    this.audio = new Speech(path, (m) => {
      this.mode = m;
      notify();
    });
    this.audio.subscribe((event) => {
      void this.dispatch({ kind: 'media', event });
    });
    this.timer = window.setInterval(() => {
      if (this.dead) return;
      if (this.reviewing || this.state.cp.status === 'playing') this.audio.heartbeat();
    }, 100);
    document.addEventListener('visibilitychange', this.visibility);
    window.addEventListener('pagehide', this.interrupt);
    document.addEventListener('freeze', this.interrupt);
  }
  background = false;
  private visibility = () => {
    if (document.hidden && (!this.background || !this.audio.live())) this.interrupt();
  };
  private interrupt = () => {
    if (this.dead) return;
    this.generation++;
    this.audio.stop();
    void this.pause();
  };
  close() {
    countHost("closed")
    clearTimeout(this.reviewTimer);
    this.dead = true;
    this.generation++;
    clearInterval(this.timer);
    clearTimeout(this.alarm);
    document.removeEventListener('visibilitychange', this.visibility);
    window.removeEventListener('pagehide', this.interrupt);
    document.removeEventListener('freeze', this.interrupt);
    void this.audio.close();
  }
  subscribe(fn: (s: PlaybackSnapshot) => void) {
    this.listeners.add(fn);
    countHost("subscriptions")
    fn({ checkpoint: this.state.cp });
    return () => {if(this.listeners.delete(fn))countHost("unsubscribed")};
  }
  private publish() {
    for (const fn of this.listeners) fn({ checkpoint: this.state.cp });
    this.notify();
  }
  private queued = 0;
  private readonly transitions: string[] = [];
  private trace(kind: string) {
    const c = this.state.cp;
    this.transitions.push(
      [
        c.eventWatermark,
        c.epoch,
        c.revision,
        c.activePolicy.revision,
        c.pending?.policy.revision ?? '-',
        this.queued,
        c.status,
        kind,
      ].join(' '),
    );
    if (this.transitions.length > 32) this.transitions.shift();
  }
  diagnostics() {
    return [
      'Session v2 · ' + this.book.content.manifestDigest.slice(0, 19),
      'event epoch revision active pending queue state cause',
      ...this.transitions,
    ].join('\n');
  }
  private serial(task: () => Promise<void>): Promise<Result<void>> {
    this.queued++;
    const run = this.queue.then(async (): Promise<Result<void>> => {
      if (this.dead) return { ok: false, error: { code: 'REOPEN_REQUIRED' } };
      try {
        await task();
        return { ok: true, value: undefined };
      } catch (e) {
        const code = e instanceof Error ? e.message : 'RUNTIME_ERROR';
        if (code === 'STALE_CALLBACK') return { ok: false, error: { code } };
        this.trace(
          [
            'INVALID_EVIDENCE',
            'START_OFFSET',
            'STALE_WRITER',
            'ASSET_MISSING',
            'ASSET_DIGEST',
            'PAGE_UNAVAILABLE',
            'CAS_CONFLICT',
            'STORAGE_FAILURE',
            'INTERRUPTED',
            'RENDER_TIMEOUT',
          ].includes(code)
            ? code
            : 'ERROR',
        );
        this.error = code;
        if (
          this.dead ||
          code.startsWith('PAGE_') ||
          code === 'INVALID_EVIDENCE' ||
          code === 'START_OFFSET' ||
          code === 'ASSET_MISMATCH'
        ) {
          this.audio.stop();
          this.dead = true;
        }
        this.publish();
        return { ok: false, error: { code } };
      }
    });
    this.queue = run.then(() => {
      this.queued--;
    });
    return run;
  }
  // The timer is just a wake-up. Only measured active time can consume the gap.
  private armGap() {
    clearTimeout(this.alarm);
    const c = this.state.cp;
    if (this.dead || c.status !== 'gap' || !c.gap) return;
    const due = this.since + Math.min(c.gap.remainingMs, 500);
    this.alarm = window.setTimeout(
      () => {
        void this.serial(async () => {
          if (this.state.cp.revision !== c.revision) return;
          await this.settle();
          if (this.state.cp.revision === c.revision) this.armGap();
        });
      },
      Math.max(1, Math.ceil(due - performance.now())),
    );
  }
  private async settle(pausing = false) {
    const c = this.state.cp;
    if (c.status !== 'gap') return;
    const elapsed = Math.floor(performance.now() - this.since);
    if (elapsed > 1200) {
      this.since = performance.now();
      await this.commit({ kind: 'pause' });
      return;
    }
    // A concurrent pause must not start a new source just to retire it.
    const ms = pausing ? Math.min(elapsed, c.gap!.remainingMs - 1) : elapsed;
    if (ms > 0) {
      this.since += ms;
      await this.commit({ kind: 'elapsed', revision: c.revision, ms });
    }
  }
  private reviewState?: Session;
  get reviewing() {
    return !!this.reviewState;
  }
  private reviewTimer?: number;
  private resumeMain = false;
  private queuedMode?: SwitchRequest;
  looping = false;
  get focused() {
    return this.reviewState?.cp;
  }
  cancelReturn() {
    delete this.queuedMode;
    this.publish();
  }
  holdFocus() {
    return this.serial(async () => {
      if (!this.reviewState) return;
      this.resumeMain = false;
      if (this.reviewState.cp.status === 'paused') {
        await this.audio.unlock();
        await this.reviewInput({ kind: 'play' });
      } else await this.reviewInput({ kind: 'pause' });
    });
  }
  onReturn(r: SwitchRequest) {
    this.queuedMode = r;
    this.publish();
  }
  get returning() {
    return this.queuedMode;
  }
  focus(start: number, policy: Policy, loop = false, resume = false) {
    return this.serial(async () => {
      policy = { ...policy, advancement: { kind: 'review_only' } };
      if (preview(this.book, policy, start, undefined, true).failures.length) throw Error('REVIEW_RANGE');
      const temp = initial(this.book, policy, crypto.randomUUID(), crypto.randomUUID(), start, true);
      const playing = ['playing', 'gap'].includes(this.state.cp.status);
      const pending = this.queuedMode;
      const restore = this.reviewState ? this.resumeMain : playing;
      if (this.reviewState) this.stopReview();
      if (pending) this.queuedMode = pending;
      if (playing) {
        await this.settle(true);
        await this.commit({ kind: 'pause' });
      }
      this.resumeMain = restore && resume;
      this.looping = loop;
      await this.audio.unlock();
      this.generation++;
      this.reviewState = temp;
      await this.reviewInput({ kind: 'play' });
    });
  }
  endFocus(resume = false) {
    return this.serial(async () => {
      if (this.reviewState) await this.finishReview(resume);
    });
  }
  private async finishReview(resume: boolean) {
    const queued = this.queuedMode,
      play = resume && this.resumeMain;
    this.stopReview();
    if (queued) await this.commit({ kind: 'policy_request', request: queued });
    if (play && this.state.cp.status === 'paused') await this.commit({ kind: 'play' });
  }
  private stopReview() {
    this.looping = false;
    this.resumeMain = false;
    delete this.queuedMode;
    clearTimeout(this.reviewTimer);

    delete this.reviewState;
    this.generation++;
    this.audio.stop();
    this.publish();
  }
  reviewSentence(start: number) {
    return this.serial(async () => {
      if (this.reviewState) {
        this.stopReview();
        return;
      }
      const c = this.state.cp;
      if (
        ['playing', 'gap'].includes(c.status) ||
        !this.book.structures.some(
          (z) => z.kind === 'sentence' && z.range.start === start && z.range.end <= c.storyCursor,
        )
      )
        throw Error('REVIEW_RANGE');
      await this.audio.unlock();
      const policy: Policy = {
        ...c.activePolicy,
        grain: { kind: 'sentence' },
        steps: [{ id: 's0', selector: { role: 'target_full' }, count: 1 }],
        cycleCount: 1,
        advancement: { kind: 'review_only' },
        unitGapMs: 0,
      };
      delete (policy as { hierarchy?: unknown }).hierarchy;
      this.generation++;
      this.reviewState = initial(this.book, policy, crypto.randomUUID(), crypto.randomUUID(), start, true);
      await this.reviewInput({ kind: 'play' });
    });
  }
  private async reviewInput(input: Input): Promise<void> {
    const before = this.reviewState!;
    try {
      const { row, commands } = prepareTransaction(this.book, before, input, this.device);
      await this.store.review(before, row);
      if (this.dead) return;
      this.reviewState = row.state;
      const c = row.state.cp;
      clearTimeout(this.reviewTimer);
      if (c.status === 'finished' || (!c.cycle && c.status === 'paused' && input.kind === 'media')) {
        if (this.looping) {
          this.generation++;
          this.audio.stop();
          this.reviewState = initial(
            this.book,
            c.activePolicy,
            crypto.randomUUID(),
            crypto.randomUUID(),
            before.cp.journeyStart,
            true,
          );
          return await this.reviewInput({ kind: 'play' });
        }
        await this.finishReview(true);
        return;
      }
      if (c.status === 'error' || c.status === 'blocked') throw Error('REVIEW_BLOCKED');
      if (c.status === 'gap') {
        const since = performance.now();
        this.reviewTimer = window.setTimeout(
          () =>
            void this.serial(async () => {
              if (this.reviewState === row.state)
                await this.reviewInput({
                  kind: 'elapsed',
                  revision: c.revision,
                  ms: Math.max(1, Math.floor(performance.now() - since)),
                });
            }),
          c.gap!.remainingMs,
        );
      }
      for (const command of commands) {
        if (this.dead) return;
        const result = await this.audio.execute(command);
        if (!result.ok) throw Error(result.error.code);
      }
      this.publish();
    } catch (error) {
      this.stopReview();
      throw error;
    }
  }
  private async commit(input: Input) {
    const before = this.state.cp;
    await windowFor(this.book, before, input).catch(() => {
      throw Error('PAGE_UNAVAILABLE');
    });
    const { row, commands } = prepareTransaction(this.book, this.state, input, this.device);
    const saved = await this.store
      .commit(row)
      .catch(() => ({ kind: 'unavailable', reason: 'STORAGE_FAILURE' }) as const);
    if (saved.kind !== 'committed') {
      this.dead = true;
      throw Error(saved.reason);
    }
    this.state = row.state;
    this.trace(
      input.kind === 'media'
        ? input.event.kind
        : input.kind === 'policy_request'
          ? input.request.when
          : input.kind,
    );
    if (before.status !== 'gap' && this.state.cp.status === 'gap') this.since = performance.now();
    this.armGap();
    if (this.dead) return;
    for (const cmd of commands) {
      if (cmd.kind === 'rate') {
        this.generation++;
        const seek = await this.audio.execute({
          kind: 'seek',
          token: cmd.token,
          mediaMs: this.state.cp.focus!.confirmedMediaMs,
        });
        if (!seek.ok) {
          this.dead = true;
          throw Error(seek.error.code);
        }
      }
      const result = await this.audio.execute(cmd);
      if (!result.ok) {
        this.generation++;
        this.audio.stop();
        if (this.state.cp.status === 'playing')
          await this.commit({
            kind: 'media',
            event: {
              kind: 'failed',
              token: token(this.state.cp.focus!.job),
              sequence: this.state.sequence + 1,
              code: result.error.code,
            },
          });
        throw Error(result.error.code);
      }
    }
    this.publish();
  }
  dispatch(input: Input) {
    const gen = this.generation;
    return this.serial(async () => {
      if (
        input.kind === 'media' &&
        (gen !== this.generation || (!this.reviewState && input.event.token.runId !== this.state.cp.runId))
      )
        return;
      if (this.reviewState) {
        if (input.kind === 'media') {
          if (
            input.event.token.runId !== this.reviewState.cp.runId ||
            this.reviewState.cp.status !== 'playing' ||
            input.event.token.attemptId !== this.reviewState.cp.focus?.job.attemptId
          )
            return;
          return this.reviewInput(input);
        }
        if (input.kind === 'pause') {
          await this.finishReview(false);
          return;
        }
        this.stopReview();
      }
      if (input.kind !== 'media' && input.kind !== 'restore') {
        this.error = '';
        await this.settle(input.kind === 'pause');
      }
      if (input.kind === 'media' && input.event.kind === 'failed') this.error = input.event.code;
      await this.commit(input);
    });
  }
  async play(): Promise<Result<void>> {
    try {
      await Promise.race([
        this.audio.unlock(),
        new Promise((_, reject) => setTimeout(() => reject(Error('AUDIO_PERMISSION')), 3000)),
      ]);
    } catch (e) {
      this.error = String(e);
      this.publish();
      return { ok: false, error: { code: 'AUDIO_PERMISSION' } };
    }
    return this.dispatch({ kind: 'play' });
  }
  pause() {
    if (this.mode === 'buffering') this.audio.stop();
    return this.dispatch({ kind: 'pause' });
  }
  requestPolicy(request: SwitchRequest) {
    return this.dispatch({ kind: 'policy_request', request });
  }
  cancelPending(id: string) {
    return this.dispatch({ kind: 'cancel', id });
  }
  seekExplicit(ordinal: number, reason: string) {
    return this.dispatch({ kind: 'seek_explicit', ordinal, reason });
  }
  async preview(policy: Policy): Promise<Result<PlaybackSnapshot>> {
    try {
      const r = preview(this.book, policy, this.state.cp.storyCursor);
      if (r.failures.length) throw Error(canonical(r.failures));
      return { ok: true, value: { checkpoint: this.state.cp } };
    } catch (e) {
      return { ok: false, error: { code: String(e) } };
    }
  }
}
