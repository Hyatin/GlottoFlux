import {overrides} from './display.ts'
import { SCHEMA_VERSION } from './model.ts';
import type { Checkpoint, ContentManifest, OperationEnvelope, Policy, Range, StrategyNode, SwitchRequest } from './model.ts';
import type { DomainFailure, Result } from './ports.ts';

export const LIMITS = Object.freeze({repeat:100, nodes:256, depth:8, rateMin:0.5, rateMax:2.5,
  gapMs:60_000, sentenceCount:1000, durationMin:1000, durationMax:3_600_000, lookaheadJobs:3});
type Obj = Record<string, unknown>;
class Invalid extends Error {
  constructor(readonly issue: DomainFailure) { super(issue.code); }
}
function fail(code: string, path: string, detail?: string): never {
  throw new Invalid(detail === undefined ? {code,path} : {code,path,detail});
}
function rec(x: unknown, p: string, allowed?: readonly string[]): Obj {
  if (typeof x !== 'object' || x === null || Array.isArray(x) ||
      (Object.getPrototypeOf(x) !== Object.prototype && Object.getPrototypeOf(x) !== null)) fail('EXPECTED_OBJECT',p);
  const o = x as Obj;
  if (allowed) for (const k of Object.keys(o)) if (!allowed.includes(k)) fail('UNKNOWN_FIELD',p+'.'+k);
  return o;
}
function list(x: unknown,p: string,max=Number.MAX_SAFE_INTEGER): readonly unknown[] {
  if (!Array.isArray(x) || x.length > max) fail('INVALID_ARRAY',p);
  return x;
}
function id(x: unknown,p: string): string {
  if (typeof x !== 'string' || x.trim().length === 0 || x.length > 512) fail('INVALID_ID',p);
  return x;
}
function int(x: unknown,p: string,min=0,max=Number.MAX_SAFE_INTEGER): number {
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x<min || x>max) fail('INVALID_INTEGER',p);
  return x;
}
function one<T extends string>(x: unknown, vals: readonly T[],p: string): T {
  if (typeof x !== 'string' || !(vals as readonly string[]).includes(x)) fail('INVALID_ENUM',p);
  return x as T;
}
function bool(x: unknown,p: string): boolean {
  if (typeof x !== 'boolean') fail('INVALID_BOOLEAN',p);
  return x;
}
function hash(x: unknown,p: string): string {
  if (typeof x !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(x)) fail('INVALID_DIGEST',p);
  return x;
}
function lang(x: unknown,p: string): string {
  const s=id(x,p);
  try { if (Intl.getCanonicalLocales(s)[0]!==s) fail('INVALID_LANGUAGE',p); }
  catch { fail('INVALID_LANGUAGE',p); }
  return s;
}
function version(x: unknown,p: string) { if (x!==SCHEMA_VERSION) fail('UNSUPPORTED_SCHEMA',p); }
function rate(x: unknown,p: string) {
  if (typeof x !== 'number'||!Number.isFinite(x)||x<LIMITS.rateMin||x>LIMITS.rateMax) fail('INVALID_RATE',p);
}
function opt(o: Obj,k: string,fn: (value:unknown,p:string)=>unknown,p:string) {
  if (Object.hasOwn(o,k)) fn(o[k],p+'.'+k);
}
function unique(xs: readonly string[],p: string) {
  if(new Set(xs).size!==xs.length) fail('DUPLICATE_ID',p);
}
function parse<T>(x: unknown, check:(x:unknown)=>void): Result<T> {
  try {
    check(x);
    // Detached snapshot: later input mutation cannot silently change a validated policy.
    return {ok:true,value:structuredClone(x) as T};
  } catch(e) {
    if(e instanceof Invalid) return {ok:false,error:e.issue};
    return {ok:false,error:{code:'INVALID_INPUT',detail:'Not a serializable validated record'}};
  }
}
function range(x:unknown,p:string, context?:{version:string;n:number}): Range {
  const o=rec(x,p,['contentVersionId','start','end']);
  const cv=id(o.contentVersionId,p+'.contentVersionId');
  const start=int(o.start,p+'.start'),end=int(o.end,p+'.end');
  if(start>=end) fail('EMPTY_OR_REVERSED_RANGE',p);
  if(context && (cv!==context.version || end>context.n)) fail('RANGE_VERSION_OR_BOUNDS',p);
  return {contentVersionId:cv,start,end};
}
export function validateRange(x: unknown, contentVersionId: string, anchorCount: number): Result<Range> {
  return parse(x,v=>{ id(contentVersionId,'contentVersionId');int(anchorCount,'anchorCount',1);range(v,'range',{version:contentVersionId,n:anchorCount}); });
}
function grain(x:unknown,p:string) {
  const o=rec(x,p);
  const k=one(o.kind,['phrase','sentence','paragraph','semantic','chapter','count','duration'],p+'.kind');
  if(k==='count'){rec(o,p,['kind','sentences']);int(o.sentences,p+'.sentences',1,LIMITS.sentenceCount);}
  else if(k==='duration'){rec(o,p,['kind','targetMs']);int(o.targetMs,p+'.targetMs',LIMITS.durationMin,LIMITS.durationMax);}
  else rec(o,p,['kind']);
}
function selector(x: unknown,p:string) {
  const o=rec(x,p);
  const r=one(o.role,['target_full','native_full','native_support'],p+'.role');
  if(r==='native_support'){rec(o,p,['role','supportKind','representationVersion']);one(o.supportKind,['simplified','summary','explanation'],p+'.supportKind');}
  else rec(o,p,['role','representationVersion']);
  opt(o,'representationVersion',id,p);
  return o;
}
function step(x:unknown,p:string) {
  const o=rec(x,p,['id','selector','count','rate','display','repeatGapMs','gapAfterMs']);
  if(o.display!==undefined&&!overrides.some(d=>d===o.display))fail('DISPLAY',p);
  id(o.id,p+'.id'); const s=selector(o.selector,p+'.selector');
  int(o.count,p+'.count',1,LIMITS.repeat);opt(o,'rate',rate,p);
  const gap=(v:unknown,path:string)=>int(v,path,0,LIMITS.gapMs);
  opt(o,'repeatGapMs',gap,p);opt(o,'gapAfterMs',gap,p);
  return {id:o.id as string,selector:s};
}
function policy(x:unknown,p:string) {
  const o=rec(x,p,['id','revision','schemaVersion','grain','steps','cycleCount','rates','repeatGapMs','stepGapMs','cycleGapMs','unitGapMs','advancement','hierarchy']);
  id(o.id,p+'.id');int(o.revision,p+'.revision',1);version(o.schemaVersion,p+'.schemaVersion');grain(o.grain,p+'.grain');
  const steps=list(o.steps,p+'.steps',LIMITS.nodes).map((s,i)=>step(s,p+'.steps.'+i));
  if(!steps.length)fail('EMPTY_SEQUENCE',p+'.steps');unique(steps.map(s=>s.id),p+'.steps');
  // Partition + cycle Repeat + Sequence + per-step Repeat and Play.
  if(3+2*steps.length>LIMITS.nodes)fail('TREE_NODE_LIMIT',p+'.steps');
  int(o.cycleCount,p+'.cycleCount',1,LIMITS.repeat);
  if(Object.hasOwn(o,'hierarchy')){
    const h=rec(o.hierarchy,p,['version','layers']);version(h.version,p)
    const layers=list(h.layers,p,63)
    if(!layers.length||1+steps.length+layers.length>64)fail('LAYER_SIZE',p)
    const stack:{hi:number,cycles:number}[]=[]
    let previous=-1
    for(const node of layers){
      const a=rec(node,p,['lo','hi','grain','cycles','repeatGapMs','stepGapMs','cycleGapMs','unitGapMs'])
      grain(a.grain,p)
      const lo=int(a.lo,p,0,steps.length-1),hi=int(a.hi,p,lo+1,steps.length),cycles=int(a.cycles,p,1,100)
      while(stack.length&&lo>=stack.at(-1)!.hi)stack.pop()
      if(lo<previous||hi>(stack.at(-1)?.hi??steps.length)||stack.length>=3)fail('LAYER_RANGE',p)
      previous=lo;stack.push({hi,cycles})
      for(const k of ['repeatGapMs','stepGapMs','cycleGapMs','unitGapMs'])opt(a,k,(v,path)=>int(v,path,0,LIMITS.gapMs),p)
    }
    const plan=x as Policy
    for(const [i,s] of plan.steps.entries())if(pathFor(plan,i).reduce((n,l)=>n*l.cycles,s.count*plan.cycleCount)>100000000)fail('REPEAT_PRODUCT',p)
  }
  const rates=rec(o.rates,p+'.rates',['default','target','native']);
  for(const k of ['default','target','native'])rate(rates[k],p+'.rates.'+k);
  for(const k of ['repeatGapMs','stepGapMs','cycleGapMs','unitGapMs'])int(o[k],p+'.'+k,0,LIMITS.gapMs);
  const a=rec(o.advancement,p+'.advancement');
  const ak=one(a.kind,['auto','explicit','review_only'],p+'.advancement.kind');
  if(ak==='explicit'){
    rec(a,p+'.advancement',['kind','stepId','allowReduced']);
    const sid=id(a.stepId,p+'.advancement.stepId'),allow=bool(a.allowReduced,p+'.advancement.allowReduced');
    const chosen=steps.find(s=>s.id===sid);
    if(!chosen)fail('UNKNOWN_PRIMARY_STEP',p+'.advancement.stepId');
    if(chosen.selector.role==='native_support' && (chosen.selector.supportKind==='explanation'||!allow))
      fail('REDUCED_PRIMARY_NOT_AUTHORIZED',p+'.advancement');
  } else {
    rec(a,p+'.advancement',['kind']);
    if(ak==='auto'&&!steps.some(s=>s.selector.role!=='native_support'))fail('NO_PRIMARY_STEP',p+'.advancement');
  }
}
export function validatePolicy(x:unknown): Result<Policy>{return parse(x,v=>policy(v,'policy'));}
export function validateStrategyTree(x:unknown):Result<StrategyNode>{
  return parse(x,v=>{
    let nodes=0;const seen=new Set<object>();
    function visit(n:unknown,p:string,depth:number){
      if (++nodes>LIMITS.nodes||depth>LIMITS.depth)fail('TREE_LIMIT',p);
      const o=rec(n,p);
      if(seen.has(o))fail('TREE_CYCLE_OR_SHARED_NODE',p);seen.add(o);
      const k=one(o.kind,['partition','sequence','repeat','play','gap'],p+'.kind');
      switch(k){
        case 'partition':rec(o,p,['kind','grain','child']);grain(o.grain,p+'.grain');visit(o.child,p+'.child',depth+1);break;
        case 'sequence':rec(o,p,['kind','children']);{
          const children=list(o.children,p+'.children',LIMITS.nodes);if(!children.length)fail('EMPTY_SEQUENCE',p);
          children.forEach((c,i)=>visit(c,p+'.children.'+i,depth+1));break;
        }
        case 'repeat':rec(o,p,['kind','count','gap','child']);int(o.count,p+'.count',1,LIMITS.repeat);
          one(o.gap,['cycle','repeat'],p+'.gap');visit(o.child,p+'.child',depth+1);break;
        case 'play':rec(o,p,['kind','step','intent']);step(o.step,p+'.step');one(o.intent,['primary_candidate','nonadvancing'],p+'.intent');break;
        case 'gap':rec(o,p,['kind','gap','durationMs']);one(o.gap,['repeat','step','cycle','unit'],p+'.gap');int(o.durationMs,p+'.durationMs',0,LIMITS.gapMs);break;
      }
    }
    visit(v,'tree',1);
  });
}
function switchRequest(x:unknown,p:string,ctx?:{version:string;n:number}){
  const o=rec(x,p,['id','policy','requestSequence','when','disposition','approvedReplayPrefix']);
  id(o.id,p+'.id');policy(o.policy,p+'.policy');int(o.requestSequence,p+'.requestSequence',1);
  one(o.when,['now','next_anchor','next_cycle'],p+'.when');one(o.disposition,['cancel_pending','preserve_pending'],p+'.disposition');
  if(Object.hasOwn(o,'approvedReplayPrefix'))range(o.approvedReplayPrefix,p+'.approvedReplayPrefix',ctx);
}
export function validateSwitchRequest(x:unknown,contentVersionId:string,anchorCount:number):Result<SwitchRequest>{
  return parse(x,v=>switchRequest(v,'switch',{version:contentVersionId,n:anchorCount}));
}
export function validateOperationEnvelope(x:unknown):Result<OperationEnvelope>{
  return parse(x,v=>{
    const p='operation',o=rec(v,p,['schemaVersion','operationId','actorId','deviceId','journeyId','contextId','contentVersionId','localSequence','expectedRevision','kind','payloadRef']);
    version(o.schemaVersion,p+'.schemaVersion');
    for(const k of ['operationId','actorId','deviceId','journeyId','contextId','contentVersionId','kind','payloadRef'])id(o[k],p+'.'+k);
    int(o.localSequence,p+'.localSequence',1);int(o.expectedRevision,p+'.expectedRevision');
  });
}
function mediaSlice(x:unknown,p:string,ctx:{version:string;n:number}){
  const o=rec(x,p,['assetId','assetVersion','digest','range','startMs','endMs']);
  id(o.assetId,p+'.assetId');id(o.assetVersion,p+'.assetVersion');hash(o.digest,p+'.digest');
  const r=range(o.range,p+'.range',ctx);const start=int(o.startMs,p+'.startMs'),end=int(o.endMs,p+'.endMs');
  if(start>=end)fail('EMPTY_MEDIA_SLICE',p);
  return {range:r,start,end};
}
export function validateCheckpoint(x:unknown,contentVersionId:string,anchorCount:number):Result<Checkpoint>{
  return parse(x,v=>{
    const p='checkpoint',ctx={version:contentVersionId,n:anchorCount},o=rec(v,p,['schemaVersion','contextId','journeyId','journeyStart','storyCursor','revision','runId','epoch','activePolicy','pending','status','focus','cycle','gap','eventWatermark','writerFence','reviewCheckpointRef']);
    version(o.schemaVersion,p+'.schemaVersion');for(const k of ['contextId','journeyId','runId'])id(o[k],p+'.'+k);
    const start=int(o.journeyStart,p+'.journeyStart',0,anchorCount),f=int(o.storyCursor,p+'.storyCursor',start,anchorCount);
    for(const k of ['revision','epoch','eventWatermark','writerFence'])int(o[k],p+'.'+k);
    policy(o.activePolicy,p+'.activePolicy');const active=o.activePolicy as Policy;
    if(Object.hasOwn(o,'pending'))switchRequest(o.pending,p+'.pending',ctx);
    const state=one(o.status,['ready','playing','gap','paused','blocked','error','finished'],p+'.status');
    opt(o,'reviewCheckpointRef',id,p);
    if(Object.hasOwn(o,'focus')){
      const fo=rec(o.focus,p+'.focus',['job','confirmedMediaMs']),j=rec(fo.job,p+'.focus.job',['logicalId','attemptId','epoch','runId','policyRevision','groupRange','stepId','cycleIndex','repeatIndex','slice','primary','rate']);
      for(const k of ['logicalId','attemptId','runId','stepId'])id(j[k],p+'.focus.job.'+k);
      if(j.runId!==o.runId||j.epoch!==o.epoch||j.policyRevision!==active.revision)fail('STALE_JOB',p+'.focus.job');
      const group=range(j.groupRange,p+'.focus.job.groupRange',ctx),slice=mediaSlice(j.slice,p+'.focus.job.slice',ctx);
      if(slice.range.start<group.start||slice.range.end>group.end)fail('SLICE_OUTSIDE_GROUP',p+'.focus.job.slice');
      const st=active.steps.find(s=>s.id===j.stepId);if(!st)fail('UNKNOWN_STEP',p+'.focus.job.stepId');
      int(j.cycleIndex,p+'.focus.job.cycleIndex',0,active.cycleCount-1);int(j.repeatIndex,p+'.focus.job.repeatIndex',0,st.count-1);
      const primary=bool(j.primary,p+'.focus.job.primary');
      if(primary&&(j.cycleIndex!==0||j.repeatIndex!==0))fail('REPEAT_CANNOT_ADVANCE',p+'.focus.job.primary');
      const primaryId=active.advancement.kind==='review_only'?undefined:
        active.advancement.kind==='explicit'?active.advancement.stepId:
        (active.steps.find(s=>s.selector.role==='target_full')??active.steps.find(s=>s.selector.role==='native_full'))?.id;
      if(primary&&j.stepId!==primaryId)fail('INVALID_JOB_PRIMARY',p+'.focus.job.primary');
      rate(j.rate,p+'.focus.job.rate');int(fo.confirmedMediaMs,p+'.focus.confirmedMediaMs',slice.start,slice.end);
    }
    if(Object.hasOwn(o,'cycle')){
      const c=rec(o.cycle,p+'.cycle',['range','cycleIndex','stepIndex','repeatIndex','sliceIndex','primaryEvidenceRef','frames']);
      range(c.range,p+'.cycle.range',ctx);int(c.cycleIndex,p+'.cycle.cycleIndex',0,active.cycleCount-1);
      const si=int(c.stepIndex,p+'.cycle.stepIndex',0,active.steps.length-1);
      checkFrames(active,si,c.range as Range,c.frames)
      int(c.repeatIndex,p+'.cycle.repeatIndex',0,active.steps[si]!.count-1);int(c.sliceIndex,p+'.cycle.sliceIndex');opt(c,'primaryEvidenceRef',id,p+'.cycle');
    }
    if(Object.hasOwn(o,'gap')){
      const g=rec(o.gap,p+'.gap',['kind','remainingMs','totalMs']);one(g.kind,['repeat','step','cycle','unit'],p+'.gap.kind');
      const total=int(g.totalMs,p+'.gap.totalMs',0,LIMITS.gapMs);int(g.remainingMs,p+'.gap.remainingMs',0,total);
    }
    if(state==='playing'&& !o.focus)fail('MISSING_FOCUS',p);
    if(state==='gap'&& !o.gap)fail('MISSING_GAP',p);
    if(state==='finished'&&(f!==anchorCount||o.cycle||o.focus||o.gap))fail('UNFINISHED_OBLIGATIONS',p);
  });
}
/** Validates structural and reference integrity; text/media byte hashes checked by repository, not inferred here. */
export function validateManifest(x:unknown):Result<ContentManifest>{
  return parse(x,v=>{
    const p='manifest',o=rec(v,p,['schemaVersion','source','content','anchors','structures','tracks','representations','assets','context']);
    version(o.schemaVersion,p+'.schemaVersion');
    const source=rec(o.source,p+'.source',['id','bookId','language','digest','textRef','provenanceRef','rightsRef']);
    for(const k of ['id','bookId','textRef','provenanceRef','rightsRef'])id(source[k],p+'.source.'+k);
    lang(source.language,p+'.source.language');hash(source.digest,p+'.source.digest');
    const cv=rec(o.content,p+'.content',['id','bookId','sourceDocumentId','sourceLanguage','anchorCount','chapterIndex','manifestDigest']);
    const ctx={version:id(cv.id,p+'.content.id'),n:int(cv.anchorCount,p+'.content.anchorCount',1)};
    for(const k of ['bookId','sourceDocumentId','chapterIndex'])id(cv[k],p+'.content.'+k);lang(cv.sourceLanguage,p+'.content.sourceLanguage');hash(cv.manifestDigest,p+'.content.manifestDigest');
    if(cv.bookId!==source.bookId||cv.sourceDocumentId!==source.id||cv.sourceLanguage!==source.language)fail('SOURCE_REFERENCE_MISMATCH',p+'.content');
    const structures=list(o.structures,p+'.structures').map((s,i)=>{
      const q=p+'.structures.'+i,a=rec(s,q,['id','kind','range']);
      return {id:id(a.id,q+'.id'),kind:one(a.kind,['phrase','sentence','paragraph','semantic','chapter'],q+'.kind'),range:range(a.range,q+'.range',ctx)};
    });
    unique(structures.map(s=>s.id),p+'.structures');
    function coveringPartition(ranges:readonly Range[],start:number,end:number,path:string){
      let next=start;
      for(const r of [...ranges].sort((a,b)=>a.start-b.start||a.end-b.end)){
        if(r.start!==next)fail('COVERAGE_GAP_OR_OVERLAP',path);
        next=r.end;
      }
      if(next!==end)fail('INCOMPLETE_COVERAGE',path);
    }
    const chapters=structures.filter(s=>s.kind==='chapter');
    coveringPartition(chapters.map(s=>s.range),0,ctx.n,p+'.chapters');
    for(const kind of ['sentence','paragraph'] as const) {
      coveringPartition(structures.filter(s=>s.kind===kind).map(s=>s.range),0,ctx.n,p+'.'+kind);
    }
    for(const s of structures.filter(s=>s.kind!=='chapter'))if(!chapters.some(c=>c.range.start<=s.range.start&&s.range.end<=c.range.end))fail('STRUCTURE_CROSSES_CHAPTER',p+'.structures');
    const anchors=list(o.anchors,p+'.anchors');
    if(anchors.length!==ctx.n)fail('ANCHOR_COUNT_MISMATCH',p+'.anchors');
    let lastSourceEnd=0;
    const anchorIds=anchors.map((a,i)=>{
      const q=p+'.anchors.'+i,b=rec(a,q,['id','ordinal','chapterId','sourceLocator']);
      if(int(b.ordinal,q+'.ordinal')!==i)fail('NONCONTIGUOUS_ORDINAL',q+'.ordinal');
      const chapter=id(b.chapterId,q+'.chapterId');
      if(!chapters.some(c=>c.id===chapter&&c.range.start<=i&&i<c.range.end))fail('ANCHOR_CHAPTER_MISMATCH',q+'.chapterId');
      const loc=rec(b.sourceLocator,q+'.sourceLocator'),kind=one(loc.kind,['unicode_code_point','epub_resource'],q+'.sourceLocator.kind');
      rec(loc,q+'.sourceLocator',kind==='epub_resource'?['kind','resourceId','start','end']:['kind','start','end']);
      if(kind==='epub_resource')id(loc.resourceId,q+'.sourceLocator.resourceId');
      const start=int(loc.start,q+'.sourceLocator.start'),end=int(loc.end,q+'.sourceLocator.end');
      if(start>=end)fail('INVALID_TEXT_LOCATOR',q+'.sourceLocator');
      if(kind==='unicode_code_point'){if(start<lastSourceEnd)fail('OVERLAPPING_SOURCE_LOCATOR',q+'.sourceLocator');lastSourceEnd=end;}
      return id(b.id,q+'.id');
    });
    unique(anchorIds,p+'.anchors');
    const tracks=list(o.tracks,p+'.tracks').map((t,i)=>{
      const q=p+'.tracks.'+i,a=rec(t,q,['id','version','contentVersionId','language','role','representationIndex']);
      id(a.representationIndex,q+'.representationIndex');
      if(a.contentVersionId!==ctx.version)fail('TRACK_VERSION_MISMATCH',q);
      return {id:id(a.id,q+'.id'),version:id(a.version,q+'.version'),language:lang(a.language,q+'.language'),role:one(a.role,['target_full','native_full'],q+'.role')};
    });
    unique(tracks.map(t=>t.id),p+'.tracks.id');unique(tracks.map(t=>t.version),p+'.tracks.version');
    const learning=rec(o.context,p+'.context',['id','localActorId','bookId','contentVersionId','targetTrackVersion','nativeTrackVersion']);
    for(const k of ['id','localActorId','bookId','contentVersionId','targetTrackVersion','nativeTrackVersion'])id(learning[k],p+'.context.'+k);
    if(learning.bookId!==cv.bookId||learning.contentVersionId!==ctx.version)fail('CONTEXT_VERSION_MISMATCH',p+'.context');
    const target=tracks.find(t=>t.version===learning.targetTrackVersion&&t.role==='target_full');
    const native=tracks.find(t=>t.version===learning.nativeTrackVersion&&t.role==='native_full');
    if(!target||!native)fail('MISSING_FULL_TRACK',p+'.context');
    const reps=list(o.representations,p+'.representations').map((r,i)=>{
      const q=p+'.representations.'+i,a=rec(r,q,['id','version','range','language','role','kind','trackVersion','textRef','textDigest','quality','coverageKind','provenanceRef','contextRanges','spans']);
      const rr=range(a.range,q+'.range',ctx),role=one(a.role,['target_full','native_full','native_support'],q+'.role'),language=lang(a.language,q+'.language');
      const kind=one(a.kind,['full','simplified','summary','explanation'],q+'.kind');
      const coverage=one(a.coverageKind,['full','reduced','explanation'],q+'.coverageKind');
      id(a.textRef,q+'.textRef');const digest=hash(a.textDigest,q+'.textDigest');
      one(a.quality,['unreviewed','reviewed','rejected'],q+'.quality');id(a.provenanceRef,q+'.provenanceRef');
      if(role==='native_support'){
        if(Object.hasOwn(a,'trackVersion')||kind==='full'||coverage!==(kind==='explanation'?'explanation':'reduced')||language!==native.language)fail('SUPPORT_ROLE_MISMATCH',q);
      }else{
        const tr=tracks.find(t=>t.version===a.trackVersion&&t.role===role&&t.language===language);
        if(!tr||kind!=='full'||coverage!=='full')fail('FULL_TRACK_ROLE_MISMATCH',q);
      }
      for(const c of list(a.contextRanges,q+'.contextRanges')){
        if(range(c,q+'.contextRanges',ctx).end>rr.end)fail('FUTURE_CONTEXT',q+'.contextRanges');
      }
      const spans=list(a.spans,q+'.spans').map((s,i)=>{
        const sq=q+'.spans.'+i,b=rec(s,sq,['id','start','end','range']);
        const start=int(b.start,sq+'.start'),end=int(b.end,sq+'.end');
        const sr=range(b.range,sq+'.range',ctx);
        if(start>=end||sr.start<rr.start||sr.end>rr.end)fail('INVALID_TEXT_SPAN',sq);
        return {id:id(b.id,sq+'.id'),start,end,range:sr};
      });
      if(!spans.length)fail('EMPTY_TEXT_SPANS',q+'.spans');unique(spans.map(s=>s.id),q+'.spans');
      let offset=0;for(const s of spans){if(s.start<offset)fail('OVERLAPPING_TEXT_SPAN',q+'.spans');offset=s.end;}
      if(role!=='native_support'){
        let next=rr.start;
        for(const s of [...spans].sort((a,b)=>a.range.start-b.range.start||a.range.end-b.range.end)){
          if(s.range.start>next)fail('SPAN_COVERAGE_GAP',q+'.spans');next=Math.max(next,s.range.end);
        }
        if(next!==rr.end)fail('INCOMPLETE_SPAN_COVERAGE',q+'.spans');
      }
      return {id:id(a.id,q+'.id'),version:id(a.version,q+'.version'),range:rr,trackVersion:a.trackVersion,digest};
    });
    unique(reps.map(r=>JSON.stringify([r.id,r.version])),p+'.representations');
    for(const t of tracks)coveringPartition(reps.filter(r=>r.trackVersion===t.version).map(r=>r.range),0,ctx.n,p+'.track.'+t.version);
    const assets=list(o.assets,p+'.assets').map((a,i)=>{
      const q=p+'.assets.'+i,b=rec(a,q,['id','version','representationId','representationVersion','contentVersionId','textDigest','mediaDigest','codec','durationMs','origin','voiceRef','synthesisParamsRef','provenanceRef','boundaries']);
      const r=reps.find(r=>r.id===b.representationId&&r.version===b.representationVersion);
      if(!r||b.contentVersionId!==ctx.version||hash(b.textDigest,q+'.textDigest')!==r.digest)fail('ASSET_REPRESENTATION_MISMATCH',q);
      hash(b.mediaDigest,q+'.mediaDigest');const duration=int(b.durationMs,q+'.durationMs',1);
      for(const k of ['codec','provenanceRef'])id(b[k],q+'.'+k);
      if(b.origin==='original'){
        if('voiceRef' in b||'synthesisParamsRef' in b)fail('AMBIGUOUS_MEDIA_ORIGIN',q);
      }else{
        if('origin' in b)one(b.origin,['synthesized'],q+'.origin');
        for(const k of ['voiceRef','synthesisParamsRef'])id(b[k],q+'.'+k);
      }
      let lastOrdinal=-1,lastTime=-1;
      for(const [j,v] of list(b.boundaries,q+'.boundaries').entries()){
        const bp=q+'.boundaries.'+j,bo=rec(v,bp,['ordinal','status','mediaMs','evidenceRef']);
        const ordinal=int(bo.ordinal,bp+'.ordinal',r.range.start,r.range.end);
        if(ordinal<=lastOrdinal)fail('NONMONOTONIC_BOUNDARY',bp);lastOrdinal=ordinal;
        id(bo.evidenceRef,bp+'.evidenceRef');
        const status=one(bo.status,['trusted','unavailable'],bp+'.status');
        if(status==='trusted'){
          const time=int(bo.mediaMs,bp+'.mediaMs',0,duration);
          if(time<=lastTime)fail('NONMONOTONIC_MEDIA_TIME',bp);lastTime=time;
        }else if(Object.hasOwn(bo,'mediaMs'))fail('UNAVAILABLE_BOUNDARY_HAS_TIME',bp);
      }
      return JSON.stringify([id(b.id,q+'.id'),id(b.version,q+'.version')]);
    });
    unique(assets,p+'.assets');
  });
}

export function pathFor(p:Policy,i:number){
  return p.hierarchy?.layers.filter(x=>x.lo<=i&&i<x.hi)??[]
}
export function checkFrames(p:Policy,i:number,r:{start:number;end:number},frames:unknown){
  const path=pathFor(p,i)
  if(frames===undefined&&!path.length)return
  const values=list(frames,'frames',3)
  if(values.length!==path.length)fail('FRAME_DEPTH','frames')
  let {start,end}=r
  for(const [index,value] of values.entries()){
    const x=rec(value,'frames',['start','end','cycle'])
    start=int(x.start,'frames',start,end-1)
    end=int(x.end,'frames',start+1,end)
    int(x.cycle,'frames',0,path[index]!.cycles-1)
  }
}
export function leaf(x:NonNullable<Checkpoint['cycle']>){
 const f=x.frames?.at(-1)
 return f?{...x.range,start:f.start,end:f.end}:x.range
}
