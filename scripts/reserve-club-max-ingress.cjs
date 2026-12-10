'use strict';
// A separate native MAX review receiver. Only the authenticated, explicitly
// bound private moderator may read/change reserve drafts. This module never
// publishes to partner groups, calls YooKassa, or registers a subscription.
const {timingSafeEqual}=require('node:crypto');
const ROUTE='/api/reserve-club/max-webhook';
const ORDER='EM-[a-f0-9]{32}',REV='[a-f0-9]{64}';
const callbackPattern=new RegExp('^rclub:(approve|edit|reject):('+ORDER+'):('+REV+')$');
const viewPattern=new RegExp('^/rclub\\s+('+ORDER+')$');
const editPattern=new RegExp('^/rclubtext\\s+('+ORDER+')\\s+('+REV+')\\s+([\\s\\S]{1,3000})$');
const API='https://platform-api2.max.ru';
const TTL=30*60*1000;
const json=(statusCode,data)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(data)});
function id(value,positive=false){
 if(typeof value==='number'&&!Number.isSafeInteger(value))return null;
 if(!['number','string'].includes(typeof value))return null;
 const s=String(value);
 if(!/^-?[1-9]\d{0,15}$/.test(s)||!Number.isSafeInteger(Number(s))||(positive&&s.startsWith('-')))return null;
 return s;
}
function identity(value){
 const chat=id(value?.chatId),user=id(value?.userId,true),bot=id(value?.botId,true);
 if(!chat||!user||!bot||user===bot)throw Error('invalid_reviewer');
 return {chatId:chat,userId:user,botId:bot};
}
function validSecret(secret){return typeof secret==='string'&&/^[A-Za-z0-9_-]{32,128}$/.test(secret);}
function equal(a,b){
 if(typeof a!=='string'||typeof b!=='string'||a.length>256)return false;
 const l=Buffer.from(a),r=Buffer.from(b);
 return l.length===r.length&&timingSafeEqual(l,r);
}
function authenticated(event,secret){
 if(!validSecret(secret)||!event?.headers||typeof event.headers!=='object'||Array.isArray(event.headers))return false;
 const name='x-max-bot-api-secret';
 const values=Object.entries(event.headers).filter(([k])=>k.toLowerCase()===name).map(([,v])=>v);
 if(values.length!==1||!equal(values[0],secret))return false;
 if(event.multiValueHeaders!=null){
   if(typeof event.multiValueHeaders!=='object'||Array.isArray(event.multiValueHeaders))return false;
   const multi=Object.entries(event.multiValueHeaders).filter(([k])=>k.toLowerCase()===name);
   if(multi.length&&(multi.length!==1||!Array.isArray(multi[0][1])||multi[0][1].length!==1||!equal(multi[0][1][0],secret)))return false;
 }
 return true;
}
function preview(draft){
 const prefix=(draft.test?'ТЕСТ — ':'')+'Резервная покупка. Черновик\n'+draft.source.order+'\n\n';
 if(draft.state!=='pending')return {text:prefix+'Состояние: '+(draft.state==='approved'?'согласован; публикация не подтверждена':'отклонён')};
 const buttons=[['approve','✅ Согласовать'],['edit','✏️ Скорректировать'],['reject','🚫 Отклонить']].map(([action,text])=>[{type:'callback',text,payload:'rclub:'+action+':'+draft.source.order+':'+draft.revision}]);
 return {text:prefix+draft.text+'\n\nПубликация в группы пока не включена.',attachments:[{type:'inline_keyboard',payload:{buttons}}]};
}
function actionOf(update,reviewer,now){
 if(!update||typeof update!=='object'||Array.isArray(update))return null;
 const {chatId,userId,botId}=reviewer;
 const fresh=t=>Number.isSafeInteger(t)&&t>=now-TTL&&t<=now+60000;
 const dialog=m=>m?.recipient?.chat_type==='dialog'&&id(m.recipient.chat_id)===chatId;
 const user=u=>u?.is_bot===false&&id(u.user_id,true)===userId;
 const bot=u=>u?.is_bot===true&&id(u.user_id,true)===botId;
 if(update.update_type==='message_callback'){
   const cb=update.callback,m=update.message;
   const match=typeof cb?.payload==='string'&&cb.payload.match(callbackPattern);
   if(!match||!fresh(cb.timestamp)||!dialog(m)||!user(cb.user)||!bot(m.sender)||id(m.recipient.user_id,true)!==userId||
      typeof cb.callback_id!=='string'||!cb.callback_id||cb.callback_id.length>256||typeof m.body?.mid!=='string'||!m.body.mid)return null;
   // Optional envelope IDs must also agree with the verified dialog.
   if(update.chat_id!=null&&id(update.chat_id)!==chatId)return null;
   return {type:match[1],order:match[2],revision:match[3],callbackId:cb.callback_id};
 }
 if(update.update_type!=='message_created')return null;
 const m=update.message;
 if(!fresh(m?.timestamp)||!dialog(m)||!user(m.sender)||id(m.recipient.user_id,true)!==botId||
    typeof m.body?.mid!=='string'||!m.body.mid||typeof m.body.text!=='string'||m.body.text.length>3300||m.link)return null;
 const text=m.body.text.trim();
 let match=text.match(editPattern);
 if(match)return {type:'editText',order:match[1],revision:match[2],text:match[3].trim()};
 match=text.match(viewPattern);
 if(match)return {type:'view',order:match[1]};
 return null;
}
async function resolve(action,moderation){
 const draft=await moderation.get(action.order);
 if(!draft)return {text:'Черновик не найден.'};
 if(action.type==='view')return preview(draft);
 if(draft.state!=='pending'||draft.revision!==action.revision)
   return {text:'Это решение устарело или уже обработано. /rclub '+action.order};
 if(action.type==='edit')
   return {text:'Отправьте исправленный текст одной командой:\n/rclubtext '+action.order+' '+action.revision+' Новый текст'};
 const decision=await moderation.decide(action.order,action.revision,action.type==='editText'?'edit':action.type,...(action.type==='editText'?[action.text]:[]));
 if(!decision.ok)return {text:'Черновик уже изменён. /rclub '+action.order};
 if(action.type==='editText')return preview(decision.draft);
 return {text:action.type==='approve'?'✅ Решение сохранено. Отправка в группы ещё не включена.':'🚫 Публикация отклонена.'};
}
// A receiver is constructed only for an explicitly enabled, private staging
// instance. The caller supplies the YDB-backed moderation service and transport.
// The API gateway must route only this exact path; no credentials in the body.
function createWebhook({enabled=false,secret,reviewer,open,deliver,ack=async()=>{},now=Date.now,scopeOrder=null,expiresAt=null}={}){
 const bound=enabled?identity(reviewer):null;
 if(enabled&&(!validSecret(secret)||typeof open!=='function'||typeof deliver!=='function'))throw Error('invalid_configuration');
 return async function handler(event){
   if(!enabled)return json(503,{ok:false,stage:'disabled'});
   if(event?.httpMethod!=='POST'||event.path!==ROUTE||event.isBase64Encoded===true||
      typeof event.body!=='string'||Buffer.byteLength(event.body)>32768||
      Object.keys(event.queryStringParameters||{}).length)return json(400,{ok:false});
   if(!authenticated(event,secret))return json(401,{ok:false});
   let update;
   try{update=JSON.parse(event.body);}catch{return json(400,{ok:false});}
   const action=actionOf(update,bound,now());
   if(!action||(scopeOrder!==null&&action.order!==scopeOrder)||(expiresAt!==null&&now()>=expiresAt))return json(200,{ok:true,ignored:true});
   let resource;
   try{
     resource=await open();
     // No live decisions until reviewer binding, fresh payment validation,
     // cross-system deduplication and separate dispatch have been accepted.
     if(resource?.testNamespace!==true||typeof resource.moderation?.get!=='function')throw Error('staging_only');
     const result=await resolve(action,resource.moderation);
     // State is durable before acknowledging. Replayed decisions cannot mutate
     // a second time; an ambiguous private reply is never called a publication.
     let replied=false;
     try{replied=await deliver(result)===true;}catch{}
     if(action.callbackId){try{await ack(action.callbackId,replied?'Решение обработано':'Откройте свежий черновик');}catch{}}
     return json(200,{ok:true,replied});
   }catch{return json(503,{ok:false,stage:'review'});}
   finally{try{await resource?.close?.();}catch{}}
 };
}
function createPrivateTransport({token,reviewer,transport=fetch}){
 const bound=identity(reviewer);
 if(typeof token!=='string'||!/^[!-~]{1,512}$/.test(token)||/^\*+$/.test(token))throw Error('invalid_token');
 async function request(path,body){
   const response=await transport(API+path,{method:body===undefined?'GET':'POST',headers:{Authorization:token,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)}),redirect:'error',signal:AbortSignal.timeout(3500)});
   if(!response.ok)throw Error('max_unavailable');
   return response.json();
 }
 async function verify(){
   const [bot,chat]=await Promise.all([request('/me'),request('/chats/'+encodeURIComponent(bound.chatId))]);
   return bot?.is_bot===true&&id(bot.user_id,true)===bound.botId&&chat?.type==='dialog'&&chat.status==='active'&&id(chat.chat_id)===bound.chatId&&id(chat.dialog_with_user?.user_id,true)===bound.userId&&chat.dialog_with_user?.is_bot===false;
 }
 return {
   verify,
   async deliver(body){
     if(!body||typeof body.text!=='string'||body.text.length>4000||!await verify())return false;
     const r=await request('/messages?chat_id='+encodeURIComponent(bound.chatId),{text:body.text,...(body.attachments?{attachments:body.attachments}:{})});
     const m=r?.message;
     return !!(typeof m?.body?.mid==='string'&&m.body.mid&&m.recipient?.chat_type==='dialog'&&id(m.recipient.chat_id)===bound.chatId&&id(m.recipient.user_id,true)===bound.userId);
   },
   async ack(callbackId,notification){
     if(typeof callbackId!=='string'||!callbackId||callbackId.length>256)throw Error('invalid_callback');
     const r=await request('/answers?callback_id='+encodeURIComponent(callbackId),{notification});
     return r?.success===true;
   }
 };
}
module.exports={ROUTE,preview,createWebhook,createPrivateTransport};
