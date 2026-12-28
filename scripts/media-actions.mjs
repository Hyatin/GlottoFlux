import assert from 'node:assert/strict';
export async function mediaActions(page, ready, click, waitFor) {
  await page.addInitScript(() => {
    window.handlers = {};
    const original = MediaSession.prototype.setActionHandler;
    MediaSession.prototype.setActionHandler = function (k, fn) {
      original.call(this, k, fn);
      window.handlers[k] = fn;
    };
    const connect = AudioWorkletNode.prototype.connect;
    AudioWorkletNode.prototype.connect = function (...args) {
      window.audio = this.context;
      return connect.apply(this, args);
    };
  });
  await page.reload();
  await ready();
  const action = (k) => page.evaluate((k) => window.handlers[k]({ action: k }), k);
  await click('Play');
  await waitFor((s) => s.started);
  await action('pause');
  await waitFor((s) => s.cp.status === 'paused');
  await action('play');
  await waitFor((s) => s.started);
  await page.evaluate(() => window.audio.suspend());
  const stopped = await waitFor((s) => s.cp.status === 'error');
  assert.equal(stopped.cp.storyCursor, 0);
  await click('Play');
  await waitFor((s) => s.started);
  await action('pause');
  await waitFor((s) => s.cp.status === 'paused');
  await action('nexttrack');
  await waitFor((s) => s.cp.storyCursor === 2);
  await action('previoustrack');
  await waitFor((s) => s.cp.journeyStart === 0 && s.cp.revision === 0);
  console.log('Registered MediaSession callbacks invoked by test, audio suspend and manual recovery OK');
}
