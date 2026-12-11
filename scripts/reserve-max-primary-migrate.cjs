'use strict';
// Private, explicit migration. No payment, routing or DNS mutations.
const {createHmac}=require('node:crypto');
const {snapshot,HOOK,TYPES,PRIMARY,makeAPI}=require('./reserve-native-max-attach.cjs');
const {createPrivateTransport}=require('./reserve-club-max-ingress.cjs');
const OLD=new URL('https://тайга-корм.рф/api/max/webhook').href;
const NEW=new URL('https://хвостмаркет.рф/api/max/webhook').href;
const REQUIRED=['bot_started','message_created','message_callback'];
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const need=(v)=>{if(!v)throw Error('migration_guard');};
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
function operations({api,verifyIdentity,verifyPrimary,verifyReserve,primarySecret,reserveSecret,clock=Date.now,deadline=clock()+105000}){
 const check=()=>need(clock()<deadline);
 async function read(){let e;for(let i=0;i<2;i++){try{check();return inventory(await api('GET'));}catch(x){e=x;}}throw e;}
 async function write(method,p){check();try{await api(method,p);}catch{}}
 async function init(){need(secretOk(primarySecret)&&secretOk(reserveSecret)&&primarySecret!==reserveSecret&&await verifyIdentity()===true);}
 async function receivers(url,checkNew=false){
   check();
   return (await Promise.all([verifyPrimary(url,primarySecret),checkNew?verifyPrimary(NEW,primarySecret):true,verifyReserve(reserveSecret)])).every(x=>x===true);
 }
 async function preflight(){
   await init();const s=await read();
   if(s.has(NEW)&&validTypes(s.get(NEW).types)&&exact(s,NEW,s.get(NEW).types)){
     need(await receivers(NEW)&&exact(await read(),NEW,s.get(NEW).types));
     return {ok:true,already:true};
   }
   const o=original({primary:s.get(OLD)?.url,types:s.get(OLD)?.types});
   need(exact(s,OLD,o.types)&&await receivers(o.primary,true)&&exact(await read(),OLD,o.types));
   return {ok:true,already:false,original:o};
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
     const p=await preflight();
     if(p.already){need(exact(await read(),NEW,o.types));return {ok:true,attempted:false,target:true,restored:false};}
     need(p.original.primary===o.primary&&equal(p.original.types,o.types)&&deadline-clock()>=65000);
     // No deliberate overlap: main MAX handler does not deduplicate all
     // updates. Short ordinary event delivery interruption is possible.
     attempted=true;await write('DELETE',{url:o.primary});need(reserveOnly(await read()));
     await write('POST',{url:NEW,secret:primarySecret,...(o.types?{update_types:o.types}:{})});
     need(exact(await read(),NEW,o.types)&&await receivers(NEW)&&exact(await read(),NEW,o.types));
     return {ok:true,attempted:true,target:true,restored:false};
   }catch{
     if(!attempted)return {ok:false,attempted:false,target:false,restored:false};
     try{return {ok:false,attempted:true,target:false,restored:await restore(o)};}
     catch{return {ok:false,attempted:true,target:false,restored:false};}
   }
 }
 async function reconcile(expected){
   const o=original(expected);await init();const s=await read();
   if(exact(s,NEW,o.types)&&await receivers(NEW)&&exact(await read(),NEW,o.types))return {ok:true,target:true,restored:false};
   if(exact(s,OLD,o.types)&&await receivers(o.primary)&&exact(await read(),OLD,o.types))return {ok:false,target:false,restored:true};
   return {ok:false,target:false,restored:await restore(o)};
 }
 return {preflight,migrate,reconcile};
}
function createHandler({env=process.env,clock=Date.now,transport=fetch}={}){
 const response=(statusCode,report)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(report)});
 return async event=>{
   try{
     const expires=Number(env.RESERVE_NATIVE_MAX_EXPIRES),now=clock();
     need(env.RESERVE_NATIVE_MAX_MIGRATE==='1'&&env.RESERVE_STAGE_ONLY==='1'&&env.EMERGENCY_ENABLED==='0'&&env.EMERGENCY_EXPECT_TEST==='1'&&Number.isSafeInteger(expires)&&expires>now&&expires-now<=900000);
     need(!Object.keys(env).some(k=>/^(?:YOOKASSA_|YUKASSA_|RESERVE_YDB_|RESERVE_RECONCILE_|EMERGENCY_(?:SHOP|SECRET|SIGNING|TELEGRAM))/.test(k)));
     const token=env.EMERGENCY_MAX_BOT_TOKEN,reviewer={chatId:env.EMERGENCY_MAX_CHAT_ID,userId:env.EMERGENCY_MAX_PRIVATE_USER_ID,botId:env.EMERGENCY_MAX_PRIVATE_BOT_ID};
     const max=createPrivateTransport({token,reviewer,transport});
     if(typeof event==='string'){need(Buffer.byteLength(event)<=4096);event=JSON.parse(event);}
     need(event&&typeof event==='object'&&!Array.isArray(event)&&secretOk(event.primarySecret));
     const keys=Object.keys(event).sort().join(',');
     const ops=operations({api:apiFor(token,transport),verifyIdentity:max.verify,verifyPrimary:(u,s)=>noop(u,s,true,transport),verifyReserve:s=>noop(HOOK,s,false,transport),primarySecret:event.primarySecret,reserveSecret:createHmac('sha256',token).update('hvostmarket-reserve-manual-webhook-v1').digest('hex'),clock,deadline:Math.min(now+105000,expires-5000)});
     if(event.action==='preflight'&&keys==='action,primarySecret')return response(200,await ops.preflight());
     need(keys==='action,original,primarySecret'&&['migrate','reconcile'].includes(event.action));
     return response(200,await ops[event.action](event.original));
   }catch{return response(503,{ok:false,stage:'guard_or_receiver'});}
 };
}
module.exports={handler:createHandler(),createHandler,operations,inventory,apiFor,OLD,NEW,HOOK,TYPES};
