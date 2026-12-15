'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createCandidateHandler}=require('./reserve-integrated-candidate.cjs');
const {CATALOG_BUCKET}=require('./build-emergency-payment.cjs');
const env={RESERVE_INTEGRATED_CANDIDATE:'1',RESERVE_INTEGRATED_RUN:'integrated-aaaaaaaaaaaa-123-1',RESERVE_STAGE_ONLY:'1',EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',RESERVE_NOTIFICATION_OUTBOX:'1',RESERVE_CATALOG_BUCKET:CATALOG_BUCKET,RESERVE_INTEGRATED_EXPIRES:String(Date.now()+1800000),RESERVE_YDB_ENDPOINT:'grpcs://ydb.serverless.yandexcloud.net:2135',RESERVE_YDB_DATABASE:'/ru-central1/'+'a'.repeat(20)+'/etn61avdo771bma82st2',EMERGENCY_MAX_BOT_TOKEN:'test-token',EMERGENCY_MAX_CHAT_ID:'-701',EMERGENCY_MAX_PRIVATE_USER_ID:'702',EMERGENCY_MAX_PRIVATE_BOT_ID:'703'};
const cat={createdAt:new Date().toISOString(),points:[{id:'p1',name:'Salon',address:'',partners:[{id:'7',name:'Groomer'}],defaultPartner:'7',defaultSource:'auto_single'}],variants:[{id:'10',productId:'1',slug:'treat',name:'Treat',price:25000}]};
function fixture(failInsert=false){
 const rows=new Map([['paid:live-payment','untouched']]);
 let deletes=0,reads=0,identities=0,opens=0;
 const pool={withSessionRetry:fn=>fn({executeQuery:async(q,p)=>{
   if(q.includes('INSERT')){
     if(failInsert)throw Error('database outage');
     const pairs=p.$event?[[p.$event,p.$eventValue],[p.$pending,p.$pendingValue]]:[[p.$key,p.$value]];
     if(p.$requestValue)pairs.push([p.$request,p.$requestValue]);
     if(p.$receipt)pairs.push([p.$receipt,p.$receiptValue],[p.$receiptPending,p.$receiptPendingValue]);
     assert.ok(pairs.every(([k])=>k.startsWith('test:')));
     if(pairs.some(([k])=>rows.has(k)))throw Object.assign(Error('conflict'),{code:400120});
     for(const [k,v] of pairs)rows.set(k,v);
     if(q.includes('DELETE')){assert.ok(p.$request.startsWith('test:receipt-request:'));rows.delete(p.$request);}
     return {};
   }
   if(q.includes('DELETE')){for(const k of Object.values(p)){assert.ok(k.startsWith('test:'));rows.delete(k);}deletes++;return {};}
   if(q.includes('SELECT'))return {resultSets:[{rows:Object.values(p).filter(k=>rows.has(k)).map(k=>({k,v:rows.get(k)}))}]};
   throw Error('unexpected query');
 }})};
 const deps={env,loadCatalog:async()=>{reads++;return cat;},open:async()=>{opens++;return {pool,typed:{utf8:x=>x},decode:set=>set.rows};},verifyMax:async c=>{identities++;assert.deepEqual(c.privateIdentity,{user:'702',bot:'703'});return true;}};
 return {rows,deps,counts:()=>({deletes,reads,identities,opens})};
}
const action={action:'reserve-integrated-checkout',run:env.RESERVE_INTEGRATED_RUN};
test('real checkout orchestration through test-scoped repository, with retry, callback, return and cleanup',async()=>{
 const f=fixture(),r=await createCandidateHandler(f.deps)(action,{});
 assert.equal(r.statusCode,200,r.body);
 const result=JSON.parse(r.body);
 for(const key of ['ok','test','catalog','maxIdentity','qr','priceAndAdvisor','idempotent','callback','returnPage','journal','outboxRetry','receiptTask','receiptRetry','cleanup'])assert.equal(result[key],true,key);
 assert.equal(result.run,action.run);assert.equal(result.realPayments,0);assert.equal(result.realMessages,0);assert.equal(result.paymentsEnabled,false);
 assert.deepEqual([...f.rows.keys()],['paid:live-payment']);
 assert.equal(f.counts().identities,1);assert.ok(f.counts().reads>=5);
});
test('disabled, expired, secret-bearing or public invocation cannot reach catalog, MAX or database',async()=>{
 for(const delta of [{EMERGENCY_ENABLED:'1'},{RESERVE_INTEGRATED_EXPIRES:'0'},{RESERVE_INTEGRATED_RUN:undefined},{YOOKASSA_SECRET_KEY:'synthetic'},{RESERVE_NOTIFICATION_OUTBOX:'0'},{EMERGENCY_MAX_PRIVATE_USER_ID:undefined}]){
   const f=fixture(),r=await createCandidateHandler({...f.deps,env:{...env,...delta}})(action,{});
   assert.equal(r.statusCode,503);
   assert.deepEqual(f.counts(),{deletes:0,reads:0,identities:0,opens:0});
 }
 const f=fixture(),h=createCandidateHandler(f.deps);
 for(const input of [{...action,httpMethod:'POST'}, {...action,body:'{}'}, {...action,run:'integrated-aaaaaaaaaaaa-123-2'}, {action:'reserve-integrated-checkout'}, {action:'reserve-test-create'}])assert.equal((await h(input,{})).statusCode,400);
 assert.equal(f.counts().reads,0);
});
test('unverified MAX identity stops before database and attempt outage stops before simulated payment',async()=>{
 const f=fixture(),r=await createCandidateHandler({...f.deps,verifyMax:async()=>false})(action,{});
 assert.equal(JSON.parse(r.body).stage,'max_identity');assert.equal(f.counts().opens,0);
 const g=fixture(true),out=await createCandidateHandler(g.deps)(action,{});
 const b=JSON.parse(out.body);assert.equal(out.statusCode,503);assert.equal(b.stage,'attempt');assert.equal(b.priceAndAdvisor,false);assert.equal(b.cleanup,true);
 assert.deepEqual([...g.rows.keys()],['paid:live-payment']);
});
