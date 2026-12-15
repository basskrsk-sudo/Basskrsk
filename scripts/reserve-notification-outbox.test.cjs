'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {noticeKeys,createNotificationRepository,createNotificationOutbox}=require('./reserve-notification-outbox.cjs');
const {createReserveFlow}=require('./reserve-flow.cjs');
const order='EM-'+'a'.repeat(32),key='attempt:'+order;
const event={key,order,point:'Salon'},message={code:order,point:'Salon',advisor:'Groomer',items:'Treat',amount:'90.00',email:'private@example.com'};
function fake(){
 const rows=new Map(),calls=[];
 const pool={withSessionRetry:fn=>fn({executeQuery:async(q,p)=>{
   calls.push(q);
   if(q.includes('ORDER BY event_key LIMIT')){
     assert.doesNotMatch(q,/payload/);
     const limit=Number(q.match(/LIMIT (\d+);$/)[1]);
     return {resultSets:[{rows:[...rows.keys()].filter(k=>k>=p.$start&&k<p.$end&&k>p.$after).sort().slice(0,limit).map(k=>({k}))}]};
   }
   if(q.includes('UPSERT')){rows.set(p.$key,p.$value);return {};}
   if(q.includes('UPDATE reserve_events')){if(rows.get(p.$key)===p.$old)rows.set(p.$key,p.$value);return {};}
   if(q.includes('INSERT')){
     const pairs=p.$event?[[p.$event,p.$eventValue],[p.$pending,p.$pendingValue]]:[[p.$key,p.$value]];
     if(p.$requestValue)pairs.push([p.$request,p.$requestValue]);
     if(p.$receipt)pairs.push([p.$receipt,p.$receiptValue],[p.$receiptPending,p.$receiptPendingValue]);
     if(pairs.some(([k])=>rows.has(k)))throw Object.assign(Error('conflict'),{code:400120});
     for(const [k,v] of pairs)rows.set(k,v);
     if(q.includes('DELETE'))rows.delete(p.$request);
     return {};
   }
   if(q.includes('DELETE')){rows.delete(p.$key);return {};}
   if(q.includes('SELECT'))return {resultSets:[{rows:Object.values(p).filter(k=>rows.has(k)).map(k=>({k,v:rows.get(k)}))}]};
   throw Error('unexpected query');
 }})};
 return {rows,calls,repo:(testNamespace=false)=>createNotificationRepository(pool,{utf8:x=>x},set=>set.rows,{testNamespace})};
}
test('event and pending notice are atomic; new instance retries original sanitized envelope',async()=>{
 const f=fake();let clock=1000000,calls=[];
 const make=()=>createNotificationOutbox({repository:f.repo(),now:()=>clock,notify:async(kind,m)=>{calls.push({kind,...m});return calls.length===2;}});
 const first=await make().capture(event,'attempt',message);
 assert.equal(first.recorded,true);assert.equal(first.notificationStatus,'failed');
 const k=noticeKeys(key,false);
 assert.equal(f.rows.has(k.event),true);assert.equal(f.rows.has(k.pending),true);
 assert.ok(!f.rows.get(k.pending).includes('private@example.com'));
 assert.match(f.calls[0],/VALUES \(\$event,\$eventValue\),\(\$pending,\$pendingValue\)/);
 const duplicate=await make().capture(event,'attempt',{...message,point:'Changed'});
 assert.equal(duplicate.duplicate,true);assert.equal(duplicate.notificationStatus,'deferred');
 clock+=120000;assert.equal((await make().retry(key)).status,'sent');
 assert.equal(calls[1].point,'Salon');assert.equal(calls[1].retry,true);
 assert.equal(f.rows.has(k.sent),true);assert.equal(f.rows.has(k.pending),false);
 assert.equal((await make().retry(key)).status,'sent');assert.equal(calls.length,2);
});
test('parallel confirmations claim one slot and failures are bounded',async()=>{
 const f=fake();let clock=2000000,n=0;
 const make=()=>createNotificationOutbox({repository:f.repo(),now:()=>clock,notify:async()=>{n++;return false;}});
 await Promise.all(Array.from({length:6},()=>make().capture(event,'attempt',message)));
 assert.equal(n,1);
 clock+=119999;assert.equal((await make().retry(key)).status,'deferred');
 clock++;await Promise.all(Array.from({length:6},()=>make().retry(key)));assert.equal(n,2);
 clock+=600000;await Promise.all(Array.from({length:6},()=>make().retry(key)));assert.equal(n,3);
 clock+=600000;assert.equal((await make().retry(key)).status,'exhausted');
 assert.equal(f.rows.has(noticeKeys(key,false).pending),true);
});
test('legacy records never replay and synthetic notices remain test scoped',async()=>{
 const f=fake();f.rows.set(key,JSON.stringify(event));
 const live=createNotificationOutbox({repository:f.repo(),now:()=>1000000,notify:async()=>{throw Error('unexpected');}});
 assert.equal((await live.capture(event,'attempt',message)).notificationStatus,'not_queued');
 let n=0;
 const synthetic=createNotificationOutbox({repository:f.repo(true),now:()=>1000000,notify:async(_k,m)=>{assert.equal(m.test,true);n++;return true;}});
 assert.equal((await synthetic.capture(event,'attempt',message)).notified,true);assert.equal(n,1);
 assert.equal(f.rows.has('test:'+key),true);assert.equal(f.rows.has(noticeKeys(key,true).sent),true);
 assert.equal(f.rows.has(noticeKeys(key,false).sent),false);
});
test('confirmed payment remains recorded when delivered marker fails',async()=>{
 const f=fake(),repo=f.repo(),complete=repo.complete;
 let n=0,clock=1000000;
 repo.complete=async()=>{throw Error('outage');};
 const outbox=createNotificationOutbox({repository:repo,now:()=>clock,notify:async()=>{n++;return true;}});
 const id='payment-123456',payment={id,test:false,status:'succeeded',paid:true,amount:{currency:'RUB',value:'90.00'},metadata:{source:'hvostmarket_emergency_v2',emergency_order:order,point_id:'p1',items:'[]'}};
 const flow=createReserveFlow({expectedTest:false,outbox,fetchPayment:async()=>payment});
 const first=await flow.confirm(id);assert.equal(first.confirmed,true);assert.equal(first.recorded,true);assert.equal(first.notificationStatus,'uncertain');
 assert.equal((await flow.confirm(id)).duplicate,true);assert.equal(n,1);
 repo.complete=complete;clock+=120000;assert.equal((await flow.confirm(id)).notified,true);assert.equal(n,2);
});
test('sent marker suppresses retry even when pending cleanup fails',async()=>{
 const f=fake(),repo=f.repo(),complete=repo.complete;
 let n=0;
 repo.complete=async(k,i,t)=>{await complete(k,i,t);f.rows.set(noticeKeys(key,false).pending,JSON.stringify({}));throw Error('cleanup');};
 const box=createNotificationOutbox({repository:repo,now:()=>1000000,notify:async()=>{n++;return true;}});
 assert.equal((await box.capture(event,'attempt',message)).notificationStatus,'uncertain');
 assert.equal((await box.retry(key)).status,'sent');assert.equal(n,1);
 assert.equal(f.rows.has(noticeKeys(key,false).pending),false);
});
test('bad envelopes and storage failures do not send',async()=>{
 const f=fake(),repo=f.repo();let n=0;
 const box=createNotificationOutbox({repository:repo,now:()=>1000000,notify:async()=>{n++;return true;}});
 await assert.rejects(box.retry('test:'+key),/Invalid notice key/);
 await assert.rejects(box.capture(event,'attempt',{...message,code:'bad'}),/Invalid notice event/);
 repo.enqueue=async()=>{throw Error('offline');};
 await assert.rejects(box.capture(event,'attempt',message),/offline/);assert.equal(n,0);
});

