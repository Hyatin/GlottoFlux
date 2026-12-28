import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const port=4179;
const vite=spawn(process.execPath,[fileURLToPath(new URL('../node_modules/vite/bin/vite.js',import.meta.url)),'preview','--host','127.0.0.1','--port',String(port),'--strictPort'],{cwd:new URL('../apps/web/',import.meta.url),stdio:'inherit'});
let browser;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
try{
  const url='http://127.0.0.1:'+port;
  let ready=false;
  for(let i=0;i<60;i++){try{if((await fetch(url)).ok){ready=true;break;}}catch{/* waiting */}await delay(100);}
  if(!ready)throw Error('Local probe server unavailable; no browser test executed');
  browser=await chromium.launch({headless:true,...(process.env.GF_BROWSER_EXECUTABLE?{executablePath:process.env.GF_BROWSER_EXECUTABLE}:{})});
  const page=await browser.newPage();await page.goto(url+"/?probe");
  const audio=page.getByTestId('audio');
  await page.waitForFunction(()=>document.querySelector('audio')?.duration===4);
  await page.getByLabel('Rate').selectOption('1.5');
  await page.getByRole('button',{name:'Seek to 2s'}).click();
  await page.waitForFunction(()=>Math.abs((document.querySelector('audio')?.currentTime??0)-2)<0.1 && !document.querySelector('audio')?.seeking);
  await page.getByRole('button',{name:'Play',exact:true}).click();
  await page.waitForFunction(()=>{const a=document.querySelector('audio');return a&&!a.paused&&a.currentTime>2.1;});
  await page.getByRole('button',{name:'Pause',exact:true}).click();
  const stopped=await audio.evaluate(a=>({paused:a.paused,time:a.currentTime,rate:a.playbackRate,duration:a.duration}));
  await delay(250);
  const after=await audio.evaluate(a=>a.currentTime);
  if(!stopped.paused||stopped.rate!==1.5||Math.abs(after-stopped.time)>0.05)throw Error('Unexpected paused state/rate');
  console.log(JSON.stringify({status:'PASS',browser:browser.version(),probe:'synthetic calibration signal, not real speech',...stopped,afterPauseSeconds:after},null,2));
} catch(e){console.error('PROBE NOT PASSED:',e);process.exitCode=1;}
finally{await browser?.close();vite.kill();}
