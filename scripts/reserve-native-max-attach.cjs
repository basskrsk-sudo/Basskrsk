'use strict';
// Private, expiring, IAM-only management invocation in disabled checkout staging.
// Only the exact existing primary and independent control webhook are permitted.
const {createHmac}=require('node:crypto');
const {createPrivateTransport}=require('./reserve-club-max-ingress.cjs');
const API='https://platform-api2.max.ru/subscriptions';
const HOOK='https://d5dq1bmrrc88057n5bub.wnq2w1o5.apigw.yandexcloud.net/api/reserve-control/max-webhook';
const PRIMARY=new Set(['https://хвостмаркет.рф','https://тайга-корм.рф','https://tajga-basskrsk.msk1.amvera.tech'].flatMap(u=>[u+'/api/max/webhook',new URL(u).origin+'/api/max/webhook']));
const REQUIRED=['bot_started','message_created','message_callback'];
const TYPES=['message_callback','message_created'];
const requireOk=(ok,code)=>{if(!ok)throw Error(code);};
const secretOk=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{5,256}$/.test(s);
const validToken=s=>typeof s==='string'&&/^[!-~]{1,512}$/.test(s)&&!/^\*+$/.test(s);
const validId=s=>typeof s==='string'&&/^-?[1-9]\d{0,15}$/.test(s)&&Number.isSafeInteger(Number(s));
const response=(statusCode,report)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(report)});
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function snapshot(value){
 const rows=value?.subscriptions;
 requireOk(Array.isArray(rows)&&rows.length<=20,'invalid_inventory');
 const result=new Map();
 for(const r of rows){
   requireOk(r&&typeof r.url==='string'&&r.url.length<=2048&&!result.has(r.url),'invalid_inventory');
   const t=r.update_types;
   requireOk(t==null||Array.isArray(t)&&t.length<=100&&t.every(x=>typeof x==='string'&&/^[a-z_]{1,60}$/.test(x)),'invalid_inventory');
   result.set(r.url,t?.length?[...new Set(t)].sort():null);
 }
 return result;
}
function exact(list,primary,types,withManual){
 return list.size===(withManual?2:1)&&list.has(primary)&&equal(list.get(primary),types)&&(!withManual||equal(list.get(HOOK),TYPES));
}
async function boundedJSON(r,limit=65536){
 requireOk(r.ok,'http_failed');
 const reader=r.body?.getReader();
 requireOk(reader,'response_invalid');
 let size=0;const chunks=[];
 try{
   for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;requireOk(size<=limit,'response_invalid');chunks.push(Buffer.from(value));}
 }finally{try{await reader.cancel();}catch{}}
 return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function makeAPI(token,transport=fetch){
 requireOk(validToken(token),'invalid_token');
 return async(method,payload)=>{
   let url=API;
   if(method==='POST'){
     requireOk(payload&&(PRIMARY.has(payload.url)||payload.url===HOOK),'url_guard');
     requireOk(secretOk(payload.secret),'secret_guard');
   }else if(method==='DELETE'){
     requireOk(payload?.url===HOOK,'delete_guard');
     url+='?'+new URLSearchParams({url:HOOK});
   }else requireOk(method==='GET'&&payload===undefined,'method_guard');
   const r=await transport(url,{method,headers:{Authorization:token,Accept:'application/json',...(method==='POST'?{'Content-Type':'application/json'}:{})},...(method==='POST'?{body:JSON.stringify(payload)}:{}),redirect:'error',signal:AbortSignal.timeout(4500)});
   return boundedJSON(r);
 };
}
async function noOp(url,secret,primary,transport=fetch){
 if(!secretOk(secret)||!(primary?PRIMARY.has(url):url===HOOK))return false;
 try{
   const r=await transport(new URL(url).href,{method:'POST',headers:{'Content-Type':'application/json','X-Max-Bot-Api-Secret':secret},
     body:JSON.stringify({update_type:primary?'reserve_manual_control_preflight_noop':'reserve_subscription_preflight_noop'}),
     redirect:'error',signal:AbortSignal.timeout(4500)});
   const j=await boundedJSON(r,2048);
   return r.status===200&&j?.ok===true&&(primary?j.reserveControlIsolated===true:j.ignored===true);
 }catch{return false;}
}
function validateOriginal(original){
 requireOk(original&&typeof original==='object'&&Object.keys(original).sort().join(',')==='primary,types'&&PRIMARY.has(original.primary),'original_guard');
 const types=original.types;
 requireOk(types===null||Array.isArray(types)&&types.length<=100&&types.every(t=>typeof t==='string'&&/^[a-z_]{1,60}$/.test(t))&&equal(types,[...new Set(types)].sort())&&REQUIRED.every(t=>types.includes(t)),'original_guard');
 return {primary:original.primary,types};
}
async function inspectOriginal({api,verifyIdentity,verifyPrimary,verifyReserve,primarySecret,reserveSecret}){
 requireOk(secretOk(primarySecret)&&secretOk(reserveSecret)&&primarySecret!==reserveSecret,'invalid_secret');
 requireOk(await verifyIdentity()===true,'identity_failed');
 const current=snapshot(await api('GET')),known=[...current.keys()].filter(u=>PRIMARY.has(u));
 requireOk(known.length===1,'unexpected_primary');
 const original=validateOriginal({primary:known[0],types:current.get(known[0])});
 const {primary,types}=original,alreadyAttached=exact(current,primary,types,true);
 requireOk(alreadyAttached||exact(current,primary,types,false),'unexpected_inventory');
 requireOk(await verifyPrimary(primary,primarySecret),'primary_guard_failed');
 requireOk(await verifyReserve(reserveSecret),'reserve_guard_failed');
 return {original,alreadyAttached};
}
async function restoreOriginal({api,verifyPrimary,primarySecret,original,list=async()=>snapshot(await api('GET'))}){
 const {primary,types}=validateOriginal(original);
 requireOk(secretOk(primarySecret)&&await verifyPrimary(primary,primarySecret),'primary_guard_failed');
 let current=await list();
 requireOk([...current.keys()].every(u=>u===primary||u===HOOK),'unknown_subscription');
 if(!current.has(primary)||!equal(current.get(primary),types)){
   try{await api('POST',{url:primary,secret:primarySecret,...(types?{update_types:types}:{})});}catch{}
   current=await list();
 }
 requireOk(current.has(primary)&&equal(current.get(primary),types)&&await verifyPrimary(primary,primarySecret),'primary_restore_failed');
 if(current.has(HOOK)){
   try{await api('DELETE',{url:HOOK});}catch{}
 }
 current=await list();
 requireOk(exact(current,primary,types,false)&&await verifyPrimary(primary,primarySecret),'rollback_unconfirmed');
 return true;
}
const stages=new Set(['preflight','identity','primary_guard','reserve_guard','inventory_changed','attach','parallel_not_verified','rollback','done']);
async function attach({api,verifyIdentity,verifyPrimary,verifyReserve,primarySecret,reserveSecret,original,clock=Date.now,deadline=clock()+110000}){
 const report={ok:false,primaryPreserved:false,manualRegistered:false,alreadyAttached:false,attempted:false,rolledBack:false,rollbackRequired:false,modeChanged:false,realPayments:0,realMessages:0,stage:'preflight'};
 let primary,types,before;
 const checkTime=()=>requireOk(clock()<deadline,'deadline');
 async function list(){
   let error;
   for(let i=0;i<2;i++){try{checkTime();return snapshot(await api('GET'));}catch(e){error=e;}}
   throw error;
 }
 // Only after a known original configuration has been captured. Never delete
 // the primary. If a provider replaces it, restore it first and verify.
 async function restore(){
   await restoreOriginal({api:async(...args)=>{checkTime();return api(...args);},verifyPrimary,primarySecret,original:{primary,types},list});
   report.primaryPreserved=true;report.rolledBack=true;
 }
 try{
   requireOk(secretOk(primarySecret)&&secretOk(reserveSecret)&&primarySecret!==reserveSecret,'invalid_secret');
   report.stage='identity';requireOk(await verifyIdentity()===true,'identity_failed');
   report.stage='preflight';before=await list();
   const known=[...before.keys()].filter(u=>PRIMARY.has(u));
   requireOk(known.length===1,'unexpected_primary');
   primary=known[0];types=before.get(primary);
   if(original!==undefined){const expected=validateOriginal(original);requireOk(primary===expected.primary&&equal(types,expected.types),'original_changed');}
   requireOk(types===null||REQUIRED.every(t=>types.includes(t)),'primary_events_missing');
   const existing=exact(before,primary,types,true);
   requireOk(existing||exact(before,primary,types,false),'unexpected_inventory');
   report.stage='primary_guard';requireOk(await verifyPrimary(primary,primarySecret),'primary_guard_failed');
   report.primaryPreserved=true;
   report.stage='reserve_guard';requireOk(await verifyReserve(reserveSecret),'reserve_guard_failed');
   report.stage='inventory_changed';report.primaryPreserved=false;
   requireOk(exact(await list(),primary,types,existing),'inventory_changed');report.primaryPreserved=true;
   if(existing){
     report.manualRegistered=true;report.alreadyAttached=true;report.ok=true;report.stage='done';return report;
   }
   report.stage='attach';
   // Only one initial POST. Regardless of its result, read back actual state.
   // Keep enough time for a bounded recovery sequence inside the same call.
   requireOk(deadline-clock()>=60000,'insufficient_rollback_time');
   report.attempted=true;report.primaryPreserved=false;
   try{await api('POST',{url:HOOK,update_types:TYPES,secret:reserveSecret});}catch{}
   report.stage='parallel_not_verified';
   const current=await list();
   requireOk(exact(current,primary,types,true)&&await verifyPrimary(primary,primarySecret)&&await verifyReserve(reserveSecret),'parallel_not_verified');
   requireOk(exact(await list(),primary,types,true),'parallel_not_verified');
   report.primaryPreserved=true;report.manualRegistered=true;report.ok=true;report.stage='done';
 }catch{
   if(report.attempted){
     try{await restore();}catch{report.primaryPreserved=false;report.rollbackRequired=true;report.stage='rollback';}
   }
   if(!stages.has(report.stage))report.stage='preflight';
 }
 return report;
}
function configuration(env,now){
 const expires=Number(env.RESERVE_NATIVE_MAX_EXPIRES);
 requireOk(env.RESERVE_NATIVE_MAX_ATTACH==='1'&&env.RESERVE_STAGE_ONLY==='1'&&env.EMERGENCY_ENABLED==='0'&&env.EMERGENCY_EXPECT_TEST==='1'&&Number.isSafeInteger(expires)&&expires>now&&expires-now<=900000,'guard');
 requireOk(!Object.keys(env).some(k=>/^(?:YOOKASSA_|YUKASSA_|RESERVE_YDB_|RESERVE_RECONCILE_|EMERGENCY_(?:SHOP|SECRET|SIGNING|TELEGRAM))/.test(k)),'credential_guard');
 const token=env.EMERGENCY_MAX_BOT_TOKEN,reviewer={chatId:env.EMERGENCY_MAX_CHAT_ID,userId:env.EMERGENCY_MAX_PRIVATE_USER_ID,botId:env.EMERGENCY_MAX_PRIVATE_BOT_ID};
 requireOk(validToken(token)&&Object.values(reviewer).every(validId)&&!reviewer.userId.startsWith('-')&&!reviewer.botId.startsWith('-')&&reviewer.userId!==reviewer.botId,'binding_guard');
 return {token,reviewer,reserveSecret:createHmac('sha256',token).update('hvostmarket-reserve-manual-webhook-v1').digest('hex')};
}
const diagnosticStages=new Set(['invalid_secret','identity_failed','invalid_inventory','unexpected_primary','unexpected_inventory','original_guard','primary_guard_failed','reserve_guard_failed','http_failed','response_invalid']);
function createHandler({env=process.env,clock=Date.now,transport=fetch,transportFactory=createPrivateTransport}={}){
 return async event=>{
   try{
     const c=configuration(env,clock());
     if(typeof event==='string'){requireOk(Buffer.byteLength(event)<=1024,'input');event=JSON.parse(event);}
     requireOk(event&&typeof event==='object'&&!Array.isArray(event)&&secretOk(event.primarySecret),'input');
     const keys=Object.keys(event).sort().join(',');
     const max=transportFactory({token:c.token,reviewer:c.reviewer,transport});
     const args={api:makeAPI(c.token,transport),verifyIdentity:max.verify,
       verifyPrimary:(u,s)=>noOp(u,s,true,transport),verifyReserve:s=>noOp(HOOK,s,false,transport),
       primarySecret:event.primarySecret,reserveSecret:c.reserveSecret,clock};
     if(event.action==='reserve-native-max-preflight'&&keys==='action,primarySecret'){
       try{
         const result=await inspectOriginal(args);
         return response(200,{ok:true,...result});
       }catch(e){
         const stage=diagnosticStages.has(e?.message)?e.message:'request_unconfirmed';
         return response(503,{ok:false,stage,modeChanged:false,realPayments:0,realMessages:0});
       }
     }
     if(event.action==='reserve-native-max-restore'&&keys==='action,original,primarySecret'){
       requireOk(await max.verify()===true,'identity_failed');
       return response(200,{ok:await restoreOriginal({...args,original:event.original}),primaryPreserved:true,manualRegistered:false});
     }
     requireOk(event.action==='reserve-native-max-attach'&&keys==='action,original,primarySecret','input');
     const result=await attach({...args,original:validateOriginal(event.original)});
     return response(200,result);
   }catch{return response(503,{ok:false,stage:'guard',modeChanged:false,realPayments:0,realMessages:0});}
 };
}
module.exports={handler:createHandler(),createHandler,attach,inspectOriginal,restoreOriginal,validateOriginal,snapshot,exact,makeAPI,HOOK,TYPES,PRIMARY};
