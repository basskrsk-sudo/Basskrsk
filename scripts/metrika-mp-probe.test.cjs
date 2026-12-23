'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {buildRequest,probe,COUNTER,ENDPOINT,PAGE}=require('./metrika-mp-probe.cjs');
const token='synthetic-secret-not-real';
const cid='1710232430899999999';
test('exactly one documented POST with only fixed synthetic pageview parameters',async()=>{
 let calls=0;
 const r=await probe({token,cid,confirmed:true,fetchImpl:async(url,opt)=>{
  calls++;
  assert.equal(url,ENDPOINT);
  assert.equal(opt.method,'POST');
  assert.equal(opt.redirect,'error');
  assert.equal(opt.credentials,'omit');
  assert.ok(opt.signal instanceof AbortSignal);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(opt.body)),{
   tid:COUNTER,cid,t:'pageview',dl:PAGE,dr:'https://xn--80adktilqfjfx.xn--p1ai/',dt:'HM synthetic transport probe',ms:token});
  assert.ok(!url.includes(token));
  return new Response('<!-- OK -->',{status:200});
 }});
 assert.equal(calls,1);
 assert.deepEqual(r,{ok:true,result:'accepted',http:200});
 assert.doesNotMatch(JSON.stringify(r),/synthetic-secret/);
});
test('no explicit confirmation or invalid secret means zero network calls',async()=>{
 const fetchImpl=()=>assert.fail('unexpected network request');
 for(const args of [{token},{confirmed:true},{token:'bad',confirmed:true}]){
  const r=await probe({...args,fetchImpl});
  assert.equal(r.ok,false);
 }
});
test('invalid input, provider errors, oversized replies and network failures never expose credentials',async()=>{
 assert.throws(()=>buildRequest(token,'customer-id'));
 for(const [response,result] of [
  [()=>new Response('<!-- Measurement protocol is not enabled -->',{status:400}),'protocol_disabled'],
  [()=>new Response('<!-- Invalid measurement protocol token -->',{status:400}),'token_rejected'],
  [()=>new Response(token,{status:400}),'rejected'],
  [()=>new Response('wrong body',{status:200}),'acceptance_marker_missing'],
  [()=>new Response('x'.repeat(4097),{status:200}),'acceptance_marker_missing'],
  [()=>{throw Error(token);},'network_or_response_error'],
 ]){
  let calls=0;
  const r=await probe({token,confirmed:true,cid,fetchImpl:async()=>{calls++;return response();}});
  assert.equal(calls,1);
  assert.equal(r.ok,false);
  assert.equal(r.result,result);
  assert.doesNotMatch(JSON.stringify(r),/synthetic-secret/);
 }
});
