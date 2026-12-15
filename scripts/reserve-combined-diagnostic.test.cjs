'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHandler,ACTION}=require('./reserve-combined-diagnostic.cjs');
const sha='a'.repeat(64),env={RESERVE_COMBINED_DIAGNOSTIC:'1',RESERVE_COMBINED_DIAGNOSTIC_SHA256:sha};
test('private diagnostic rejects HTTP, timer, payment, and malformed events before observing',async()=>{
 let calls=0;
 const h=createHandler({env,inspect:async()=>{calls++;return {};}});
 for(const event of [null,{},[],{action:'reserve-auto-status'},{action:ACTION,httpMethod:'GET'},
  {httpMethod:'GET',path:'/q'},{messages:[]},{action:ACTION,extra:true},'bad',
  Buffer.alloc(257),JSON.stringify({action:ACTION,extra:'x'.repeat(300)})]){
  const r=await h(event);assert.equal(r.statusCode,403);
 }
 assert.equal(calls,0);
 const disabled=createHandler({env:{},inspect:async()=>assert.fail('unexpected observation')});
 assert.equal((await disabled({action:ACTION})).statusCode,503);
});
test('exact private action returns finite observation with bundle identity, never creates payment',async()=>{
 let calls=0,t=0;
 const h=createHandler({env,clock:()=>t,inspect:async()=>{calls++;t+=1500;return {decision:'keep_main'};}});
 for(const event of [{action:ACTION},JSON.stringify({action:ACTION}),Buffer.from(JSON.stringify({action:ACTION}))]){
  const r=await h(event);assert.equal(r.statusCode,200);
  assert.deepEqual(JSON.parse(r.body),{ok:true,diagnosticOnly:true,readOnly:true,paymentsCreated:0,bundleSha256:sha,durationMs:1500,observation:{decision:'keep_main'}});
 }
 assert.equal(calls,3);
});
test('exceptions and overlong observations fail closed without leaking error text',async()=>{
 const h=createHandler({env,inspect:async()=>{throw Error('private upstream text');}});
 const r=await h({action:ACTION});assert.equal(r.statusCode,503);
 assert.doesNotMatch(r.body,/private upstream text/);
 let t=0;
 const slow=createHandler({env,clock:()=>t,inspect:async()=>{t=60001;return {};}});
 assert.equal((await slow({action:ACTION})).statusCode,503);
});

test('warm-first diagnostic has explicit runtime profile and rejects unknown profiles',async()=>{
 const profile='warm-first-v1';
 const h=createHandler({env:{...env,RESERVE_COMBINED_DIAGNOSTIC_PROFILE:profile},clock:()=>0,inspect:async()=>({decision:'keep_main',warmFirst:true,combinedSkipped:false})});
 const r=await h({action:ACTION});
 assert.equal(r.statusCode,200);assert.equal(JSON.parse(r.body).profile,profile);
 assert.equal(JSON.parse(r.body).observation.warmFirst,true);
 const wrong=createHandler({env:{...env,RESERVE_COMBINED_DIAGNOSTIC_PROFILE:'unknown'},inspect:async()=>assert.fail('unexpected observation')});
 assert.equal((await wrong({action:ACTION})).statusCode,503);
});
