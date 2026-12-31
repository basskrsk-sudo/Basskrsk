'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {Readable}=require('node:stream');
const {PROBES,COMBINED_ROUTE}=require('./reserve-health-observer.cjs');
const {ORIGIN,MAIN_HOST,MAIN_IP,AUTHORITIES,createOriginTransport,observeIndependent,recoveryRelease,inspectDirect}=require('./reserve-origin-observer.cjs');
const form='<html>Резервная оплата<form action="/pay"><select name="point"></select></form></html>';
const health={status:'ok',checks:{database:'ok',storage:'ok'}};
const checkout={status:'ok',code:'ok'};
const combined={version:1,status:'ok',health,checkout};
function fixture(respond){
 const calls=[];
 const request=(opts,cb)=>{
  calls.push(opts);
  const req=new EventEmitter();
  req.destroy=()=>{};
  req.end=()=>queueMicrotask(()=>{
   const value=respond(opts);
   if(value instanceof Error){req.emit('error',value);return;}
   const [status,body,headers]=value;
   const res=Readable.from([Buffer.from(body)]);
   res.statusCode=status;res.headers=headers||{};
   cb(res);
  });
  return req;
 };
 return {calls,request};
}
const json=value=>JSON.stringify(value);
const opts=()=>({method:'GET',redirect:'error',signal:AbortSignal.timeout(1000)});
test('direct candidate pins TLS SNI and canonical HTTP Host; healthy warm-first still three GETs',async()=>{
 const f=fixture(o=>[200,json(o.path==='/api/live'?{status:'ok'}:combined)]);
 let reserveCalls=0;
 const r=await observeIndependent({request:f.request,reserveFetch:async(url,o)=>{
  reserveCalls++;assert.equal(url,PROBES[3][1]);assert.equal(o.method,'GET');return new Response(form);
 }});
 assert.equal(r.decision,'keep_main');assert.equal(r.origin,ORIGIN);
 assert.equal(r.customerReachabilityVerified,false);assert.equal(r.activationAllowed,false);
 assert.equal(reserveCalls,1);assert.deepEqual(f.calls.map(o=>o.path),['/api/live','/api/qr-readiness']);
 for(const o of f.calls){
  assert.equal(o.hostname,ORIGIN);assert.equal(o.servername,ORIGIN);assert.equal(o.rejectUnauthorized,true);
  assert.equal(o.headers.Host,MAIN_HOST);assert.equal(o.headers.Authorization,undefined);assert.equal(o.agent,false);
 }
});
test('transport blocks arbitrary URLs, writes, redirects and oversized responses',async()=>{
 const f=fixture(o=>[302,'redirect',{location:'https://example.com'}]);
 const transport=createOriginTransport({request:f.request,reserveFetch:async()=>assert.fail('unexpected reserve')});
 await assert.rejects(transport('https://example.com/api/live',opts()));
 await assert.rejects(transport(PROBES[0][1],{...opts(),method:'POST'}));
 await assert.rejects(transport(PROBES[0][1],{...opts(),redirect:'follow'}));
 assert.equal(f.calls.length,0);
 await assert.rejects(transport(PROBES[0][1],opts()));
 assert.equal(f.calls.length,1);
 const big=fixture(()=>[200,'x'.repeat(140000)]);
 await assert.rejects(createOriginTransport({request:big.request})(COMBINED_ROUTE,opts()));
});
test('direct failure still requires independent confirmation and does not change route',async()=>{
 const f=fixture(()=>new Error('private upstream text'));
 const r=await observeIndependent({request:f.request,reserveFetch:async()=>new Response(form),sleep:async()=>{}});
 assert.equal(r.decision,'candidate_reserve');assert.equal(r.activationAllowed,false);
 assert.equal(r.dns_changed,false);assert.doesNotMatch(json(r),/private upstream text/);
 assert.equal(f.calls.filter(x=>x.path==='/api/live').length,3);
 assert.equal(f.calls.some(x=>x.path==='/api/qr-readiness'),false);
});
function evidence(){
 const now=1000000,revision=5;
 return {now,revision,originSamples:[360000,180000,3000].map(age=>({at:now-age,origin:ORIGIN,
  decision:'keep_main',main_classification:'healthy',combinedFallback:false})),
  dns:{revision,publicationRevision:revision,state:'active',at:now-2000,
   protectedRecordsUnchanged:true,extraAddressingAbsent:true,recursiveA:[MAIN_IP],
   authorities:Object.fromEntries(AUTHORITIES.map(ns=>[ns,[MAIN_IP]]))},
  publicCheckout:{revision,at:now-1000,host:MAIN_HOST,tls:true,http:200,redirect:false,checkoutReady:true}};
}
test('candidate return requires origin, published DNS and fresh canonical checkout in order',()=>{
 const e=evidence();
 assert.deepEqual(recoveryRelease(e),{decision:'candidate_main',routeChanged:false,applyAllowed:false});
 for(const change of [
  x=>x.originSamples.pop(),x=>x.originSamples[1].origin=MAIN_HOST,
  x=>x.originSamples[0].combinedFallback=true,x=>x.originSamples[2].at=x.now-180000,
  x=>x.dns.recursiveA=['82.148.241.230'],x=>delete x.dns.authorities[AUTHORITIES[2]],
  x=>x.dns.publicationRevision=4,x=>x.dns.protectedRecordsUnchanged=false,
  x=>x.dns.at=x.now-4000,x=>x.dns.extraAddressingAbsent=false,
  x=>x.publicCheckout.redirect=true,x=>x.publicCheckout.tls=false,
  x=>x.publicCheckout.at=x.now-2500,x=>x.publicCheckout.revision=4,
  x=>x.publicCheckout.checkoutReady=false
 ]){
  const bad=evidence();change(bad);
  const r=recoveryRelease(bad);assert.equal(r.decision,'hold');assert.equal(r.applyAllowed,false);
 }
});

test('one-shot Node diagnostic uses exactly four serial fixed origin GETs, no reserve requests or activation',async()=>{
 const bodies={'/api/live':{status:'ok'},'/api/health':health,
  '/api/checkout-health':checkout,'/api/qr-readiness':combined};
 const f=fixture(o=>[200,json(bodies[o.path])]);
 const r=await inspectDirect({request:f.request});
 assert.deepEqual(f.calls.map(o=>o.path),Object.keys(bodies));
 assert.ok(f.calls.every(o=>o.hostname===ORIGIN&&o.servername===ORIGIN&&o.headers.Host===MAIN_HOST&&o.rejectUnauthorized===true));
 assert.equal(r.all_routes_confirmed,true);
 assert.equal(r.transport,'node_https_candidate');
 assert.equal(r.running_monitor_origin_changed,false);
 assert.equal(r.recovery_sample_verified,false);
 assert.equal(r.activation_allowed,false);
 assert.equal(r.yandex_requests,0);
 for(const failedPath of Object.keys(bodies)){
  const g=fixture(o=>o.path===failedPath?[302,'redirect',{location:'https://example.com'}]:[200,json(bodies[o.path])]);
  const bad=await inspectDirect({request:g.request});
  assert.equal(g.calls.length,4);
  assert.equal(bad.all_routes_confirmed,false);
  assert.equal(bad.recovery_sample_verified,false);
 }
});
