'use strict';
// Live gateway checkout plus IAM-private timer. No changes to the main
// YooKassa webhook. Timer only reads payments; it cannot create/capture/refund.
const checkout=require('./reserve-cloud-entry.cjs');
const {paymentCredentials,provider,resolveCatalog,CATALOG_BUCKET,maxNotificationConfig,verifyPrivateMaxIdentity,sendReserveNotification}=require('./build-emergency-payment.cjs');
const {reconcilePayment}=require('./reserve-event-journal.cjs');
const {lookupJournalPresence,cachedQueryPool}=require('./reserve-ydb-store.cjs');
const {createNotificationRepository}=require('./reserve-notification-outbox.cjs');
const {createWorker}=require('./reserve-notice-worker.cjs');
const SHOP='1409606',FOLDER='b1ga2ubagm7oghmjb5i1',SOURCE='hvostmarket_emergency_v2';
const CURSOR='maintenance:reserve:captured-through:v1',HEARTBEAT='maintenance:reserve:timer:v1',TRACE='maintenance:reserve:timer-trace:v2';
const TRIGGER_ID='a1siua5oijdgjfj32gga',RELEASE='live-integrated-timer-r2';
const RECEIPT_WORKER="receipt-worker-v1",CONTACT_WORKER="contact-worker-v1";
const TIMER_TYPE='yandex.cloud.events.serverless.triggers.TimerMessage',TIMER_PAYLOAD='reserve-payment-maintenance-v1';
const STAGES=new Set(['invalid_event','received','heartbeat_failed','poll_failed','outbox_failed','incomplete','done']);
const WINDOW=30*60000,OVERLAP=10*60000,MAX_MISSING=3;
const KEY=/^[A-Za-z0-9-]{10,100}$/;
const json=(statusCode,body)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(body)});
function need(ok){if(!ok)throw Error('reserve maintenance guard');}
function configuration(env,now=Date.now()){
 const c=paymentCredentials(env),since=Number(env.RESERVE_MAINTENANCE_SINCE);
 need(env.RESERVE_LIVE_MAINTENANCE==='1'&&env.EMERGENCY_ENABLED==='1'&&env.EMERGENCY_EXPECT_TEST==='0'&&c.shop===SHOP&&/^live_[A-Za-z0-9_-]+$/.test(c.secret)&&
   env.RESERVE_NOTIFICATION_OUTBOX==='1'&&env.RESERVE_CATALOG_BUCKET===CATALOG_BUCKET&&env.RESERVE_YDB_ENDPOINT==='grpcs://ydb.serverless.yandexcloud.net:2135'&&
   /^\/ru-central1\/[a-z0-9]{20}\/etn61avdo771bma82st2$/.test(env.RESERVE_YDB_DATABASE||'')&&
   Number.isSafeInteger(since)&&since>0&&since<=now+60000&&!!maxNotificationConfig(env)?.privateIdentity&&
   env.RESERVE_MAINTENANCE_TRIGGER===TRIGGER_ID&&env.RESERVE_MAINTENANCE_RELEASE===RELEASE&&/^[a-f0-9]{64}$/.test(env.RESERVE_RUNTIME_DIGEST||''));
 return {...c,test:false,since,release:RELEASE};
}
function isHttp(event){
 return !!(event&&typeof event==='object'&&('httpMethod' in event||'requestContext' in event||'rawPath' in event||'headers' in event||'body' in event));
}
function normalizeRaw(event){
 if(Buffer.isBuffer(event)){
   if(event.length>32768)return null;
   event=event.toString('utf8');
 }
 if(typeof event==='string'){
   if(Buffer.byteLength(event)>32768)return null;
   try{return JSON.parse(event);}catch{return null;}
 }
 return event;
}
function timerShape(event,now){
 const object=!!event&&typeof event==='object'&&!Array.isArray(event)&&!isHttp(event);
 const messages=object&&Array.isArray(event.messages)?event.messages:null;
 const bounded=!!messages&&messages.length>=1&&messages.length<=16;
 const rows=bounded?messages:[];
 const every=fn=>bounded&&rows.every(fn);
 return {
   object,hasMessages:!!messages,bounded,
   type:every(row=>row?.event_metadata?.event_type===TIMER_TYPE),
   folder:every(row=>row?.event_metadata?.folder_id===FOLDER),
   trigger:every(row=>row?.details?.trigger_id===TRIGGER_ID),
   payload:every(row=>row?.details?.payload===TIMER_PAYLOAD),
   fresh:every(row=>{
     const at=typeof row?.event_metadata?.created_at==='string'?Date.parse(row.event_metadata.created_at):NaN;
     return Number.isFinite(at)&&at<=now+60000&&at>=now-15*60000;
   }),
   noOperatorAction:object&&!Object.hasOwn(event,'action')
 };
}
function timerMessage(event,now){
 return Object.values(timerShape(event,now)).every(Boolean)?TRIGGER_ID:null;
}
function safeTrace(t){
 if(t?.v!==2||t.release!==RELEASE||!STAGES.has(t.stage)||!Number.isSafeInteger(t.at))return null;
 const fields=['object','hasMessages','bounded','type','folder','trigger','payload','fresh','noOperatorAction'];
 return {at:t.at,release:t.release,stage:t.stage,shape:Object.fromEntries(fields.map(k=>[k,t.shape?.[k]===true]))};
}
async function captured(get,from,to){
 const q=new URLSearchParams({'captured_at.gte':new Date(from).toISOString(),'captured_at.lt':new Date(to).toISOString(),status:'succeeded',limit:'100'});
 const rows=[],ids=new Set(),cursors=new Set();let refunded=0;
 for(let page=0;page<3;page++){
   const r=await get('/payments?'+q);
   need(r?.type==='list'&&Array.isArray(r.items)&&r.items.length<=100);
   for(const p of r.items){
     const time=Date.parse(p?.captured_at);
     // Check the filter on all returned objects before processing any.
     need(KEY.test(p?.id||'')&&!ids.has(p.id)&&p.status==='succeeded'&&Number.isFinite(time)&&time>=from&&time<to);
     ids.add(p.id);
     if(p.metadata?.source!==SOURCE||p.test===true)continue;
     need(p.test===false&&String(p.recipient?.account_id||'')===SHOP);
     if(p.refunded_amount&&Number(p.refunded_amount.value)>0){refunded++;continue;}
     reconcilePayment(p,{shop:SHOP,order:p.metadata.emergency_order,paymentId:p.id});
     rows.push(p.id);
   }
   const next=r.next_cursor;
   if(next===undefined||next===null||next==='')return {ids:rows,refunded};
   need(typeof next==='string'&&next.length<=512&&!cursors.has(next));cursors.add(next);q.set('cursor',next);
 }
 throw Error('bounded provider list incomplete');
}
async function reconcileWindow({since,now,readCursor,writeCursor,get,known,confirm}){
 const stored=await readCursor(),cursor=stored===null?since:stored;
 need(Number.isSafeInteger(cursor)&&cursor>=since&&cursor<=now+60000);
 const end=Math.min(now-30000,cursor+WINDOW);
 if(end<=cursor)return {complete:true,checked:0,recorded:0,refunded:0};
 const {ids,refunded}=await captured(get,Math.max(since,cursor-OVERLAP),end);
 const missing=[];
 for(let i=0;i<ids.length;i+=40){
   const keys=ids.slice(i,i+40).map(id=>'paid:'+id),found=await known(keys);
   need(found instanceof Map&&keys.every(k=>typeof found.get(k)==='boolean'));
   for(const key of keys)if(!found.get(key))missing.push(key.slice(5));
 }
 let recorded=0;
 for(const id of missing.slice(0,MAX_MISSING)){
   const r=await confirm(id);
   need(r?.confirmed===true&&(r.recorded===true||r.duplicate===true));
   if(r.recorded)recorded++;
 }
 // If capped or failed, keep the old watermark. Repeated pages skip all
 // committed journal rows. No time window is advanced on an incomplete scan.
 const complete=missing.length<=MAX_MISSING;
 if(complete)await writeCursor(end);
 return {complete,checked:ids.length,recorded,refunded};
}
// Publish the trace and heartbeat atomically. Readers must never see a
// successful heartbeat for a different trace. Do not combine with the
// payment watermark or the notification journal.
async function writeCompletion(query,trace,heartbeat){
 need(trace?.v===2&&heartbeat?.v===2&&trace.release===RELEASE&&heartbeat.release===RELEASE&&
   trace.at===heartbeat.at&&trace.stage===heartbeat.stage&&STAGES.has(trace.stage));
 await query('DECLARE $t AS Utf8; DECLARE $tv AS Utf8; DECLARE $h AS Utf8; DECLARE $hv AS Utf8; UPSERT INTO reserve_events (event_key,payload) VALUES ($t,$tv),($h,$hv);',
   {'$t':TRACE,'$tv':JSON.stringify(trace),'$h':HEARTBEAT,'$hv':JSON.stringify(heartbeat)});
}
async function open(){
 const driver=await checkout.getDriver(),{TypedValues:typed,TypedData,ExecuteQuerySettings}=require('ydb-sdk'),pool=cachedQueryPool(driver.tableClient,new ExecuteQuerySettings().withKeepInCache(true)),decode=set=>TypedData.createNativeObjects(set);
 const query=(sql,params)=>pool.withSessionRetry(s=>s.executeQuery(sql,Object.fromEntries(Object.entries(params).map(([k,v])=>[k,typed.utf8(v)]))));
 async function read(key){
   need([CURSOR,HEARTBEAT,TRACE].includes(key));
   const r=await query('DECLARE $key AS Utf8; SELECT payload AS v FROM reserve_events WHERE event_key=$key;',{'$key':key});
   const set=r?.resultSets?.[0];need(Array.isArray(set?.rows)&&set.rows.length<=1&&!set.truncated);
   if(!set.rows.length)return null;
   const rows=decode(set);need(Array.isArray(rows)&&rows.length===1&&typeof rows[0].v==='string'&&rows[0].v.length<=2048);
   return JSON.parse(rows[0].v);
 }
 async function write(key,value){
   need([CURSOR,HEARTBEAT,TRACE].includes(key));
   await query('DECLARE $key AS Utf8; DECLARE $value AS Utf8; UPSERT INTO reserve_events (event_key,payload) VALUES ($key,$value);',{'$key':key,'$value':JSON.stringify(value)});
 }
 return {pool,typed,decode,read,write,writeCompletion:(trace,heartbeat)=>writeCompletion(query,trace,heartbeat),known:keys=>lookupJournalPresence(pool,typed,keys),
   repository:createNotificationRepository(pool,typed,decode,{testNamespace:false})};
}
function createHandler({env=process.env,clock=Date.now,loadCatalog=resolveCatalog,openResource=open,call=provider,verifyMax=verifyPrivateMaxIdentity,serve=checkout.handler,notify=(kind,order)=>sendReserveNotification(kind,order,env)}={}){
 return async function handler(event,context){
   // Never interpret an API Gateway body as a privileged timer event.
   if(isHttp(event))return serve(event,context);
   event=normalizeRaw(event);
   if(isHttp(event))return serve(event,context);
   const rawAction=event&&typeof event==='object'&&!Array.isArray(event)&&Object.keys(event).join(',')==='action'?event.action:null;
   const operator=['reserve-live-readiness','reserve-maintenance-status'].includes(rawAction);
   if(!operator&&event&&typeof event==='object'&&Object.hasOwn(event,'action'))return json(400,{ok:false,stage:'request'});
   let c;
   try{c=configuration(env,clock());}
   catch{if(operator)return json(503,{ok:false,stage:'configuration'});throw Error('reserve_timer_configuration');}
   const shape=timerShape(event,clock()),trigger=Object.values(shape).every(Boolean)?TRIGGER_ID:null;
   const get=path=>{
     // All calls use the fixed authenticated provider and GET only.
     need(path.startsWith('/payments?')||/^\/payments\/[A-Za-z0-9-]{10,100}$/.test(path));
     return call(c,path);
   };
   let resource;
   try{resource=await openResource();}
   catch{if(operator)return json(503,{ok:false,stage:'ydb'});throw Error('reserve_timer_ydb');}
   if(rawAction==='reserve-maintenance-status'){
     try{
       const h=await resource.read(HEARTBEAT),trace=safeTrace(await resource.read(TRACE));
       const heartbeat=h?.v===2&&h.release===RELEASE&&h.triggerId===TRIGGER_ID&&Number.isSafeInteger(h.at)&&STAGES.has(h.stage)?
         {at:h.at,triggerId:TRIGGER_ID,release:RELEASE,stage:h.stage,ok:h.ok===true,complete:h.complete===true,...(h.receiptWorker===RECEIPT_WORKER?{receiptWorker:RECEIPT_WORKER}:{}),...(h.contactWorker===CONTACT_WORKER?{contactWorker:CONTACT_WORKER}:{})}:null;
       return json(200,{ok:true,release:RELEASE,heartbeat,trace});
     }catch{return json(503,{ok:false,stage:'heartbeat'});}
   }
   if(rawAction==='reserve-live-readiness'){
     let stage='catalog';
     try{
       const cat=await loadCatalog(context,true);need(cat.points.length>0&&cat.variants.length>0);
       stage='max';need(await verifyMax(maxNotificationConfig(env))===true);
       stage='provider';const now=clock();await captured(get,now-60000,now);
       stage='journal';await resource.read(CURSOR);
       return json(200,{ok:true,release:RELEASE,receiptWorker:RECEIPT_WORKER,contactWorker:CONTACT_WORKER,catalog:true,ydb:true,maxIdentity:true,providerRead:true,points:cat.points.length,variants:cat.variants.length});
     }catch{return json(503,{ok:false,stage});}
   }
   // Raw invocation HTTP status is always 200 for a returned value. Persist
   // only bounded booleans and fixed stage labels; throw sanitized errors on
   // actual failures so Cloud Functions does not count them as success.
   async function trace(stage,at=clock()){
     try{await resource.write(TRACE,{v:2,release:RELEASE,at,stage,shape});}
     catch{throw Error('reserve_timer_trace_write');}
   }
   if(!trigger){await trace('invalid_event');throw Error('reserve_timer_invalid_event');}
   await trace('received');
   let poll=null,drain=null;
   try{
     const flow=checkout.createCheckoutFlow({...resource,c,outboxEnabled:true,notify,now:clock,
       callProvider:async(_c,path)=>{const p=await get(path);reconcilePayment(p,{shop:SHOP,order:p.metadata?.emergency_order,paymentId:path.slice('/payments/'.length)});return p;},reportError:()=>{}});
     poll=await reconcileWindow({since:c.since,now:clock(),get,known:resource.known,confirm:flow.confirm,
       readCursor:async()=>{const v=await resource.read(CURSOR);if(v===null)return null;need(v.v===1);return v.end;},
       writeCursor:end=>resource.write(CURSOR,{v:1,end})});
   }catch{/* No watermark advance on failed checks. */}
   try{drain=await createWorker({repository:resource.repository,notify,now:clock,reportError:()=>{},cleanupReceiptContacts:env.RESERVE_RECEIPT_CLEANUP_ENABLED==='1'}).drain();}catch{}
   const ok=!!poll&&!!drain&&!drain.partial;
   const stage=!poll?'poll_failed':!drain||drain.partial?'outbox_failed':!poll.complete?'incomplete':'done';
   const heartbeat={v:2,at:clock(),triggerId:trigger,release:RELEASE,stage,ok,complete:!!poll?.complete,receiptWorker:RECEIPT_WORKER,contactWorker:CONTACT_WORKER};
   try{
     await resource.writeCompletion({v:2,release:RELEASE,at:heartbeat.at,stage,shape},heartbeat);
   }catch{await trace('heartbeat_failed');throw Error('reserve_timer_heartbeat_write');}
   if(!ok)throw Error('reserve_timer_'+stage);
   return json(200,{ok,complete:heartbeat.complete,checked:poll?.checked??0,recorded:poll?.recorded??0,refunded:poll?.refunded??0,retries:drain?.retries??0});
 };
}
module.exports={handler:createHandler(),createHandler,configuration,timerMessage,timerShape,captured,reconcileWindow,writeCompletion,TRIGGER_ID,RELEASE};
