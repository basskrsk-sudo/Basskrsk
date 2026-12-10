'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {attach,inspectOriginal,restoreOriginal,snapshot,HOOK,TYPES,PRIMARY,makeAPI,createHandler}=require('./reserve-native-max-attach.cjs');
const primary='https://тайга-корм.рф/api/max/webhook';
const required=['bot_started','message_callback','message_created','message_removed'];
const primarySecret='test-primary-secret';
const reserveSecret='a'.repeat(64);
function fixture({replace=false,ambiguous=false,unknown=false,wrongTypes=false,existing=false,primaryGuard=true,reserveGuard=true,restoreFailure=false}={}){
 let state=new Map([[primary,required],...(existing?[[HOOK,TYPES]]:[]),...(unknown?[['https://unknown.example/hook',null]]:[])]);
 const writes=[];
 const api=async(method,payload)=>{
   if(method==='GET')return {subscriptions:[...state].map(([url,update_types])=>({url,update_types}))};
   writes.push({method,url:payload.url});
   if(method==='POST'&&payload.url===HOOK){
     if(replace)state.delete(primary);
     state.set(HOOK,wrongTypes?['message_created']:payload.update_types);
     if(ambiguous)throw Error('timeout');
   }else if(method==='POST'&&payload.url===primary){
     if(restoreFailure)throw Error('unavailable');
     if(replace)state.delete(HOOK);
     state.set(primary,payload.update_types||null);
   }else if(method==='DELETE'){
     assert.equal(payload.url,HOOK);
     state.delete(HOOK);
   }
   return {success:true};
 };
 return {api,writes,state:()=>state,args:{api,verifyIdentity:async()=>true,verifyPrimary:async(u,s)=>u===primary&&s===primarySecret&&primaryGuard,verifyReserve:async s=>s===reserveSecret&&reserveGuard,primarySecret,reserveSecret}};
}
test('preflight captures exact primary with no mutations, parallel attach preserves all original event types',async()=>{
 const f=fixture();
 const p=await inspectOriginal(f.args);
 assert.deepEqual(p.original,{primary,types:required});assert.equal(p.alreadyAttached,false);assert.equal(f.writes.length,0);
 const r=await attach({...f.args,original:p.original});
 assert.equal(r.ok,true);assert.equal(r.primaryPreserved,true);assert.equal(r.manualRegistered,true);
 assert.deepEqual(f.writes,[{method:'POST',url:HOOK}]);
 assert.deepEqual(f.state().get(primary),required);
 assert.deepEqual(f.state().get(HOOK),TYPES);
 assert.equal(r.modeChanged,false);assert.equal(r.realPayments,0);assert.equal(r.realMessages,0);
});
test('existing verified parallel subscription is idempotent',async()=>{
 const f=fixture({existing:true});
 const r=await attach(f.args);
 assert.equal(r.ok,true);assert.equal(r.alreadyAttached,true);assert.equal(f.writes.length,0);
});
test('provider replacement restores the exact original primary and removes only the candidate',async()=>{
 const f=fixture({replace:true});
 const r=await attach(f.args);
 assert.equal(r.ok,false);assert.equal(r.rolledBack,true);assert.equal(r.primaryPreserved,true);
 assert.deepEqual([...f.state()],[[primary,required]]);
 assert.equal(f.writes.some(w=>w.method==='DELETE'&&w.url===primary),false);
});
test('ambiguous successful POST is reconciled, not replayed',async()=>{
 const f=fixture({ambiguous:true});
 assert.equal((await attach(f.args)).ok,true);
 assert.equal(f.writes.length,1);
});
test('wrong candidate events roll back without deleting primary',async()=>{
 const f=fixture({wrongTypes:true});
 const r=await attach(f.args);
 assert.equal(r.ok,false);assert.equal(r.rolledBack,true);assert.equal(r.rollbackRequired,false);
 assert.deepEqual(f.writes,[{method:'POST',url:HOOK},{method:'DELETE',url:HOOK}]);
});
test('unknown subscriptions, missing primary guard, bad receiver or changed snapshot block writes',async()=>{
 for(const opts of [{unknown:true},{primaryGuard:false},{reserveGuard:false}]){
   const f=fixture(opts);
   assert.equal((await attach(f.args)).ok,false);
   assert.equal(f.writes.length,0);
 }
 const f=fixture();
 const r=await attach({...f.args,original:{primary,types:null}});
 assert.equal(r.ok,false);assert.equal(f.writes.length,0);
});
test('failed recovery is never reported as safe',async()=>{
 const f=fixture({replace:true,restoreFailure:true});
 const r=await attach(f.args);
 assert.equal(r.ok,false);assert.equal(r.rollbackRequired,true);assert.equal(r.primaryPreserved,false);
});
test('explicit recovery uses saved original and does not touch unknown subscriptions',async()=>{
 const f=fixture({existing:true});
 assert.equal(await restoreOriginal({...f.args,original:{primary,types:required}}),true);
 assert.deepEqual(f.writes,[{method:'DELETE',url:HOOK}]);
 const g=fixture({unknown:true});
 await assert.rejects(restoreOriginal({...g.args,original:{primary,types:required}}));
 assert.equal(g.writes.length,0);
});
test('HTTP transport guards forbid arbitrary destination or primary deletion',async()=>{
 const api=makeAPI('fake-token',async()=>{throw Error('network must not be used');});
 await assert.rejects(api('DELETE',{url:primary}),/delete_guard/);
 await assert.rejects(api('POST',{url:'https://unknown.example',secret:primarySecret}),/url_guard/);
 await assert.rejects(api('PATCH'),/method_guard/);
 assert.throws(()=>snapshot({subscriptions:[{url:primary},{url:primary}]}));
});
test('private handler rejects absent or expired configuration',async()=>{
 const result=await createHandler({env:{},transport:async()=>{throw Error('must not fetch');}})({action:'reserve-native-max-attach',primarySecret});
 assert.equal(result.statusCode,503);
 assert.equal(JSON.parse(result.body).stage,'guard');
});


test('preflight distinguishes primary and reserve webhook failures without writes',async()=>{
 const p=fixture({primaryGuard:false});
 await assert.rejects(inspectOriginal(p.args),/primary_guard_failed/);
 assert.equal(p.writes.length,0);
 const r=fixture({reserveGuard:false});
 await assert.rejects(inspectOriginal(r.args),/reserve_guard_failed/);
 assert.equal(r.writes.length,0);
});
