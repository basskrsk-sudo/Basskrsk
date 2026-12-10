'use strict';
// A separate entrypoint for private notification acceptance: no sends, checkout,
// arbitrary recipient lookups, journal access or payment credentials.
const ACTIONS=new Set(['reserve-notify-check','reserve-notify-max-check','reserve-notify-network-check','reserve-club-binding-check','reserve-club-primary-check']);
// Exact known primary URLs; never accept an arbitrary host by path alone.
const PRIMARY_ORIGINS=new Map([
 ['https://хвостмаркет.рф','current_domain'],
 ['https://тайга-корм.рф','legacy_domain'],
 ['https://tajga-basskrsk.msk1.amvera.tech','amvera_origin']
].flatMap(([origin,kind])=>[[origin+'/api/max/webhook',kind],[new URL(origin).origin+'/api/max/webhook',kind]]));
const FORBIDDEN=['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY','RESERVE_RECONCILE_SHOP','RESERVE_RECONCILE_SECRET','EMERGENCY_SIGNING_KEY','RESERVE_YDB_ENDPOINT','RESERVE_YDB_DATABASE'];
function fail(statusCode,stage){
 return {statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify({ok:false,stage,paymentsEnabled:false})};
}
function createHandler({env=process.env,inspect=input=>require('./reserve-cloud-entry.cjs').notificationCheck(input),network=()=>require('./reserve-notify-network.cjs').diagnose(),clubInspect=options=>require('./reserve-club-binding.cjs').inspectBinding(options),transport=fetch}={}){
 return async function handler(event){
  if(env.RESERVE_NOTIFY_INSPECT_ONLY!=='1'||env.RESERVE_NOTIFY_CHECK!=='1'||env.EMERGENCY_ENABLED!=='0'||env.EMERGENCY_EXPECT_TEST!=='1'||FORBIDDEN.some(k=>env[k]))return fail(503,'disabled_guard');
  let input=event;
  if(typeof input==='string'){
   if(Buffer.byteLength(input)>256)return fail(400,'invalid_request');
   try{input=JSON.parse(input);}catch{return fail(400,'invalid_request');}
  }
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length!==1||!ACTIONS.has(input.action))return fail(400,'invalid_request');
  if(input.action==='reserve-club-primary-check'){
   const expires=Number(env.RESERVE_NOTIFY_EXPIRES);
   if(!Number.isSafeInteger(expires)||expires<=Date.now()||expires-Date.now()>2*60*60*1000)return fail(503,'test_session');
   const token=env.RESERVE_CLUB_MAX_TOKEN;
   if(typeof token!=='string'||!/^[!-~]{1,512}$/.test(token)||/^\*+$/.test(token))return fail(503,'club_configuration');
   try{
    const response=await transport('https://platform-api2.max.ru/subscriptions',{method:'GET',headers:{Authorization:token},redirect:'error',signal:AbortSignal.timeout(6000)});
    if(!response.ok)return fail(503,'club_inspection');
    const data=await response.json(),subs=data?.subscriptions;
    if(!Array.isArray(subs)||subs.length>100)return fail(503,'club_inspection');
    const primaryKind=subs.length===0?'absent':subs.length!==1?'ambiguous':PRIMARY_ORIGINS.get(subs[0]?.url)||'unrecognized';
    const onlyPrimary=['current_domain','legacy_domain','amvera_origin'].includes(primaryKind);
    const types=onlyPrimary?subs[0].update_types:undefined;
    const events=onlyPrimary&&(types==null||(Array.isArray(types)&&(!types.length||['bot_started','message_created','message_callback'].every(t=>types.includes(t)))));
    return {statusCode:200,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify({ok:true,paymentsEnabled:false,onlyPrimary,events,primaryKind,subscriptionCount:subs.length})};
   }catch{return fail(503,'club_inspection');}
  }
  if(input.action==='reserve-club-binding-check'){
   const expires=Number(env.RESERVE_NOTIFY_EXPIRES);
   if(!Number.isSafeInteger(expires)||expires<=Date.now()||expires-Date.now()>2*60*60*1000)return fail(503,'test_session');
   const token=env.RESERVE_CLUB_MAX_TOKEN;
   if(typeof token!=='string'||!/^[!-~]{1,512}$/.test(token)||/^\*+$/.test(token)||typeof clubInspect!=='function')return fail(503,'club_configuration');
   let binding=null;
   try{
    if(env.RESERVE_CLUB_BINDING){
     if(Buffer.byteLength(env.RESERVE_CLUB_BINDING)>1024)throw Error('binding');
     binding=JSON.parse(env.RESERVE_CLUB_BINDING);
     if(!binding||typeof binding!=='object'||Array.isArray(binding))throw Error('binding');
    }
   }catch{return fail(503,'club_configuration');}
   const paths=new Set(['/me','/subscriptions']);
   if(binding){
     const valid=v=>typeof v==='string'&&/^-?[1-9]\d{0,15}$/.test(v)&&Number.isSafeInteger(Number(v));
     if(!valid(binding.reviewer?.chatId)||!valid(binding.groups?.max))return fail(503,'club_configuration');
     paths.add('/chats/'+binding.reviewer.chatId);
     paths.add('/chats/'+binding.groups.max);
     paths.add('/chats/'+binding.groups.max+'/members/me');
   }
   try{
    const report=await clubInspect({binding,request:async path=>{
     if(!paths.has(path))throw Error('invalid_path');
     const response=await transport('https://platform-api2.max.ru'+path,{method:'GET',headers:{Authorization:token},redirect:'error',signal:AbortSignal.timeout(3500)});
     if(!response.ok)throw Error('max_unavailable');
     return response.json();
    }});
    const result={};
    for(const k of ['bot','mainWebhook','events','binding','dialog','group','member','admin','writePermission']){
      if(Object.hasOwn(report,k)){if(typeof report[k]!=='boolean')throw Error('invalid_result');result[k]=report[k];}
    }
    if(!Number.isSafeInteger(report.subscriptionCount)||report.subscriptionCount<0||report.subscriptionCount>100||result.bot!==true||result.binding!==(binding!==null)||typeof result.mainWebhook!=='boolean'||typeof result.events!=='boolean')throw Error('invalid_result');
    if(binding&&['dialog','group','member','admin','writePermission'].some(k=>typeof result[k]!=='boolean'))throw Error('invalid_result');
    result.subscriptionCount=report.subscriptionCount;
    return {statusCode:200,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify({ok:true,paymentsEnabled:false,...result})};
   }catch{return fail(503,'club_inspection');}
  }
  if(input.action==='reserve-notify-network-check'){
   const expires=Number(env.RESERVE_NOTIFY_EXPIRES);
   if(!Number.isSafeInteger(expires)||expires<=Date.now()||expires-Date.now()>2*60*60*1000)return fail(503,'test_session');
   try{return {statusCode:200,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify({ok:true,paymentsEnabled:false,...await network()})};}catch{return fail(503,'network_diagnostic');}
  }
  // Only the two read-only identity diagnostics can reach the underlying implementation.
  return inspect({action:input.action});
 };
}
module.exports={handler:createHandler(),createHandler};
