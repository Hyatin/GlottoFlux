import {useEffect,useMemo,useRef,useState} from 'react'
import {type Range, type Step,displaySettings,directions,standard,visibility} from '@glottoflux/contracts'
import {navigation} from '@glottoflux/core'
import type {SpeechBook} from '@glottoflux/adapters'
import type {Controller} from './controller.ts'
import {account,api,profile} from './cloud.ts'
import {sentences} from './blue.tsx'
import {clock,reference,seconds,floorIndex} from './reference.ts'
import {builtin} from './modes.ts'
type T=(z:string,e:string)=>string
const key='glottoflux.v1.'+(account||'guest')
const reading={size:24,spacing:1.7,center:false,view:'lyrics',language:'both',font:'sans-serif',width:820,follow:true}
const device={...reading,volume:1,reduced:false}
function load<T>(suffix:string,initial:T){
 try{return JSON.parse(localStorage.getItem(key+suffix)??'null')??initial}catch{return initial}
}
type Copy={value:typeof standard,v:number,dirty:boolean}
export function useOptions(ready:boolean){
 const [local,l]=useState<typeof device>(()=>load('.device',device))
 const [copy,set]=useState<Copy>(()=>{try{const p=load('.study',{value:standard,v:0,dirty:false});displaySettings(p.value);return p}catch{return {value:standard,v:0,dirty:false}}})
 const [status,note]=useState('')
 const active=useRef(false)
 function store(p:Copy){localStorage.setItem(key+'.study',JSON.stringify(p));set(p)}
 const latest=useRef(copy)
 latest.current=copy
 function edit(p:Partial<typeof standard>){
 const next={...copy,value:displaySettings({...copy.value,...p}),dirty:!!account}
 latest.current=next;store(next)
 }
 function update(p:Partial<typeof device>){const q={...local,...p};localStorage.setItem(key+'.device',JSON.stringify(q));l(q)}
 useEffect(()=>{
 if(!ready||!account)return
 const row=profile?.settings.find(x=>x.scope==='display')
 if(row&&!latest.current.dirty&&row.v>latest.current.v)store({v:row.v,value:displaySettings(JSON.parse(row.data)),dirty:false})
 },[ready])
 useEffect(()=>{
 if(!ready||!account||!copy.dirty)return
 async function push(){
 if(active.current||!latest.current.dirty)return
 active.current=true
 const sent=latest.current
 try{
 const v=await api<number>('setting',{scope:'display',value:sent.value,v:sent.v})
 const next={...latest.current,v,dirty:sent.value!==latest.current.value}
 latest.current=next;store(next);note('')
 }catch(e){note(String(e).includes('CONFLICT')?'conflict':'offline')}finally{active.current=false}
 }
 const timer=window.setTimeout(push,400)
 window.addEventListener('online',push)
 return ()=>{clearTimeout(timer);window.removeEventListener('online',push)}
 },[copy,ready])
 return {local,update,study:copy.value,edit,status,reset:async()=>{
 const data=await api<{settings:{scope:string,v:number,data:string}[]}>('profile')
 const row=data.settings.find(x=>x.scope==='display')
 if(row){store({v:row.v,value:displaySettings(JSON.parse(row.data)),dirty:false});note('')}
 }}
}
export type Options=ReturnType<typeof useOptions>
export function Rule({o,t}:{o:Options,t:T}){
 return <label>{t('母语字幕','Native text')} <select aria-label="Native visibility" value={o.study.rule} onChange={e=>o.edit({rule:e.target.value})}>
 {visibility.map((v,i)=><option key={v} value={v}>{[t('始终显示','Always'),t('隐藏','Never'),t('仅播放母语时','Native audio only'),t('点击揭示','Tap to reveal'),t('目标语首遍隐藏','Hide first target pass'),t('目标语第 N 遍起','From target pass N')][i]}</option>)}</select>
 {o.study.rule==='after'&&<input type="number" min="1" max="100" value={o.study.after} onChange={e=>{if(e.target.validity.valid&&+e.target.value)o.edit({after:+e.target.value})}}/>}</label>
}
export function Preferences({o,t}:{o:Options,t:T}){
 const {study:p,local:d,edit,update}=o
 return <section className="prefSheet"><Rule {...{o,t}}/>
 {(['back','forward'] as const).map((k,i)=>{
 const n=i?'plus':'minus'
 return <label key={k}>{i?t('快进','Forward'):t('回退','Back')} <select aria-label={k} value={p[k]} onChange={e=>edit({[k]:e.target.value})}>{directions.map((v,j)=><option key={v} value={v}>{[t('秒','Seconds'),t('意群','Phrase'),t('句','Sentence'),t('段','Paragraph'),t('学习组','Study group')][j]}</option>)}</select>
 {p[k]==='time'&&<input aria-label={n} type="number" list="seconds" min={1} max={3600} key={p[n]} defaultValue={p[n]} onBlur={e=>{if(e.target.validity.valid&&e.target.value)edit({[n]:+e.target.value});else e.target.value=String(p[n])}}/>}</label>
 })}
 <datalist id="seconds">{[5,10,15,30].map(v=><option key={v}>{v}</option>)}</datalist>
 <label><input type="checkbox" checked={p.review} onChange={()=>edit({review:!p.review})}/>{t('回退时临时回听，保留主线','Review on back, keep story')}</label>
 <label><input type="checkbox" checked={p.preview} onChange={()=>edit({preview:!p.preview})}/>{t('预览已听位置的文字','Preview past text')}</label>
 {o.status==='conflict'?<button onClick={()=>void o.reset()}>{t('显示偏好冲突 · 放弃本机修改并读取云端','Conflict · discard local edits')}</button>:o.status&&t('偏好待同步','Preferences pending')}
 <label>{t('本机字体','Device font')} <select value={d.font} onChange={e=>update({font:e.target.value})}><option>sans-serif</option><option>serif</option></select></label>
 <label>{t('阅读宽度','Reading width')}<input type="range" min="480" max="1120" value={d.width} onChange={e=>update({width:+e.target.value})}/></label>
 <label><input type="checkbox" checked={d.follow} onChange={()=>update({follow:!d.follow})}/>{t('自动跟随','Follow playback')}</label>
 <label><input type="checkbox" checked={d.reduced} onChange={()=>update({reduced:!d.reduced})}/>{t('减少动效','Reduce motion')}</label>
 <div><button onClick={()=>update(reading)}>{t('恢复阅读默认','Reset reading')}</button>
 <button onClick={()=>{update({volume:1,reduced:false});edit({back:'time',forward:'time',minus:10,plus:15,review:true})}}>{t('恢复播放器默认','Reset player')}</button>
 <button onClick={()=>edit({rule:'always',after:2,preview:false})}>{t('恢复显示规则','Reset captions')}</button></div></section>
}
export function Seconds({v,set,optional=false,label,t}:{v:number|undefined,set:(x:number)=>void,optional?:boolean,label:string,t:T}){
 const [draft,setDraft]=useState<string>()
 const [error,bad]=useState(false)
 return <><input type="text" inputMode="decimal" aria-label={label} list="gaps" placeholder={optional?t('继承上级','Inherit'):''} value={draft??(v===undefined?'':String(v/1000))} onChange={e=>{
 const x=e.target.value;setDraft(x)
 try{const n=seconds(x);if(n===undefined&&!optional)throw Error();set(n??NaN);bad(false)}catch{bad(true)}
 }} onBlur={()=>{setDraft(undefined);bad(false)}}/>{error&&<small role="alert">{t('请输入 0–60 秒，最多三位小数','0–60 s, up to 3 decimals')}</small>}</>
}
type Props={children:React.ReactNode,book:SpeechBook,ctrl:Controller,t:T,o:Options,r:Range,ch:number,step:Step,pos:number,seek:(n:number)=>void,showNative:boolean,showTarget:boolean}
export function Timeline({children,book,ctrl,t,o,r,ch,step,pos,seek,showNative,showTarget}:Props){
 const b=book.manifest,p=o.study
 const axis=useMemo(()=>reference(b,r),[b,r.start,r.end,b.assets,b.representations])
 const [draft,set]=useState<number>(),[hover,hint]=useState<number>(),[error,block]=useState('')
 const pointer=useRef(false)
 const cp=ctrl.state.cp,live=ctrl.focused??cp,clip=live.focus,s=clip?.job.slice
 const actual=axis.time(pos)+(axis.timed&&step.selector.role==='target_full'&&clip&&s&&axis.time(s.range.end)-axis.time(pos)===s.endMs-s.startMs?clip.confirmedMediaMs-s.startMs:0)
 const now=live.status==='finished'?axis.total:actual
 const stamp=(n:number)=>axis.timed?clock(n):Math.floor(n/axis.total*100)+'%'
 const value=draft??hover, a=axis.locate(value??now)
 const dest=axis.time(a),end=axis.at[floor(a)+1]??a+1
 function floor(x:number){return floorIndex(axis.at,x)}
 function cancel(){pointer.current=false;set(undefined);hint(undefined)}
 function commit(x:number){cancel();seek(axis.locate(x))}
 function skip(d:number){
 const kind=d<0?p.back:p.forward
 try{
 let start:number,grain=live.activePolicy.grain
 if(kind==='time'){
 if(!axis.timed)throw Error()
 const x=Math.min(axis.total,Math.max(0,now+d*1000*(d<0?p.minus:p.plus)))
 start=axis.locate(x)
 grain={kind:'sentence'}
 }else{
 if(kind!=='group')grain={kind:kind as 'sentence'|'phrase'|'paragraph'}
 const cur=kind==='group'?live.cycle?.range:b.structures.find(x=>x.kind===kind&&x.range.start<=pos&&pos<x.range.end)?.range
 if(!cur)throw Error()
 start=d<0?(navigation(b,{...live.activePolicy,grain},cur.start).previous?.start??-1):cur.end
 }
 if(start<r.start||start>=r.end||start===pos&&d>0)throw Error()
 block('')
 if(d<0&&p.review)void ctrl.focus(start,{...builtin(0),grain},false,true).catch(()=>block(t('回听资源不足','Review unavailable')))
 else seek(start)
 }catch{block(t('已到章界或缺少可信定位','Chapter edge or unavailable alignment'))}
 }
 useEffect(()=>{
 function key(e:KeyboardEvent){if(e.altKey&&['ArrowLeft','ArrowRight'].includes(e.key)&&!(e.target as Element)?.closest('input,textarea,select,aside,[contenteditable]')){e.preventDefault();skip(e.key==='ArrowLeft'?-1:1)}}
 window.addEventListener('keydown',key);return ()=>window.removeEventListener('keydown',key)
 })
 const offset=(e:React.PointerEvent<HTMLInputElement>)=>{const box=e.currentTarget.getBoundingClientRect();return Math.round(axis.total*Math.max(0,Math.min(1,(e.clientX-box.left)/box.width)))}
 return <><div className="clipTime">
 <span>{stamp(now)}</span><div className="axis">
 <i style={{left:axis.time(cp.storyCursor)/axis.total*100+'%'}} title={t('主线','Story')}/>
 <input aria-label="Chapter timeline" aria-valuetext={stamp(draft??now)} type="range" min={0} max={axis.total} value={draft??now} style={{'--played':(draft??now)/axis.total*100+'%'} as React.CSSProperties}
 onPointerDown={e=>{if(e.button!==0)return;pointer.current=true;e.currentTarget.setPointerCapture(e.pointerId);set(offset(e))}}
 onPointerMove={e=>pointer.current?set(offset(e)):hint(offset(e))} onPointerLeave={()=>hint(undefined)} onPointerCancel={cancel}
 onPointerUp={e=>{if(pointer.current)commit(offset(e))}} onBlur={cancel}
 onChange={e=>{if(pointer.current)set(+e.target.value)}}
 onKeyDown={e=>{if(e.key==='Escape')cancel();else if(e.key==='Enter'&&draft!==undefined)commit(draft);else if(['Home','End','ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)){e.preventDefault();set(e.key==='Home'?0:e.key==='End'?axis.total:Math.min(axis.total,Math.max(0,(draft??now)+(['ArrowLeft','ArrowDown'].includes(e.key)?-1:1)*(axis.timed?1000:1))))}}}/>
 {value!==undefined&&<output>{t('第','Ch. ')}{ch+1}{t('章','')} · {stamp(value)} → {stamp(dest)}
 {p.preview&&end<=cp.storyCursor&&showTarget&&<b>{sentences(book,a,end,'target_full').slice(0,100)}</b>}
 {p.preview&&end<=cp.storyCursor&&showNative&&a===pos&&step.selector.role!=='native_support'&&<small>{sentences(book,a,end,'native_full').slice(0,80)}</small>}
 </output>}
 </div><span>{stamp(axis.total)}</span>
 <small>{axis.timed?t('本章原速','Chapter · 1×'):t('本章位置','Chapter position')}{draft!==undefined&&t(' · 确认改变主线',' · Confirm to move story')}</small>
 {error&&<button className="edge" onClick={()=>block('')}>{error} ×</button>}
 </div><div className="transportRow">{children}{[-1,1].map(d=>{
 const k=d<0?p.back:p.forward
 return <button key={d} className={'skip '+(d<0?'minus':'plus')} aria-label={d<0?'Back by':'Forward by'} onClick={()=>skip(d)}>
 <svg width="32" height="32" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.6" style={{transform:d>0?'scaleX(-1)':''}}><path d="M6 11a12 12 0 1 1-1 8M6 4v7h7"/></svg>
 <b>{k==='time'?(d<0?p.minus:p.plus):[t('群','P'),t('句','S'),t('段','¶'),t('组','G')][directions.findIndex(x=>x===k)-1]}</b></button>})}
 </div></>
}
