// Media positions come from the resampler. Wall evidence counts active output frames,
// independent of the source position, timer callbacks, fetch and IndexedDB latency.
class Reader extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = false;
    this.port.onmessage = ({ data: d }) => {
      if (d.kind === 'heartbeat') {
        this.deadline = currentFrame + sampleRate * 2;
        return;
      }
      this.active = false;
      if (d.kind === 'stop') return;
      if (d.pcm) this.pcm = d.pcm;
      this.gen = d.gen;
      this.at = (d.start * sampleRate) / 1000;
      this.from = d.start;
      this.end = d.end;
      this.speed = d.rate;
      this.frames = 0;
      this.deadline = currentFrame + sampleRate * 2;
      this.active = true;
      this.starting = true;
    };
  }
  process(_, outputs) {
    if (!this.active) return true;
    if (currentFrame > this.deadline) {
      this.active = false;
      this.port.postMessage({ gen: this.gen, kind: 'failed', code: 'RENDER_TIMEOUT' });
      return true;
    }
    const out = outputs[0][0];
    const limit = Math.ceil((this.end * sampleRate) / 1000) - 1;
    for (let i = 0; i < out.length; i++) {
      const j = Math.floor(this.at),
        a = this.pcm[j] ?? 0;
      out[i] = a + ((this.pcm[Math.min(j + 1, limit)] ?? a) - a) * (this.at - j);
      this.at += this.speed;
      this.frames++;
      if (this.at >= (this.end * sampleRate) / 1000) {
        this.active = false;
        break;
      }
    }
    if (this.starting) {
      this.starting = false;
      this.port.postMessage({ kind: 'started', gen: this.gen, mediaMs: this.from });
    }
    const to = this.active ? Math.floor((this.at * 1000) / sampleRate) : this.end;
    // Avoid tiny residual samples for which integer milliseconds are not measurable.
    if (!this.active || (this.frames >= sampleRate * 0.4 && this.end - to > 100)) {
      this.port.postMessage({
        gen: this.gen,
        kind: 'progress',
        fromMs: this.from,
        toMs: to,
        effectiveWallMs: Math.round((this.frames * 1000) / sampleRate),
        frames: this.frames,
      });
      this.from = to;
      this.frames = 0;
    }
    return true;
  }
}
registerProcessor('gf-reader', Reader);
