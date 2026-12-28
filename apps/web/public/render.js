// Media positions come from the analysis timeline. Wall evidence counts active output frames,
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
      this.preserve = !d.resample && this.speed !== 1;
      this.hop = Math.round(sampleRate * 0.012);
      this.phase = 0;
      this.lower = Math.ceil(this.at);
      this.grain = this.lower;
      this.previous = null;
      this.frames = 0;
      this.deadline = currentFrame + sampleRate * 2;
      this.active = true;
      this.starting = true;
    };
  }
  // WSOLA: advance analysis at requested rate, read grains at native pitch.
  // Search only inside the authorized slice. No lookahead into the next job.
  align(limit) {
    const hop = this.hop,
      pcm = this.pcm;
    const tail = this.grain + hop;
    this.previous = tail;
    const center = Math.round(this.at);
    const radius = Math.round(sampleRate * 0.007);
    const upper = Math.max(this.lower, limit + 1 - hop);
    let best = Math.min(upper, center),
      score = -Infinity;
    const lo = Math.max(this.lower, center - radius);
    const hi = Math.min(upper, center + radius);
    const overlap = Math.min(hop, limit + 1 - tail);
    if (overlap > 0) {
      // Sparse correlation then refine within one coarse stride.
      for (const stride of [8, 1]) {
        const first = stride === 8 ? lo : Math.max(lo, best - 7);
        const last = stride === 8 ? hi : Math.min(hi, best + 7);
        for (let k = first; k <= last; k += stride) {
          let dot = 0,
            power = 1e-10;
          for (let j = 0; j < overlap; j += 6) {
            const x = pcm[k + j];
            dot += x * pcm[tail + j];
            power += x * x;
          }
          const q = dot / Math.sqrt(power) - 1e-8 * Math.abs(k - center);
          if (q > score) {
            best = k;
            score = q;
          }
        }
      }
    }
    this.grain = best;
  }
  stretch(limit) {
    if (this.phase === this.hop) {
      this.align(limit);
      this.phase = 0;
    }
    const i = this.phase++;
    const sample = this.pcm[Math.min(limit, this.grain + i)] ?? 0;
    if (this.previous === null || this.previous + i > limit) return sample;
    const fade = i / Math.min(this.hop, limit + 1 - this.previous);
    return this.pcm[this.previous + i] * (1 - fade) + sample * fade;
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
      out[i] = this.preserve
        ? this.stretch(limit)
        : a + ((this.pcm[Math.min(j + 1, limit)] ?? a) - a) * (this.at - j);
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
