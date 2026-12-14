'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {observe,PROBES,probe,probeCombined,COMBINED_ROUTE}=require('./reserve-health-observer.cjs');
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
