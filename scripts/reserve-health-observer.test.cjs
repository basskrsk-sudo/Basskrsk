'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {observe,PROBES,probe,probeCombined,COMBINED_ROUTE,observeCombined,observeWarmFirst}=require('./reserve-health-observer.cjs');
const form='<html><h1>Резервная оплата</h1><form action="/pay"><select name="point"></select></form></html>';
const healthy={live:{status:'ok'},health:{status:'ok',checks:{database:'ok',storage:'ok'}},checkout:{status:'ok',code:'ok'},reserve:form};
function fixture(rounds){
 let count=0;const calls=[];
 return {calls,fetchImpl:async(url,options)=>{
  const name=PROBES.find(p=>p[1]===url)?.[0];
  assert.ok(name,'unexpected destination');
  assert.equal(options.method,'GET');assert.equal(options.redirect,'error');
  const round=rounds[Math.min(Math.floor(count++/4),rounds.length-1)];
  calls.push(name);
  const item=round[name];
  if(item instanceof Error)throw item;
  const [status,value]=Array.isArray(item)?item:[200,item];
  return new Response(typeof value==='string'?value:JSON.stringify(value),{status});
 }};
}
const timeout=Object.assign(new Error('private upstream text'),{name:'TimeoutError'});
const outage={live:timeout,health:timeout,checkout:timeout,reserve:form};
const broken={...healthy,health:[503,{status:'degraded',checks:{database:'error',storage:'ok'}}],checkout:[503,{status:'degraded',code:'db_read_error'}]};
const run=async rounds=>{
 const f=fixture(rounds);let retries=0;
 const r=await observe({...f,sleep:async()=>{retries++;},now:()=>1700000000000});
 assert.equal(r.dns_changed,false);assert.equal(r.mode,'observe_only');
 assert.equal(r.reserve_form_only,true);
 return {r,retries,calls:f.calls};
};
test('healthy site is observed only once; no write, no credentials',async()=>{
 const {r,calls,retries}=await run([healthy]);
 assert.equal(r.decision,'keep_main');assert.equal(retries,0);assert.equal(calls.length,4);
});
test('confirmed total outage with visible reserve produces a candidate only',async()=>{
 const {r,retries,calls}=await run([outage,outage]);
 assert.equal(r.decision,'candidate_reserve');assert.equal(r.confirmation,'main_unreachable');
 assert.equal(retries,1);assert.equal(calls.length,8);
 assert.doesNotMatch(JSON.stringify(r),/private upstream text/);
});
test('recovery between probes never recommends switching',async()=>{
 const {r}=await run([outage,healthy]);assert.equal(r.decision,'hold');
});
test('storage and checkout both failing twice produces reserve candidate',async()=>{
 const {r}=await run([broken,broken]);assert.equal(r.decision,'candidate_reserve');assert.equal(r.main_classification,'main_storage_failure');
});
test('no stock, changed sample, or single checkout failure do not imply outage',async()=>{
 for(const data of [{status:'unverified',code:'no_stock'},{status:'unverified',code:'sample_changed'},{status:'degraded',code:'payment_not_configured'}]){
  const x={...healthy,checkout:[503,data]};const {r}=await run([x,x]);assert.equal(r.decision,'hold');
 }
});
test('test shop, unavailable reserve, or unexpected form blocks candidate',async()=>{
 for(const reserve of [form+'ТЕСТОВЫЙ МАГАЗИН',[503,'unavailable'],'<html>not ready</html>']){
  const x={...outage,reserve};const {r}=await run([x,x]);assert.equal(r.decision,'hold');
 }
});
test('oversized response is bounded and not returned',async()=>{
 const r=await probe(PROBES[3],{fetchImpl:async()=>new Response('x'.repeat(140000))});
 assert.equal(r.state,'unknown');assert.equal(r.code,'request_failed');
});


