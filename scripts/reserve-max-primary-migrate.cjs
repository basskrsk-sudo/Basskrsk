'use strict';
// Private, explicit migration. No payment, routing or DNS mutations.
const {createHmac}=require('node:crypto');
const {snapshot,HOOK,TYPES,PRIMARY,makeAPI}=require('./reserve-native-max-attach.cjs');
const {createPrivateTransport}=require('./reserve-club-max-ingress.cjs');
const OLD=new URL('https://тайга-корм.рф/api/max/webhook').href;
const NEW=new URL('https://хвостмаркет.рф/api/max/webhook').href;
const REQUIRED=['bot_started','message_created','message_callback'];
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const need=(v,stage='migration_guard')=>{if(!v)throw Error(stage);};
const TRANSIENT=new Set(['identity_unavailable','inventory_unavailable','old_receiver_unconfirmed','new_receiver_unconfirmed','reserve_receiver_unconfirmed']);
const DIAGNOSTIC=new Set([...TRANSIENT,'invalid_secret','identity_mismatch','inventory_invalid','inventory_changed','configuration_guard','input_guard','deadline','migration_guard']);
const failureStage=e=>DIAGNOSTIC.has(e?.message)?e.message:'request_unconfirmed';
const secretOk=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{5,256}$/.test(s);
const allowed=u=>PRIMARY.has(u)&&[OLD,NEW].includes(new URL(u).href);
const validTypes=t=>t===null||Array.isArray(t)&&t.length<=100&&t.every(x=>typeof x==='string'&&/^[a-z_]{1,60}$/.test(x))&&equal(t,[...new Set(t)].sort())&&REQUIRED.every(x=>t.includes(x));
function original(o){
 need(o&&Object.keys(o).sort().join(',')==='primary,types'&&allowed(o.primary)&&new URL(o.primary).href===OLD&&validTypes(o.types));
 return {primary:o.primary,types:o.types};
}
function inventory(raw){
 const s=new Map();
 for(const [url,types] of snapshot(raw)){
   need(url===HOOK||allowed(url));const k=new URL(url).href;need(!s.has(k));s.set(k,{url,types});
 }
 return s;
}
const exact=(s,k,t)=>s.size===2&&s.has(k)&&equal(s.get(k).types,t)&&equal(s.get(HOOK)?.types,TYPES);
const reserveOnly=s=>s.size===1&&equal(s.get(HOOK)?.types,TYPES);
function apiFor(token,transport=fetch){
 const api=makeAPI(token,transport);
 return async(method,p)=>{
   if(method!=='DELETE')return api(method,p);
   need(allowed(p?.url)); // Never delete the reserve-control hook.
   await transport('https://platform-api2.max.ru/subscriptions?'+new URLSearchParams({url:p.url}),{method,headers:{Authorization:token,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(4500)});
 };
}
async function noop(url,secret,primary,transport){
 if(!secretOk(secret)||!(primary?allowed(url):url===HOOK))return false;
 try{
   const r=await transport(new URL(url).href,{method:'POST',headers:{'Content-Type':'application/json','X-Max-Bot-Api-Secret':secret},body:JSON.stringify({update_type:primary?'reserve_manual_control_preflight_noop':'reserve_subscription_preflight_noop'}),redirect:'error',signal:AbortSignal.timeout(4500)});
   if(r.status!==200)return false;
   const reader=r.body?.getReader();if(!reader)return false;
   const chunks=[];let n=0;
   try{for(;;){const {done,value}=await reader.read();if(done)break;n+=value.byteLength;if(n>2048)return false;chunks.push(Buffer.from(value));}}finally{try{await reader.cancel();}catch{}}
   const j=JSON.parse(Buffer.concat(chunks).toString('utf8'));return j?.ok===true&&(primary?j.reserveControlIsolated===true:j.ignored===true);
 }catch{return false;}
}
function operations({api,verifyIdentity,verifyPrimary,verifyReserve,primarySecret,reserveSecret,clock=Date.now,deadline=clock()+105000,sleep=ms=>new Promise(r=>setTimeout(r,ms))}){
 const check=()=>need(clock()<deadline,'deadline');
 async function read(){
   for(let i=0;i<2;i++){
     check();let raw;
     try{raw=await api('GET');}catch{if(i===1)throw Error('inventory_unavailable');continue;}
     // An invalid or unexpected inventory is a definitive guard, not a
     // transport failure. Never retry a mutation using a different snapshot.
     try{return inventory(raw);}catch{throw Error('inventory_invalid');}
   }
   throw Error('inventory_unavailable');
 }
 async function write(method,p){check();try{await api(method,p);}catch{}}
 async function init(){
   need(secretOk(primarySecret)&&secretOk(reserveSecret)&&primarySecret!==reserveSecret,'invalid_secret');
   check();let identity;
   try{identity=await verifyIdentity();}catch{throw Error('identity_unavailable');}
   need(identity===true,'identity_mismatch');
 }
 async function receivers(url,checkNew=false){
   check();
   const checks=[{stage:new URL(url).href===NEW?'new_receiver_unconfirmed':'old_receiver_unconfirmed',call:()=>verifyPrimary(url,primarySecret)}];
   if(checkNew&&new URL(url).href!==NEW)checks.push({stage:'new_receiver_unconfirmed',call:()=>verifyPrimary(NEW,primarySecret)});
   checks.push({stage:'reserve_receiver_unconfirmed',call:()=>verifyReserve(reserveSecret)});
   const results=await Promise.allSettled(checks.map(c=>Promise.resolve().then(c.call)));
   for(let i=0;i<results.length;i++)need(results[i].status==='fulfilled'&&results[i].value===true,checks[i].stage);
   return true;
 }
 async function preflight(){
   await init();const s=await read();
   if(s.has(NEW)&&validTypes(s.get(NEW).types)&&exact(s,NEW,s.get(NEW).types)){
     await receivers(NEW);need(exact(await read(),NEW,s.get(NEW).types),'inventory_changed');
     return {ok:true,already:true};
   }
   let o;
   try{o=original({primary:s.get(OLD)?.url,types:s.get(OLD)?.types});}catch{throw Error('inventory_invalid');}
   need(exact(s,OLD,o.types),'inventory_invalid');
   await receivers(o.primary,true);
   need(exact(await read(),OLD,o.types),'inventory_changed');
   return {ok:true,already:false,original:o};
 }
 async function guardedPreflight(){
   // Retry only read-only checks, never DELETE/registration. Keep sufficient
   // time for recovery; a slow or mismatched receiver still blocks migration.
   for(let i=0;i<2;i++){
     try{return await preflight();}catch(e){
       if(i===1||!TRANSIENT.has(failureStage(e))||deadline-clock()<85000)throw e;
       await sleep(1200);
     }
   }
 }
 async function restore(o){
   // Do not touch an unknown inventory or remove the candidate when old
   // receiver cannot be verified. Preserve exact original event types.
   need(await receivers(o.primary));
   let s=await read();
   for(const k of [OLD,NEW])if(s.has(k))need(equal(s.get(k).types,o.types));
   if(s.has(HOOK))need(equal(s.get(HOOK).types,TYPES));
   if(s.has(NEW)){await write('DELETE',{url:s.get(NEW).url});s=await read();need(!s.has(NEW));}
   if(!s.has(OLD)){await write('POST',{url:o.primary,secret:primarySecret,...(o.types?{update_types:o.types}:{})});s=await read();}
   need(s.has(OLD)&&equal(s.get(OLD).types,o.types)&&!s.has(NEW));
   if(!s.has(HOOK)){await write('POST',{url:HOOK,secret:reserveSecret,update_types:TYPES});s=await read();}
   need(exact(s,OLD,o.types)&&await receivers(o.primary)&&exact(await read(),OLD,o.types));
   return true;
 }
 async function migrate(expected){
   const o=original(expected);let attempted=false;
   try{
     const p=await guardedPreflight();
     if(p.already){need(exact(await read(),NEW,o.types));return {ok:true,attempted:false,target:true,restored:false};}
     need(p.original.primary===o.primary&&equal(p.original.types,o.types)&&deadline-clock()>=65000);
     // No deliberate overlap: main MAX handler does not deduplicate all
     // updates. Short ordinary event delivery interruption is possible.
     attempted=true;await write('DELETE',{url:o.primary});need(reserveOnly(await read()));
     await write('POST',{url:NEW,secret:primarySecret,...(o.types?{update_types:o.types}:{})});
     need(exact(await read(),NEW,o.types)&&await receivers(NEW)&&exact(await read(),NEW,o.types));
     return {ok:true,attempted:true,target:true,restored:false};
   }catch(e){
     if(!attempted)return {ok:false,attempted:false,target:false,restored:false,stage:failureStage(e)};
     try{return {ok:false,attempted:true,target:false,restored:await restore(o)};}
     catch{return {ok:false,attempted:true,target:false,restored:false};}
   }
 }
 async function reconcile(expected){
   const o=original(expected);await init();const s=await read();
   if(exact(s,NEW,o.types)){
     // A temporarily unavailable receiver is different from an invalid
     // inventory. Give read-only checks a bounded retry before recovery.
     // Diagnostic exceptions must not bypass the guarded rollback path.
     let verified=false;
     for(let i=0;i<2;i++){
       try{await receivers(NEW);verified=true;break;}
       catch(e){
         if(!TRANSIENT.has(failureStage(e)))throw e;
         if(i===1||deadline-clock()<85000)break;
         await sleep(1200);
       }
     }
     need(exact(await read(),NEW,o.types),'inventory_changed');
     if(verified)return {ok:true,target:true,restored:false};
     // restore verifies the old and reserve receivers again before writes.
     return {ok:false,target:false,restored:await restore(o)};
   }
   if(exact(s,OLD,o.types)){
     await receivers(o.primary);
     need(exact(await read(),OLD,o.types),'inventory_changed');
     return {ok:false,target:false,restored:true};
   }
   return {ok:false,target:false,restored:await restore(o)};
 }
 return {preflight,migrate,reconcile};
}
function createHandler({env=process.env,clock=Date.now,transport=fetch}={}){
 const response=(statusCode,report)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(report)});
 return async event=>{
   try{
     const expires=Number(env.RESERVE_NATIVE_MAX_EXPIRES),now=clock();
     need(env.RESERVE_NATIVE_MAX_MIGRATE==='1'&&env.RESERVE_STAGE_ONLY==='1'&&env.EMERGENCY_ENABLED==='0'&&env.EMERGENCY_EXPECT_TEST==='1'&&Number.isSafeInteger(expires)&&expires>now&&expires-now<=900000,'configuration_guard');
     need(!Object.keys(env).some(k=>/^(?:YOOKASSA_|YUKASSA_|RESERVE_YDB_|RESERVE_RECONCILE_|EMERGENCY_(?:SHOP|SECRET|SIGNING|TELEGRAM))/.test(k)),'configuration_guard');
     const token=env.EMERGENCY_MAX_BOT_TOKEN,reviewer={chatId:env.EMERGENCY_MAX_CHAT_ID,userId:env.EMERGENCY_MAX_PRIVATE_USER_ID,botId:env.EMERGENCY_MAX_PRIVATE_BOT_ID};
     const max=createPrivateTransport({token,reviewer,transport});
     if(typeof event==='string'){need(Buffer.byteLength(event)<=4096,'input_guard');event=JSON.parse(event);}
     need(event&&typeof event==='object'&&!Array.isArray(event)&&secretOk(event.primarySecret),'input_guard');
     const keys=Object.keys(event).sort().join(',');
     const ops=operations({api:apiFor(token,transport),verifyIdentity:max.verify,verifyPrimary:(u,s)=>noop(u,s,true,transport),verifyReserve:s=>noop(HOOK,s,false,transport),primarySecret:event.primarySecret,reserveSecret:createHmac('sha256',token).update('hvostmarket-reserve-manual-webhook-v1').digest('hex'),clock,deadline:Math.min(now+105000,expires-5000)});
     if(event.action==='preflight'&&keys==='action,primarySecret')return response(200,await ops.preflight());
     need(keys==='action,original,primarySecret'&&['migrate','reconcile'].includes(event.action),'input_guard');
     return response(200,await ops[event.action](event.original));
   }catch(e){return response(503,{ok:false,stage:failureStage(e)});}
 };
}
module.exports={handler:createHandler(),createHandler,operations,inventory,apiFor,OLD,NEW,HOOK,TYPES};
