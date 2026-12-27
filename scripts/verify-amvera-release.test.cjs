'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {INPUTS,fingerprint,readFingerprint}=require('./release-fingerprint.cjs');
const {verify,DELAYS,get}=require('./verify-amvera-release.cjs');
const expected='a'.repeat(64),old='b'.repeat(64);
const live=hash=>({ok:true,fingerprint:hash,data:{status:'ok'}});
const ready=hash=>({ok:true,fingerprint:hash,data:{version:1,status:'ok',
 health:{status:'ok',checks:{database:'ok',storage:'ok'}},checkout:{status:'ok',code:'ok'}}});
test('fingerprint detects actual runtime bytes and ignores build-excluded files',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'hm-release-'));
 const put=(name,data)=>{const f=path.join(root,name);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,data);};
 try{
  for(const name of INPUTS)put(['server','public'].includes(name)?name+'/main.js':name,'same');
  const first=fingerprint(root);a.match(first,/^[a-f0-9]{64}$/);
  for(const extension of ['js','cjs','mjs'])put('server/check.test.'+extension,'ignored');
  put('public/docs/#U1234.pdf','ignored');
  a.equal(fingerprint(root),first);
  for(const extension of ['cjs','mjs']){
   put('server/runtime.'+extension,'live');a.notEqual(fingerprint(root),first);
   fs.unlinkSync(path.join(root,'server/runtime.'+extension));a.equal(fingerprint(root),first);
  }
  put('server/main.js','changed');a.notEqual(fingerprint(root),first);
  put('server/main.js','same');put('public/main.js','changed');a.notEqual(fingerprint(root),first);
  put('runtime-release.json',JSON.stringify({version:1,fingerprint:first}));
  a.equal(readFingerprint(root),first);
  put('runtime-release.json','bad');a.equal(readFingerprint(root),null);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('Docker exclusion rules and release fingerprint agree for all server test extensions',()=>{
 const rules=fs.readFileSync(path.join(__dirname,'..','.dockerignore'),'utf8').split(/\r?\n/);
 const {excluded}=require('./release-fingerprint.cjs');
 for(const extension of ['js','cjs','mjs']){
  a.ok(rules.includes('server/*.test.'+extension));
  a.equal(excluded('server/check.test.'+extension),true);
  a.equal(excluded('server/runtime.'+extension),false);
  a.equal(excluded('public/check.test.'+extension),false);
 }
});
test('old healthy build never triggers readiness check',async()=>{
 const paths=[];const s=await verify(expected,{wait:async()=>{},read:async route=>{paths.push(route);return live(old);}});
 a.equal(s.ready,false);a.equal(s.deployed,false);a.equal(s.liveRequests,DELAYS.length);
 a.deepEqual(paths,Array(DELAYS.length).fill('/api/live'));a.equal(s.readinessRequests,0);
 a.equal(s.healthyPreviousRevisionRequests,DELAYS.length);a.equal(s.unconfirmedLiveRequests,0);
});
test('one combined readiness request after expected revision answers',async()=>{
 let i=0;const paths=[];const s=await verify(expected,{wait:async()=>{},read:async route=>{
  paths.push(route);return route==='/api/live'?live(i++?expected:old):ready(expected);
 }});
 a.deepEqual(paths,['/api/live','/api/live','/api/qr-readiness']);
 a.equal(s.ready,true);a.equal(s.deployed,true);a.equal(s.paymentsCreated,0);a.equal(s.actualPaymentVerified,false);
});
test('readiness failure or differing revision cannot be verified',async()=>{
 for(const reply of [ready(old),{...ready(expected),data:{...ready(expected).data,checkout:{status:'degraded',code:'timeout'}}}]){
  const s=await verify(expected,{wait:async()=>{},read:async route=>route==='/api/live'?live(expected):reply});
  a.equal(s.deployed,true);a.equal(s.ready,false);a.equal(s.readinessRequests,1);
 }
});
test('fixed no-redirect GET; cacheable response never counts',async()=>{
 const fake=async(url,options)=>{
  a.equal(new URL(url).pathname,'/api/live');a.equal(options.method,'GET');a.equal(options.redirect,'error');
  return new Response('{"status":"ok"}',{headers:{'content-type':'application/json','cache-control':'no-store','x-hm-release-fingerprint':expected}});
 };
 a.deepEqual(await get('/api/live',fake),{...live(expected),code:'ok'});
 await a.rejects(get('/api/orders',fake));
 const bad=await get('/api/live',async()=>new Response('{"status":"ok"}',{headers:{'content-type':'application/json','x-hm-release-fingerprint':expected}}));
 a.equal(bad.ok,false);
});

test('cold image build gets a bounded 15 minute window without repeated readiness queries',async()=>{
 a.equal(DELAYS.reduce((n,x)=>n+x,0),900);
 a.equal(DELAYS.length,16);
 let elapsed=0,probes=0;
 const result=await verify(expected,{wait:async ms=>{elapsed+=ms;},read:async route=>{
  if(route==='/api/qr-readiness')return ready(expected);
  return live(++probes===DELAYS.length?expected:old);
 }});
 a.equal(elapsed,900000);a.equal(result.liveRequests,16);a.equal(result.readinessRequests,1);a.equal(result.ready,true);
 a.equal(result.healthyPreviousRevisionRequests,15);
});
test('transport failures are not reported as healthy previous revision responses',async()=>{
 const s=await verify(expected,{delays:[0,0],wait:async()=>{},read:async()=>({ok:false,code:'transport_unconfirmed'})});
 a.equal(s.ready,false);a.equal(s.deployed,false);a.equal(s.unconfirmedLiveRequests,2);a.equal(s.healthyPreviousRevisionRequests,0);a.equal(s.readinessRequests,0);
});
