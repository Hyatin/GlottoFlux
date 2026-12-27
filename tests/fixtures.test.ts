import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateManifest } from '@glottoflux/contracts';
import { loadFixture, FixtureRepository } from '@glottoflux/adapters';
import type { Fixture } from '@glottoflux/adapters';
const raw=(variant='F-A')=>JSON.parse(readFileSync(new URL('../fixtures/'+variant+'.json',import.meta.url),'utf8')) as Fixture;
describe('I-A fixture structure and integrity',()=>{
  it.each(['F-A','F-A-phrase','F-A-unaligned'])('validates %s manifest and real text hashes',async v=>{
    const f=await loadFixture(raw(v));expect(f.ok).toBe(true);if(!f.ok)throw Error(JSON.stringify(f.error));
    expect(f.value.mediaAvailability).toBe('virtual_only');
  });
  it('F-A has 12 anchors, two chapters, full independent tracks plus auxiliary representations',()=>{
    const f=raw(),m=f.manifest;
    expect(m.anchors).toHaveLength(12);expect(m.structures.filter(s=>s.kind==='chapter')).toHaveLength(2);
    expect(m.tracks.map(t=>t.role)).toEqual(['target_full','native_full']);
    expect(m.representations.filter(r=>r.role==='target_full')).toHaveLength(4);
    expect(m.representations.filter(r=>r.role==='native_full')).toHaveLength(4);
    expect(m.representations.filter(r=>r.kind==='summary')).toHaveLength(4);
    expect(m.representations.some(r=>r.role==='target_full'&&r.spans.filter(s=>s.range.start===1&&s.range.end===2).length===2)).toBe(true);
    expect(m.assets.find(a=>a.representationId==='target_full-full-0-3')?.durationMs).toBe(9000);
  });
  it('phrase fixture preserves sentence count independently of anchor count',()=>{
    const m=raw('F-A-phrase').manifest;
    expect(m.anchors).toHaveLength(13);expect(m.structures.filter(s=>s.kind==='sentence')).toHaveLength(12);
    expect(m.structures.find(s=>s.id==='sentence-0')?.range).toEqual({contentVersionId:'fa-phrase-cv1',start:0,end:2});
  });
  it('unaligned variant has many-to-one target mapping, explicit unavailable boundary and missing auxiliary asset',()=>{
    const m=raw('F-A-unaligned').manifest;
    expect(m.representations.some(r=>r.role==='target_full'&&r.spans.some(s=>s.range.start===3&&s.range.end===5))).toBe(true);
    expect(m.assets.some(a=>a.boundaries.some(b=>b.ordinal===4&&b.status==='unavailable'))).toBe(true);
    expect(m.assets.some(a=>a.representationId==='native_support-simplified-4-5')).toBe(false);
  });
  it('loads by chapter window without returning other chapter anchors',async()=>{
    const f=await loadFixture(raw());if(!f.ok)throw Error(f.error.code);
    const repo=new FixtureRepository(f.value),result=await repo.getWindow({contentVersionId:'fa-cv1',start:6,end:12});
    expect(result.ok).toBe(true);if(result.ok)expect(result.value.anchors.map(a=>a.ordinal)).toEqual([6,7,8,9,10,11]);
  });
  it('pages chapter index without requiring full-book scheduling',async()=>{
    const f=await loadFixture(raw());if(!f.ok)throw Error(f.error.code);
    const repo=new FixtureRepository(f.value),first=await repo.getChapterIndex('fa-cv1',1);
    expect(first.ok).toBe(true);if(!first.ok)throw Error(first.error.code);
    expect(first.value.entries.map(e=>e.chapterId)).toEqual(['chapter-0']);
    const second=await repo.getChapterIndex('fa-cv1',1,first.value.nextCursor);
    expect(second.ok).toBe(true);if(second.ok){expect(second.value.entries.map(e=>e.chapterId)).toEqual(['chapter-1']);expect(second.value.nextCursor).toBeUndefined();}
    expect((await repo.getChapterIndex('fa-cv1',0)).ok).toBe(false);
  });
  it('rejects missing full coverage or summary pretending to be full',()=>{
    const m=raw().manifest;
    expect(validateManifest({...m,representations:m.representations.filter(r=>r.id!=='native_full-full-0-3')}).ok).toBe(false);
    expect(validateManifest({...m,representations:m.representations.map(r=>r.kind==='summary'?{...r,coverageKind:'full'}:r)}).ok).toBe(false);
  });
  it('rejects duplicate anchors and bad asset provenance/unknown boundary timestamps',()=>{
    const m=raw().manifest;
    expect(validateManifest({...m,anchors:m.anchors.map((a,i)=>i===1?{...a,id:m.anchors[0]!.id}:a)}).ok).toBe(false);
    expect(validateManifest({...m,assets:m.assets.map((a,i)=>i===0?{...a,textDigest:'sha256:'+'0'.repeat(64)}:a)}).ok).toBe(false);
    expect(validateManifest({...m,assets:m.assets.map((a,i)=>i===0?{...a,boundaries:a.boundaries.map((b,j)=>j===1?{...b,status:'unavailable'}:b)}:a)}).ok).toBe(false);
  });
  it('rejects future context and source/representation tampering',async()=>{
    const f=raw(),m=f.manifest;
    expect(validateManifest({...m,representations:m.representations.map(r=>r.kind==='summary'&&r.range.start===0?{...r,contextRanges:[{contentVersionId:'fa-cv1',start:3,end:6}]}:r)}).ok).toBe(false);
    const invalid=await loadFixture({...f,texts:{...f.texts,'source-text':'tampered'}});
    expect(invalid.ok).toBe(false);if(!invalid.ok)expect(invalid.error.code).toBe('SOURCE_DIGEST_MISMATCH');
  });
});