test('serial profile never overlaps SQLite-backed requests; first success still uses only four GETs',async()=>{
 let active=0,peak=0;const calls=[];
 const r=await observe({serialReads:true,fetchImpl:async(url)=>{
  const name=PROBES.find(p=>p[1]===url)[0];calls.push(name);
  if(['health','checkout'].includes(name)){
   active++;peak=Math.max(peak,active);await new Promise(resolve=>setImmediate(resolve));active--;
  }
  return new Response(name==='reserve'?form:JSON.stringify(healthy[name]));
 }});
 assert.equal(peak,1);assert.equal(calls.length,4);assert.ok(calls.indexOf('health')<calls.indexOf('checkout'));assert.equal(r.decision,'keep_main');
});
test('serial timeout recovery preserves uncertainty and does not manufacture a healthy cycle',async()=>{
 const counts={};
 const r=await observe({serialReads:true,sleep:async()=>{},fetchImpl:async(url)=>{
  const name=PROBES.find(p=>p[1]===url)[0];counts[name]=(counts[name]||0)+1;
  if(['health','checkout'].includes(name)&&counts[name]===1)throw timeout;
  return new Response(name==='reserve'?form:JSON.stringify(healthy[name]));
 }});
 assert.equal(r.decision,'hold');assert.equal(r.confirmation,'healthy');assert.equal(r.first.health.code,'timeout');
});


test('combined candidate uses one fixed read-only request and preserves independent verdicts',async()=>{
 const good={version:1,status:'ok',health:healthy.health,checkout:healthy.checkout};
 const cases=[
  [200,good,'ok','ok'],
  [503,{...good,status:'degraded',health:broken.health[1]},'down','ok'],
  [503,{...good,status:'degraded',checkout:broken.checkout[1]},'ok','down'],
  [503,{...good,status:'degraded',health:broken.health[1],checkout:broken.checkout[1]},'down','down'],
  [503,{...good,status:'degraded',checkout:{status:'unverified',code:'no_stock'}},'ok','unknown']
 ];
 for(const [status,body,health,checkout] of cases){
  let requests=0;
  const result=await probeCombined({fetchImpl:async(url,options)=>{
   requests++;assert.equal(url,COMBINED_ROUTE);assert.equal(options.method,'GET');
   assert.equal(options.redirect,'error');assert.equal(options.cache,'no-store');
   assert.equal(options.headers.Authorization,undefined);assert.equal(options.body,undefined);
   return new Response(JSON.stringify({...body,private:'never return this'}),{status});
  }});
  assert.equal(requests,1);
  assert.equal(result.health.state,health);assert.equal(result.checkout.state,checkout);
  assert.doesNotMatch(JSON.stringify(result),/never return this/);
 }
});

test('combined transport, old server, and malformed envelopes remain unknown',async()=>{
 const good={version:1,status:'ok',health:healthy.health,checkout:healthy.checkout};
 for(const [status,body] of [
  [404,good],[502,good],[503,good],[200,{...good,version:2}],
  [200,{...good,health:{status:'ok',checks:{database:'error',storage:'ok'}}}],
  [503,{...good,status:'degraded',checkout:{status:'degraded',code:'ok'}}],
  [200,{...good,checkout:null}],[200,{...good,status:'other'}]
 ]){
  const r=await probeCombined({fetchImpl:async()=>new Response(JSON.stringify(body),{status})});
  assert.equal(r.health.state,'unknown');assert.equal(r.checkout.state,'unknown');
 }
 const failure=await probeCombined({fetchImpl:async()=>{throw timeout;}});
 assert.equal(failure.health.code,'timeout');assert.equal(failure.checkout.code,'timeout');
 assert.equal(failure.health.state,'unknown');assert.equal(failure.checkout.state,'unknown');
 const invalid=await probeCombined({fetchImpl:async()=>new Response('not json')});
 assert.equal(invalid.health.state,'unknown');assert.equal(invalid.checkout.state,'unknown');
 const oversized=await probeCombined({fetchImpl:async()=>new Response('x'.repeat(140000))});
 assert.equal(oversized.health.state,'unknown');assert.equal(oversized.checkout.state,'unknown');
});


