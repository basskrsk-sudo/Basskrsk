'use strict';
// Disabled-by-default transport-only diagnostic. No database, bot token,
// update processor, timers at startup, Telegram API call or durable state.
const crypto=require('node:crypto');
const {sendJson}=require('./http-utils');
const MAX_BODY=512,MAX_WINDOW=6*60*60*1000;
const PATH='/api/telegram/webhook-preflight';
function validSecret(v){return typeof v==='string'&&v.length===64&&/^[a-f0-9]{64}$/.test(v);}
function validNonce(v){return typeof v==='string'&&v.length===32&&/^[a-f0-9]{32}$/.test(v);}
function expiry(v,now){
 if(typeof v!=='string'||v.length!==20||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v))return null;
 const n=Date.parse(v);
 return Number.isFinite(n)&&new Date(n).toISOString().replace('.000Z','Z')===v&&n>now&&n-now<=MAX_WINDOW?n:null;
}
function exact(v,keys){
 return !!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
}
function validProbe(v){
 return exact(v,['version','probe','nonce'])&&v.version===1&&v.probe==='telegram-webhook-preflight'&&validNonce(v.nonce);
}
function reject(req,res,status,error){
 // No untrusted body is buffered on this path.
 req.resume();
 return sendJson(res,status,{ok:false,error});
}
function readProbe(req,expectedLength){
 return new Promise((resolve,reject)=>{
  const chunks=[];let total=0,settled=false;
  const timer=setTimeout(()=>finish(Error('body_timeout')),3000);timer.unref?.();
  function finish(error,value){
   if(settled)return;settled=true;clearTimeout(timer);
   req.removeListener('data',onData);req.removeListener('end',onEnd);
   req.removeListener('error',onError);req.removeListener('aborted',onError);
   if(error){req.resume();reject(error);}else resolve(value);
  }
  function onData(chunk){
   total+=chunk.length;
   if(total>expectedLength||total>MAX_BODY)return finish(Error('body_limit'));
   chunks.push(chunk);
  }
  function onEnd(){
   if(total!==expectedLength)return finish(Error('body_length'));
   try{finish(null,JSON.parse(Buffer.concat(chunks,total).toString('utf8')));}
   catch{finish(Error('invalid_json'));}
  }
  function onError(){finish(Error('body_error'));}
  req.on('data',onData);req.once('end',onEnd);
  req.once('error',onError);req.once('aborted',onError);
 });
}
function createHandler({env=process.env,now=Date.now}={}){
 let active=false;
 return async function handleProbe(req,res,url){
  res.setHeader('Cache-Control','no-store');
  const end=expiry(env.HM_TG_PREFLIGHT_UNTIL,now()),key=env.HM_TG_PREFLIGHT_KEY;
  if(env.HM_TG_PREFLIGHT_MODE!=='probe'||!end||!validSecret(key))
   return reject(req,res,404,'disabled');
  if(req.method!=='POST'||url.pathname!==PATH||url.search||url.hash)
   return reject(req,res,400,'invalid_request');
  const received=req.headers['x-hm-tg-preflight-key'];
  if(!validSecret(received)||!crypto.timingSafeEqual(Buffer.from(key,'hex'),Buffer.from(received,'hex')))
   return reject(req,res,403,'forbidden');
  const length=req.headers['content-length'],type=req.headers['content-type'];
  if(req.headers['transfer-encoding']||typeof length!=='string'||!/^[1-9]\d{0,2}$/.test(length)||Number(length)>MAX_BODY||
    typeof type!=='string'||type.split(';')[0].trim().toLowerCase()!=='application/json')
   return reject(req,res,400,'invalid_body');
  if(active)return reject(req,res,503,'busy');
  active=true;
  try{
   const data=await readProbe(req,Number(length));
   if(now()>=end||!validProbe(data))return sendJson(res,400,{ok:false,error:'invalid_probe'});
   return sendJson(res,200,{ok:true,version:1,probe:'telegram-webhook-preflight',nonce:data.nonce});
  }catch{
   if(!res.destroyed&&!res.headersSent)sendJson(res,400,{ok:false,error:'invalid_probe'});
  }finally{active=false;}
 };
}
module.exports={createHandler,handleProbe:createHandler(),validProbe,expiry,MAX_BODY,PATH};