test('pending pages use only scoped primary-key ranges, and cursors persist independently',async()=>{
 const f=fake(),live=f.repo(),synthetic=f.repo(true);
 const keys=Array.from({length:12},(_,i)=>'attempt:EM-'+i.toString(16).padStart(32,'0'));
 for(const k of keys)f.rows.set(noticeKeys(k,false).pending,'{}');
 f.rows.set(noticeKeys(keys[0],true).pending,'{}');
 f.rows.set(noticeKeys(keys[0],false).sent,'{}');
 f.rows.set(keys[0],'{}');
 const first=await live.listPending();
 assert.deepEqual(first,{keys:keys.slice(0,10),more:true});
 assert.deepEqual(await live.listPending(first.keys.at(-1)),{keys:keys.slice(10),more:false});
 assert.deepEqual(await synthetic.listPending(),{keys:keys.slice(0,1),more:false});
 assert.equal(await live.readCursor(),null);
 await live.saveCursor(keys[5]);assert.equal(await f.repo().readCursor(),keys[5]);
 assert.equal(await synthetic.readCursor(),null);
 await live.saveCursor(null);assert.equal(await live.readCursor(),null);
 await assert.rejects(live.listPending('test:'+keys[0]),/Invalid notice cursor/);
 await assert.rejects(live.listPending(null,11),/Invalid notice page size/);
});
test('inspection has no writes or sends, even with a delivered marker and pending cleanup',async()=>{
 const f=fake(),repo=f.repo();let clock=1000000,n=0;
 const box=createNotificationOutbox({repository:repo,now:()=>clock,notify:async()=>{n++;return false;}});
 await box.capture(event,'attempt',message);
 let before=f.calls.length;
 assert.deepEqual(await box.inspect(key),{status:'deferred',notified:false});
 clock+=120000;assert.deepEqual(await box.inspect(key),{status:'due',notified:false});
 assert.equal(n,1);assert.equal(f.calls.slice(before).every(q=>q.includes('SELECT')),true);
 f.rows.set(noticeKeys(key,false).sent,JSON.stringify({at:clock,ordinal:0}));
 before=f.calls.length;
 assert.deepEqual(await box.inspect(key),{status:'sent',notified:true});
 assert.equal(f.rows.has(noticeKeys(key,false).pending),true);
 assert.equal(f.calls.slice(before).every(q=>q.includes('SELECT')),true);
});

