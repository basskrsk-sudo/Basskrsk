'use strict';
// Independent MAX ingress contract. Activate only after a real gateway and
// native subscription acceptance. No provider, DNS or payment APIs here.
const {createHmac,timingSafeEqual,randomBytes}=require('node:crypto');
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
// Explicit, read-only customer assistance. Not a second ordinary bot.
// Fixed ring: 8 event-minutes x 16 keyed chat buckets, at most 128 rows.
// A collision deliberately suppresses a reply; a new request next minute can
// retry. Do not retry a possibly delivered MAX message. No chat identifiers,
// message bodies, order identifiers or payment information in the journal.
const HELP_PREFIX='control:reserve:customer-help:v1:',HELP_SLOTS=16,HELP_RING=8;
const HELP_COMMANDS=new Set(['/reserve_help','/reserve_pay']);
function helpAction(update,botId,now){
 const m=update?.message,at=m?.timestamp,chat=id(m?.recipient?.chat_id),user=id(m?.sender?.user_id);
 if(update?.update_type!=='message_created'||m?.recipient?.chat_type!=='dialog'||id(m.recipient.user_id)!==botId||
    m?.sender?.is_bot!==false||!user||user.startsWith('-')||user===botId||!chat||
    (update.chat_id!=null&&id(update.chat_id)!==chat)||m.link||
    !Number.isSafeInteger(at)||at<now-TTL||at>now+5000||typeof m.body?.mid!=='string'||!m.body.mid||m.body.mid.length>512||
    typeof m.body.text!=='string'||!HELP_COMMANDS.has(m.body.text.trim()))return null;
 return {chat,user,at,command:m.body.text.trim()};
}
function createHelpClaim(pool,typed,decode,secret){
 if(!pool||typeof pool.withSessionRetry!=='function'||typeof typed?.utf8!=='function'||typeof decode!=='function'||!validSecret(secret))throw Error('invalid_help_store');
 const query=(sql,params)=>pool.withSessionRetry(s=>s.executeQuery(sql,Object.fromEntries(Object.entries(params).map(([k,v])=>[k,typed.utf8(v)]))));
 async function read(key){
   const r=await query('DECLARE $k AS Utf8; SELECT payload AS v FROM reserve_events WHERE event_key=$k;',{'$k':key});
   const set=r?.resultSets?.[0];
   if(!Array.isArray(set?.rows)||set.rows.length>1||set.truncated)throw Error('help_store_invalid');
   const rows=decode(set);if(!Array.isArray(rows)||rows.length!==set.rows.length)throw Error('help_store_invalid');
   if(!rows.length)return null;
   const v=rows[0].v;
   if(typeof v!=='string'||!/^\d{1,12}:[a-f0-9]{32}$/.test(v))throw Error('help_store_invalid');
   return v;
 }
 return async({chat,at})=>{
   if(id(chat)!==chat||!Number.isSafeInteger(at)||at<0)throw Error('invalid_help_claim');
   const minute=Math.floor(at/60000),slot=createHmac('sha256',secret).update('customer-help:'+chat).digest()[0]%HELP_SLOTS;
   const key=HELP_PREFIX+(minute%HELP_RING)+':'+slot;
   const marker=minute+':'+randomBytes(16).toString('hex'),old=await read(key);
   if(old!==null&&Number(old.split(':')[0])>minute-HELP_RING)return false;
   try{
     if(old===null)await query('DECLARE $k AS Utf8; DECLARE $v AS Utf8; INSERT INTO reserve_events (event_key,payload) VALUES ($k,$v);',{'$k':key,'$v':marker});
     else await query('DECLARE $k AS Utf8; DECLARE $old AS Utf8; DECLARE $v AS Utf8; UPDATE reserve_events SET payload=$v WHERE event_key=$k AND payload=$old;',{'$k':key,'$old':old,'$v':marker});
   }catch(e){if(![e?.constructor?.status,e?.code,e?.status].includes(400120))throw e;}
   // Unique nonce readback proves which invocation won, including an SDK
   // retry after a committed transaction. A lost result fails closed.
   return await read(key)===marker;
 };
}
function helpText(status,command){
 const warning='Если платёж уже создан или деньги списаны, не оплачивайте повторно. Проверьте прежний платёж и сохраните чек.';
 let route='Актуальный маршрут оплаты пока не подтверждён. Не создавайте новый платёж; повторите команду позже.';
 if(status?.telemetryFresh===true&&status.target==='reserve'&&status.reserveReady===true)
   route='Резервная оплата доступна: https://pay.хвостмаркет.рф/\nВыберите свою точку и товар. Если вы уже сканировали QR, используйте его, чтобы сохранить выбор.';
 else if(status?.telemetryFresh===true&&status.target==='main'&&status.mainHealthy===true)
   route='Основной магазин доступен: https://хвостмаркет.рф/\nИспользуйте QR-код товара для покупки.';
 return (command==='/reserve_help'?'ХвостМаркет — аварийная помощь\nЭтот канал не меняет заказы и не проверяет списания. Для помощи с уже оплаченным заказом обратитесь к сотруднику точки.\n\n':'ХвостМаркет — маршрут покупки\n\n')+route+'\n\n'+warning;
}
function createHelpTransport({token,botId,transport=fetch}){
 if(typeof token!=='string'||!/^[!-~]{1,512}$/.test(token)||/^\*+$/.test(token)||id(botId)!==botId||botId.startsWith('-'))throw Error('invalid_help_transport');
 async function request(path,body){
   const r=await transport('https://platform-api2.max.ru'+path,{method:body===undefined?'GET':'POST',headers:{Authorization:token,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)}),redirect:'error',signal:AbortSignal.timeout(3500)});
   if(!r.ok)throw Error('help_transport_unavailable');return r.json();
 }
 return async(action,text)=>{
   const [bot,chat]=await Promise.all([request('/me'),request('/chats/'+encodeURIComponent(action.chat))]);
   if(bot?.is_bot!==true||id(bot.user_id)!==botId||chat?.type!=='dialog'||chat.status!=='active'||id(chat.chat_id)!==action.chat||id(chat.dialog_with_user?.user_id)!==action.user||chat.dialog_with_user?.is_bot!==false)return false;
   const r=await request('/messages?chat_id='+encodeURIComponent(action.chat),{text});
   const m=r?.message;
   return typeof m?.body?.mid==='string'&&!!m.body.mid&&m.recipient?.chat_type==='dialog'&&id(m.recipient.chat_id)===action.chat&&id(m.recipient.user_id)===action.user;
 };
}
function createPublicHelp({botId,claim,status,deliver,now=Date.now}){
 if(id(botId)!==botId||botId.startsWith('-')||![claim,status,deliver].every(f=>typeof f==='function'))throw Error('invalid_help_config');
 return async update=>{
   const action=helpAction(update,botId,now());
   if(!action)return {ok:true,ignored:true};
   try{
     if(await claim(action)!==true)return {ok:true,limited:true};
     let s;try{s=await status();}catch{}
     // A claim is consumed before attempting delivery. No duplicate send,
     // even if the network outcome is ambiguous. A fresh command can retry.
     let replied=false;try{replied=await deliver(action,helpText(s,action.command))===true;}catch{}
     return {ok:true,replied};
   }catch{return {ok:false,stage:'customer_help'};}
 };
}
function createWebhook({enabled=false,active=false,manualOnly=false,secret,reviewer,controller,verify,deliver,ack=async()=>{},now=Date.now,publicHelp}={}){
 const r=enabled?identity(reviewer):null;
 if(enabled&&(!validSecret(secret)||!controller||typeof verify!=='function'||typeof deliver!=='function'))throw Error('invalid_control_config');
 return async event=>{
   if(!enabled)return json(503,{ok:false,stage:'disabled'});
   if(event?.httpMethod!=='POST'||event.path!==ROUTE||event.isBase64Encoded===true||typeof event.body!=='string'||Buffer.byteLength(event.body)>32768||Object.keys(event.queryStringParameters||{}).length)return json(400,{ok:false});
   if(!auth(event,secret))return json(401,{ok:false});
   let update;try{update=JSON.parse(event.body);}catch{return json(400,{ok:false});}
   if(update?.update_type==='reserve_customer_help_cloud_preflight_noop'&&Object.keys(update).length===1)
     return json(200,{ok:true,customerHelpEnabled:typeof publicHelp==='function'});
   if(update?.update_type==='message_created'&&typeof update.message?.body?.text==='string'&&HELP_COMMANDS.has(update.message.body.text.trim())){
     if(typeof publicHelp!=='function')return json(200,{ok:true,ignored:true});
     const result=await publicHelp(update);
     return json(result.ok?200:503,result);
   }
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
module.exports={ROUTE,createWebhook,createPublicHelp,createHelpClaim,createHelpTransport,helpText};
