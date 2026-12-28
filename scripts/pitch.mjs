import assert from 'node:assert/strict';
export async function pitch(page) {
  const result = await page.evaluate(async () => {
    const rows = [];
    for (const resample of [true, false]) {
      for (const rate of [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5]) {
        const hz = 48000,
          ms = 800,
          n = (hz * ms) / 1000;
        const ctx = new OfflineAudioContext(1, Math.ceil(n / rate) + 256, hz);
        await ctx.audioWorklet.addModule('/render.js');
        const reader = new AudioWorkletNode(ctx, 'gf-reader', { numberOfInputs: 0, outputChannelCount: [1] });
        reader.connect(ctx.destination);
        const pcm = Float32Array.from({ length: n + 9600 }, (_, i) =>
          i < 4800 || i >= 4800 + n ? 1 : 0.4 * Math.sin((2 * Math.PI * 220 * (i - 4800)) / hz),
        );
        reader.port.postMessage({ kind: 'start', gen: 1, start: 100, end: 900, rate, pcm, resample });
        const buffer = await ctx.startRendering();
        const data = buffer.getChannelData(0);
        let crossings = 0,
          last = 0,
          peak = 0;
        for (let i = 1; i < data.length; i++) {
          if (data[i] !== 0) last = i;
          if (data[i - 1] <= 0 && data[i] > 0) crossings++;
          peak = Math.max(peak, Math.abs(data[i]));
        }
        rows.push({
          resample,
          rate,
          hz: (crossings * hz) / (last + 1),
          expectedFrames: n / rate,
          last,
          peak,
        });
      }
    }
    return rows;
  });
  for (const r of result) {
    console.log(JSON.stringify(r));
    assert(r.peak <= 0.401 && r.peak > 0.38);
    assert(Math.abs(r.expectedFrames - r.last - 1) <= 3);
    assert(Math.abs(r.hz - 220 * (r.resample ? r.rate : 1)) < 5);
  }
}
