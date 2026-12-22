'use strict';
// Disabled by default. Only the authenticated product-upload route opts in.
// No credentials in URLs, no public proxy, no timers, no retries, no new DB writes.
const {createHash}=require('node:crypto');
const MAX_INPUT=1536*1024,MAX_OUTPUT=1024*1024;
const MAX_ATTEMPTS=10,MAX_WINDOW=6*60*60*1000,TIMEOUT=8000;
const VERSION_TAG='product-photo-pilot-v1';
const UTC=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
function config(env,now){
  if(env.HM_PRODUCT_IMAGE_CLOUD_MODE!=='pilot')return null;
  const id=env.HM_PRODUCT_IMAGE_CLOUD_FUNCTION_ID;
  const token=env.HM_PRODUCT_IMAGE_CLOUD_IAM_TOKEN;
  const until=env.HM_PRODUCT_IMAGE_CLOUD_UNTIL;
  if(typeof id!=='string'||id.length!==20||!/^[a-z0-9]{20}$/.test(id)||
    typeof token!=='string'||token.length<20||token.length>8192||!/^[A-Za-z0-9._~+\/=-]+$/.test(token)||
    typeof until!=='string'||until.length!==20||!UTC.test(until))return null;
  const end=Date.parse(until);
  if(!Number.isFinite(end)||new Date(end).toISOString().replace('.000Z','Z')!==until||end<=now||end-now>MAX_WINDOW)return null;
  return {url:'https://functions.yandexcloud.net/'+id+'?tag='+VERSION_TAG,token,end};
}
function inputAllowed(raw,extension){
  if(!Buffer.isBuffer(raw)||raw.length<12||raw.length>MAX_INPUT)return false;
  if(extension==='jpg')return raw[0]===255&&raw[1]===216&&raw[2]===255;
  if(extension==='png')return raw.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if(extension==='webp')return raw.toString('ascii',0,4)==='RIFF'&&raw.toString('ascii',8,12)==='WEBP'&&raw.readUInt32LE(4)+8===raw.length;
  return false;
}
// Validate the bounded static WebP envelope, including its actual frame size.
// Only normal VP8 / VP8L and optional alpha extension chunks are accepted.
function validProductWebp(raw){
  if(!Buffer.isBuffer(raw)||raw.length<20||raw.length>MAX_OUTPUT||
    raw.toString('ascii',0,4)!=='RIFF'||raw.toString('ascii',8,12)!=='WEBP'||
    raw.readUInt32LE(4)+8!==raw.length)return false;
  let p=12,canvas=null,frame=null,alpha=false;
  while(p<raw.length){
    if(p+8>raw.length)return false;
    const type=raw.toString('ascii',p,p+4),size=raw.readUInt32LE(p+4),at=p+8;
    const next=at+size+(size&1);
    if(next>raw.length||(size&1&&raw[next-1]!==0))return false;
    if(type==='VP8X'){
      if(p!==12||canvas||frame||size!==10||(raw[at]&~0x10)!==0||
        raw[at+1]||raw[at+2]||raw[at+3])return false;
      canvas=[raw.readUIntLE(at+4,3)+1,raw.readUIntLE(at+7,3)+1];
    }else if(type==='ALPH'){
      if(!canvas||!(raw[20]&0x10)||alpha||frame||size<1)return false;
      alpha=true;
    }else if(type==='VP8 '){
      if(frame||size<10||(raw[at]&1)||raw[at+3]!==0x9d||raw[at+4]!==0x01||raw[at+5]!==0x2a)return false;
      frame=[raw.readUInt16LE(at+6)&0x3fff,raw.readUInt16LE(at+8)&0x3fff];
    }else if(type==='VP8L'){
      if(frame||alpha||size<5||raw[at]!==0x2f)return false;
      const bits=raw.readUInt32LE(at+1);
      if(bits>>>29)return false;
      frame=[(bits&0x3fff)+1,((bits>>>14)&0x3fff)+1];
    }else return false;
    p=next;
  }
  return p===raw.length&&!!frame&&frame.every(n=>n>0&&n<=800)&&
    (!canvas||(canvas[0]===frame[0]&&canvas[1]===frame[1]));
}
async function readResult(response){
  const reader=response.body?.getReader();
  if(!reader)return null;
  let complete=false,total=0;
  const chunks=[];
  try{
    if(!response.ok||response.status!==200||response.redirected||
      response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='image/webp')return null;
    const digest=response.headers.get('x-hm-image-sha256');
    if(!digest||digest.length!==64||!/^[a-f0-9]{64}$/.test(digest))return null;
    const declared=response.headers.get('content-length');
    if(declared!==null&&(!/^[1-9]\d*$/.test(declared)||Number(declared)>MAX_OUTPUT))return null;
    for(;;){
      const {done,value}=await reader.read();
      if(done){complete=true;break;}
      if(!value||total+value.byteLength>MAX_OUTPUT)return null;
      total+=value.byteLength;chunks.push(Buffer.from(value));
    }
    if(declared!==null&&total!==Number(declared))return null;
    const raw=Buffer.concat(chunks,total);
    if(!validProductWebp(raw)||createHash('sha256').update(raw).digest('hex')!==digest)return null;
    return raw;
  }finally{
    if(!complete)try{await reader.cancel();}catch{}
    reader.releaseLock();
  }
}
function createCloudProductImageConverter({env=process.env,fetchImpl=globalThis.fetch,now=Date.now}={}){
  const pilot=config(env,now());
  let attempts=0,active=false;
  return async function convert(raw,options={}){
    if(!pilot||now()>=pilot.end||attempts>=MAX_ATTEMPTS||active||
      options.resize!=='800x800>'||options.quality!=='85'||!inputAllowed(raw,options.extension))return null;
    // Process-local cap, not a billing guarantee; no retries even for 429 or timeout.
    active=true;attempts++;
    try{
      const response=await fetchImpl(pilot.url,{
        method:'POST',redirect:'error',credentials:'omit',
        headers:{Authorization:'Bearer '+pilot.token,'Content-Type':'application/json',Accept:'image/webp'},
        signal:AbortSignal.timeout(TIMEOUT),
        body:JSON.stringify({version:1,format:options.extension,image:raw.toString('base64')}),
      });
      return await readResult(response);
    }catch{return null;}
    finally{active=false;}
  };
}
// Lazy config: no network or optional processing on server startup.
let converter;
function convertProductImage(...args){
  converter??=createCloudProductImageConverter();
  return converter(...args);
}
module.exports={createCloudProductImageConverter,convertProductImage,validProductWebp,MAX_INPUT,MAX_OUTPUT,MAX_ATTEMPTS};
