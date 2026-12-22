'use strict';
// Browser requests use an in-memory manifest of verified public product
// images only: no SQLite, filesystem, network proxy or timers.
const BUCKET='hvostmarket-public-media-b1ga2ubagm7oghmjb5i1';
const MAX_BUCKET=64*1024*1024,MAX_FILE=2*1024*1024;
const NAME=/^product-[a-f0-9]{16}\.webp$/,SHA=/^[a-f0-9]{64}$/;
const BASE='https://storage.yandexcloud.net/'+BUCKET+'/product/';
const validName=name=>typeof name==='string'&&name.length===29&&NAME.test(name);
const PREFIXES=['/images/uploads/','images/uploads/',
  'https://xn--80adktilqfjfx.xn--p1ai/images/uploads/','https://хвостмаркет.рф/images/uploads/'];
function exact(value,keys){
  return value&&typeof value==='object'&&!Array.isArray(value)&&
    Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
}
function validEntry(item){
  return exact(item,['name','sha256','bytes'])&&validName(item.name)&&
    typeof item.sha256==='string'&&item.sha256.length===64&&SHA.test(item.sha256)&&Number.isSafeInteger(item.bytes)&&
    item.bytes>=12&&item.bytes<=MAX_FILE;
}
function objectUrl(item){return BASE+item.sha256+'/'+item.name;}
function parseManifest(value){
  if(!exact(value,['version','bucket','files'])||value.version!==1||
    value.bucket!==BUCKET||!Array.isArray(value.files)||value.files.length>300)
    throw Error('Invalid public-media manifest');
  const map=new Map();let total=0;
  for(const item of value.files){
    if(!validEntry(item)||map.has(item.name))throw Error('Invalid public-media entry');
    total+=item.bytes;if(total>MAX_BUCKET)throw Error('Public-media size limit');
    map.set(item.name,Object.freeze({...item,url:objectUrl(item)}));
  }
  return map;
}
function createPublicMediaLookup(manifest,{enabled=true}={}){
  const files=enabled?parseManifest(manifest):new Map();
  return function lookup(ref){
    if(typeof ref!=='string')return null;
    const prefix=PREFIXES.find(p=>ref.startsWith(p));
    if(!prefix)return null;
    const name=ref.slice(prefix.length);
    return validName(name)?files.get(name)||null:null;
  };
}
// The inventory exposes only the exact existing public product filename or
// a canonical dedicated bucket reference. Never expose arbitrary URLs,
// query strings, salon photos, expense files or other stored fields.
function publicMediaInventoryReference(ref,lookup=lookupPublicMedia){
  if(typeof ref!=='string')return null;
  const prefix=PREFIXES.find(p=>ref.startsWith(p));
  if(prefix){
    const name=ref.slice(prefix.length);
    if(!validName(name))return null;
    return lookup(ref)?.url||'/images/uploads/'+name;
  }
  if(ref.startsWith(BASE)){
    const parts=ref.slice(BASE.length).split('/');
    if(parts.length===2&&parts[0].length===64&&SHA.test(parts[0])&&validName(parts[1]))return ref;
  }
  return null;
}
function createPublicMediaRedirect(manifest,options){
  const lookup=createPublicMediaLookup(manifest,options);
  return function redirect(req,res,pathname){
    if(!['GET','HEAD'].includes(req.method)||typeof pathname!=='string'||
      !pathname.startsWith('/images/uploads/'))return false;
    const found=lookup(pathname);
    if(!found)return false;
    res.writeHead(302,{Location:found.url,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
    res.end();return true;
  };
}
let redirect=()=>false,lookupPublicMedia=()=>null;
try{
  const manifest=require('./public-media-manifest.json'),options={enabled:process.env.HM_PUBLIC_MEDIA_MIRROR!=='0'};
  redirect=createPublicMediaRedirect(manifest,options);
  lookupPublicMedia=createPublicMediaLookup(manifest,options);
}catch{console.warn('[public-media] invalid manifest; using local assets');}
function publicProductImage(ref,lookup=lookupPublicMedia){
  return lookup(ref)?.url||ref;
}
// Only a manifest-approved object can be fetched. This is for on-demand
// Telegram attachments, not the public storefront or checkout.
async function downloadVerifiedPublicMedia(item,{fetchImpl=fetch}={}){
  const entry=item&&{name:item.name,sha256:item.sha256,bytes:item.bytes};
  if(!validEntry(entry)||item.url!==objectUrl(entry))throw Error('Invalid public-media download');
  const response=await fetchImpl(item.url,{method:'GET',redirect:'error',credentials:'omit',
    signal:AbortSignal.timeout(8000),headers:{Accept:'image/webp','Accept-Encoding':'identity'}});
  const reader=response.body?.getReader();
  if(!reader)throw Error('Public-media response body missing');
  const chunks=[];let total=0,finished=false;
  try{
    if(!response.ok||response.redirected||response.status!==200||
      response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='image/webp')
      throw Error('Public-media response invalid');
    const declared=response.headers.get('content-length');
    if(declared!==null&&(!/^\d+$/.test(declared)||Number(declared)!==entry.bytes))
      throw Error('Public-media content length mismatch');
    for(;;){
      const {done,value}=await reader.read();
      if(done){finished=true;break;}
      if(!value||total+value.byteLength>entry.bytes)throw Error('Public-media byte limit');
      total+=value.byteLength;chunks.push(Buffer.from(value));
    }
    const raw=Buffer.concat(chunks,total);
    if(total!==entry.bytes||raw.subarray(0,4).toString('ascii')!=='RIFF'||
      raw.subarray(8,12).toString('ascii')!=='WEBP'||raw.readUInt32LE(4)+8!==total||
      require('node:crypto').createHash('sha256').update(raw).digest('hex')!==entry.sha256)
      throw Error('Public-media integrity mismatch');
    return raw;
  }finally{
    if(!finished)try{await reader.cancel();}catch{}
    reader.releaseLock();
  }
}
module.exports={redirect,createPublicMediaRedirect,parseManifest,BUCKET,createPublicMediaLookup,
  lookupPublicMedia,publicProductImage,publicMediaInventoryReference,downloadVerifiedPublicMedia};