test('opted-in receipt task is atomic with confirmed sale, separate from general notices and recoverable by worker',async()=>{
 const f=fake(),calls=[];let clock=1000000,receiptOnline=false;
 const id='payment-receipt-123456',proof='b'.repeat(64),email='private@example.com';
 let payment={id,test:false,status:'pending',paid:false,amount:{currency:'RUB',value:'90.00'},receipt_registration:'pending',metadata:{source:'hvostmarket_emergency_v2',emergency_order:order,point_id:'p1',items:'[]',receipt_request:proof}};
 const notify=async(kind,m)=>{calls.push({kind,...m});return kind!=='receipt'||receiptOnline;};
 const make=()=>createReserveFlow({expectedTest:false,outbox:createNotificationOutbox({repository:f.repo(),now:()=>clock,notify}),fetchPayment:async()=>payment});
 assert.equal((await make().attempt(order,message,{email,proof})).recorded,true);
 assert.equal(calls.length,1);assert.equal(calls[0].kind,'attempt');assert.equal(calls[0].email,undefined);
 assert.ok(!f.rows.get(key).includes(email));
 assert.ok(f.rows.has('receipt-request:'+order));
 assert.equal((await make().attempt(order,message,{email:'other@example.com',proof:'c'.repeat(64)})).duplicate,false);
 assert.equal((await make().attempt(order,message)).duplicate,false);
 assert.equal((await make().confirm(id)).confirmed,false);
 assert.equal(calls.length,1);
 payment={...payment,status:'succeeded',paid:true};
 assert.equal((await make().confirm(id)).recorded,true);
 assert.equal(f.rows.has('receipt-request:'+order),false);
 const paid=noticeKeys('paid:'+id,false),receipt=noticeKeys('receipt:'+id,false);
 assert.equal(f.rows.has(paid.event),true);assert.equal(f.rows.has(receipt.event),true);
 assert.equal(f.rows.has(receipt.pending),true);
 assert.ok(!f.rows.get(paid.event).includes(email));assert.ok(!f.rows.get(receipt.event).includes(email));
 assert.deepEqual(calls.map(x=>x.kind),['attempt','paid','receipt']);
 assert.equal(calls[1].email,undefined);
 assert.equal(calls[2].email,email);assert.equal(calls[2].paymentId,id);
 assert.equal((await make().confirm(id)).duplicate,true);assert.equal(calls.length,3);
 clock+=120000;receiptOnline=true;
 const {createWorker}=require('./reserve-notice-worker.cjs');
 const drained=await createWorker({repository:f.repo(),now:()=>clock,notify}).drain();
 assert.equal(drained.counts.sent,1);assert.equal(calls.length,4);assert.equal(calls[3].kind,'receipt');
 assert.equal(f.rows.has(receipt.pending),false);assert.equal(f.rows.has(receipt.sent),true);
 assert.equal([...f.rows.values()].some(v=>v.includes(email)),false);
 await make().confirm(id);assert.equal(calls.length,4);
 assert.equal((await make().attempt(order,message,{email,proof})).duplicate,true);
 assert.equal((await make().attempt(order,message)).duplicate,false);
});
test('no opt-in produces no receipt notification; test and live namespaces are distinct',async()=>{
 const f=fake(),calls=[],id='payment-ordinary-123456';
 const payment={id,test:false,status:'succeeded',paid:true,amount:{currency:'RUB',value:'90.00'},metadata:{source:'hvostmarket_emergency_v2',emergency_order:order,point_id:'p1',items:'[]'}};
 const flow=createReserveFlow({expectedTest:false,outbox:createNotificationOutbox({repository:f.repo(),now:()=>1000000,notify:async(kind,m)=>{calls.push({kind,...m});return true;}}),fetchPayment:async()=>payment});
 await flow.attempt(order,message);await flow.confirm(id);
 assert.deepEqual(calls.map(x=>x.kind),['attempt','paid']);
 assert.equal(f.rows.has('receipt-request:'+order),false);
 assert.equal(f.rows.has('receipt:'+id),false);
 const synthetic=createReserveFlow({expectedTest:true,outbox:createNotificationOutbox({repository:f.repo(true),now:()=>1000000,notify:async()=>true}),fetchPayment:async()=>({...payment,test:true,metadata:{...payment.metadata,receipt_request:'b'.repeat(64)}})});
 await synthetic.attempt(order,message,{email:'test@example.com',proof:'b'.repeat(64)});
 assert.equal(f.rows.has('test:receipt-request:'+order),true);
 await synthetic.confirm(id);
 assert.equal(f.rows.has('test:receipt:'+id),true);assert.equal(f.rows.has('receipt:'+id),false);
});
test('receipt notification refuses group destinations and cannot fall back to Telegram',async()=>{
 const {sendReserveNotification,sendReserveTelegramNotification}=require('./build-emergency-payment.cjs');
 const m={code:order,paymentId:'payment-receipt-123456',point:'p1',amount:'90.00',email:'private@example.com',receiptRegistration:'succeeded',test:false};
 const env={EMERGENCY_TELEGRAM_BOT_TOKEN:'123:synthetic',EMERGENCY_TELEGRAM_CHAT_ID:'-123',EMERGENCY_MAX_BOT_TOKEN:'fixture-token',EMERGENCY_MAX_CHAT_ID:'-701'};
 let n=0;const never=async()=>{n++;throw Error('unexpected');};
 assert.equal(await sendReserveNotification('receipt',m,env,never),false);
 assert.equal(await sendReserveTelegramNotification('receipt',m,env,never),false);assert.equal(n,0);
 const pinned={...env,EMERGENCY_MAX_PRIVATE_USER_ID:'702',EMERGENCY_MAX_PRIVATE_BOT_ID:'703'};
 for(const type of ['group','dialog']){
   const sent=[];
   const transport=async(url,opt)=>{
     assert.match(url,/^https:\/\/platform-api2\.max\.ru/);
     let value;
     if(url.endsWith('/me'))value={is_bot:true,user_id:703};
     else if(url.endsWith('/chats/-701'))value={chat_id:-701,type,status:'active',dialog_with_user:{is_bot:false,user_id:702}};
     else{
       assert.equal(opt.method,'POST');sent.push(JSON.parse(opt.body).text);
       value={message:{body:{mid:'receipt-task'},recipient:{chat_id:-701,chat_type:'dialog',user_id:702}}};
     }
     return {ok:true,json:async()=>value};
   };
   assert.equal(await sendReserveNotification('receipt',m,pinned,transport),type==='dialog');
   assert.equal(sent.length,type==='dialog'?1:0);
   if(sent.length){assert.match(sent[0],/private@example\.com/);assert.match(sent[0],/payment-receipt-123456/);assert.match(sent[0],/с почты ХвостМаркет/);}
 }
});

