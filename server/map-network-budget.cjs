'use strict';
// On-demand optional map requests must not compete without limit with checkout.
// One small shared admission gate; no waiting queue, cache, database or timer.
const MAX_ACTIVE=2;
let active=0;
async function withMapNetwork(work){
 if(active>=MAX_ACTIVE)throw Object.assign(Error('Map request capacity exhausted'),{code:'MAP_NETWORK_BUSY'});
 active++;
 try{return await work();}
 finally{active--;}
}
async function discardMapResponse(response){
 try{await response?.body?.cancel();}catch{}
}
async function readMapJson(response,limit){
 // Native fetch always returns a bounded-readable stream for JSON bodies.
 // Keep support for the small object adapters used by existing offline tests.
 const reader=response.body?.getReader();
 if(!reader){
   if(!(response instanceof Response)&&typeof response.json==='function'){
     const value=await response.json();
     if(Buffer.byteLength(JSON.stringify(value),'utf8')>limit)throw Error('Map response too large');
     return value;
   }
   throw Error('Map response body unavailable');
 }
 let total=0,complete=false;const chunks=[];
 try{
   const declared=response.headers?.get?.('content-length');
   if(declared!=null&&(!/^\d+$/.test(declared)||Number(declared)>limit))
     throw Error('Map response too large');
   for(;;){
     const {done,value}=await reader.read();
     if(done){complete=true;break;}
     if(!value||total+value.byteLength>limit)throw Error('Map response too large');
     total+=value.byteLength;chunks.push(Buffer.from(value));
   }
   return JSON.parse(Buffer.concat(chunks,total).toString('utf8'));
 }finally{
   if(!complete)try{await reader.cancel();}catch{}
   reader.releaseLock();
 }
}
module.exports={withMapNetwork,readMapJson,discardMapResponse,MAX_ACTIVE};
