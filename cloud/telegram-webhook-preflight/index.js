'use strict';
// PRIVATE function, manual IAM invocation only. This is intentionally NOT
// a production Telegram webhook. Never accepts or relays an actual update.
const ORIGIN='https://xn--80adktilqfjfx.xn--p1ai/api/telegram/webhook-preflight';
const PROBE='telegram-webhook-preflight',MAX_BODY=512;
function validSecret(v){return typeof v==='string'&&v.length===64&&/^[a-f0-9]{64}$/.test(v);}
function validNonce(v){return typeof v==='string'&&v.length===32&&/^[a-f0-9]{32}$/.test(v);}
function expiry(v,now){
 if(typeof v!=='string'||v.length!==20||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v))return null;
 const n=Date.parse(v);
 return Number.isFinite(n)&&new Date(n).toISOString().replace('.000Z','Z')===v&&n>now&&n-now<=6*60*60*1000?n:null;
}
function exact(v,keys){return !!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));}
function reply(status,body){return {statusCode:status,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(body),isBase64Encoded:false};}
async function readReceipt(response){
 const reader=response.body?.getReader();
 if(!reader)return null;
 let size=0,done=false;const chunks=[];
 try{
  if(!response.ok||response.status!==200||response.redirected||
    response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')return null;
  for(;;){
   const part=await reader.read();
   if(part.done){done=true;break;}
   if(!part.value||size+part.value.byteLength>MAX_BODY)return null;
   size+=part.value.byteLength;chunks.push(Buffer.from(part.value));
  }
  return JSON.parse(Buffer.concat(chunks,size).toString('utf8'));
 }catch{return null;}
 finally{if(!done)try{await reader.cancel();}catch{}reader.releaseLock();}
}
function createHandler({env=process.env,now=Date.now,fetchImpl=globalThis.fetch}={}){
 let active=false;
 return async function handler(event){
  const key=env.HM_TG_PREFLIGHT_KEY,end=expiry(env.HM_TG_PREFLIGHT_UNTIL,now());
  if(env.HM_TG_PREFLIGHT_MODE!=='probe'||!validSecret(key)||!end)return reply(403,{ok:false,stage:'disabled'});
  if(event?.httpMethod!=='POST'||event.isBase64Encoded!==false||typeof event.body!=='string'||Buffer.byteLength(event.body)>MAX_BODY)
   return reply(400,{ok:false,stage:'invalid_request'});
  const type=event.headers&&Object.entries(event.headers).find(([k])=>k.toLowerCase()==='content-type')?.[1];
  if(typeof type!=='string'||type.split(';')[0].trim().toLowerCase()!=='application/json')
   return reply(415,{ok:false,stage:'invalid_request'});
  let input;
  try{input=JSON.parse(event.body);}catch{return reply(400,{ok:false,stage:'invalid_request'});}
  if(!exact(input,['version','probe','nonce'])||input.version!==1||input.probe!==PROBE||!validNonce(input.nonce))
   return reply(400,{ok:false,stage:'synthetic_only'});
  if(active)return reply(503,{ok:false,stage:'busy'});
  active=true;
  try{
   if(now()>=end)return reply(403,{ok:false,stage:'disabled'});
   const response=await fetchImpl(ORIGIN,{
    method:'POST',redirect:'error',credentials:'omit',
    headers:{'Content-Type':'application/json','X-HM-TG-Preflight-Key':key},
    body:JSON.stringify(input),signal:AbortSignal.timeout(6000),
   });
   const receipt=await readReceipt(response);
   if(!exact(receipt,['ok','version','probe','nonce'])||receipt.ok!==true||receipt.version!==1||receipt.probe!==PROBE||receipt.nonce!==input.nonce)
    return reply(502,{ok:false,stage:'main_unconfirmed'});
   return reply(200,{ok:true,stage:'transport_verified',version:1,nonce:input.nonce,telegramUpdatesEnabled:false});
  }catch{return reply(502,{ok:false,stage:'main_unavailable'});}
  finally{active=false;}
 };
}
exports.handler=createHandler();
exports.createHandler=createHandler;