test('receipt retention redacts only old addresses, leaves active requests, payment journal and test namespace intact',async()=>{
 const f=fake(),repo=f.repo(),now=40*86400000,old=now-31*86400000;
 const proof='b'.repeat(64),other='EM-'+'b'.repeat(32),id='payment-retention-123456';
 const request=(code,at)=>({v:1,order:code,email:'private@example.com',proof,amount:'90.00',queuedAt:at});
 f.rows.set('receipt-request:'+order,JSON.stringify(request(order,old)));
 f.rows.set('receipt-request:'+other,JSON.stringify(request(other,now)));
 f.rows.set('receipt-request:EM-'+'c'.repeat(32),'{broken');
 f.rows.set('test:receipt-request:'+order,JSON.stringify(request(order,old)));
 f.rows.set('paid:'+id,JSON.stringify({order,amount:'90.00'}));
 const pending=noticeKeys('receipt:'+id,false).pending;
 f.rows.set(pending,JSON.stringify({v:1,key:'receipt:'+id,kind:'receipt',queuedAt:old,message:{amount:'90.00',code:order,email:'private@example.com',paymentId:id,point:'p1',receiptRegistration:'succeeded',test:false}}));
 const a=await repo.cleanupReceiptContacts(now);
 assert.equal(a.redactionAttempts,1);assert.equal(a.invalid,1);
 assert.equal(JSON.parse(f.rows.get('receipt-request:'+order)).email,null);
 assert.equal(JSON.parse(f.rows.get('receipt-request:'+other)).email,'private@example.com');
 assert.equal(JSON.parse(f.rows.get('test:receipt-request:'+order)).email,'private@example.com');
 const b=await repo.cleanupReceiptContacts(now);
 assert.equal(b.redactionAttempts,1);assert.equal(JSON.parse(f.rows.get(pending)).message.email,null);
 assert.deepEqual(JSON.parse(f.rows.get('paid:'+id)),{order,amount:'90.00'});
 assert.equal((await repo.cleanupReceiptContacts(now+1000)).skipped,true);
 assert.equal(f.rows.get('receipt-request:EM-'+'c'.repeat(32)),'{broken');
});
test('confirmed sale remains durable even if opted-in receipt contact is missing, corrupt, expired or mismatched',async()=>{
 const now=40*86400000,proof='b'.repeat(64),id='payment-missing-123456';
 for(const request of [undefined,'{broken',JSON.stringify({v:1,order,email:'wrong@example.com',proof:'c'.repeat(64),amount:'90.00',queuedAt:now}),JSON.stringify({v:1,order,email:'old@example.com',proof,amount:'90.00',queuedAt:now-31*86400000})]){
   const f=fake(),calls=[];
   if(request!==undefined)f.rows.set('receipt-request:'+order,request);
   const p={id,test:false,status:'succeeded',paid:true,amount:{currency:'RUB',value:'90.00'},metadata:{source:'hvostmarket_emergency_v2',emergency_order:order,point_id:'p1',items:'[]',receipt_request:proof}};
   const flow=createReserveFlow({expectedTest:false,outbox:createNotificationOutbox({repository:f.repo(),now:()=>now,notify:async(kind,m)=>{calls.push({kind,...m});return true;}}),fetchPayment:async()=>p});
   assert.equal((await flow.confirm(id)).recorded,true);
   assert.deepEqual(calls.map(x=>x.kind),['paid','receipt']);
   assert.equal(calls[1].email,null);
   assert.equal(f.rows.has('paid:'+id),true);
   assert.equal((await flow.confirm(id)).duplicate,true);
   assert.equal(calls.length,2);
 }
});

