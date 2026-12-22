'use strict';
// Stateless, private Yandex Cloud Function. No database or credentials in
// request/response/logs. One fixed MAX group; only the sendMessage operation.
const {MAX_BODY,chatId,keyAllowed,expiry,validRequest,midAllowed,definiteRefusal}=require('./protocol.cjs');
const MAX_API='https://platform-api2.max.ru/messages?chat_id=';
function reply(status,body){
 return {statusCode:status,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},
   body:JSON.stringify(body),isBase64Encoded:false};
}
function config(env,now){
 const group=env.HM_CLUB_MAX_RELAY_GROUP_ID,key=env.HM_CLUB_MAX_RELAY_KEY,
   token=env.HM_CLUB_MAX_RELAY_BOT_TOKEN,end=expiry(env.HM_CLUB_MAX_RELAY_UNTIL,now);
 if(!chatId(group)||!keyAllowed(key)||!end||typeof token!=='string'||token.length<20||token.length>2048||
   !/^[A-Za-z0-9._~+\/=:-]+$/.test(token)||token!==token.trim())return null;
 return {group,key,token,end};
}
// Cap reading of the provider reply. It may echo the text; never forward it.
async function boundedJson(response,limit=32768){
 const reader=response.body?.getReader();
 if(!reader)return null;
 let size=0,done=false;const chunks=[];
 try{
   for(;;){
     const result=await reader.read();
     if(result.done){done=true;break;}
     if(!result.value||size+result.value.byteLength>limit)return null;
     size+=result.value.byteLength;chunks.push(Buffer.from(result.value));
   }
   return JSON.parse(Buffer.concat(chunks,size).toString('utf8'));
 }catch{return null;}
 finally{if(!done)try{await reader.cancel();}catch{}reader.releaseLock();}
}
function createHandler({env=process.env,now=Date.now,fetchImpl=globalThis.fetch}={}){
 return async function handler(event){
   const current=now(),cfg=config(env,current);
   if(!cfg)return reply(403,{error:'pilot_closed'});
   if(event?.httpMethod!=='POST'||event.isBase64Encoded!==false||typeof event.body!=='string'||
      Buffer.byteLength(event.body,'utf8')>MAX_BODY)return reply(400,{error:'invalid_request'});
   const headers=event.headers;
   const contentType=headers&&Object.entries(headers).find(([k])=>k.toLowerCase()==='content-type')?.[1];
   if(typeof contentType!=='string'||contentType.split(';')[0].trim().toLowerCase()!=='application/json')
     return reply(415,{error:'json_only'});
   let input;
   try{input=JSON.parse(event.body);}catch{return reply(400,{error:'invalid_request'});}
   if(!validRequest(input,{key:cfg.key,group:cfg.group,now:current}))return reply(403,{error:'invalid_request'});
   const base={version:1,nonce:input.nonce};
   try{
     if(now()>=cfg.end)return reply(200,{...base,state:'failed'});
     const response=await fetchImpl(MAX_API+encodeURIComponent(cfg.group),{
       method:'POST',redirect:'error',credentials:'omit',
       headers:{Authorization:cfg.token,'Content-Type':'application/json'},
       body:JSON.stringify({text:input.text,format:'html'}),signal:AbortSignal.timeout(7000)
     });
     if(definiteRefusal(response.status)&&!response.ok&&!response.redirected){
       try{await response.body?.cancel();}catch{}
       return reply(200,{...base,state:'failed'});
     }
     if(!response.ok||response.status!==200||response.redirected){
       try{await response.body?.cancel();}catch{}
       return reply(200,{...base,state:'uncertain'});
     }
     const data=await boundedJson(response),message=data?.message;
     if(message?.recipient?.chat_type==='chat'&&String(message.recipient.chat_id)===cfg.group&&
        midAllowed(message.body?.mid))
       return reply(200,{...base,state:'sent',mid:message.body.mid});
   }catch{/* Ambiguous: the provider may already have accepted the post. */}
   return reply(200,{...base,state:'uncertain'});
 };
}
exports.handler=createHandler();
exports.createHandler=createHandler;
