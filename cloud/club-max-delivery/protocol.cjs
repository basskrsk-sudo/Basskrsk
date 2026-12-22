'use strict';
// Shared, pure protocol for a private, fixed-destination text relay.
const crypto=require('node:crypto');
const MAX_TEXT=3900,MAX_BODY=32768,MAX_WINDOW=6*60*60*1000,CLOCK_SKEW=30000;
function chatId(v){
 if(typeof v!=='string'||v.length>20||!/^-?[1-9]\d{0,18}$/.test(v)||v!==v.trim())return false;
 try{const n=BigInt(v);return n>=-(2n**63n)&&n<2n**63n&&String(n)===v;}catch{return false;}
}
function textAllowed(v){
 return typeof v==='string'&&v.length>0&&v.length<=MAX_TEXT&&!!v.trim()&&
   !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
}
function keyAllowed(v){return typeof v==='string'&&v.length===64&&/^[a-f0-9]{64}$/.test(v);}
function nonceAllowed(v){return typeof v==='string'&&v.length===32&&/^[a-f0-9]{32}$/.test(v);}
function expiry(v,now){
 if(typeof v!=='string'||v.length!==20||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v))return null;
 const n=Date.parse(v);
 return Number.isFinite(n)&&new Date(n).toISOString().replace('.000Z','Z')===v&&n>now&&n-now<=MAX_WINDOW?n:null;
}
function exact(v,keys){
 return !!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
}
function signature(key,payload){
 return crypto.createHmac('sha256',Buffer.from(key,'hex'))
  .update(JSON.stringify([1,payload.chat_id,payload.text,payload.nonce,payload.at]),'utf8').digest('hex');
}
function signedRequest(key,chat,text,nonce,at){
 const request={version:1,chat_id:chat,text,nonce,at};
 return {...request,mac:signature(key,request)};
}
function validRequest(v,{key,group,now}){
 return exact(v,['version','chat_id','text','nonce','at','mac'])&&v.version===1&&chatId(v.chat_id)&&
   v.chat_id===group&&textAllowed(v.text)&&nonceAllowed(v.nonce)&&Number.isSafeInteger(v.at)&&
   Math.abs(now-v.at)<=CLOCK_SKEW&&keyAllowed(key)&&keyAllowed(v.mac)&&
   crypto.timingSafeEqual(Buffer.from(v.mac,'hex'),Buffer.from(signature(key,v),'hex'));
}
function midAllowed(v){return typeof v==='string'&&v.length>0&&v.length<=256&&!/[\s\u0000-\u001f\u007f]/.test(v);}
function definiteRefusal(code){return Number.isInteger(code)&&code>=400&&code<500&&code!==408;}
module.exports={MAX_TEXT,MAX_BODY,MAX_WINDOW,CLOCK_SKEW,chatId,textAllowed,keyAllowed,nonceAllowed,expiry,
 exact,signedRequest,validRequest,midAllowed,definiteRefusal};
