// Playwright emulates focus on every page. Use a private Chromium pipe for visibility checks.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
export async function visibility(url, keep = false) {
  const profile = await mkdtemp('/tmp/glotto-visibility-');
  const proc = spawn(
    process.env.GF_BROWSER_EXECUTABLE ?? '/usr/bin/chromium',
    [
      '--headless=new',
      '--disable-gpu',
      '--mute-audio',
      '--no-first-run',
      '--disable-background-networking',
      '--no-default-browser-check',
      '--remote-debugging-pipe',
      '--user-data-dir=' + profile,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  );
  let seq = 0,
    buf = '';
  const callbacks = new Map();
  proc.stdio[4].setEncoding('utf8').on('data', (data) => {
    buf += data;
    while (buf.includes('\0')) {
      const i = buf.indexOf('\0');
      const r = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      callbacks.get(r.id)?.(r);
      callbacks.delete(r.id);
    }
  });
  function send(method, params = {}, sessionId) {
    const id = ++seq;
    return new Promise((ok, no) => {
      const timer = setTimeout(() => no(Error('timeout ' + method)), 8000);
      callbacks.set(id, (r) => {
        clearTimeout(timer);
        if (r.error) no(Error(r.error.message));
        else ok(r.result);
      });
      proc.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }
  try {
    const { targetId } = await send('Target.createTarget', { url });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const run = async (expression) =>
      (await send('Runtime.evaluate', { expression, returnByValue: true, userGesture: true }, sessionId))
        .result.value;
    await send('Target.activateTarget', { targetId });
    for (let i = 0; i < 60; i++) {
      if (await run('!!document.querySelector(".play")')) break;
      await delay(100);
    }
    if (process.env.GF_MOBILE) {
      await send(
        'Emulation.setDeviceMetricsOverride',
        { width: 390, height: 844, deviceScaleFactor: 1, mobile: true },
        sessionId,
      );
      assert.equal(await run('innerWidth'), 390);
      console.log('Chromium mobile viewport 390x844');
    }
    if (keep) {
      for (let i = 0; i < 30; i++) {
        if (await run('!document.querySelector("[aria-label=Background]").disabled')) break;
        await delay(100);
      }
      assert(await run('!document.querySelector("[aria-label=Background]").disabled'));
      await run('document.querySelector("[aria-label=Background]").click()');
    }
    await run('document.querySelector(".play").click()');
    await delay(950);
    assert.equal(await run('document.querySelector(".play").ariaLabel'), 'Pause');
    await run(
      "window.changes=[];document.addEventListener('visibilitychange',()=>changes.push(document.visibilityState));window.open('about:blank','_blank');true",
    );
    await delay(450);
    assert.equal(await run('document.visibilityState'), 'hidden');
    if (keep) {
      await delay(2400);
      assert.equal(await run('document.querySelector(".play").ariaLabel'), 'Pause');
      assert.notEqual(await run('document.querySelector("[data-testid=frontier]").textContent'), '0%');
      console.log(
        'hidden frontier',
        await run('document.querySelector("[data-testid=frontier]").textContent'),
      );
    }
    await send('Page.setWebLifecycleState', { state: 'frozen' }, sessionId);
    await delay(1400);
    await send('Page.setWebLifecycleState', { state: 'active' }, sessionId);
    await send('Target.activateTarget', { targetId });
    await delay(450);
    assert.deepEqual(await run('window.changes'), ['hidden', 'visible']);
    assert.equal(await run('document.querySelector(".play").ariaLabel'), 'Play');
    console.log('hidden / frozen / active → paused');
    if (keep && process.env.GF_IE_SLEEP) {
      await run('document.querySelector("[data-panel=sleep]").click()');
      await delay(150);
      await run(
        `(()=>{const input=document.querySelector('[aria-label="Sleep minutes"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'0.07');input.dispatchEvent(new Event('input',{bubbles:true}))})()`,
      );
      await delay(150);
      assert(
        await run(
          `Array.from(document.querySelectorAll('.drawer button')).some(b=>b.textContent.includes('0.07')&&(b.click(),true))`,
        ),
      );
      await run('document.querySelector(".play").click()');
      await delay(850);
      assert.equal(await run('document.querySelector(".play").ariaLabel'), 'Pause');
      await run("window.open('about:blank','_blank');true");
      await delay(5000);
      assert.equal(await run('document.visibilityState'), 'hidden');
      assert.equal(await run('document.querySelector(".play").ariaLabel'), 'Play');
      assert.equal(await run('document.querySelector("[data-panel=sleep]").textContent'), '定时');
      console.log('E40 background timer stopped playback');
    }
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) {
      const ended = once(proc, 'exit');
      proc.kill();
      await ended;
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
