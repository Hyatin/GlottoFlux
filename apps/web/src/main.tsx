import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

/** Local, non-musical 4-second calibration signal. This is not a voice recording. */
function makeProbe(): Blob {
  const hz=16000, samples=hz*4, bytes=new ArrayBuffer(44+samples*2), dv=new DataView(bytes);
  const ascii=(offset:number,s:string)=>{for(let i=0;i<s.length;i++)dv.setUint8(offset+i,s.charCodeAt(i));};
  ascii(0,'RIFF');dv.setUint32(4,bytes.byteLength-8,true);ascii(8,'WAVE');ascii(12,'fmt ');
  dv.setUint32(16,16,true);dv.setUint16(20,1,true);dv.setUint16(22,1,true);dv.setUint32(24,hz,true);
  dv.setUint32(28,hz*2,true);dv.setUint16(32,2,true);dv.setUint16(34,16,true);ascii(36,'data');
  dv.setUint32(40,samples*2,true);
  // Quiet, constant-frequency calibration blips (not speech or music).
  for(let i=0;i<samples;i++){
    const t=i/hz, elapsed=t%1, window=elapsed<0.08?Math.sin(Math.PI*elapsed/0.08)**2:0;
    dv.setInt16(44+2*i,Math.round(1000*window*Math.sin(2*Math.PI*440*t)),true);
  }
  return new Blob([bytes],{type:'audio/wav'});
}
function Probe(){
  const audio=useRef<HTMLAudioElement>(null);
  const [events,setEvents]=useState<string[]>([]),[url,setUrl]=useState('');
  const [error,setError]=useState('');
  const [position,setPosition]=useState(0),[speed,setSpeed]=useState(1),[duration,setDuration]=useState(0);
  const note=(s:string)=>setEvents(es=>[...es.slice(-24),s]);
  useEffect(()=>{
    const blob=URL.createObjectURL(makeProbe());setUrl(blob);
    return()=>URL.revokeObjectURL(blob);
  },[]);
  const play=async()=>{try{await audio.current?.play();setError('');}catch(e){setError(String(e));}};
  return <main>
    <p className="label">GlottoFlux · 语漾</p>
    <h1>Audio feasibility probe</h1>
    <p>This is a development-only media test, not the listening product. No story progress or exposure is inferred. The four-second signal is generated locally.</p>
    <audio data-testid="audio" ref={audio} src={url} preload="metadata"
      onLoadedMetadata={()=>{setDuration(audio.current?.duration??0);note('loadedmetadata');}}
      onTimeUpdate={()=>setPosition(audio.current?.currentTime??0)}
      onPlay={()=>note('play')} onPlaying={()=>note('playing')} onPause={()=>note('pause')}
      onSeeking={()=>note('seeking')} onSeeked={()=>note('seeked')}
      onRateChange={()=>note('ratechange')} onEnded={()=>note('ended')}
      onError={()=>setError('Media decode/load error')}/>
    <div className="controls">
      <button onClick={()=>void play()}>Play</button>
      <button onClick={()=>audio.current?.pause()}>Pause</button>
      <button onClick={()=>{if(audio.current&&duration>=2)audio.current.currentTime=2;}}>Seek to 2s</button>
      <label>Rate <select value={speed} onChange={e=>{
        const rate=Number(e.target.value);
        if(audio.current){try{audio.current.playbackRate=rate;setSpeed(rate);setError('');}catch(error){setError(String(error));}}
      }}><option value={0.75}>0.75×</option><option value={1}>1×</option><option value={1.5}>1.5×</option><option value={2}>2×</option></select></label>
    </div>
    <output aria-live="polite">{position.toFixed(3)} / {duration.toFixed(3)} seconds</output>
    {error&&<p role="alert">{error}</p>}
    <h2>Browser events</h2><pre aria-live="polite">{events.join('\n')||'Waiting for media metadata'}</pre>
  </main>;
}
createRoot(document.getElementById('root')!).render(<Probe/>);