function combinedFixture({initial=healthy,independent=[healthy],pairStatus=200,pairBody,firstLive,firstReserve}={}){
 const calls=[],counts={};
 const fetchImpl=async(url,options)=>{
  assert.equal(options.method,'GET');assert.equal(options.redirect,'error');
  const name=url===COMBINED_ROUTE?'combined':PROBES.find(p=>p[1]===url)?.[0];
  assert.ok(name,'unexpected route');calls.push(name);
  counts[name]=(counts[name]||0)+1;
  let item;
  if(name==='combined'){
   item=pairBody??[pairStatus,{version:1,status:'ok',health:initial.health,checkout:initial.checkout}];
  }else if(['live','reserve'].includes(name)&&counts[name]===1){
   item=(name==='live'?firstLive:firstReserve)??initial[name];
  }else{
   const i=counts[name]-(['live','reserve'].includes(name)?2:1);
   item=independent[Math.min(i,independent.length-1)][name];
  }
  if(item instanceof Error)throw item;
  const [status,value]=Array.isArray(item)?item:[200,item];
  return new Response(typeof value==='string'?value:JSON.stringify(value),{status});
 };
 return {fetchImpl,calls};
}
test('combined candidate healthy path uses three GETs and never runs independent scans',async()=>{
 const f=combinedFixture();let retries=0;
 const r=await observeCombined({...f,sleep:async()=>retries++});
 assert.equal(r.decision,'keep_main');assert.equal(r.combinedFallback,false);
 assert.equal(r.first.health.state,'ok');assert.equal(r.first.checkout.state,'ok');
 assert.deepEqual(f.calls.sort(),['combined','live','reserve']);assert.equal(retries,0);
});
test('failed combined shortcut followed by recovery remains uncertain',async()=>{
 for(const failure of [timeout,[404,{}],[503,{version:2}]]){
  const f=combinedFixture({pairBody:failure});
  const r=await observeCombined({...f,sleep:async()=>assert.fail('unnecessary independent retry')});
  assert.equal(r.decision,'hold');assert.equal(r.confirmation,'healthy');
  assert.equal(r.main_classification,'uncertain');assert.equal(r.combinedFallback,true);
  assert.equal(f.calls.length,7);assert.equal(r.second.health.state,'ok');
 }
});
test('shared transport failure cannot cause reserve without two agreeing independent failures',async()=>{
 const recovering=combinedFixture({pairBody:timeout,firstLive:timeout,independent:[outage,healthy]});
 const a=await observeCombined({...recovering,sleep:async()=>{}});
 assert.equal(a.decision,'hold');assert.equal(recovering.calls.length,11);
 const down=combinedFixture({pairBody:timeout,firstLive:timeout,independent:[outage,outage]});
 const b=await observeCombined({...down,sleep:async()=>{}});
 assert.equal(b.decision,'candidate_reserve');assert.equal(b.confirmation,'main_unreachable');
 assert.equal(down.calls.length,11);
 const storage=combinedFixture({pairBody:timeout,independent:[broken,broken]});
 const c=await observeCombined({...storage,sleep:async()=>{}});
 assert.equal(c.decision,'candidate_reserve');assert.equal(c.main_classification,'main_storage_failure');
});
test('a negative reserve observation cannot disappear after the independent fallback',async()=>{
 const f=combinedFixture({pairBody:timeout,firstReserve:[503,'unavailable'],independent:[outage,outage]});
 const r=await observeCombined({...f,sleep:async()=>{}});
 assert.equal(r.decision,'hold');assert.equal(r.first.reserve.state,'down');
 assert.equal(f.calls.length,11);
 const healthyMain=combinedFixture({firstReserve:[503,'unavailable']});
 const h=await observeCombined({...healthyMain,sleep:async()=>{}});
 assert.equal(h.decision,'keep_main');assert.equal(h.first.reserve.state,'down');
 assert.equal(healthyMain.calls.length,3);
});

