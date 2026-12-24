'use strict';
// Opt-in, temporary and lossy experiment for validated NEW QR opens only.
// Never forward checkout, payment or customer data. No queue, retries or DB.
const {createHmac}=require('node:crypto');
const settingsDefault=require('../public/analytics-settings.js');
const ENDPOINT='https://mc.yandex.ru/collect';
const PAGE='https://xn--80adktilqfjfx.xn--p1ai/__hm_qr_view';
const COUNTER='115279045';
const LIMIT=20,MAX_WINDOW=6*60*60*1000;
const TOKEN=/^[A-Za-z0-9_-]{16,256}$/;
function config(settings,env,start){
 if(settings?.mode!=='off'||settings.mpQrShadow!==true||settings.firstCutoverUtc!==''||settings.counterId!==COUNTER)return null;
 const token=env.HM_METRIKA_MP_TOKEN,raw=env.HM_METRIKA_MP_SHADOW_UNTIL;
 if(typeof token!=='string'||!TOKEN.test(token)||typeof raw!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(raw))return null;
 const end=Date.parse(raw);
 if(!Number.isFinite(end)||new Date(end).toISOString().replace('.000Z','Z')!==raw||end<=start||end-start>MAX_WINDOW)return null;
 const key=createHmac('sha256',token).update('hm-qr-mp-cid-v1').digest();
 return {token,key,end};
}
function validEvent(e){
 return e&&e.eventType==='open'&&e.result==='inserted'&&e.consent===true&&
  typeof e.visitId==='string'&&/^[a-f0-9]{32}$/.test(e.visitId)&&
  typeof e.pointId==='string'&&/^[a-z0-9_-]{1,80}$/i.test(e.pointId)&&!/\d{10,}/.test(e.pointId)&&
  Number.isSafeInteger(e.productId)&&e.productId>0&&e.productId<=2147483647;
}
function encode(e,cfg){
 const raw=createHmac('sha256',cfg.key).update(e.visitId).digest().readBigUInt64BE()&0x7fffffffffffffffn;
 return new URLSearchParams({tid:COUNTER,cid:(raw||1n).toString(),t:'pageview',dl:PAGE,
  dt:'ХвостМаркет — QR shadow',ms:cfg.token,
  params:JSON.stringify({hm_source:'qr_mp_shadow',point_id:e.pointId,product_id:e.productId})}).toString();
}
async function accepted(response){
 const reader=response.body?.getReader();
 if(!reader)return false;
 let size=0,done=false;const chunks=[];
 try{
  if(response.status!==200)return false;
  for(;;){
   const part=await reader.read();
   if(part.done){done=true;break;}
   if(!part.value||(size+=part.value.byteLength)>4096)return false;
   chunks.push(Buffer.from(part.value));
  }
  return Buffer.concat(chunks).toString('utf8').trim()==='<!-- OK -->';
 }finally{if(!done)try{await reader.cancel();}catch{}reader.releaseLock();}
}
function createQrMpShadow({settings=settingsDefault,env=process.env,now=Date.now,fetchImpl=globalThis.fetch,
 paused=()=>require('./site-health').optionalAnalyticsPaused()}={}){
 const start=now(),cfg=config(settings,env,start);
 let inFlight=false,attempted=0,ok=0,failed=0,skippedBusy=0,skippedPressure=0,skippedLimit=0,skippedInvalid=0;
 function active(){return !!cfg&&now()>=start&&now()<cfg.end;}
 // Public UI capability only; temporary pressure/busy does not erase consent.
 // This reads only existing process-local state, never starts a provider call.
 function available(){return active()&&attempted<LIMIT;}
 async function offer(e){
  if(!active())return false;
  if(!validEvent(e)){skippedInvalid++;return false;}
  if(attempted>=LIMIT){skippedLimit++;return false;}
  if(inFlight){skippedBusy++;return false;}
  try{if(paused()){skippedPressure++;return false;}}catch{skippedPressure++;return false;}
  inFlight=true;attempted++;
  try{
   const response=await fetchImpl(ENDPOINT,{method:'POST',redirect:'error',credentials:'omit',
    headers:{'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8'},
    body:encode(e,cfg),signal:AbortSignal.timeout(2500)});
   if(await accepted(response)){ok++;return true;}
   failed++;return false;
  }catch{failed++;return false;}
  finally{inFlight=false;}
 }
 function snapshot(){return {configured:!!cfg,active:active(),available:available(),until:cfg?.end??null,limit:LIMIT,attempted,
  accepted:ok,failed,in_flight:inFlight,skipped_busy:skippedBusy,skipped_pressure:skippedPressure,
  skipped_limit:skippedLimit,skipped_invalid:skippedInvalid};}
 return {offer,snapshot,available};
}
const shadow=createQrMpShadow();
module.exports={createQrMpShadow,shadow,ENDPOINT,PAGE};
