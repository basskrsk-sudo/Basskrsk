'use strict';
// On-demand dual-copy pilot only. Never accept arbitrary URLs, original
// fallback bytes, public ACLs, credentials from requests or unbounded reads.
const crypto=require('node:crypto'),fs=require('node:fs/promises');
const {BUCKET,storageCredentials,parseManifest}=require('./salon-media-delivery.cjs');
const {existingCloud}=require('./existing-cloud-storage.cjs');
const HOST='storage.yandexcloud.net',BASE='https://'+HOST+'/'+BUCKET;
const MAX_FILE=2*1024*1024,MAX_ATTEMPTS=20,MAX_BYTES=10*1024*1024,TIMEOUT=6000;
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
const hmac=(key,x)=>crypto.createHmac('sha256',key).update(x).digest();
function salonMirrorEnabled(env=process.env,shared=existingCloud){
 if(env.HM_SALON_MEDIA_UPLOAD==='0')return false;
 return (env.HM_SALON_MEDIA_DELIVERY==='1'&&env.HM_SALON_MEDIA_UPLOAD==='1'&&!!storageCredentials(env))||shared.enabled(env);
}
function validSalonWebp(raw){
 if(!Buffer.isBuffer(raw)||raw.length<20||raw.length>MAX_FILE||
    raw.toString('ascii',0,4)!=='RIFF'||raw.toString('ascii',8,12)!=='WEBP'||
    raw.readUInt32LE(4)+8!==raw.length)return false;
 let p=12,frame=false,extended=false,alpha=false;
 while(p<raw.length){
  if(p+8>raw.length)return false;
  const type=raw.toString('ascii',p,p+4),size=raw.readUInt32LE(p+4),at=p+8,next=at+size+(size&1);
  if(next>raw.length||(size&1&&raw[next-1]!==0))return false;
  if(type==='VP8X'){
   if(p!==12||extended||size!==10||(raw[at]&~0x10)!==0||raw[at+1]||raw[at+2]||raw[at+3]||
      raw.readUIntLE(at+4,3)+1>1600||raw.readUIntLE(at+7,3)+1>1200)return false;
   extended=true;
  }else if(type==='ALPH'){
   if(!extended||alpha||frame||size<1||!(raw[20]&0x10))return false;
   alpha=true;
  }else if(type==='VP8 '){
   if(frame||size<10||(raw[at]&1)||raw[at+3]!==0x9d||raw[at+4]!==1||raw[at+5]!==0x2a)return false;
   const w=raw.readUInt16LE(at+6)&0x3fff,h=raw.readUInt16LE(at+8)&0x3fff;
   if(!w||!h||w>1600||h>1200)return false;
   frame=true;
  }else if(type==='VP8L'){
   if(frame||alpha||size<5||raw[at]!==0x2f)return false;
   const bits=raw.readUInt32LE(at+1);
   if(bits>>>29||(bits&0x3fff)+1>1600||((bits>>>14)&0x3fff)+1>1200)return false;
   frame=true;
  }else return false; // no EXIF, XMP, ICC or animation
  p=next;
 }
 return frame&&p===raw.length;
}
async function readBoundedFile(file){
 const h=await fs.open(file,'r');
 try{
  const stat=await h.stat();if(!stat.isFile()||stat.size<20||stat.size>MAX_FILE)return null;
  const raw=Buffer.alloc(stat.size+1);let n=0;
  while(n<raw.length){const r=await h.read(raw,n,raw.length-n,n);if(!r.bytesRead)break;n+=r.bytesRead;}
  return n===stat.size?raw.subarray(0,n):null;
 }finally{await h.close();}
}
function objectPath(entry){return '/'+BUCKET+'/salon/'+entry.sha256+'/'+entry.name;}
function signedRequest(method,entry,c,now,raw){
 if(!['GET','PUT'].includes(method))throw Error('method');
 parseManifest({version:1,bucket:BUCKET,files:[entry]});
 if(method==='PUT'&&(!validSalonWebp(raw)||raw.length!==entry.bytes||hash(raw)!==entry.sha256))throw Error('body');
 if(c.iamToken)return {url:'https://'+HOST+objectPath(entry),headers:{
  Authorization:'Bearer '+c.iamToken,...(method==='PUT'?{'cache-control':'private, no-store','content-type':'image/webp','if-none-match':'*',
       'content-md5':crypto.createHash('md5').update(raw).digest('base64')}:{})}};
 const stamp=new Date(now).toISOString().replace(/[-:]|\.\d{3}/g,''),date=stamp.slice(0,8);
 const scope=date+'/ru-central1/s3/aws4_request';
 const payload=method==='PUT'?entry.sha256:hash('');
 const headers={host:HOST,'x-amz-content-sha256':payload,'x-amz-date':stamp,
   ...(method==='PUT'?{'cache-control':'private, no-store','content-type':'image/webp','if-none-match':'*',
       'content-md5':crypto.createHash('md5').update(raw).digest('base64')}:{})};
 const keys=Object.keys(headers).sort(),signed=keys.join(';');
 const canonical=[method,objectPath(entry),'',keys.map(k=>k+':'+headers[k]+'\n').join(''),signed,payload].join('\n');
 const key=hmac(hmac(hmac(hmac('AWS4'+c.secret,date),'ru-central1'),'s3'),'aws4_request');
 const signature=hmac(key,['AWS4-HMAC-SHA256',stamp,scope,hash(canonical)].join('\n')).toString('hex');
 const {host,...out}=headers;
 out.Authorization='AWS4-HMAC-SHA256 Credential='+c.id+'/'+scope+', SignedHeaders='+signed+', Signature='+signature;
 return {url:'https://'+HOST+objectPath(entry),headers:out};
}
async function cancel(response){try{await response?.body?.cancel();}catch{}}
async function verifyReadback(response,entry){
 let reader,complete=false;
 try{
  if(response.status!==200||response.redirected||response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='image/webp')return false;
  const len=response.headers.get('content-length');
  if(len!==null&&(!/^\d+$/.test(len)||Number(len)!==entry.bytes))return false;
  reader=response.body?.getReader();if(!reader)return false;
  const h=crypto.createHash('sha256');let n=0;
  for(;;){
   const {done,value}=await reader.read();
   if(done){complete=true;break;}
   if(!value||n+value.byteLength>entry.bytes)return false;
   n+=value.byteLength;h.update(value);
  }
  return n===entry.bytes&&h.digest('hex')===entry.sha256;
 }finally{
  if(reader){if(!complete)try{await reader.cancel();}catch{}reader.releaseLock();}
  else await cancel(response);
 }
}
function createSalonMediaMirror({env=process.env,clock=Date.now,fetchImpl=globalThis.fetch,readFile=readBoundedFile,shared=existingCloud}={}){
 let day='',attempts=0,bytes=0,active=false;
 return async function mirror({temporary,pointId,name,authorize}={}){
  if(!salonMirrorEnabled(env,shared)||active||typeof authorize!=='function')return null;
  let c=env.HM_SALON_MEDIA_UPLOAD==='1'?storageCredentials(env):null;
  if(!c&&!shared.enabled(env))return null;
  active=true;
  try{
   const now=clock(),today=new Date(now).toISOString().slice(0,10);
   if(day!==today){day=today;attempts=0;bytes=0;}
   if(attempts>=MAX_ATTEMPTS||bytes>=MAX_BYTES||!authorize())return null;
   const raw=await readFile(temporary);
   if(!validSalonWebp(raw)||bytes+raw.length>MAX_BYTES||!authorize())return null;
   const entry={name,sha256:hash(raw),bytes:raw.length};
   if(parseManifest({version:1,bucket:BUCKET,files:[entry]}).get(name)?.pointId!==pointId)return null;
   attempts++;bytes+=raw.length;
   const options={redirect:'error',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(TIMEOUT)};
   const list=await fetchImpl(BASE+'?list-type=2&max-keys=1',{...options,method:'GET'});
   const listingDenied=[401,403].includes(list.status)&&!list.redirected;await cancel(list);
   if(!listingDenied||!authorize())return null;
   if(!c){const iamToken=await shared.token(env);if(!iamToken||!shared.enabled(env)||!authorize())return null;c={iamToken};}
   const put=signedRequest('PUT',entry,c,clock(),raw);
   const wrote=await fetchImpl(put.url,{...options,signal:AbortSignal.timeout(TIMEOUT),method:'PUT',headers:put.headers,body:raw});
   const accepted=[200,201,412].includes(wrote.status)&&!wrote.redirected;await cancel(wrote);
   if(!accepted)return null;
   const get=signedRequest('GET',entry,c,clock());
   const back=await fetchImpl(get.url,{...options,signal:AbortSignal.timeout(TIMEOUT),method:'GET',headers:get.headers});
   if(!await verifyReadback(back,entry))return null;
   const anonymous=await fetchImpl(get.url,{...options,signal:AbortSignal.timeout(TIMEOUT),method:'HEAD'});
   const denied=[401,403,404].includes(anonymous.status)&&!anonymous.redirected;await cancel(anonymous);
   return denied&&authorize()?entry:null;
  }catch{return null;}
  finally{active=false;}
 };
}
const mirrorSalonPhoto=createSalonMediaMirror();
module.exports={salonMirrorEnabled,mirrorSalonPhoto,createSalonMediaMirror,validSalonWebp,signedRequest,MAX_ATTEMPTS,MAX_FILE,MAX_BYTES};
