'use strict';
const {randomBytes}=require('node:crypto');
const COUNTER='115279045';
const ENDPOINT='https://mc.yandex.ru/collect';
const PAGE='https://xn--80adktilqfjfx.xn--p1ai/__hm_metrika_probe';
const TOKEN=/^[A-Za-z0-9_-]{16,256}$/;
function syntheticId(){
 return ((randomBytes(8).readBigUInt64BE()&0x7fffffffffffffffn)||1n).toString();
}
function buildRequest(token,cid=syntheticId()){
 if(typeof token!=='string'||!TOKEN.test(token))throw new Error('invalid_token_configuration');
 if(typeof cid!=='string'||!/^[1-9]\d{0,18}$/.test(cid))throw new Error('invalid_synthetic_id');
 return new URLSearchParams({tid:COUNTER,cid,t:'pageview',dl:PAGE,dr:'https://xn--80adktilqfjfx.xn--p1ai/',dt:'HM synthetic transport probe',ms:token}).toString();
}
async function smallBody(response){
 const reader=response.body?.getReader();
 if(!reader)return null;
 let size=0,done=false;
 const chunks=[];
 try{
  for(;;){
   const part=await reader.read();
   if(part.done){done=true;break;}
   size+=part.value.byteLength;
   if(size>4096)return null;
   chunks.push(Buffer.from(part.value));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
 }finally{
  if(!done)try{await reader.cancel();}catch{}
  reader.releaseLock();
 }
}
async function probe({token,confirmed=false,fetchImpl=globalThis.fetch,cid}={}){
 if(confirmed!==true)return {ok:false,result:'confirmation_required',http:null};
 if(typeof token!=='string'||!TOKEN.test(token))return {ok:false,result:'missing_or_invalid_secret',http:null};
 try{
  const response=await fetchImpl(ENDPOINT,{
   method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8'},
   body:buildRequest(token,cid),redirect:'error',credentials:'omit',
   signal:AbortSignal.timeout(6000),
  });
  const http=Number.isInteger(response.status)&&response.status>=100&&response.status<=599?response.status:null;
  const body=await smallBody(response);
  if(http===200&&body==='<!-- OK -->')return {ok:true,result:'accepted',http};
  // Match only documented static error phrases; never log raw provider text.
  const reason=typeof body==='string'&&body.includes('Measurement protocol is not enabled')?'protocol_disabled':
   typeof body==='string'&&body.includes('Invalid measurement protocol token')?'token_rejected':
   http===200?'acceptance_marker_missing':'rejected';
  return {ok:false,result:reason,http};
 }catch{return {ok:false,result:'network_or_response_error',http:null};}
}
async function main(){
 const r=await probe({token:process.env.HM_METRIKA_MP_TOKEN,
  confirmed:process.argv.length===3&&process.argv[2]==='--confirm-one-synthetic-visit'});
 console.log('HM_METRIKA_MP_PROBE '+JSON.stringify(r));
 if(!r.ok)process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error('HM_METRIKA_MP_PROBE failed');process.exitCode=1;});
module.exports={buildRequest,probe,COUNTER,ENDPOINT,PAGE};
