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
