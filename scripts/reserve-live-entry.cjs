'use strict';
// Live gateway checkout plus IAM-private timer. No changes to the main
// YooKassa webhook. Timer only reads payments; it cannot create/capture/refund.
const checkout=require('./reserve-cloud-entry.cjs');
const {paymentCredentials,provider,resolveCatalog,CATALOG_BUCKET,maxNotificationConfig,verifyPrivateMaxIdentity,sendReserveNotification}=require('./build-emergency-payment.cjs');
const {reconcilePayment}=require('./reserve-event-journal.cjs');
const {lookupJournalPresence}=require('./reserve-ydb-store.cjs');
const {createNotificationRepository}=require('./reserve-notification-outbox.cjs');
const {createWorker}=require('./reserve-notice-worker.cjs');
const SHOP='1409606',FOLDER='b1ga2ubagm7oghmjb5i1',SOURCE='hvostmarket_emergency_v2';
const CURSOR='maintenance:reserve:captured-through:v1',HEARTBEAT='maintenance:reserve:timer:v1';
const WINDOW=30*60000,OVERLAP=10*60000,MAX_MISSING=3;
const KEY=/^[A-Za-z0-9-]{10,100}$/;
const json=(statusCode,body)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(body)});
function need(ok){if(!ok)throw Error('reserve maintenance guard');}
function configuration(env){
 const c=paymentCredentials(env),since=Number(env.RESERVE_MAINTENANCE_SINCE);
 need(env.RESERVE_LIVE_MAINTENANCE==='1'&&env.EMERGENCY_ENABLED==='1'&&env.EMERGENCY_EXPECT_TEST==='0'&&c.shop===SHOP&&/^live_[A-Za-z0-9_-]+$/.test(c.secret)&&
   env.RESERVE_NOTIFICATION_OUTBOX==='1'&&env.RESERVE_CATALOG_BUCKET===CATALOG_BUCKET&&env.RESERVE_YDB_ENDPOINT==='grpcs://ydb.serverless.yandexcloud.net:2135'&&
   /^\/ru-central1\/[a-z0-9]{20}\/etn61avdo771bma82st2$/.test(env.RESERVE_YDB_DATABASE||'')&&
   Number.isSafeInteger(since)&&since>0&&since<=Date.now()+60000&&!!maxNotificationConfig(env)?.privateIdentity);
 return {...c,test:false,since};
}
function timerMessage(event,now){
 if(!event||typeof event!=='object'||Array.isArray(event)||Object.keys(event).join(',')!=='messages'||!Array.isArray(event.messages)||event.messages.length!==1)return null;
 const {event_metadata:m,details:d}=event.messages[0]||{};
 const at=Date.parse(m?.created_at);
 return m?.event_type==='yandex.cloud.events.serverless.triggers.TimerMessage'&&m.folder_id===FOLDER&&
   /^[a-z0-9]{20}$/.test(d?.trigger_id||'')&&d.payload==='reserve-payment-maintenance-v1'&&Number.isFinite(at)&&at<=now+60000&&at>=now-15*60000?d.trigger_id:null;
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
async function open(){
 const driver=await checkout.getDriver(),{TypedValues:typed,TypedData}=require('ydb-sdk'),pool=driver.tableClient,decode=set=>TypedData.createNativeObjects(set);
 const query=(sql,params)=>pool.withSessionRetry(s=>s.executeQuery(sql,Object.fromEntries(Object.entries(params).map(([k,v])=>[k,typed.utf8(v)]))));
 async function read(key){
   need(key===CURSOR||key===HEARTBEAT);
   const r=await query('DECLARE $key AS Utf8; SELECT payload AS v FROM reserve_events WHERE event_key=$key;',{'$key':key});
   const set=r?.resultSets?.[0];need(Array.isArray(set?.rows)&&set.rows.length<=1&&!set.truncated);
   if(!set.rows.length)return null;
   const rows=decode(set);need(Array.isArray(rows)&&rows.length===1&&typeof rows[0].v==='string'&&rows[0].v.length<=2048);
   return JSON.parse(rows[0].v);
 }
 async function write(key,value){
   need(key===CURSOR||key===HEARTBEAT);
   await query('DECLARE $key AS Utf8; DECLARE $value AS Utf8; UPSERT INTO reserve_events (event_key,payload) VALUES ($key,$value);',{'$key':key,'$value':JSON.stringify(value)});
 }
 return {pool,typed,decode,read,write,known:keys=>lookupJournalPresence(pool,typed,keys),
   repository:createNotificationRepository(pool,typed,decode,{testNamespace:false})};
}
function createHandler({env=process.env,clock=Date.now,loadCatalog=resolveCatalog,openResource=open,call=provider,verifyMax=verifyPrivateMaxIdentity,serve=checkout.handler,notify=(kind,order)=>sendReserveNotification(kind,order,env)}={}){
 return async function handler(event,context){
   // Normal API Gateway events cannot enter the raw operator/timer branches.
   if(event?.httpMethod||event?.requestContext||event?.rawPath||event?.headers||event?.body!==undefined)return serve(event,context);
   if(typeof event==='string'){try{event=JSON.parse(event);}catch{return json(400,{ok:false});}}
   let c;try{c=configuration(env);}catch{return json(503,{ok:false,stage:'configuration'});}
   const rawAction=event&&typeof event==='object'&&!Array.isArray(event)&&Object.keys(event).join(',')==='action'?event.action:null;
   const trigger=timerMessage(event,clock());
   if(!trigger&&!['reserve-live-readiness','reserve-maintenance-status'].includes(rawAction))return json(400,{ok:false,stage:'request'});
   const get=path=>{
     // All calls use the fixed authenticated provider and GET only.
     need(path.startsWith('/payments?')||/^\/payments\/[A-Za-z0-9-]{10,100}$/.test(path));
     return call(c,path);
   };
   let resource;
   try{resource=await openResource();}catch{return json(503,{ok:false,stage:'ydb'});}
   if(rawAction==='reserve-maintenance-status'){
     try{const h=await resource.read(HEARTBEAT);return json(200,{ok:true,heartbeat:h&&h.v===1?{at:h.at,triggerId:h.triggerId,ok:h.ok,complete:h.complete}:null});}
     catch{return json(503,{ok:false,stage:'heartbeat'});}
   }
   if(rawAction==='reserve-live-readiness'){
     let stage='catalog';
     try{
       const cat=await loadCatalog(context,true);need(cat.points.length>0&&cat.variants.length>0);
       stage='max';need(await verifyMax(maxNotificationConfig(env))===true);
       stage='provider';const now=clock();await captured(get,now-60000,now);
       stage='journal';await resource.read(CURSOR);
       return json(200,{ok:true,catalog:true,ydb:true,maxIdentity:true,providerRead:true,points:cat.points.length,variants:cat.variants.length});
     }catch{return json(503,{ok:false,stage});}
   }
   let poll=null,drain=null;
   try{
     const flow=checkout.createCheckoutFlow({...resource,c,outboxEnabled:true,notify,now:clock,
       callProvider:async(_c,path)=>{const p=await get(path);reconcilePayment(p,{shop:SHOP,order:p.metadata?.emergency_order,paymentId:path.slice('/payments/'.length)});return p;},reportError:()=>{}});
     poll=await reconcileWindow({since:c.since,now:clock(),get,known:resource.known,confirm:flow.confirm,
       readCursor:async()=>{const v=await resource.read(CURSOR);if(v===null)return null;need(v.v===1);return v.end;},
       writeCursor:end=>resource.write(CURSOR,{v:1,end})});
   }catch{/* No watermark advance on failed checks. */}
   try{drain=await createWorker({repository:resource.repository,notify,now:clock,reportError:()=>{}}).drain();}catch{}
   const ok=!!poll&&!!drain&&!drain.partial;
   const heartbeat={v:1,at:clock(),triggerId:trigger,ok,complete:!!poll?.complete};
   try{await resource.write(HEARTBEAT,heartbeat);}catch{return json(503,{ok:false,stage:'heartbeat'});}
   return json(ok?200:503,{ok,complete:heartbeat.complete,checked:poll?.checked??0,recorded:poll?.recorded??0,refunded:poll?.refunded??0,retries:drain?.retries??0});
 };
}
module.exports={handler:createHandler(),createHandler,configuration,timerMessage,captured,reconcileWindow};
