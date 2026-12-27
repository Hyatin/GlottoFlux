import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const zh=[
 '窗外下着细雨，她把地图摊在桌上。','她听见门铃响了，随后是两声轻轻的敲门声。','门口的男孩递来一封没有署名的信。',
 '信上画着一座桥。','她认出了桥旁那棵弯曲的树。','她收起地图，决定沿河走一趟。',
 '河边的石路还湿着。','一位老人正在修理一盏旧灯。','老人说，桥下的水位比昨天低。',
 '她沿着石阶走到桥边。','桥洞里有一个蓝色的小盒子。','她拿起盒子，却没有马上打开。'
];
const en=[
 'A fine rain fell outside, and she spread the map across the table.','The doorbell rang. Two soft knocks followed.','The boy at the door handed her an unsigned letter.',
 'A bridge was drawn on the letter.','She recognized the crooked tree beside it.','She folded the map and decided to walk along the river.',
 'The stone path by the river was still wet.','An old man was repairing a lantern.','He said the water beneath the bridge was lower than yesterday.',
 'She followed the stone steps to the bridge.','A small blue box lay inside the arch.','She picked up the box but did not open it immediately.'
];
const summaries=[
 '她在雨天收到一封匿名信。','信里的桥和树让她决定去河边。','她在河边遇到一位老人，得知水位下降。','她在桥下发现盒子，暂时没有打开。'
];
const simplified=['雨天，她看地图。','门铃响后有人敲门。','男孩给她匿名信。','信上有桥。','她认出了树。','她决定去河边。','河边路是湿的。','老人修灯。','老人说水位变低。','她走到桥边。','桥洞里有蓝盒子。','她拿起盒子，没有打开。'];
const secs=[2,3,4,2,5,4,2,3,4,5,2,3];
const digest=v=>'sha256:'+createHash('sha256').update(v).digest('hex');
const cp=s=>[...s].length;
const canonical=x=>Array.isArray(x)?'['+x.map(canonical).join(',')+']':x!==null&&typeof x==='object'?'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}':JSON.stringify(x);
// Exact reference bytes for virtual audio. Silent PCM, never a speech asset.
function silentWav(ms){
 const samples=ms*8,b=Buffer.alloc(44+samples*2);
 b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);
 b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
 b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);
 b.write('data',36);b.writeUInt32LE(samples*2,40);return b;
}
function make(variant){
 const phrase=variant==='F-A-phrase',unaligned=variant==='F-A-unaligned';
 const cv=phrase?'fa-phrase-cv1':'fa-cv1';
 const suffix=unaligned?'unaligned':phrase?'phrase':'base';
 const B=i=>i+(phrase&&i>=1?1:0),R=(s,e)=>({contentVersionId:cv,start:B(s),end:B(e)});
 const sourceText=zh.join('\n'), texts={'source-text':sourceText};
 const n=B(12),source={id:'fa-source-v1',bookId:'fa-book',language:'zh-Hans',digest:digest(sourceText),textRef:'source-text',provenanceRef:'original-fixture-20261227',rightsRef:'project-authored-test-text'};
 const content={id:cv,bookId:'fa-book',sourceDocumentId:source.id,sourceLanguage:'zh-Hans',anchorCount:n,chapterIndex:'chapters-v1',manifestDigest:''};
 const anchors=[],structures=[], representations=[],assets=[];
 let offset=0;
 for(let i=0;i<12;i++){
   const start=offset,end=start+cp(zh[i]),chapterId='chapter-'+Math.floor(i/6);
   if(phrase&&i===0){
     const boundary=start+cp('窗外下着细雨，');
     anchors.push({id:'a00-phrase-1',ordinal:0,chapterId,sourceLocator:{kind:'unicode_code_point',start,end:boundary}},{id:'a00-phrase-2',ordinal:1,chapterId,sourceLocator:{kind:'unicode_code_point',start:boundary,end}});
     structures.push({id:'phrase-0',kind:'phrase',range:{contentVersionId:cv,start:0,end:1}},{id:'phrase-1',kind:'phrase',range:{contentVersionId:cv,start:1,end:2}});
   }else anchors.push({id:'a'+String(i).padStart(2,'0'),ordinal:B(i),chapterId,sourceLocator:{kind:'unicode_code_point',start,end}});
   structures.push({id:'sentence-'+i,kind:'sentence',range:R(i,i+1)});offset=end+1;
 }
 for(let i=0;i<2;i++)structures.push({id:'chapter-'+i,kind:'chapter',range:R(i*6,(i+1)*6)});
 for(let i=0;i<4;i++){structures.push({id:'paragraph-'+i,kind:'paragraph',range:R(i*3,(i+1)*3)});structures.push({id:'semantic-'+i,kind:'semantic',range:R(i*3,(i+1)*3)});}
 const tracks=['target_full','native_full'].map(role=>({id:role,version:role+'-'+suffix+'-v1',contentVersionId:cv,language:role==='target_full'?'en-GB':'zh-Hans',role,representationIndex:role+'-index'}));
 function representation(role,kind,s,e,parts,durations,unavailable=[]){
   const track=tracks.find(t=>t.role===role),rid=role+'-'+kind+'-'+s+'-'+e,ref=rid+'-txt',repVersion=rid+'-'+suffix+'-v1';
   let text='',spans=[];
   for(const [j,part] of parts.entries()){
     if(j)text+=' ';const start=cp(text);text+=part.text;spans.push({id:rid+'-span-'+j,start,end:cp(text),range:part.range});
   }
   texts[ref]=text;
   representations.push({id:rid,version:repVersion,range:R(s,e),language:track?.language??'zh-Hans',role,kind,...(track?{trackVersion:track.version}:{}),textRef:ref,textDigest:digest(text),quality:'reviewed',coverageKind:track?'full':kind==='explanation'?'explanation':'reduced',provenanceRef:'original-fixture-authored',contextRanges:[],spans});
   if(durations===null)return;
   const duration=durations.reduce((a,b)=>a+b,0),bounds=[{ordinal:B(s),status:'trusted',mediaMs:0,evidenceRef:'virtual-timecode'}];
   let ms=0;
   for(let j=0;j<durations.length;j++){
     ms+=durations[j];const ordinal=B(s)+j+1;
     bounds.push(unavailable.includes(ordinal)?{ordinal,status:'unavailable',evidenceRef:'virtual-unavailable'}:{ordinal,status:'trusted',mediaMs:ms,evidenceRef:'virtual-timecode'});
   }
   // Support coarse summaries/explanations use a single duration and have only external boundaries.
   if(durations.length===1 && B(e)>B(s)+1)bounds[1].ordinal=B(e);
   assets.push({id:'virtual-audio-'+rid,version:'asset-'+suffix+'-v1',representationId:rid,representationVersion:repVersion,contentVersionId:cv,textDigest:digest(text),mediaDigest:digest(silentWav(duration)),codec:'wav/pcm_s16le',durationMs:duration,voiceRef:'virtual-silence-not-speech',synthesisParamsRef:'8khz-mono-silence',provenanceRef:'virtual-only-not-playable',boundaries:bounds});
 }
 for(const role of ['target_full','native_full']){
   const ss=role==='target_full'?en:zh;
   for(let s=0;s<12;s+=3){
     const parts=[],duration=[],unavailable=[];
     for(let i=s;i<s+3;i++){
       let d=secs[i]*1000+(role==='native_full'?1000:0);
       if(phrase&&i===0){const split=role==='target_full'?['A fine rain fell outside,','and she spread the map across the table.']:['窗外下着细雨，','她把地图摊在桌上。'];
         parts.push({text:split[0],range:{contentVersionId:cv,start:0,end:1}},{text:split[1],range:{contentVersionId:cv,start:1,end:2}});duration.push(1000,d-1000);
       }else{
         if(unaligned&&role==='target_full'&&i===3){parts.push({text:ss[3]+' '+ss[4],range:R(3,5)});unavailable.push(B(4));}
         else if(!(unaligned&&role==='target_full'&&i===4)){
           if(i===1&&role==='target_full')parts.push({text:'The doorbell rang.',range:R(1,2)},{text:'Two soft knocks followed.',range:R(1,2)});
           else parts.push({text:ss[i],range:R(i,i+1)});
         }
         duration.push(d);
       }
     }
     representation(role,'full',s,s+3,parts,duration,unavailable);
   }
 }
 for(let i=0;i<12;i++)representation('native_support','simplified',i,i+1,[{text:simplified[i],range:R(i,i+1)}],unaligned&&i===4?null:[1000]);
 for(let i=0;i<4;i++)representation('native_support','summary',i*3,i*3+3,[{text:summaries[i],range:R(i*3,i*3+3)}],[3000]);
 for(const [i,t] of [[1,'soft knocks 指轻轻敲门的声音。'],[4,'crooked 表示弯曲而不笔直。']])representation('native_support','explanation',i,i+1,[{text:t,range:R(i,i+1)}],[2000]);
 const context={id:'context-'+suffix,localActorId:'fixture-actor',bookId:'fa-book',contentVersionId:cv,targetTrackVersion:tracks[0].version,nativeTrackVersion:tracks[1].version};
 const manifest={schemaVersion:1,source,content,anchors,structures,tracks,representations,assets,context};
 // Digest excludes its self-reference (empty string during canonicalization).
 content.manifestDigest=digest(canonical(manifest));
 return {schemaVersion:1,fixtureId:variant,mediaAvailability:'virtual_only',manifest,texts};
}
for(const v of ['F-A','F-A-phrase','F-A-unaligned'])writeFileSync(new URL('../fixtures/'+v+'.json',import.meta.url),JSON.stringify(make(v),null,2)+'\n');