test('warm-first candidate finishes liveness before combined readiness, keeps three GET healthy path',async()=>{
 const f=combinedFixture();let liveComplete=false;
 const r=await observeWarmFirst({fetchImpl:async(url,options)=>{
  if(url===COMBINED_ROUTE)assert.equal(liveComplete,true);
  const response=await f.fetchImpl(url,options);
  if(url===PROBES[0][1]){
   await new Promise(resolve=>setImmediate(resolve));liveComplete=true;
  }
  return response;
 },sleep:async()=>assert.fail('unnecessary second scan')});
 assert.equal(r.decision,'keep_main');assert.equal(r.warmFirst,true);
 assert.equal(r.combinedSkipped,false);assert.equal(r.combinedFallback,false);
 assert.equal(f.calls.length,3);assert.ok(f.calls.indexOf('live')<f.calls.indexOf('combined'));
});
test('warm-first liveness failure skips combined, requires two independent matching outage scans',async()=>{
 for(const [independent,wanted] of [[[outage,outage],'candidate_reserve'],[[outage,healthy],'hold'],[[healthy],'hold']]){
  const f=combinedFixture({firstLive:timeout,independent});
  const r=await observeWarmFirst({...f,sleep:async()=>{}});
  assert.equal(r.decision,wanted);assert.equal(r.combinedSkipped,true);
  assert.equal(f.calls.includes('combined'),false);assert.ok(f.calls.length<=10);
 }
});
test('warm-first cannot erase a failed initial reserve form or switch on recovered combined timeout',async()=>{
 const blocked=combinedFixture({firstLive:timeout,firstReserve:[503,'unavailable'],independent:[outage,outage]});
 const a=await observeWarmFirst({...blocked,sleep:async()=>{}});
 assert.equal(a.decision,'hold');assert.notEqual(a.first.reserve.state,'ok');
 const recovered=combinedFixture({pairBody:timeout,independent:[healthy]});
 const b=await observeWarmFirst({...recovered,sleep:async()=>{}});
 assert.equal(b.decision,'hold');assert.equal(b.combinedFallback,true);
 assert.equal(b.confirmation,'healthy');assert.equal(b.first.health.code,'timeout');
});
test('warm-first still requires independent storage and checkout evidence',async()=>{
 const f=combinedFixture({pairBody:timeout,independent:[broken,broken]});
 const r=await observeWarmFirst({...f,sleep:async()=>{}});
 assert.equal(r.decision,'candidate_reserve');assert.equal(r.confirmation,'main_storage_failure');
 assert.equal(f.calls.length,11);
});

test('v6 optimized fallback stops an already uncertain independent scan but never skips down confirmation',async()=>{
 const mixed={...healthy,checkout:[503,{}]};
 const f=combinedFixture({pairBody:[503,{}],independent:[mixed,outage]});
 const a=await observeWarmFirst({...f,stopOnUncertain:true,sleep:async()=>assert.fail('unnecessary second scan')});
 assert.equal(a.decision,'hold');assert.equal(a.main_classification,'uncertain');assert.equal(a.second,null);assert.equal(f.calls.length,7);
 const d=combinedFixture({pairBody:timeout,independent:[outage,outage]});
 let sleeps=0;const b=await observeWarmFirst({...d,stopOnUncertain:true,sleep:async()=>{sleeps++;}});
 assert.equal(b.decision,'candidate_reserve');assert.equal(b.confirmation,'main_unreachable');assert.equal(sleeps,1);assert.equal(d.calls.length,11);
 const negative=combinedFixture({pairBody:timeout,firstReserve:[503,'unavailable'],independent:[mixed,outage]});
 const n=await observeWarmFirst({...negative,stopOnUncertain:true,sleep:async()=>assert.fail('unexpected retry')});
 assert.equal(n.decision,'hold');assert.notEqual(n.first.reserve.state,'ok');
});

test('warm-first retries transient reserve timeout once',async()=>{
 const f=combinedFixture({firstReserve:timeout});const r=await observeWarmFirst({...f});
 assert.equal(r.decision,'keep_main');assert.equal(r.first.reserve.state,'ok');assert.equal(r.first.reserve.initialCode,'timeout');assert.equal(f.calls.length,4);
 const bad=combinedFixture({firstReserve:timeout,independent:[{...healthy,reserve:timeout}]});const b=await observeWarmFirst({...bad});assert.equal(b.first.reserve.state,'unknown');assert.equal(bad.calls.length,4);
});

test('storage probe degraded while checkout is healthy: no false reserve switch after repeat observation',async()=>{
 const mixed={...healthy,health:[503,{status:'degraded',checks:{database:'error',storage:'error'}}]};
 const {r}=await run([mixed,mixed]);
 assert.equal(r.decision,'hold');
 assert.equal(r.main_classification,'uncertain');
 assert.equal(r.first.checkout.code,'ok');
});
