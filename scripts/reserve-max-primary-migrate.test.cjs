'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {operations,apiFor,OLD,NEW,HOOK,TYPES,createHandler}=require('./reserve-max-primary-migrate.cjs');
const types=['bot_started','message_callback','message_created','message_removed'];
const source={primary:OLD,types};
function fixture({fail=false,guard=false,unknown=false,replace=false,deleteFails=false,ambiguous=false}={}){
 const state=new Map([[OLD,types],[HOOK,TYPES],...(unknown?[['https://other.invalid/',null]]:[])]);
 const writes=[];
 const api=async(method,p)=>{
   if(method==='GET')return {subscriptions:[...state].map(([url,update_types])=>({url,update_types}))};
   writes.push([method,p.url]);
   if(method==='DELETE'){assert.notEqual(p.url,HOOK);if(!deleteFails)state.delete(p.url);}
   else{if(p.url===NEW&&replace)state.delete(HOOK);if(p.url!==NEW||!fail)state.set(p.url,p.update_types||null);}
   if(ambiguous)throw Error('lost');
 };
 return {state,writes,ops:operations({api,verifyIdentity:async()=>true,verifyPrimary:async()=>!guard,verifyReserve:async()=>true,primarySecret:'primary-test-secret',reserveSecret:'a'.repeat(64)})};
}
test('exact preflight then migration preserves control and types without overlap',async()=>{
 const f=fixture();assert.deepEqual(await f.ops.preflight(),{ok:true,already:false,original:source});
 assert.deepEqual(f.writes,[]);assert.equal((await f.ops.migrate(source)).ok,true);
 assert.deepEqual(f.writes,[['DELETE',OLD],['POST',NEW]]);
 assert.deepEqual(f.state.get(NEW),types);assert.deepEqual(f.state.get(HOOK),TYPES);
 assert.equal((await f.ops.preflight()).already,true);assert.equal((await f.ops.reconcile(source)).ok,true);
});
test('failed registration or provider replacing control restores exact original',async()=>{
 for(const opts of [{fail:true},{replace:true}]){
   const f=fixture(opts),r=await f.ops.migrate(source);
   assert.equal(r.ok,false);assert.equal(r.restored,true);assert.equal(f.state.has(NEW),false);
   assert.deepEqual(f.state.get(OLD),types);assert.deepEqual(f.state.get(HOOK),TYPES);
 }
});
test('ambiguous writes use readback and are not replayed',async()=>{
 const f=fixture({ambiguous:true});assert.equal((await f.ops.migrate(source)).ok,true);assert.equal(f.writes.length,2);
});
test('unconfirmed deletion never registers second primary',async()=>{
 const f=fixture({deleteFails:true});assert.equal((await f.ops.migrate(source)).restored,true);assert.deepEqual(f.writes,[['DELETE',OLD]]);
});
test('unknown inventory, bad receiver or changed expected events block writes',async()=>{
 for(const opts of [{unknown:true},{guard:true}]){const f=fixture(opts);assert.equal((await f.ops.migrate(source)).attempted,false);assert.deepEqual(f.writes,[]);}
 const f=fixture();assert.equal((await f.ops.migrate({primary:OLD,types:null})).attempted,false);assert.deepEqual(f.writes,[]);
});
test('ambiguous invocation can recover missing old primary without deleting reserve',async()=>{
 const f=fixture();f.state.delete(OLD);assert.equal((await f.ops.reconcile(source)).restored,true);assert.deepEqual(f.writes,[['POST',OLD]]);
});
test('forbid deletion of independent hook and unknown URLs; reject missing private config',async()=>{
 const api=apiFor('fake-token',async()=>{throw Error('unexpected network');});
 await assert.rejects(api('DELETE',{url:HOOK}),/migration_guard/);await assert.rejects(api('DELETE',{url:'https://other.invalid/'}),/migration_guard/);
 assert.equal((await createHandler({env:{}})({action:'preflight',primarySecret:'secret'})).statusCode,503);
});

