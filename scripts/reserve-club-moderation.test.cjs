'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {MAX_VERSION,ledgerKey,sourceKey,createModerationRepository,createModeration}=require('./reserve-club-moderation.cjs');
const order='EM-'+'a'.repeat(32),paymentId='payment-123456',groups={telegram:'-101',max:'-102'};
function fixture(testNamespace=false){
 const rows=new Map(),calls=[];
 const key=sourceKey(paymentId,testNamespace);
 const source={key,paymentId,order,pointId:'salon-1',partnerId:'22',amount:'360.00',items:[['heart',1,36000]],catalogVersion:'a'.repeat(24),...(testNamespace?{test:true}:{})};
 rows.set(key,JSON.stringify({...source,email:'private@example.com',phone:'private'}));
 const pool={withSessionRetry:fn=>fn({executeQuery:async(q,p)=>{
   calls.push(q);
   if(q.includes('INSERT')){
     if(rows.has(p.$key))throw Object.assign(Error('conflict'),{code:400120});
     rows.set(p.$key,p.$value);return {};
   }
   if(q.includes('SELECT')){
     const selected=p.$key!==undefined?[p.$key].filter(k=>rows.has(k)):[...rows.keys()].filter(k=>k>=p.$start&&k<p.$end).sort().slice(0,Number(q.match(/LIMIT (\d+);$/)[1]));
     return {resultSets:[{rows:selected.map(k=>({k,v:rows.get(k)}))}]};
   }
   throw Error('unexpected query');
 }})};
 const repository=createModerationRepository(pool,{utf8:x=>x},set=>set.rows,{testNamespace});
 return {rows,source,key,calls,repository,make:(dest=groups)=>createModeration({repository,groups:dest,now:()=>1000000})};
}
test('exact paid event creates one durable sanitized draft, not a publication',async()=>{
 const f=fixture(),m=f.make();
 const results=await Promise.all(Array.from({length:6},()=>f.make().ensureDraft(paymentId)));
 assert.equal(results.filter(x=>x.created).length,1);
 const draft=(await m.get(order));
 assert.equal(draft.state,'pending');
 assert.equal(draft.source.amount,'360.00');
 assert.ok(draft.text.includes('360,00'));
 assert.ok(!JSON.stringify(draft).includes('private'));
 assert.equal(f.rows.size,2);
 assert.equal((await m.ensureDraft(paymentId)).draft.revision,draft.revision);
 assert.ok(f.calls.every(q=>q.includes('INSERT')||q.includes('SELECT')));
});
test('editing persists through restart and stale approval cannot publish the new text',async()=>{
 const f=fixture(),m=f.make(),initial=(await m.ensureDraft(paymentId)).draft;
 const edit=await m.decide(order,initial.revision,'edit','Updated message');
 assert.equal(edit.ok,true);assert.equal(edit.draft.state,'pending');
 assert.equal((await f.make().get(order)).text,'Updated message');
 assert.equal((await f.make().decide(order,initial.revision,'approve')).reason,'stale_revision');
 assert.equal((await f.make().decide(order,edit.draft.revision,'reject')).ok,true);
 assert.equal((await m.decide(order,edit.draft.revision,'approve')).reason,'already_decided');
});
test('concurrent approve and reject share one final decision',async()=>{
 const f=fixture(),d=(await f.make().ensureDraft(paymentId)).draft;
 const results=await Promise.all([f.make().decide(order,d.revision,'approve'),f.make().decide(order,d.revision,'reject')]);
 assert.equal(results.filter(r=>r.ok).length,1);
 assert.ok(['approved','rejected'].includes((await f.make().get(order)).state));
 assert.equal(f.rows.size,3);
});
test('a different payment for the same order cannot overwrite the draft',async()=>{
 const f=fixture(),m=f.make();
 await m.ensureDraft(paymentId);
 const second='payment-987654',key=sourceKey(second,false);
 f.rows.set(key,JSON.stringify({...f.source,paymentId:second,key}));
 await assert.rejects(m.ensureDraft(second),/order_source_conflict/);
 assert.equal((await m.get(order)).source.paymentId,paymentId);
});
test('rejects unknown, test, malformed, altered and mismatched payment sources',async()=>{
 const f=fixture(),m=f.make();
 await assert.rejects(m.ensureDraft('payment-unknown'),/invalid_paid_event/);
 for(const patch of [{test:true},{items:[]},{amount:'100.00'},{pointId:'bad id'},{catalogVersion:'wrong'},{paymentId:'payment-other'}]){
   f.rows.set(f.key,JSON.stringify({...f.source,...patch}));
   await assert.rejects(m.ensureDraft(paymentId));
 }
 f.rows.set(f.key,JSON.stringify(f.source));
 const draft=(await m.ensureDraft(paymentId)).draft;
 f.rows.set(f.key,JSON.stringify({...f.source,partnerId:'33'}));
 await assert.rejects(m.decide(order,draft.revision,'approve'),/order_source_conflict/);
 assert.equal((await m.get(order)).state,'pending');
});
test('recipient change and invalid edits fail closed',async()=>{
 const f=fixture(),m=f.make(),d=(await m.ensureDraft(paymentId)).draft;
 const changed=f.make({...groups,max:'-103'});
 await assert.rejects(changed.ensureDraft(paymentId),/destination_changed/);
 await assert.rejects(changed.decide(order,d.revision,'approve'),/destination_changed/);
 for(const invalid of ['','  padded','x'.repeat(3001),'bad\u202e','bad\0']){
   await assert.rejects(m.decide(order,d.revision,'edit',invalid));
 }
 assert.throws(()=>f.make({...groups,max:'123'}),/invalid_group/);
 assert.equal((await m.get(order)).state,'pending');
});
test('test namespace is isolated and corrupted histories are rejected',async()=>{
 const f=fixture(true),m=f.make(),d=(await m.ensureDraft(paymentId)).draft;
 assert.equal(d.test,true);
 assert.ok([...f.rows.keys()].every(k=>k.startsWith('test:')));
 await m.decide(order,d.revision,'edit','Updated');
 f.rows.delete(ledgerKey(order,true,0));
 await assert.rejects(m.get(order),/invalid_history/);
});
test('revision limit retains space for one terminal decision',async()=>{
 const f=fixture(),m=f.make();let d=(await m.ensureDraft(paymentId)).draft;
 for(let i=1;i<MAX_VERSION;i++)d=(await m.decide(order,d.revision,'edit','Edit '+i)).draft;
 await assert.rejects(m.decide(order,d.revision,'edit','Too many'),/revision_limit/);
 assert.equal((await m.decide(order,d.revision,'reject')).ok,true);
 assert.equal((await m.get(order)).version,MAX_VERSION);
});
