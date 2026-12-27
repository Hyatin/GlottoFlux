import { describe, expect, it } from 'vitest';
import { validatePolicy, validateRange, validateStrategyTree, validateSwitchRequest, validateOperationEnvelope, validateCheckpoint } from '@glottoflux/contracts';
import type { Policy, OperationEnvelope } from '@glottoflux/contracts';
import { selectPrimary } from '@glottoflux/core';
import { LocalOnlySync, VirtualClock } from '@glottoflux/adapters';
const target={id:'t',selector:{role:'target_full'},count:2};
const native={id:'n',selector:{role:'native_full'},count:1};
const summary={id:'s',selector:{role:'native_support',supportKind:'summary'},count:1};
const explanation={id:'e',selector:{role:'native_support',supportKind:'explanation'},count:1};
const policy=():Policy=>({schemaVersion:1,id:'p',revision:1,grain:{kind:'count',sentences:3},
  steps:[native,target,summary] as Policy['steps'],cycleCount:2,rates:{default:1,target:0.9,native:1.3},
  repeatGapMs:100,stepGapMs:200,cycleGapMs:300,unitGapMs:400,advancement:{kind:'auto'}});
function failCode(result:{ok:boolean;error?:{code:string}},code:string){expect(result.ok).toBe(false);expect(result.error?.code).toBe(code);}
describe('I-A policy validation / no scheduling claims',()=>{
  it('accepts native full and summary together; independent step/cycle counts and gaps',()=>{
    const r=validatePolicy(policy());expect(r.ok).toBe(true);
    if(r.ok){expect(r.value.steps[1]?.count).toBe(2);expect(r.value.cycleCount).toBe(2);expect(r.value.cycleGapMs).toBe(300);}
  });
  it('selects first target even after native, independent of order',()=>expect(selectPrimary(policy())).toEqual({ok:true,value:{stepId:'t',disposition:'full_target'}}));
  it('selects native-only full without inventing target coverage',()=>expect(selectPrimary({...policy(),steps:[native,summary]})).toEqual({ok:true,value:{stepId:'n',disposition:'full_native'}}));
  it('accepts explicit reduced only when authorized',()=>{
    const p={...policy(),steps:[summary],advancement:{kind:'explicit',stepId:'s',allowReduced:true}};
    expect(selectPrimary(p)).toEqual({ok:true,value:{stepId:'s',disposition:'reduced'}});
    failCode(validatePolicy({...p,advancement:{...p.advancement,allowReduced:false}}),'REDUCED_PRIMARY_NOT_AUTHORIZED');
  });
  it('rejects explanation as primary even with allowReduced',()=>failCode(validatePolicy({...policy(),steps:[explanation],advancement:{kind:'explicit',stepId:'e',allowReduced:true}}),'REDUCED_PRIMARY_NOT_AUTHORIZED'));
  it('support-only auto cannot advance; review-only explicit valid',()=>{
    failCode(validatePolicy({...policy(),steps:[summary]}),'NO_PRIMARY_STEP');
    expect(selectPrimary({...policy(),steps:[summary],advancement:{kind:'review_only'}})).toEqual({ok:true,value:{stepId:null,disposition:'review_only'}});
  });
  it.each(['phrase','sentence','paragraph','semantic','chapter'])('accepts %s grain',kind=>expect(validatePolicy({...policy(),grain:{kind}}).ok).toBe(true));
  it('accepts target duration basis expressed as ms',()=>expect(validatePolicy({...policy(),grain:{kind:'duration',targetMs:30000}}).ok).toBe(true));
  it.each([0,-1,1.5,NaN,Infinity,101])('rejects repeat %s',count=>failCode(validatePolicy({...policy(),steps:[{...target,count}]}),'INVALID_INTEGER'));
  it.each([0,-1,NaN,Infinity,2.6])('rejects rate %s',rate=>failCode(validatePolicy({...policy(),steps:[{...target,rate}]}),'INVALID_RATE'));
  it.each([0,-1,1001,NaN])('rejects N %s',sentences=>failCode(validatePolicy({...policy(),grain:{kind:'count',sentences}}),'INVALID_INTEGER'));
  it.each([-1,Infinity,60001])('rejects gap %s',unitGapMs=>failCode(validatePolicy({...policy(),unitGapMs}),'INVALID_INTEGER'));
  it('rejects invalid cycle, duplicate IDs, empty list, unknown schema and selectors',()=>{
    failCode(validatePolicy({...policy(),cycleCount:0}),'INVALID_INTEGER');
    failCode(validatePolicy({...policy(),steps:[target,target]}),'DUPLICATE_ID');
    failCode(validatePolicy({...policy(),steps:[]}),'EMPTY_SEQUENCE');
    failCode(validatePolicy({...policy(),schemaVersion:2}),'UNSUPPORTED_SCHEMA');
    failCode(validatePolicy({...policy(),steps:[{...target,selector:{role:'target_full',supportKind:'summary'}}]}),'UNKNOWN_FIELD');
    failCode(validatePolicy({...policy(),steps:[{...summary,selector:{role:'native_support'}}]}),'INVALID_ENUM');
  });
  it('does not silently keep mutable input reference',()=>{
    const p=structuredClone(policy());const v=validatePolicy(p);expect(v.ok).toBe(true);
    Object.assign(p,{revision:2});if(v.ok)expect(v.value.revision).toBe(1);
  });
  it('rejects a policy whose compiled tree would exceed limits',()=>{
    failCode(validatePolicy({...policy(),steps:Array.from({length:127},(_,i)=>({...target,id:'t'+i}))}),'TREE_NODE_LIMIT');
  });
});
describe('ranges, tree, switch, journey state and operation envelope',()=>{
  it('half-open versioned range, end sentinel allowed; empty and foreign ranges rejected',()=>{
    expect(validateRange({contentVersionId:'cv',start:11,end:12},'cv',12).ok).toBe(true);
    failCode(validateRange({contentVersionId:'cv',start:12,end:12},'cv',12),'EMPTY_OR_REVERSED_RANGE');
    failCode(validateRange({contentVersionId:'other',start:0,end:1},'cv',12),'RANGE_VERSION_OR_BOUNDS');
    failCode(validateRange({contentVersionId:'cv',start:0,end:13},'cv',12),'RANGE_VERSION_OR_BOUNDS');
  });
  it('validates bounded structural tree without claiming nested scheduling',()=>{
    const leaf={kind:'play',step:target,intent:'primary_candidate'};
    expect(validateStrategyTree({kind:'partition',grain:{kind:'sentence'},child:{kind:'repeat',gap:'cycle',count:2,child:leaf}}).ok).toBe(true);
    const recursive:Record<string,unknown>={kind:'repeat',gap:'repeat',count:2};recursive.child=recursive;
    failCode(validateStrategyTree(recursive),'TREE_CYCLE_OR_SHARED_NODE');
    let node:unknown=leaf;for(let i=0;i<9;i++)node={kind:'repeat',gap:'cycle',count:2,child:node};
    failCode(validateStrategyTree(node),'TREE_LIMIT');
  });
  it('validates change request and rejects unapproved invalid versioned replay prefix',()=>{
    const request={id:'switch-1',policy:policy(),requestSequence:1,when:'next_anchor',disposition:'cancel_pending'};
    expect(validateSwitchRequest(request,'cv',12).ok).toBe(true);
    failCode(validateSwitchRequest({...request,approvedReplayPrefix:{contentVersionId:'other',start:0,end:1}},'cv',12),'RANGE_VERSION_OR_BOUNDS');
  });
  const checkpoint={schemaVersion:1, contextId:'ctx',journeyId:'j',journeyStart:0,storyCursor:3,revision:2,
    runId:'run',epoch:1,activePolicy:policy(),status:'paused',eventWatermark:5,writerFence:1};
  it('validates paused checkpoint and rejects unsupported future schema',()=>{
    expect(validateCheckpoint(checkpoint,'cv',12).ok).toBe(true);
    failCode(validateCheckpoint({...checkpoint,schemaVersion:9},'cv',12),'UNSUPPORTED_SCHEMA');
  });
  it('rejects claimed finished state with incomplete main line or obligations',()=>{
    failCode(validateCheckpoint({...checkpoint,status:'finished'},'cv',12),'UNFINISHED_OBLIGATIONS');
    failCode(validateCheckpoint({...checkpoint,storyCursor:12,status:'finished',cycle:{range:{contentVersionId:'cv',start:9,end:12},cycleIndex:1,stepIndex:0,repeatIndex:0,sliceIndex:0}},'cv',12),'UNFINISHED_OBLIGATIONS');
  });
  it('rejects playing checkpoint without a focus',()=>failCode(validateCheckpoint({...checkpoint,status:'playing'},'cv',12),'MISSING_FOCUS'));
  it('prevents a gap from persisting more than its total',()=>failCode(validateCheckpoint({...checkpoint,gap:{kind:'unit',remainingMs:1100,totalMs:1000}},'cv',12),'INVALID_INTEGER'));
  it('rejects a stale job and nonselected or repeated primary claim',()=>{
    const groupRange={contentVersionId:'cv',start:3,end:6};
    const job={logicalId:'L',attemptId:'A',epoch:1,runId:'run',policyRevision:1,groupRange,stepId:'t',
      cycleIndex:0,repeatIndex:0,slice:{assetId:'asset',assetVersion:'v1',digest:'sha256:'+'1'.repeat(64),range:groupRange,startMs:0,endMs:7000},primary:true,rate:1};
    const focused={...checkpoint,status:'playing',focus:{job,confirmedMediaMs:100}};
    expect(validateCheckpoint(focused,'cv',12).ok).toBe(true);
    failCode(validateCheckpoint({...focused,focus:{...focused.focus,job:{...job,epoch:0}}},'cv',12),'STALE_JOB');
    failCode(validateCheckpoint({...focused,focus:{...focused.focus,job:{...job,stepId:'n'}}},'cv',12),'INVALID_JOB_PRIMARY');
    failCode(validateCheckpoint({...focused,focus:{...focused.focus,job:{...job,repeatIndex:1}}},'cv',12),'REPEAT_CANNOT_ADVANCE');
  });
  it('validates operation version and preserves local outbox without false sync ACK',async()=>{
    const op:OperationEnvelope={schemaVersion:1,operationId:'op-1',actorId:'local-a',deviceId:'dev-1',journeyId:'j',contextId:'ctx',contentVersionId:'cv',localSequence:1,expectedRevision:2,kind:'checkpoint',payloadRef:'delta-1'};
    expect(validateOperationEnvelope(op).ok).toBe(true);
    failCode(validateOperationEnvelope({...op,deviceId:''}),'INVALID_ID');
    expect(await new LocalOnlySync().exchange([op])).toEqual({kind:'local_only',pendingCount:1});
  });
  it('virtual clock is monotonic, deterministic, and rejects invalid increments',()=>{
    const c=new VirtualClock();expect(c.nowMs()).toBe(0);expect(c.advance(42)).toBe(42);expect(()=>c.advance(-1)).toThrow('INVALID_CLOCK_ADVANCE');expect(c.nowMs()).toBe(42);
  });
});
