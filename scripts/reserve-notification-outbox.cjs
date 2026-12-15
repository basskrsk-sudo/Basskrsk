'use strict';
// Event and pending notification are written atomically. Immutable claim
// keys prevent two instances from taking the same delivery slot. No payment API.
const DELAYS=[0,120000,600000];
const KEY=/^(attempt:EM-[a-f0-9]{32}|(?:paid|receipt):[a-zA-Z0-9-]{10,100})$/;
const PROOF=/^[a-f0-9]{64}$/;
const emailValid=v=>typeof v==='string'&&v.length<=254&&!/[\u0000-\u001f\u007f]/.test(v)&&/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v);
const RECEIPT_RETENTION_MS=30*86400000;
const phoneValid=v=>typeof v==='string'&&/^\+[1-9]\d{7,14}$/.test(v)&&(!v.startsWith('+7')||v.length===12);
const supportContactValid=r=>r&&Object.keys(r).sort().join(',')==='phone,proof'&&phoneValid(r.phone)&&typeof r.proof==='string'&&PROOF.test(r.proof);
const contactExpired=(job,at)=>job?.kind==='attempt'&&typeof job.message?.contactPhone==='string'&&job.queuedAt<=at-RECEIPT_RETENTION_MS;
const RECEIPT_CLEANUP_INTERVAL_MS=3600000;
const amountValid=v=>typeof v==='string'&&/^\d{1,8}\.\d{2}$/.test(v)&&Number(v)>0;
function receiptRequestValid(r){return r&&Object.keys(r).sort().join(',')==='email,proof'&&emailValid(r.email)&&typeof r.proof==='string'&&PROOF.test(r.proof);}
const ORDER=/^EM-[a-f0-9]{32}$/;
function noticeKeys(key,test){
 if(typeof test!=='boolean'||typeof key!=='string'||!KEY.test(key))throw Error('Invalid notice key');
 const p=test?'test:':'';
 return {event:p+key,pending:p+'notice:pending:'+key,sent:p+'notice:sent:'+key,claims:DELAYS.map((_,i)=>p+'notice:claim:'+i+':'+key)};
}
function time(v){if(!Number.isSafeInteger(v)||v<=0)throw Error('Invalid notice timestamp');return v;}
function validate(job,key,test){
 if(key.startsWith('receipt:')){
   const m=job?.message;
   if(job?.v!==1||job.key!==key||job.kind!=='receipt'||m?.test!==test||
      Object.keys(m).sort().join(',')!=='amount,code,email,paymentId,point,receiptRegistration,test'||
      !ORDER.test(m.code||'')||key!=='receipt:'+m.paymentId||(m.email!==null&&!emailValid(m.email))||!amountValid(m.amount)||
      typeof m.point!=='string'||m.point.length>300||![null,'succeeded','pending','canceled'].includes(m.receiptRegistration))throw Error('Invalid private receipt envelope');
   time(job.queuedAt);return;
 }
 if(job?.v!==1||job.key!==key||job.kind!==key.split(':')[0]||job.message?.test!==test||
    !ORDER.test(job.message.code||'')||(job.kind==='attempt'&&key!=='attempt:'+job.message.code)||
    typeof job.message.amount!=='string'||!/^\d{1,8}\.\d{2}$/.test(job.message.amount)||Number(job.message.amount)<=0||
    (Object.hasOwn(job.message,'contactPhone')?(job.kind!=='attempt'||Object.keys(job.message).sort().join(',')!=='advisor,amount,code,contactPhone,items,point,test'||(job.message.contactPhone!==null&&!phoneValid(job.message.contactPhone))):Object.keys(job.message).sort().join(',')!=='advisor,amount,code,items,point,test')||
    ['point','advisor','items'].some(k=>typeof job.message[k]!=='string'||job.message[k].length>(k==='items'?2000:300)))throw Error('Invalid notice envelope');
 time(job.queuedAt);
}
function jobFor(event,kind,message,test,now,contact){
 if(contact!==undefined&&(kind!=='attempt'||!supportContactValid(contact)))throw Error('Invalid private support contact');
 if(!KEY.test(event?.key||'')||event.key.startsWith('receipt:')||!ORDER.test(event.order||'')||event.order!==message?.code||(!test&&event.test===true))throw Error('Invalid notice event');
 const text=(v,n)=>String(v??'').slice(0,n);
 const job={v:1,key:event.key,kind,queuedAt:time(now),message:{point:text(message.point,300),advisor:text(message.advisor,300),items:text(message.items,2000),amount:message.amount,code:message.code,test,...(contact?{contactPhone:contact.phone}:{})}};
 validate(job,event.key,test);
 return job;
}
function createNotificationRepository(pool,typed,decode,{testNamespace=false}={}){
 if(typeof testNamespace!=='boolean'||typeof pool?.withSessionRetry!=='function'||typeof typed?.utf8!=='function'||typeof decode!=='function')throw Error('Invalid notice repository');
 const keys=k=>noticeKeys(k,testNamespace);
 const scope=testNamespace?'test:':'';
 const prefix=scope+'notice:pending:';
 const requestPrefix=scope+'receipt-request:',receiptPendingPrefix=prefix+'receipt:';
 const cleanupKey=scope+'receipt-cleanup:cursor';
 const requestKey=order=>{if(!ORDER.test(order||''))throw Error('Invalid receipt order');return requestPrefix+order;};
 const cursorKey=(testNamespace?'test:':'')+'notice:worker:cursor';
 function cursor(value){if(value!==null&&(typeof value!=='string'||!KEY.test(value)))throw Error('Invalid notice cursor');return value;}
 const query=(sql,values)=>pool.withSessionRetry(session=>session.executeQuery(sql,Object.fromEntries(Object.entries(values).map(([k,v])=>[k,typed.utf8(v)]))));
 function payload(v){const s=JSON.stringify(v);if(Buffer.byteLength(s)>32768)throw Error('Notice payload too large');return s;}
 function duplicate(e){return [e?.constructor?.status,e?.code,e?.status].includes(400120);}
 async function readRows(expected,{ignoreInvalidPayload=false}={}){
   const names=expected.map((_,i)=>'$k'+i);
   const result=await query(names.map(n=>'DECLARE '+n+' AS Utf8;').join(' ')+' SELECT event_key AS k,payload AS v FROM reserve_events WHERE event_key IN ('+names.join(',')+');',Object.fromEntries(names.map((n,i)=>[n,expected[i]])));
   const set=result?.resultSets?.[0];
   if(!Array.isArray(set?.rows)||set.rows.length>expected.length||set.truncated)throw Error('Invalid notice read');
   const rows=decode(set),map=new Map();
   if(!Array.isArray(rows)||rows.length!==set.rows.length)throw Error('Invalid notice decode');
   for(const row of rows){
     if(!expected.includes(row.k)||map.has(row.k)||typeof row.v!=='string'||Buffer.byteLength(row.v)>32768)throw Error('Invalid notice row');
     try{map.set(row.k,JSON.parse(row.v));}catch(e){if(!ignoreInvalidPayload)throw e;map.set(row.k,null);}
   }
   return map;
 }
 async function insertOne(k,v){
   try{
     await query('DECLARE $key AS Utf8; DECLARE $value AS Utf8; INSERT INTO reserve_events (event_key,payload) VALUES ($key,$value);',{'$key':k,'$value':payload(v)});
     return true;
   }catch(e){if(!duplicate(e)||!(await readRows([k])).has(k))throw e;return false;}
 }
 const removePending=key=>query('DECLARE $key AS Utf8; DELETE FROM reserve_events WHERE event_key=$key;',{'$key':keys(key).pending});
 async function cleanupReceiptContacts(at){
   time(at);
   // One small indexed page per invocation; complete cycles are throttled.
   // Redact only the email, never the proof, sale, delivery marker or task.
   const old=(await readRows([cleanupKey])).get(cleanupKey);
   let state=old??{v:1,phase:'requests',after:null,nextAt:0};
   const phasePrefix=state.phase==='requests'?requestPrefix:state.phase==='pending'?receiptPendingPrefix:null;
   const validKey=k=>typeof k==='string'&&!!phasePrefix&&k.startsWith(phasePrefix)&&
     (state.phase==='requests'?ORDER.test(k.slice(phasePrefix.length)):/^[a-zA-Z0-9-]{10,100}$/.test(k.slice(phasePrefix.length)));
   if(state.v!==1||!phasePrefix||!Number.isSafeInteger(state.nextAt)||state.nextAt<0||
      (state.after!==null&&!validKey(state.after)))throw Error('Invalid receipt cleanup cursor');
   if(state.nextAt>at)return {processed:0,redacted:0,invalid:0,skipped:true};
   const end=phasePrefix.slice(0,-1)+';',boundary=state.after??phasePrefix;
   const result=await query('DECLARE $start AS Utf8; DECLARE $end AS Utf8; DECLARE $after AS Utf8; SELECT event_key AS k FROM reserve_events WHERE event_key >= $start AND event_key < $end AND event_key > $after ORDER BY event_key LIMIT 11;',
       {'$start':phasePrefix,'$end':end,'$after':boundary});
   const set=result?.resultSets?.[0];
   if(!Array.isArray(set?.rows)||set.rows.length>11||set.truncated)throw Error('Invalid receipt cleanup page');
   const rows=decode(set);
   if(!Array.isArray(rows)||rows.length!==set.rows.length||rows.some((r,i)=>!validKey(r.k)||r.k<=(i?rows[i-1].k:boundary)||r.k>=end))throw Error('Invalid receipt cleanup keys');
   const batch=rows.slice(0,10).map(r=>r.k);
   const values=batch.length?await readRows(batch,{ignoreInvalidPayload:true}):new Map();
   let redacted=0,invalid=0;
   for(const key of batch){
     const row=values.get(key);
     if(!values.has(key))continue; // Consumed by a concurrent verified payment.
     if(!row){invalid++;continue;}
     let updated;
     try{
       if(state.phase==='requests'){
         if(row.v!==1||row.order!==key.slice(requestPrefix.length)||typeof row.proof!=='string'||!PROOF.test(row.proof)||
            !amountValid(row.amount)||(row.email!==null&&!emailValid(row.email)))throw Error('Invalid receipt request row');
         time(row.queuedAt);
         if(row.email!==null&&row.queuedAt<=at-RECEIPT_RETENTION_MS)updated={...row,email:null};
       }else{
         const noticeKey='receipt:'+key.slice(receiptPendingPrefix.length);
         validate(row,noticeKey,testNamespace);
         if(row.message.email!==null&&row.queuedAt<=at-RECEIPT_RETENTION_MS)updated={...row,message:{...row.message,email:null}};
       }
     }catch{invalid++;continue;}
     if(updated){
       // Compare-and-update protects a changed row; UPDATE cannot resurrect a
       // deleted request or a job already delivered by another instance.
       await query('DECLARE $key AS Utf8; DECLARE $old AS Utf8; DECLARE $value AS Utf8; UPDATE reserve_events SET payload=$value WHERE event_key=$key AND payload=$old;',
         {'$key':key,'$old':payload(row),'$value':payload(updated)});
       redacted++; // Count eligible updates attempted, not an asserted row count.
     }
   }
   const next=rows.length>10?{v:1,phase:state.phase,after:batch.at(-1),nextAt:0}:
     state.phase==='requests'?{v:1,phase:'pending',after:null,nextAt:0}:
     {v:1,phase:'requests',after:null,nextAt:at+RECEIPT_CLEANUP_INTERVAL_MS};
   await query('DECLARE $key AS Utf8; DECLARE $value AS Utf8; UPSERT INTO reserve_events (event_key,payload) VALUES ($key,$value);',
     {'$key':cleanupKey,'$value':payload(next)});
   return {processed:batch.length,redactionAttempts:redacted,invalid,skipped:false};
 }
 return {testNamespace,removePending,cleanupReceiptContacts,
   async listPending(after=null,limit=10){
     cursor(after);
     if(!Number.isInteger(limit)||limit<1||limit>10)throw Error('Invalid notice page size');
     const boundary=after===null?prefix:prefix+after;
     const end=prefix.slice(0,-1)+';';
     const result=await query('DECLARE $start AS Utf8; DECLARE $end AS Utf8; DECLARE $after AS Utf8; SELECT event_key AS k FROM reserve_events WHERE event_key >= $start AND event_key < $end AND event_key > $after ORDER BY event_key LIMIT '+(limit+1)+';',
       {'$start':prefix,'$end':end,'$after':boundary});
     const set=result?.resultSets?.[0];
     if(!Array.isArray(set?.rows)||set.rows.length>limit+1||set.truncated)throw Error('Invalid notice page');
     const rows=decode(set);
     if(!Array.isArray(rows)||rows.length!==set.rows.length)throw Error('Invalid notice page decode');
     let previous=boundary;
     const found=rows.map(row=>{
       if(typeof row.k!=='string'||!row.k.startsWith(prefix)||row.k<=previous||row.k>=end||!KEY.test(row.k.slice(prefix.length)))throw Error('Invalid notice page key');
       previous=row.k;return row.k.slice(prefix.length);
     });
     return {keys:found.slice(0,limit),more:found.length>limit};
   },
   async readCursor(){
     const rows=await readRows([cursorKey]);
     if(!rows.has(cursorKey))return null;
     const value=rows.get(cursorKey);
     if(value?.v!==1||!Object.hasOwn(value,'after'))throw Error('Invalid stored notice cursor');
     return cursor(value.after);
   },
   async saveCursor(after){
     cursor(after);
     await query('DECLARE $key AS Utf8; DECLARE $value AS Utf8; UPSERT INTO reserve_events (event_key,payload) VALUES ($key,$value);',
       {'$key':cursorKey,'$value':payload({v:1,after})});
   },
   async enqueue(event,job,{request,proof,receiptRegistration=null,contact}={}){
     const k=keys(event.key);
     validate(job,event.key,testNamespace);
     if(event.key.startsWith('receipt:')||event.order!==job.message.code||(!testNamespace&&event.test===true)||
        (request!==undefined&&(job.kind!=='attempt'||!receiptRequestValid(request)))||
        (contact!==undefined&&(job.kind!=='attempt'||!supportContactValid(contact)||job.message.contactPhone!==contact.phone))||
        (contact===undefined&&Object.hasOwn(job.message,'contactPhone'))||
        (proof!==undefined&&(job.kind!=='paid'||typeof proof!=='string'||!PROOF.test(proof))))throw Error('Invalid notice event');
     const stored={...event,...(testNamespace?{key:k.event,test:true}:{}),...(request?{receiptRequestProof:request.proof}:{}),...(contact?{supportContactProof:contact.proof}:{})};
     let declarations='DECLARE $event AS Utf8; DECLARE $eventValue AS Utf8; DECLARE $pending AS Utf8; DECLARE $pendingValue AS Utf8;';
     let values='($event,$eventValue),($pending,$pendingValue)',tail='';
     const params={'$event':k.event,'$eventValue':payload(stored),'$pending':k.pending,'$pendingValue':payload(job)};
     const rk=requestKey(event.order);
     let receiptKeys=null;
     if(request){
       // The consent and email are written atomically with the initial attempt.
       // Only the opaque proof remains on the ordinary journal event.
       declarations+=' DECLARE $request AS Utf8; DECLARE $requestValue AS Utf8;';
       values+=',($request,$requestValue)';
       params.$request=rk;
       params.$requestValue=payload({v:1,order:event.order,email:request.email,proof:request.proof,amount:job.message.amount,queuedAt:job.queuedAt});
     }
     if(proof!==undefined){
       const receiptKey='receipt:'+event.paymentId;
       receiptKeys=keys(receiptKey);
       if(event.key!=='paid:'+event.paymentId)throw Error('Invalid receipt payment');
       const requestRow=(await readRows([rk],{ignoreInvalidPayload:true})).get(rk);
       if(!requestRow){
         // A prior successful transaction consumed this request. Do not replay.
         const found=await readRows([k.event,receiptKeys.event]);
         if(found.has(k.event)&&found.has(receiptKeys.event))return false;
       }
       const matched=!!requestRow&&requestRow.v===1&&requestRow.order===event.order&&requestRow.proof===proof&&
          requestRow.amount===job.message.amount&&Number.isSafeInteger(requestRow.queuedAt)&&requestRow.queuedAt>0&&
          (requestRow.email===null||emailValid(requestRow.email));
       // A missing, mismatched or expired contact must never block recording
       // verified money. Create a private task without a guessed address.
       const email=matched&&requestRow.queuedAt>job.queuedAt-RECEIPT_RETENTION_MS?requestRow.email:null;
       const receiptJob={v:1,key:receiptKey,kind:'receipt',queuedAt:job.queuedAt,message:{code:event.order,paymentId:event.paymentId,point:job.message.point,amount:job.message.amount,email,receiptRegistration,test:testNamespace}};
       validate(receiptJob,receiptKey,testNamespace);
       declarations+=' DECLARE $receipt AS Utf8; DECLARE $receiptValue AS Utf8; DECLARE $receiptPending AS Utf8; DECLARE $receiptPendingValue AS Utf8;';
       values+=',($receipt,$receiptValue),($receiptPending,$receiptPendingValue)';
       Object.assign(params,{'$receipt':receiptKeys.event,'$receiptValue':payload({v:1,order:event.order,paymentId:event.paymentId}),'$receiptPending':receiptKeys.pending,'$receiptPendingValue':payload(receiptJob)});
       // Same YDB data query: the paid event and two jobs are committed
       // together, and the original private request is consumed.
       if(matched){
         declarations+=' DECLARE $request AS Utf8;';
         params.$request=rk;
         tail=' DELETE FROM reserve_events WHERE event_key=$request;';
       }
     }
     try{
       await query(declarations+' INSERT INTO reserve_events (event_key,payload) VALUES '+values+';'+tail,params);
       return true;
     }catch(e){
       if(!duplicate(e))throw e;
       const found=await readRows(receiptKeys?[k.event,receiptKeys.event]:[k.event]);
       if(!found.has(k.event)||receiptKeys&&!found.has(receiptKeys.event))throw e;
       if(job.kind==='attempt'&&(found.get(k.event)?.receiptRequestProof!==request?.proof||found.get(k.event)?.supportContactProof!==contact?.proof))throw Error('Private contact differs from the original attempt');
       return false;
     }
   },
   async redactExpiredContact(key,job,at){
     const k=keys(key);validate(job,key,testNamespace);
     if(!contactExpired(job,time(at)))return;
     const redacted={...job,message:{...job.message,contactPhone:null}};
     // Conditional UPDATE cannot resurrect a delivered/deleted notice.
     await query('DECLARE $key AS Utf8; DECLARE $old AS Utf8; DECLARE $value AS Utf8; UPDATE reserve_events SET payload=$value WHERE event_key=$key AND payload=$old;',
       {'$key':k.pending,'$old':payload(job),'$value':payload(redacted)});
   },
   async read(key){
     const k=keys(key),rows=await readRows([k.pending,k.sent,...k.claims]);
     return {job:rows.get(k.pending),sent:rows.has(k.sent),claims:k.claims.map(x=>rows.get(x))};
   },
   async claim(key,ordinal,at){
     const k=keys(key).claims[ordinal];if(!k)throw Error('Invalid claim ordinal');
     return insertOne(k,{at:time(at)});
   },
   async complete(key,ordinal,at){
     const k=keys(key);
     if(!k.claims[ordinal])throw Error('Invalid claim ordinal');
     await insertOne(k.sent,{at:time(at),ordinal});
     // The durable marker suppresses repeat delivery even if cleanup fails.
     await removePending(key);
   }
 };
}
function createNotificationOutbox({repository,notify,now=Date.now,reportError=()=>{}}){
 if(typeof repository?.testNamespace!=='boolean'||typeof notify!=='function')throw Error('Invalid outbox configuration');
 const result=(status,notified=false)=>({status,notified});
 function classify(state,key){
   if(state.sent)return result('sent',true);
   if(!state.job)return result('not_queued'); // never replay legacy events
   validate(state.job,key,repository.testNamespace);
   const claims=state.claims;
   if(!Array.isArray(claims)||claims.length!==DELAYS.length)throw Error('Invalid notice claims');
   const ordinal=claims.findIndex(v=>v===undefined);
   let last=state.job.queuedAt;
   for(let i=0;i<claims.length;i++){
     if(claims[i]===undefined)continue;
     if((ordinal>=0&&i>ordinal)||time(claims[i]?.at)<last+DELAYS[i])throw Error('Invalid claim sequence');
     last=claims[i].at;
   }
   if(ordinal===-1)return result('exhausted');
   const at=time(now());
   if(at<last+DELAYS[ordinal])return result('deferred');
   return {status:'due',notified:false,ordinal,at};
 }
 async function inspect(key){
   noticeKeys(key,repository.testNamespace);
   const state=await repository.read(key),{status,notified}=classify(state,key);
   return {status,notified,...(contactExpired(state.job,time(now()))?{expiredContact:true}:{})};
 }
 async function retry(key){
   noticeKeys(key,repository.testNamespace);
   const state=await repository.read(key),atNow=time(now());
   if(contactExpired(state.job,atNow)){
     try{await repository.redactExpiredContact(key,state.job,atNow);}catch{reportError('support_contact_cleanup_failed');}
   }
   const decision=classify(state,key);
   if(decision.status==='sent'&&state.job){
     try{await repository.removePending(key);}catch{reportError('notice_cleanup_failed');}
   }
   if(decision.status!=='due')return decision;
   const {ordinal,at}=decision;
   if(!await repository.claim(key,ordinal,at))return result('busy');
   const fresh=await repository.read(key);
   if(fresh.sent)return result('sent',true);
   if(!fresh.job)return result('not_queued');
   validate(fresh.job,key,repository.testNamespace);
   let delivered=false;
   try{
     const atNow=time(now());
     const message=fresh.job.kind==='receipt'&&fresh.job.queuedAt<=atNow-RECEIPT_RETENTION_MS?{...fresh.job.message,email:null}:contactExpired(fresh.job,atNow)?{...fresh.job.message,contactPhone:null}:fresh.job.message;
     delivered=await notify(fresh.job.kind,{...message,retry:ordinal>0})===true;
   }
   catch{reportError('notification_failed');}
   if(!delivered){reportError('notification_not_delivered');return result('failed');}
   await repository.complete(key,ordinal,time(now()));
   return result('sent',true);
 }
 return {inspect,retry,async capture(event,kind,message,receiptOptions={}){
   const recorded=await repository.enqueue(event,jobFor(event,kind,message,repository.testNamespace,now(),receiptOptions.contact),receiptOptions);
   let delivery;
   try{delivery=await retry(event.key);}
   catch{reportError('notice_delivery_state_failed');delivery=result('uncertain');}
   // Receipt and sale deliveries have independent durable claims.
   if(kind==='paid'&&receiptOptions.proof!==undefined){
     try{await retry('receipt:'+event.paymentId);}catch{reportError('private_receipt_delivery_state_failed');}
   }
   return {recorded,duplicate:!recorded,notified:delivery.notified,notificationStatus:delivery.status};
 }};
}
module.exports={noticeKeys,createNotificationRepository,createNotificationOutbox};