test('preflight identifies each failing receiver without mutation',async()=>{
 for(const [stage,which] of [['old_receiver_unconfirmed',OLD],['new_receiver_unconfirmed',NEW],['reserve_receiver_unconfirmed',HOOK]]){
   const f=fixture();
   const ops=operations({api:async(method,p)=>{assert.equal(method,'GET');return {subscriptions:[...f.state].map(([url,update_types])=>({url,update_types}))};},verifyIdentity:async()=>true,verifyPrimary:async u=>u!==which,verifyReserve:async()=>which!==HOOK,primarySecret:'primary-test-secret',reserveSecret:'a'.repeat(64)});
   await assert.rejects(ops.preflight(),new RegExp(stage));
 }
});
test('migration retries a transient read-only receiver failure once before a single mutation',async()=>{
 const state=new Map([[OLD,types],[HOOK,TYPES]]),writes=[],sleeps=[];let calls=0;
 const api=async(method,p)=>{
   if(method==='GET')return {subscriptions:[...state].map(([url,update_types])=>({url,update_types}))};
   writes.push([method,p.url]);
   if(method==='DELETE')state.delete(p.url);else state.set(p.url,p.update_types||null);
 };
 const ops=operations({api,verifyIdentity:async()=>true,verifyPrimary:async u=>u!==NEW||++calls>1,verifyReserve:async()=>true,primarySecret:'primary-test-secret',reserveSecret:'a'.repeat(64),sleep:async n=>sleeps.push(n)});
 assert.equal((await ops.migrate(source)).ok,true);
 assert.deepEqual(sleeps,[1200]);
 assert.deepEqual(writes,[['DELETE',OLD],['POST',NEW]]);
});
test('persistent receiver failure and identity mismatch never mutate subscriptions',async()=>{
 for(const mismatch of [false,true]){
   let checks=0;const sleeps=[];
   const ops=operations({api:async(method)=>{assert.equal(method,'GET');return {subscriptions:[{url:OLD,update_types:types},{url:HOOK,update_types:TYPES}]};},verifyIdentity:async()=>{checks++;return !mismatch;},verifyPrimary:async()=>false,verifyReserve:async()=>true,primarySecret:'primary-test-secret',reserveSecret:'a'.repeat(64),sleep:async n=>sleeps.push(n)});
   const r=await ops.migrate(source);
   assert.equal(r.attempted,false);
   assert.equal(r.stage,mismatch?'identity_mismatch':'old_receiver_unconfirmed');
   assert.equal(checks,mismatch?1:2);
   assert.deepEqual(sleeps,mismatch?[]:[1200]);
 }
});

test('reconciliation retries transient new receiver then accepts exact target without writes',async()=>{
 const state=new Map([[NEW,types],[HOOK,TYPES]]),writes=[],sleeps=[];let calls=0;
 const ops=operations({api:async(method,p)=>{if(method==='GET')return {subscriptions:[...state].map(([url,update_types])=>({url,update_types}))};writes.push([method,p.url]);},
 verifyIdentity:async()=>true,verifyPrimary:async u=>u!==NEW||++calls>1,verifyReserve:async()=>true,primarySecret:'primary-test-secret',reserveSecret:'a'.repeat(64),sleep:async n=>sleeps.push(n)});
 assert.deepEqual(await ops.reconcile(source),{ok:true,target:true,restored:false});
 assert.deepEqual(sleeps,[1200]);assert.deepEqual(writes,[]);
});
test('persistent new receiver failure after ambiguous migration uses guarded rollback',async()=>{
 const state=new Map([[NEW,types],[HOOK,TYPES]]),writes=[];
 const ops=operations({api:async(method,p)=>{if(method==='GET')return {subscriptions:[...state].map(([url,update_types])=>({url,update_types}))};writes.push([method,p.url]);if(method==='DELETE')state.delete(p.url);else state.set(p.url,p.update_types||null);},
 verifyIdentity:async()=>true,verifyPrimary:async u=>u!==NEW,verifyReserve:async()=>true,primarySecret:'primary-test-secret',reserveSecret:'a'.repeat(64),sleep:async()=>{}});
 assert.deepEqual(await ops.reconcile(source),{ok:false,target:false,restored:true});
 assert.deepEqual(writes,[['DELETE',NEW],['POST',OLD]]);
 assert.deepEqual(state.get(OLD),types);assert.deepEqual(state.get(HOOK),TYPES);
});
test('reconciliation refuses rollback when old or reserve receiver unavailable or inventory changes',async()=>{
 for(const failure of ['old','reserve','inventory']){
   const state=new Map([[NEW,types],[HOOK,TYPES]]);
   const ops=operations({api:async(method)=>{assert.equal(method,'GET');return {subscriptions:[...state].map(([url,update_types])=>({url,update_types}))};},
   verifyIdentity:async()=>true,verifyPrimary:async u=>{if(u===NEW){if(failure==='inventory')state.set(NEW,['bot_started','message_callback','message_created']);return false;}return failure!=='old';},
   verifyReserve:async()=>failure!=='reserve',primarySecret:'primary-test-secret',reserveSecret:'a'.repeat(64),sleep:async()=>{}});
   await assert.rejects(ops.reconcile(source),new RegExp(failure==='old'?'old_receiver_unconfirmed':failure==='reserve'?'reserve_receiver_unconfirmed':'inventory_changed'));
   assert.equal(state.has(OLD),false);assert.equal(state.has(HOOK),true);
 }
});