test('phone contact is private, atomic, unchanged on retries, never in the sales journal',async()=>{
 const f=fake(),calls=[],phone='+79000000000',proof='b'.repeat(64),contact={phone,proof};
 let clock=1000000;
 const make=()=>createReserveFlow({expectedTest:false,outbox:createNotificationOutbox({repository:f.repo(),now:()=>clock,notify:async(kind,m)=>{calls.push({kind,...m});return calls.length===2;}}),fetchPayment:async()=>null});
 const a=await make().attempt(order,message,undefined,contact);
 assert.equal(a.recorded,true);const k=noticeKeys(key,false);
 assert.doesNotMatch(f.rows.get(k.event),/79000000000/);
 assert.equal(JSON.parse(f.rows.get(k.event)).supportContactProof,proof);
 assert.equal(JSON.parse(f.rows.get(k.pending)).message.contactPhone,phone);
 assert.equal(calls[0].contactPhone,phone);
 const bad=await make().attempt(order,message,undefined,{phone:'+79000000001',proof:'c'.repeat(64)});
 assert.equal(bad.recorded,false);assert.equal(bad.duplicate,false);
 assert.equal((await make().attempt(order,message,undefined,contact)).duplicate,true);
 clock+=120000;
 const worker=require('./reserve-notice-worker.cjs').createWorker({repository:f.repo(),now:()=>clock,notify:async(kind,m)=>{calls.push({kind,...m});return true;}});
 assert.equal((await worker.drain()).counts.sent,1);
 assert.equal(calls[1].contactPhone,phone);assert.equal(calls[1].retry,true);
 assert.equal(f.rows.has(k.pending),false);
 assert.equal([...f.rows.values()].some(v=>v.includes(phone)),false);
});
test('phone-bearing attempt cannot leak to Telegram or an unverified MAX group',async()=>{
 const {sendReserveNotification,sendReserveTelegramNotification}=require('./build-emergency-payment.cjs');
 const m={...message,contactPhone:'+79000000000',test:false};
 const env={EMERGENCY_TELEGRAM_BOT_TOKEN:'123:synthetic',EMERGENCY_TELEGRAM_CHAT_ID:'-123',EMERGENCY_MAX_BOT_TOKEN:'fixture-token',EMERGENCY_MAX_CHAT_ID:'-701'};
 let n=0;const never=async()=>{n++;throw Error('unexpected');};
 assert.equal(await sendReserveNotification('attempt',m,env,never),false);
 assert.equal(await sendReserveTelegramNotification('attempt',m,env,never),false);
 assert.equal(n,0);
 const pinned={...env,EMERGENCY_MAX_PRIVATE_USER_ID:'702',EMERGENCY_MAX_PRIVATE_BOT_ID:'703'};
 for(const type of ['group','dialog']){
   const sent=[];
   const transport=async(url,opt)=>{
     assert.match(url,/^https:\/\/platform-api2\.max\.ru/);
     let value;
     if(url.endsWith('/me'))value={is_bot:true,user_id:703};
     else if(url.endsWith('/chats/-701'))value={chat_id:-701,type,status:'active',dialog_with_user:{is_bot:false,user_id:702}};
     else{assert.equal(opt.method,'POST');sent.push(JSON.parse(opt.body).text);value={message:{body:{mid:'support-task'},recipient:{chat_id:-701,chat_type:'dialog',user_id:702}}};}
     return {ok:true,json:async()=>value};
   };
   assert.equal(await sendReserveNotification('attempt',m,pinned,transport),type==='dialog');
   assert.equal(sent.length,type==='dialog'?1:0);
   if(sent.length)assert.match(sent[0],/Телефон для связи: \+79000000000/);
 }
});
test('expired undelivered phone is redacted on worker scan even after retries are exhausted',async()=>{
 const f=fake(),repo=f.repo(),phone='+79000000000',contact={phone,proof:'b'.repeat(64)};
 let clock=1000000,n=0;
 const notify=async()=>{n++;return false;};
 const box=createNotificationOutbox({repository:repo,now:()=>clock,notify});
 await box.capture(event,'attempt',message,{contact});
 clock+=120000;await box.retry(key);
 clock+=600000;await box.retry(key);
 clock+=31*86400000;
 assert.equal((await box.inspect(key)).expiredContact,true);
 const worker=require('./reserve-notice-worker.cjs').createWorker({repository:repo,now:()=>clock,notify});
 assert.equal((await worker.drain()).counts.exhausted,1);
 const pending=JSON.parse(f.rows.get(noticeKeys(key,false).pending));
 assert.equal(pending.message.contactPhone,null);assert.equal(n,3);
 assert.equal([...f.rows.values()].some(v=>v.includes(phone)),false);
});
