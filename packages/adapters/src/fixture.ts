import type { ChapterIndexPage, ContentManifest, ContentRepository, ContentVersion, ContentWindow, Range, Result } from '@glottoflux/contracts';
import { SCHEMA_VERSION, validateManifest, validateRange } from '@glottoflux/contracts';
export type Fixture = Readonly<{
  schemaVersion: 1; fixtureId: string; mediaAvailability: 'virtual_only';
  manifest: ContentManifest; texts: Readonly<Record<string,string>>
}>;
type HashText = (text:string)=>Promise<string>;
export async function sha256Text(text:string):Promise<string>{
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return 'sha256:'+Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}
function canonical(x:unknown):string{
  if(Array.isArray(x))return '['+x.map(canonical).join(',')+']';
  if(x!==null&&typeof x==='object'){
    const o=x as Record<string,unknown>;
    return '{'+Object.keys(o).sort().map(k=>JSON.stringify(k)+':'+canonical(o[k])).join(',')+'}';
  }
  return JSON.stringify(x);
}
export async function loadFixture(x:unknown,hash:HashText=sha256Text):Promise<Result<Fixture>>{
  if(typeof x!=='object'||x===null||Array.isArray(x))return {ok:false,error:{code:'INVALID_FIXTURE'}};
  const o=x as Record<string,unknown>;
  if(o.schemaVersion!==SCHEMA_VERSION||typeof o.fixtureId!=='string'||o.mediaAvailability!=='virtual_only'||
    typeof o.texts!=='object'||o.texts===null||Array.isArray(o.texts))return {ok:false,error:{code:'INVALID_FIXTURE'}};
  const verified=await loadSpeechBook(o,hash)
  if(!verified.ok)return verified
  return {ok:true,value:{schemaVersion:1,fixtureId:o.fixtureId,mediaAvailability:'virtual_only',...verified.value}}
}
export type SpeechBook=Pick<Fixture,'manifest'|'texts'>
export async function loadSpeechBook(o:unknown,hash:HashText=sha256Text):Promise<Result<SpeechBook>>{
  if(!o||typeof o!=='object'||!('manifest' in o)||!('texts' in o)||!o.texts||typeof o.texts!=='object'||Array.isArray(o.texts))return {ok:false,error:{code:'INVALID_FIXTURE'}}
  const result=validateManifest(o.manifest);if(!result.ok)return result;
  const m=result.value,t=o.texts as Record<string,unknown>;
  if(Object.values(t).some(v=>typeof v!=='string'))return {ok:false,error:{code:'INVALID_FIXTURE_TEXT'}};
  const source=t[m.source.textRef];
  if(typeof source!=='string'||await hash(source)!==m.source.digest)return {ok:false,error:{code:'SOURCE_DIGEST_MISMATCH'}};
  const sourceLength=[...source].length;
  for(const a of m.anchors)if(a.sourceLocator.kind==='unicode_code_point'&&a.sourceLocator.end>sourceLength)return {ok:false,error:{code:'SOURCE_LOCATOR_OUT_OF_BOUNDS'}};
  for(const r of m.representations){
    const text=t[r.textRef];
    if(typeof text!=='string'||await hash(text)!==r.textDigest)return {ok:false,error:{code:'TEXT_DIGEST_MISMATCH',path:r.textRef}};
    if(r.spans.some(s=>s.end>[...text].length))return {ok:false,error:{code:'SPAN_OUT_OF_BOUNDS',path:r.textRef}};
  }
  const expected=await hash(canonical({...m,content:{...m.content,manifestDigest:''}}));
  if(expected!==m.content.manifestDigest)return {ok:false,error:{code:'MANIFEST_DIGEST_MISMATCH'}};
  return {ok:true,value:{manifest:m,texts:structuredClone(t) as Record<string,string>}};
}
/** In-memory deterministic fixture repository; not production chapter storage or a media repository. */
export class FixtureRepository implements ContentRepository {
  readonly #manifest:ContentManifest;
  constructor(fixture:Fixture){this.#manifest=structuredClone(fixture.manifest);}
  async getVersion(versionId:string):Promise<Result<ContentVersion>>{
    return versionId===this.#manifest.content.id?{ok:true,value:structuredClone(this.#manifest.content)}:{ok:false,error:{code:'CONTENT_NOT_FOUND'}};
  }
  async getChapterIndex(versionId:string,pageSize:number,cursor?:string):Promise<Result<ChapterIndexPage>>{
    if(versionId!==this.#manifest.content.id)return {ok:false,error:{code:'CONTENT_NOT_FOUND'}};
    if(!Number.isSafeInteger(pageSize)||pageSize<1||pageSize>100)return {ok:false,error:{code:'INVALID_PAGE_SIZE'}};
    if(cursor!==undefined&&!/^\d+$/.test(cursor))return {ok:false,error:{code:'INVALID_PAGE_CURSOR'}};
    const start=cursor===undefined?0:Number(cursor);
    const chapters=this.#manifest.structures.filter(s=>s.kind==='chapter').sort((a,b)=>a.range.start-b.range.start);
    if(!Number.isSafeInteger(start)||start<0||start>chapters.length)return {ok:false,error:{code:'INVALID_PAGE_CURSOR'}};
    // Fixture reference points to the complete verified fixture manifest, not an actual chapter blob.
    const entries=chapters.slice(start,start+pageSize).map(c=>({chapterId:c.id,range:c.range,
      manifestRef:'fixture-whole:'+this.#manifest.content.id,manifestDigest:this.#manifest.content.manifestDigest}));
    const end=start+entries.length;
    return {ok:true,value:structuredClone({contentVersionId:versionId,entries,...(end<chapters.length?{nextCursor:String(end)}:{})})};
  }
  async getWindow(r:Range):Promise<Result<ContentWindow>>{
    const c=this.#manifest.content,check=validateRange(r,c.id,c.anchorCount);
    if(!check.ok)return check;
    const valid=check.value;
    return {ok:true,value:structuredClone({content:c,range:valid,anchors:this.#manifest.anchors.slice(valid.start,valid.end),
      structures:this.#manifest.structures.filter(s=>s.range.start<valid.end&&valid.start<s.range.end)})};
  }
}
