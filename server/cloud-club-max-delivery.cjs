'use strict';
// Pilot off by default. Called only after the durable Club MAX claim.
// Never try the local provider after a cloud attempt, even if a gateway
// returns an error. The caller preserves the existing uncertain state.
const crypto=require('node:crypto');
const {chatId,textAllowed,keyAllowed,expiry,exact,nonceAllowed,midAllowed,signedRequest}=require('../cloud/club-max-delivery/protocol.cjs');
const MAX_ATTEMPTS=10,TIMEOUT=10000,MAX_RESPONSE=2048,TAG='club-max-pilot-v1';
function config(env,now){
 if(env.HM_CLUB_MAX_RELAY_MODE!=='pilot')return null;
 const functionId=env.HM_CLUB_MAX_RELAY_FUNCTION_ID,token=env.HM_CLUB_MAX_RELAY_IAM_TOKEN,
   group=env.HM_CLUB_MAX_RELAY_GROUP_ID,key=env.HM_CLUB_MAX_RELAY_KEY,
   end=expiry(env.HM_CLUB_MAX_RELAY_UNTIL,now);
 if(typeof functionId!=='string'||functionId.length!==20||!/^[a-z0-9]{20}$/.test(functionId)||
   typeof token!=='string'||token.length<20||token.length>8192||!/^[A-Za-z0-9._~+\/=-]+$/.test(token)||
   !chatId(group)||!keyAllowed(key)||!end)return null;
 return {url:'https://functions.yandexcloud.net/'+functionId+'?tag='+TAG,token,group,key,end};
}
async function receipt(response,nonce){
 const reader=response.body?.getReader();
 if(!reader)return {state:'uncertain'};
 let total=0,complete=false;const chunks=[];
 try{
   if(!response.ok||response.status!==200||response.redirected||
      response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')
     return {state:'uncertain'};
   for(;;){
     const {done,value}=await reader.read();
     if(done){complete=true;break;}
     if(!value||total+value.byteLength>MAX_RESPONSE)return {state:'uncertain'};
     total+=value.byteLength;chunks.push(Buffer.from(value));
   }
   const data=JSON.parse(Buffer.concat(chunks,total).toString('utf8'));
   if(data?.version!==1||data.nonce!==nonce)return {state:'uncertain'};
   if(exact(data,['version','nonce','state','mid'])&&data.state==='sent'&&midAllowed(data.mid))
     return {state:'sent',mid:data.mid};
   if(exact(data,['version','nonce','state'])&&data.state==='failed')return {state:'failed'};
   return {state:'uncertain'};
 }catch{return {state:'uncertain'};}
 finally{if(!complete)try{await reader.cancel();}catch{}reader.releaseLock();}
}
function createCloudClubMaxDelivery({env=process.env,now=Date.now,fetchImpl=globalThis.fetch,
 nonce=()=>crypto.randomBytes(16).toString('hex')}={}){
 const pilot=config(env,now());
 let active=false,attempts=0;
 return async function deliver(chat,html){
   const at=now();
   // Only pre-invocation bypass is safe. No retry/backoff/timer is installed.
   if(!pilot||at>=pilot.end||active||attempts>=MAX_ATTEMPTS||
      chat!==pilot.group||!textAllowed(html))return null;
   const id=nonce();
   if(!nonceAllowed(id))return null;
   const body=JSON.stringify(signedRequest(pilot.key,chat,html,id,at));
   active=true;attempts++;
   try{
     const response=await fetchImpl(pilot.url,{
       method:'POST',redirect:'error',credentials:'omit',
       headers:{Authorization:'Bearer '+pilot.token,'Content-Type':'application/json',Accept:'application/json'},
       body,signal:AbortSignal.timeout(TIMEOUT)
     });
     return await receipt(response,id);
   }catch{return {state:'uncertain'};}
   finally{active=false;}
 };
}
let instance;
function deliverClubMax(...args){
 instance??=createCloudClubMaxDelivery();
 return instance(...args);
}
module.exports={createCloudClubMaxDelivery,deliverClubMax,MAX_ATTEMPTS};
