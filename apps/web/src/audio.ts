import type {ContentSource} from './content.ts'
import {
  canonical,
  type AudioAdapter,
  type AudioCommand,
  type ExecutionToken,
  type MediaEvent,
  type MediaSlice,
  type Result,
} from '@glottoflux/contracts';

export class Speech implements AudioAdapter {
  private level?:GainNode;volume=1;setVolume(v:number){this.volume=v;if(this.level)this.level.gain.value=v}
  private context?: AudioContext;
  private node?: AudioWorkletNode;
  private ready?: Promise<void>;
  private generation = 0;
  private sequence = 0;
  private current: ExecutionToken | undefined;
  private slice?: MediaSlice;
  private pcm?: Float32Array;
  private sent = false;
  private offset = 0;
  private rate = 1;
  private listener: (e: MediaEvent) => void = () => {};
  private abort?: AbortController;
  private mode = 'idle';
  constructor(
    private source: ContentSource,
    private update: (s: string) => void,
  ) {}
  subscribe(fn: (e: MediaEvent) => void) {
    this.listener = fn;
    return () => {
      this.listener = () => {};
    };
  }
  private status(s: string) {
    this.mode = s;
    this.update(s);
  }
  unlock() {
    const ctx = (this.context ??= new AudioContext());
    const resumed = ctx.resume();
    this.ready ??= ctx.audioWorklet.addModule('./render.js').then(() => {
      const node = (this.node = new AudioWorkletNode(ctx, 'gf-reader', {
        numberOfInputs: 0,
        outputChannelCount: [1],
      }));
      this.level=ctx.createGain();this.level.gain.value=this.volume;node.connect(this.level).connect(ctx.destination);
      node.onprocessorerror = () => this.fail('PROCESSOR_ERROR');
      ctx.onstatechange = () => {
        if (ctx.state !== 'running' && ['playing', 'starting', 'buffering'].includes(this.mode))
          this.fail('INTERRUPTED');
      };
      node.port.onmessage = ({ data: d }) => {
        if (d.gen !== this.generation || !this.current) return;
        if (d.kind === 'failed') {
          this.fail(d.code);
          return;
        }
        const base = { token: this.current, sequence: ++this.sequence };
        if (d.kind === 'started') {
          this.status('playing');
          this.listener({ ...base, kind: 'started', mediaMs: d.mediaMs });
        } else if (d.kind === 'progress') {
          if (d.toMs === this.slice?.endMs) this.status('boundary');
          this.listener({
            ...base,
            kind: 'progress',
            fromMs: d.fromMs,
            toMs: d.toMs,
            effectiveWallMs: d.effectiveWallMs,
          });
        }
      };
    });
    return Promise.all([resumed, this.ready]);
  }
  private fail(code: string) {
    if (!this.current) return;
    const event = { kind: 'failed' as const, token: this.current, sequence: ++this.sequence, code };
    this.stop();
    this.listener(event);
  }
  live() {
    return this.context?.state === 'running' && !!this.node;
  }
  heartbeat() {
    this.node?.port.postMessage({ kind: 'heartbeat' });
  }
  stop() {
    this.generation++;
    this.node?.port.postMessage({ kind: 'stop' });
    this.abort?.abort();
    this.current = undefined;
    this.status('idle');
  }
  async close() {
    this.stop();
    if (this.node) this.node.port.onmessage = null;
    delete this.pcm;
    delete this.node;
    await this.context?.close();
  }
  private begin() {
    if (!this.node || !this.slice || !this.pcm || this.context?.state !== 'running')
      throw Error('AUDIO_PERMISSION');
    this.status('starting');
    this.node.port.postMessage({
      kind: 'start',
      gen: ++this.generation,
      pcm: this.sent ? undefined : this.pcm,
      start: this.offset,
      end: this.slice.endMs,
      rate: this.rate,
    });
    this.sent = true;
  }
  async execute(c: AudioCommand): Promise<Result<void>> {
    try {
      if (c.kind === 'stop' || c.kind === 'pause') {
        if (canonical(this.current) === canonical(c.token)) this.stop();
        return { ok: true, value: undefined };
      }
      if (c.kind === 'handoff') {
        if (
          canonical(this.current) !== canonical(c.previous) ||
          this.mode !== 'boundary' ||
          !this.pcm ||
          this.slice?.endMs !== c.slice.startMs ||
          this.slice.digest !== c.slice.digest
        ) {
          this.stop();
          const r = await this.execute({ ...c, kind: 'load' });
          if (!r.ok) return r;
        } else {
          this.current = c.token;
          this.sequence = 0;
          this.slice = c.slice;
          this.rate = c.rate;
          this.offset = c.slice.startMs;
        }
        this.begin();
      } else if (c.kind === 'load') {
        this.stop();
        this.current = c.token;
        this.sequence = 0;
        this.rate = c.rate;
        this.offset = c.slice.startMs;
        if (!this.pcm || this.slice?.digest !== c.slice.digest) {
          this.status('buffering');
          const gen = this.generation;
          const signal = (this.abort = new AbortController()).signal;
          const bytes=await this.source.audio(c.slice.assetId,signal)
          const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
            b.toString(16).padStart(2, '0'),
          ).join('');
          if ('sha256:' + digest !== c.slice.digest) throw Error('ASSET_DIGEST');
          const decoded = await this.context!.decodeAudioData(bytes);
          if (gen !== this.generation) throw Error('INTERRUPTED');
          this.pcm = decoded.getChannelData(0);
          this.sent = false;
        }
        this.slice = c.slice;
        if (this.pcm.length + 1 < (c.slice.endMs * this.context!.sampleRate) / 1000)
          throw Error('SHORT_AUDIO');
      } else {
        if (canonical(this.current) !== canonical(c.token)) throw Error('STALE_COMMAND');
        if (c.kind === 'seek') this.offset = c.mediaMs;
        if (c.kind === 'play') this.begin();
        if (c.kind === 'rate') {
          this.rate = c.rate;
          this.begin();
        }
      }
      return { ok: true, value: undefined };
    } catch (e) {
      this.stop();
      return { ok: false, error: { code: e instanceof Error ? e.message : 'AUDIO_FAILURE' } };
    }
  }
}
