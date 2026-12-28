import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
const dir = await mkdtemp('/tmp/gf-firefox-');
const probe = `<script>
const send=info=>fetch('/result',{method:'POST',body:JSON.stringify(info)})
window.onerror=(msg)=>send({error:String(msg)})
async function offline(){
 const c=new OfflineAudioContext(1,24000,48000)
 await c.audioWorklet.addModule('/render.js')
 const reader=new AudioWorkletNode(c,'gf-reader',{numberOfInputs:0,outputChannelCount:[1]})
 reader.connect(c.destination)
 const source=await c.decodeAudioData(await (await fetch('/F-A/target_full-full0.flac')).arrayBuffer())
 reader.port.postMessage({kind:'start',gen:1,start:0,end:500,rate:1.25,pcm:source.getChannelData(0)})
 const buffer=await c.startRendering()
 send({offlineSpeechPeak:Math.max(...buffer.getChannelData(0))})
}
offline().catch(e=>send({offlineFailure:String(e)}))
let tried=false
setInterval(()=>{
 const front=document.querySelector('[data-testid=frontier]')
 const btn=document.querySelector('.play')
 if(!btn||!front)return
 if(!tried){
 tried=true;send({ua:navigator.userAgent,worklet:typeof AudioWorkletNode,mediaSession:!!navigator.mediaSession})
 btn.click()
 }else if(parseInt(front.textContent)>0){
 btn.click()
 send({frontier:front.textContent})
 }else if(document.querySelector('[role=alert]'))send({blocked:document.querySelector('[role=alert]').textContent})
},500)
</script>`;
let finish;
const done = new Promise((ok) => {
  finish = ok;
});
const server = createServer(async (req, res) => {
  const path = req.url === '/' ? '/index.html' : req.url;
  if (path === '/result' && req.method === 'POST') {
    let data = '';
    for await (const part of req) data += part;
    const event = JSON.parse(data);
    console.log(event);
    res.end();
    if (event.frontier) finish(true);
    if (event.blocked || event.error) setTimeout(() => finish(false), 1200);
    return;
  }
  const mime = {
    html: 'text/html; charset=utf-8',
    js: 'text/javascript',
    json: 'application/json',
    css: 'text/css',
    flac: 'audio/flac',
  }[path.split('.').at(-1)];
  if (!mime || !/^\/[a-zA-Z0-9_/-]+\.[a-z]+$/.test(path)) return res.writeHead(404).end();
  try {
    const data = await readFile('apps/web/dist' + path);
    res.setHeader('content-type', mime);
    res.end(path === '/index.html' ? data.toString() + probe : data);
  } catch {
    res.writeHead(404).end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
await writeFile(
  dir + '/user.js',
  'user_pref("media.autoplay.default",0);user_pref("media.autoplay.block-webaudio",false);user_pref("browser.shell.checkDefaultBrowser",false);',
);
const proc = spawn(
  '/usr/bin/firefox',
  ['--no-remote', '--headless', '--profile', dir, 'http://127.0.0.1:' + server.address().port],
  { stdio: 'ignore' },
);
const timeout = setTimeout(() => finish(false), 25000);
try {
  assert(await done);
  console.log('PASS Firefox first speech boundary, autoplay allowed in isolated profile');
} finally {
  clearTimeout(timeout);
  if (proc.exitCode === null) {
    proc.kill();
    await once(proc, 'exit');
  }
  server.close();
  await rm(dir, { recursive: true, force: true });
}
