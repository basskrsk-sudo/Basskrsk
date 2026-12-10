'use strict';
// Independent MAX ingress contract. Activate only after a real gateway and
// native subscription acceptance. No provider, DNS or payment APIs here.
const {createHmac,timingSafeEqual}=require('node:crypto');
const ROUTE='/api/reserve-control/max-webhook';
const COMMANDS={'/reserve_on':'force_reserve','/reserve_off':'force_main','/reserve_auto':'auto'};
const MODES=new Set(Object.values(COMMANDS));
const TTL=120000;
const id=x=>['string','number'].includes(typeof x)&&/^-?[1-9]\d{0,15}$/.test(String(x))&&Number.isSafeInteger(Number(x))?String(x):null;
const validSecret=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{32,128}$/.test(s);
const eq=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&a.length<=256&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const json=(statusCode,data)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(data)});
function identity(reviewer){
 const r={chatId:id(reviewer?.chatId),userId:id(reviewer?.userId),botId:id(reviewer?.botId)};
 if(!r.chatId||!r.userId||!r.botId||r.userId.startsWith('-')||r.botId.startsWith('-')||r.userId===r.botId)throw Error('invalid_control_identity');
 return r;
}
function auth(event,secret){
 const entries=Object.entries(event?.headers||{}).filter(([k])=>k.toLowerCase()==='x-max-bot-api-secret');
 if(entries.length!==1||!eq(entries[0][1],secret))return false;
 const mult=Object.entries(event.multiValueHeaders||{}).filter(([k])=>k.toLowerCase()==='x-max-bot-api-secret');
 return !mult.length||(mult.length===1&&Array.isArray(mult[0][1])&&mult[0][1].length===1&&eq(mult[0][1][0],secret));
}
function sign(secret,r,mode,rev,expires){
 const data=mode+':'+rev+':'+expires;
 const sig=createHmac('sha256',secret).update('reserve-control-v1:'+r.chatId+':'+r.userId+':'+r.botId+':'+data).digest('hex');
 return 'rmode:'+data+':'+sig;
}
function parseAction(u,r,secret,now){
 const fresh=t=>Number.isSafeInteger(t)&&t>=now-TTL&&t<=now+5000;
 const user=x=>x?.is_bot===false&&id(x.user_id)===r.userId;
 const bot=x=>x?.is_bot===true&&id(x.user_id)===r.botId;
 const dialog=m=>m?.recipient?.chat_type==='dialog'&&id(m.recipient.chat_id)===r.chatId;
 const m=u?.message;
 if(!dialog(m)||typeof m.body?.mid!=='string'||!m.body.mid||m.body.mid.length>512||(u.chat_id!=null&&id(u.chat_id)!==r.chatId))return null;
 if(u.update_type==='message_created'){
   if(!user(m.sender)||id(m.recipient.user_id)!==r.botId||!fresh(m.timestamp)||m.link||typeof m.body.text!=='string')return null;
   const text=m.body.text.trim();
   if(text==='/reserve_status')return {type:'status'};
   if(Object.hasOwn(COMMANDS,text))return {type:'request',mode:COMMANDS[text]};
 }
 if(u.update_type==='message_callback'){
   const cb=u.callback;
   if(!user(cb?.user)||!bot(m.sender)||id(m.recipient.user_id)!==r.userId||!fresh(cb.timestamp)||typeof cb.callback_id!=='string'||!cb.callback_id||cb.callback_id.length>256||typeof cb.payload!=='string')return null;
   const match=cb.payload.match(/^rmode:(auto|force_main|force_reserve):(\d{1,12}):(\d{13}):([a-f0-9]{64})$/);
   if(!match)return null;
   const [,mode,rev,exp]=match,revision=Number(rev),expires=Number(exp);
   if(!MODES.has(mode)||expires<now||expires>now+TTL||!eq(cb.payload,sign(secret,r,mode,revision,expires)))return null;
   return {type:'confirm',mode,revision,callbackId:cb.callback_id};
 }
 return null;
}
function statusText(s,active,manualOnly=false){
 const names={auto:manualOnly?'Основной (ручной, по умолчанию)':'Автоматический',force_main:'Основной (ручной)',force_reserve:'Резерв (ручной)'};
 const main={healthy:'доступен',down:'недоступен',uncertain:'не подтверждён',unknown:'нет свежей проверки'};
 return (active?'Управление оплатой':'ТЕСТ — управление маршрутизацией не включено')+'\nРежим: '+names[s.mode]+'\nАмвера: '+main[s.main]+'\nРезерв: '+(s.reserveReady?'готов':'не подтверждён')+'\nВыбранный маршрут: '+({main:'основной',reserve:'резервный',hold:'пауза'}[s.target])+'\nВерсия режима: '+s.revision;
}
function createWebhook({enabled=false,active=false,manualOnly=false,secret,reviewer,controller,verify,deliver,ack=async()=>{},now=Date.now}={}){
 const r=enabled?identity(reviewer):null;
 if(enabled&&(!validSecret(secret)||!controller||typeof verify!=='function'||typeof deliver!=='function'))throw Error('invalid_control_config');
 return async event=>{
   if(!enabled)return json(503,{ok:false,stage:'disabled'});
   if(event?.httpMethod!=='POST'||event.path!==ROUTE||event.isBase64Encoded===true||typeof event.body!=='string'||Buffer.byteLength(event.body)>32768||Object.keys(event.queryStringParameters||{}).length)return json(400,{ok:false});
   if(!auth(event,secret))return json(401,{ok:false});
   let update;try{update=JSON.parse(event.body);}catch{return json(400,{ok:false});}
   const action=parseAction(update,r,secret,now());
   if(!action)return json(200,{ok:true,ignored:true});
   try{
     // Revalidate the actual private MAX dialog and bound human/bot before
     // exposing state or permitting even a confirmed mode change.
     if(await verify()!==true)return json(503,{ok:false,stage:'identity'});
     let message;
     const format=s=>statusText(s,active,manualOnly)+(manualOnly?'\nРежим действует только для новых независимых QR /q. Старые QR не переключаются.\nРезерв: https://pay.хвостмаркет.рф':'');
     if(action.type==='status')message={text:format(await controller.status())};
     else if(manualOnly&&action.mode==='auto')message={text:'Автоматический режим отключён. Используйте /reserve_on, /reserve_off, /reserve_status.'};
     else if(action.type==='request'){
       const status=await controller.status(),label={force_reserve:'Включить резервную оплату',force_main:'Вернуть основной сайт',auto:'Включить автоматический режим'}[action.mode];
       const payload=sign(secret,r,action.mode,status.revision,now()+TTL);
       message={text:format(status)+'\n\nПодтвердите: '+label,attachments:[{type:'inline_keyboard',payload:{buttons:[[{type:'callback',text:'Подтвердить',payload}]]}}]};
     }else{
       const result=await controller.setMode(action.mode,action.revision);
       const label=result.reason==='saved'?'Режим сохранён.':result.reason==='unverified'?'Переключение отклонено: нет свежей проверки.':result.reason==='already'?'Этот режим уже выбран.':'Подтверждение устарело.';
       message={text:label+'\n'+format(result.status)};
     }
     let replied=false;try{replied=await deliver(message)===true;}catch{}
     if(action.callbackId){try{await ack(action.callbackId,replied?'Решение обработано':'Проверьте /reserve_status');}catch{}}
     return json(200,{ok:true,replied});
   }catch{return json(503,{ok:false,stage:'control'});}
 };
}
module.exports={ROUTE,createWebhook};
