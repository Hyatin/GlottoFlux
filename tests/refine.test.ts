import {test,expect} from 'vitest'
import type {Book} from '@glottoflux/core'
import {partition} from '@glottoflux/core'
import {standard,displaySettings,type Step} from '@glottoflux/contracts'
import fa from '../fixtures/F-A.json'
import {reference,clock,seconds,display} from '../apps/web/src/reference.ts'
const b=fa.manifest as Book
const r=partition(b,0,{kind:'chapter'})
test('FR01–03 chapter boundaries',()=>{
 const a=reference(b,r)
 expect(a.timed).toBe(true)
 expect(a.locate(a.total)).toBeLessThan(r.end)
 for(const x of a.at.slice(0,-1))expect(a.locate(a.time(x))).toBe(x)
 expect(clock(5070000)).toBe('1:24:30')
})
test('FR09 missing asset',()=>expect(reference({...b,assets:[]},r).timed).toBe(false))
test('FR20/21 decimals',()=>{
 for(const n of [0,1,100,250,375,500,1000,2500,59999,60000])expect(seconds(String(n/1000))).toBe(n)
 expect(seconds('')).toBeUndefined()
 expect(seconds('0,375')).toBe(375)
 for(const s of ['0.0001','60.001','-1','abc',' '])expect(()=>seconds(s)).toThrow()
})
test('FR24–27 captions',()=>{
 const step:Step={selector:{role:'target_full'},count:2,id:'s0'}
 expect([0,1].map(n=>display(step,n,'first',2,false).native)).toEqual([false,true])
 expect(display({...step,selector:{role:'native_support',supportKind:'summary'}},0,'native',2,false).native).toBe(true)
 expect(display({...step,display:'none'},0,'always',1,true).native).toBe(false)
 expect(display({...step,display:'tap'},0,'always',1,false).native).toBe(false)
})
test('FR29/30 settings allowlist',()=>{
 expect(()=>displaySettings({...standard,text:'reject'})).toThrow()
 expect(()=>displaySettings({...standard,minus:0})).toThrow()
 expect(displaySettings(standard)).toEqual(standard)
})
