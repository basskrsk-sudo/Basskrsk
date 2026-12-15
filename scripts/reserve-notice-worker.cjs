'use strict';
// Separate reserve notification worker. No checkout handlers, payment credentials
// or Amvera requests. Deployment currently exposes only the read-only audit mode.
const {createNotificationRepository,createNotificationOutbox}=require('./reserve-notification-outbox.cjs');
const {sendReserveNotification,maxNotificationConfig}=require('./build-emergency-payment.cjs');
const PAGE_SIZE=10,MAX_RETRIES=3,BUDGET_MS=20000;
const KEY=/^(attempt:EM-[a-f0-9]{32}|(?:paid|receipt):[a-zA-Z0-9-]{10,100})$/;
const STATUSES=['due','deferred','sent','not_queued','exhausted','busy','failed','uncertain','error'];
function createWorker({repository,notify,now=Date.now,reportError=()=>{},cleanupReceiptContacts=false}){
 const outbox=createNotificationOutbox({repository,notify,now,reportError});
 async function run(after,send){
   const started=now();
   const page=await repository.listPending(after,PAGE_SIZE);
   if(!Array.isArray(page?.keys)||page.keys.length>PAGE_SIZE||typeof page.more!=='boolean'||(page.more&&!page.keys.length)||
      page.keys.some((k,i)=>typeof k!=='string'||!KEY.test(k)||k<=(i?page.keys[i-1]:after||'')))throw Error('Invalid worker page');
   const counts=Object.fromEntries(STATUSES.map(k=>[k,0]));
   let processed=0,retries=0;
   for(const key of page.keys){
     if(now()-started>=BUDGET_MS||(send&&retries>=MAX_RETRIES))break;
     try{
       let result=await outbox.inspect(key);
       if(send&&result.status==='due'){
         retries++;result=await outbox.retry(key);
       }else if(send&&(result.status==='sent'||result.expiredContact===true)){
         result=await outbox.retry(key); // best-effort pending cleanup only
       }
       if(!STATUSES.includes(result.status))throw Error('Unexpected notice status');
       counts[result.status]++;
     }catch{counts.error++;reportError('notice_worker_item_failed');}
     processed++;
   }
   const more=processed<page.keys.length||page.more;
   // Advancing over exhausted or bad individual entries prevents starvation.
   // An interrupted invocation may revisit entries: unique claims cap delivery.
   const nextAfter=more?(processed?page.keys[processed-1]:after):null;
   if(send&&nextAfter!==after)await repository.saveCursor(nextAfter);
   return {readOnly:!send,processed,retries,counts,more,nextAfter,partial:counts.error>0};
 }
 return {audit:after=>run(after,false),async drain(){
   const result=await run(await repository.readCursor(),true);
   if(cleanupReceiptContacts&&typeof repository.cleanupReceiptContacts==='function'){
     try{result.receiptCleanup=await repository.cleanupReceiptContacts(now());}
     catch{reportError('receipt_cleanup_failed');result.receiptCleanup={failed:true};}
   }
   return result;
 }};
}
async function openRepository(env){
 if(env.RESERVE_YDB_ENDPOINT!=='grpcs://ydb.serverless.yandexcloud.net:2135'||
    !/^\/ru-central1\/[a-z0-9]{20}\/etn61avdo771bma82st2$/.test(env.RESERVE_YDB_DATABASE||''))throw Error('Unexpected reserve database');
 const {Driver,TokenAuthService,TypedValues,TypedData}=require('ydb-sdk');
 const response=await fetch('http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',{headers:{'Metadata-Flavor':'Google'},signal:AbortSignal.timeout(2000),redirect:'error'});
 if(!response.ok)throw Error('Metadata unavailable');
 const token=await response.json();
 if(typeof token.access_token!=='string'||!token.access_token||!Number.isFinite(token.expires_in))throw Error('Invalid metadata token');
 const driver=new Driver({endpoint:env.RESERVE_YDB_ENDPOINT,database:env.RESERVE_YDB_DATABASE,authService:new TokenAuthService(token.access_token)});
 try{
   if(!await driver.ready(5000))throw Error('Reserve database unavailable');
   return {repository:createNotificationRepository(driver.tableClient,TypedValues,set=>TypedData.createNativeObjects(set),{testNamespace:false}),close:()=>driver.destroy()};
 }catch(e){try{await driver.destroy();}catch{}throw e;}
}
const PAYMENT_SETTINGS=['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY','RESERVE_RECONCILE_SHOP','RESERVE_RECONCILE_SECRET','EMERGENCY_SIGNING_KEY'];
const NOTICE_SETTINGS=['EMERGENCY_TELEGRAM_BOT_TOKEN','EMERGENCY_TELEGRAM_CHAT_ID','EMERGENCY_MAX_BOT_TOKEN','EMERGENCY_MAX_CHAT_ID','EMERGENCY_MAX_PRIVATE_USER_ID','EMERGENCY_MAX_PRIVATE_BOT_ID'];
function configured(env){
 const tg=/^\d+:[A-Za-z0-9_-]+$/.test(env.EMERGENCY_TELEGRAM_BOT_TOKEN||'')&&/^-?\d+$/.test(env.EMERGENCY_TELEGRAM_CHAT_ID||'');
 const max=!!maxNotificationConfig(env);
 // A malformed partial pair must not accidentally enable another channel.
 if((env.EMERGENCY_TELEGRAM_BOT_TOKEN||env.EMERGENCY_TELEGRAM_CHAT_ID)&&!tg)return false;
 if((env.EMERGENCY_MAX_BOT_TOKEN||env.EMERGENCY_MAX_CHAT_ID||env.EMERGENCY_MAX_PRIVATE_USER_ID!==undefined||env.EMERGENCY_MAX_PRIVATE_BOT_ID!==undefined)&&!max)return false;
 return tg||max;
}
function json(statusCode,data){
 return {statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(data)};
}
function createHandler({env=process.env,open=openRepository,notify=(kind,order)=>sendReserveNotification(kind,order,env),now=Date.now}={}){
 return async function handler(event){
   const fail=(statusCode,stage)=>json(statusCode,{ok:false,stage,paymentsEnabled:false});
   const mode=env.RESERVE_NOTICE_WORKER_MODE;
   if(env.RESERVE_NOTICE_WORKER_ONLY!=='1'||env.EMERGENCY_ENABLED!=='0'||env.EMERGENCY_EXPECT_TEST!=='1'||
      PAYMENT_SETTINGS.some(k=>env[k])||!['audit','send'].includes(mode))return fail(503,'disabled_guard');
   if(mode==='audit'&&(env.RESERVE_NOTICE_SEND_ENABLED==='1'||NOTICE_SETTINGS.some(k=>env[k])))return fail(503,'disabled_guard');
   if(mode==='send'&&(env.RESERVE_NOTICE_SEND_ENABLED!=='1'||!configured(env)))return fail(503,'notification_guard');
   // IAM-private raw invocation only. A timer adapter is a separate activation step.
   if(event?.httpMethod||event?.requestContext||event?.rawPath||event?.headers||event?.body!==undefined)return fail(400,'invalid_request');
   let input=event;
   if(typeof input==='string'){
     if(Buffer.byteLength(input)>1024)return fail(400,'invalid_request');
     try{input=JSON.parse(input);}catch{return fail(400,'invalid_request');}
   }
   if(!input||typeof input!=='object'||Array.isArray(input))return fail(400,'invalid_request');
   const fields=Object.keys(input).sort().join(',');
   if(mode==='audit'){
     if(input.action!=='reserve-notice-audit'||!['action','action,after'].includes(fields)||
        ('after' in input&&input.after!==null&&(typeof input.after!=='string'||!KEY.test(input.after))))return fail(400,'invalid_request');
   }else if(input.action!=='reserve-notice-drain'||fields!=='action')return fail(400,'invalid_request');
   let resource;
   try{
     resource=await open(env);
     if(resource.repository?.testNamespace!==false)throw Error('Expected live journal namespace');
     const worker=createWorker({repository:resource.repository,now,notify:mode==='audit'?async()=>{throw Error('Read-only audit');}:notify,reportError:()=>{}});
     const result=mode==='audit'?await worker.audit(input.after??null):await worker.drain();
     return json(result.partial?503:200,{ok:!result.partial,mode,paymentsEnabled:false,...result});
   }catch{return fail(503,'notice_worker');}
   finally{try{await resource?.close?.();}catch{}}
 };
}
module.exports={handler:createHandler(),createHandler,createWorker};
