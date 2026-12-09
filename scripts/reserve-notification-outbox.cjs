'use strict';
// Event and pending notification are written atomically. Immutable claim
// keys prevent two instances from taking the same delivery slot. No payment API.
const DELAYS=[0,120000,600000];
const KEY=/^(attempt:EM-[a-f0-9]{32}|paid:[a-zA-Z0-9-]{10,100})$/;
const ORDER=/^EM-[a-f0-9]{32}$/;
function noticeKeys(key,test){
 if(typeof test!=='boolean'||typeof key!=='string'||!KEY.test(key))throw Error('Invalid notice key');
 const p=test?'test:':'';
 return {event:p+key,pending:p+'notice:pending:'+key,sent:p+'notice:sent:'+key,claims:DELAYS.map((_,i)=>p+'notice:claim:'+i+':'+key)};
}
function time(v){if(!Number.isSafeInteger(v)||v<=0)throw Error('Invalid notice timestamp');return v;}
function validate(job,key,test){
 if(job?.v!==1||job.key!==key||job.kind!==key.split(':')[0]||job.message?.test!==test||
    !ORDER.test(job.message.code||'')||(job.kind==='attempt'&&key!=='attempt:'+job.message.code)||
    typeof job.message.amount!=='string'||!/^\d{1,8}\.\d{2}$/.test(job.message.amount)||Number(job.message.amount)<=0||
    Object.keys(job.message).sort().join(',')!=='advisor,amount,code,items,point,test'||
    ['point','advisor','items'].some(k=>typeof job.message[k]!=='string'||job.message[k].length>(k==='items'?2000:300)))throw Error('Invalid notice envelope');
 time(job.queuedAt);
}
function jobFor(event,kind,message,test,now){
 if(!KEY.test(event?.key||'')||!ORDER.test(event.order||'')||event.order!==message?.code||(!test&&event.test===true))throw Error('Invalid notice event');
 const text=(v,n)=>String(v??'').slice(0,n);
 const job={v:1,key:event.key,kind,queuedAt:time(now),message:{point:text(message.point,300),advisor:text(message.advisor,300),items:text(message.items,2000),amount:message.amount,code:message.code,test}};
 validate(job,event.key,test);
 return job;
}
function createNotificationRepository(pool,typed,decode,{testNamespace=false}={}){
 if(typeof testNamespace!=='boolean'||typeof pool?.withSessionRetry!=='function'||typeof typed?.utf8!=='function'||typeof decode!=='function')throw Error('Invalid notice repository');
 const keys=k=>noticeKeys(k,testNamespace);
 const prefix=(testNamespace?'test:':'')+'notice:pending:';
 const cursorKey=(testNamespace?'test:':'')+'notice:worker:cursor';
 function cursor(value){if(value!==null&&(typeof value!=='string'||!KEY.test(value)))throw Error('Invalid notice cursor');return value;}
 const query=(sql,values)=>pool.withSessionRetry(session=>session.executeQuery(sql,Object.fromEntries(Object.entries(values).map(([k,v])=>[k,typed.utf8(v)]))));
 function payload(v){const s=JSON.stringify(v);if(Buffer.byteLength(s)>32768)throw Error('Notice payload too large');return s;}
 function duplicate(e){return [e?.constructor?.status,e?.code,e?.status].includes(400120);}
 async function readRows(expected){
   const names=expected.map((_,i)=>'$k'+i);
   const result=await query(names.map(n=>'DECLARE '+n+' AS Utf8;').join(' ')+' SELECT event_key AS k,payload AS v FROM reserve_events WHERE event_key IN ('+names.join(',')+');',Object.fromEntries(names.map((n,i)=>[n,expected[i]])));
   const set=result?.resultSets?.[0];
   if(!Array.isArray(set?.rows)||set.rows.length>expected.length||set.truncated)throw Error('Invalid notice read');
   const rows=decode(set),map=new Map();
   if(!Array.isArray(rows)||rows.length!==set.rows.length)throw Error('Invalid notice decode');
   for(const row of rows){
     if(!expected.includes(row.k)||map.has(row.k)||typeof row.v!=='string'||Buffer.byteLength(row.v)>32768)throw Error('Invalid notice row');
     map.set(row.k,JSON.parse(row.v));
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
 return {testNamespace,removePending,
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
   async enqueue(event,job){
     const k=keys(event.key);
     validate(job,event.key,testNamespace);
     if(event.order!==job.message.code||(!testNamespace&&event.test===true))throw Error('Invalid notice event');
     const stored=testNamespace?{...event,key:k.event,test:true}:event;
     try{
       await query('DECLARE $event AS Utf8; DECLARE $eventValue AS Utf8; DECLARE $pending AS Utf8; DECLARE $pendingValue AS Utf8; INSERT INTO reserve_events (event_key,payload) VALUES ($event,$eventValue),($pending,$pendingValue);',
       {'$event':k.event,'$eventValue':payload(stored),'$pending':k.pending,'$pendingValue':payload(job)});
       return true;
     }catch(e){if(!duplicate(e)||!(await readRows([k.event])).has(k.event))throw e;return false;}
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
   const {status,notified}=classify(await repository.read(key),key);
   return {status,notified};
 }
 async function retry(key){
   noticeKeys(key,repository.testNamespace);
   const state=await repository.read(key),decision=classify(state,key);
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
   try{delivered=await notify(fresh.job.kind,{...fresh.job.message,retry:ordinal>0})===true;}
   catch{reportError('notification_failed');}
   if(!delivered){reportError('notification_not_delivered');return result('failed');}
   await repository.complete(key,ordinal,time(now()));
   return result('sent',true);
 }
 return {inspect,retry,async capture(event,kind,message){
   const recorded=await repository.enqueue(event,jobFor(event,kind,message,repository.testNamespace,now()));
   let delivery;
   try{delivery=await retry(event.key);}
   catch{reportError('notice_delivery_state_failed');delivery=result('uncertain');}
   return {recorded,duplicate:!recorded,notified:delivery.notified,notificationStatus:delivery.status};
 }};
}
module.exports={noticeKeys,createNotificationRepository,createNotificationOutbox};
