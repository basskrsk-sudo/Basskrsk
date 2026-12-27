'use strict';
// Presigned read-only delivery for explicitly verified, still-published
// salon gallery photos. No network, disk I/O, extra SQL, or arbitrary signing.
const crypto=require('node:crypto');
const {existingCloud}=require('./existing-cloud-storage.cjs');
const BUCKET='hvostmarket-private-salon-media-b1ga2ubagm7oghmjb5i1';
const HOST='storage.yandexcloud.net',TTL=120;
const NAME=/^salon-([A-Za-z0-9_-]{1,40})-[a-f0-9]{16}\.webp$/;
const SHA=/^[a-f0-9]{64}$/;
const PREFIXES=['/images/uploads/','images/uploads/',
 'https://xn--80adktilqfjfx.xn--p1ai/images/uploads/','https://хвостмаркет.рф/images/uploads/'];
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
function parseManifest(v){
 if(!exact(v,['version','bucket','files'])||v.version!==1||v.bucket!==BUCKET||
    !Array.isArray(v.files)||v.files.length>300)throw Error('Invalid salon manifest');
 const files=new Map();let total=0;
 for(const f of v.files){
  const m=typeof f?.name==='string'&&NAME.exec(f.name);
  if(!exact(f,['name','sha256','bytes'])||!m||m[0]!==f.name||files.has(f.name)||
     typeof f.sha256!=='string'||f.sha256.length!==64||!SHA.test(f.sha256)||
     !Number.isSafeInteger(f.bytes)||f.bytes<12||f.bytes>2*1024*1024)
   throw Error('Invalid salon object');
  total+=f.bytes;if(total>32*1024*1024)throw Error('Salon manifest size');
  files.set(f.name,Object.freeze({...f,pointId:m[1]}));
 }
 return files;
}
function storageCredentials(env){
 const id=env.HM_SALON_MEDIA_S3_ACCESS_KEY_ID,secret=env.HM_SALON_MEDIA_S3_SECRET_ACCESS_KEY;
 if(typeof id!=='string'||id.length<12||id.length>128||
    !/^[A-Za-z0-9_-]+$/.test(id)||typeof secret!=='string'||secret.length<20||secret.length>256||
    !/^[A-Za-z0-9_+/=-]+$/.test(secret))return null;
 return {id,secret};
}
function localSalonName(ref){
 if(typeof ref!=='string')return null;
 const prefix=PREFIXES.find(p=>ref.startsWith(p));if(!prefix)return null;
 const name=ref.slice(prefix.length),m=NAME.exec(name);
 return m&&m[0]===name?name:null;
}
// Registry is populated only by the verified upload route, never request JSON.
// It is per-point and bounded by the eight-photo gallery.
function cloudRegistry(value,pointId){
 try{
  if(typeof value==='string'){if(value.length>8192)return new Map();value=JSON.parse(value);}
  if(!Array.isArray(value)||value.length>8)return new Map();
  const map=parseManifest({version:1,bucket:BUCKET,files:value});
  for(const entry of map.values())if(entry.pointId!==pointId)return new Map();
  return map;
 }catch{return new Map();}
}
function retainCloudRegistry(value,pointId,photos,newEntry=null){
 const map=cloudRegistry(value,pointId);
 if(newEntry){
  const next=cloudRegistry([newEntry],pointId);
  for(const [name,entry] of next)map.set(name,entry);
 }
 const entries=[];
 for(const ref of Array.isArray(photos)?photos.slice(0,8):[]){
  const name=localSalonName(ref),entry=map.get(name);
  if(entry&&!entries.some(x=>x.name===name))entries.push({name,sha256:entry.sha256,bytes:entry.bytes});
 }
 return JSON.stringify(entries);
}
const hmac=(key,value)=>crypto.createHmac('sha256',key).update(value).digest();
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const enc=v=>encodeURIComponent(v).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
function signGet(entry,c,now){
 const timestamp=new Date(now).toISOString().replace(/[-:]|\.\d{3}/g,'');
 const date=timestamp.slice(0,8),scope=date+'/ru-central1/s3/aws4_request';
 const path='/'+BUCKET+'/salon/'+entry.sha256+'/'+entry.name;
 const query=Object.entries({'X-Amz-Algorithm':'AWS4-HMAC-SHA256','X-Amz-Credential':c.id+'/'+scope,
  'X-Amz-Date':timestamp,'X-Amz-Expires':String(TTL),'X-Amz-SignedHeaders':'host',
  ...(c.sessionToken?{'X-Amz-Security-Token':c.sessionToken}:{})})
  .sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>enc(k)+'='+enc(v)).join('&');
 const canonical=['GET',path,query,'host:'+HOST,'','host','UNSIGNED-PAYLOAD'].join('\n');
 const key=hmac(hmac(hmac(hmac('AWS4'+c.secret,date),'ru-central1'),'s3'),'aws4_request');
 const signature=hmac(key,['AWS4-HMAC-SHA256',timestamp,scope,hash(canonical)].join('\n')).toString('hex');
 return 'https://'+HOST+path+'?'+query+'&X-Amz-Signature='+signature;
}
function createPublicSalonDelivery(manifest,{env=process.env,clock=Date.now,shared=existingCloud}={}){
 const files=parseManifest(manifest);
 return (pointId,photos,published,registry)=>{
  const c=env.HM_SALON_MEDIA_DELIVERY==='0'?null:
    ((env.HM_SALON_MEDIA_DELIVERY==='1'?storageCredentials(env):null)||shared.salonSigner(env));
  if(!c||published!==true||typeof pointId!=='string'||!Array.isArray(photos)||photos.length>8)return null;
  try{
   const now=clock();if(!Number.isFinite(now))return null;
   const uploaded=cloudRegistry(registry,pointId);
   let changed=false;
   const out=photos.map(ref=>{
    if(typeof ref!=='string')return null;
    const prefix=PREFIXES.find(p=>ref.startsWith(p));if(!prefix)return null;
    const name=ref.slice(prefix.length);
    const entry=files.get(name)||uploaded.get(name);
    if(!entry||entry.pointId!==pointId)return null;
    changed=true;return signGet(entry,c,now);
   });
   return changed?out:null;
  }catch{return null;}
 };
}
let publicSalonDelivery=()=>null;
try{publicSalonDelivery=createPublicSalonDelivery(require('./salon-media-manifest.json'));}
catch{console.warn('[salon-media] manifest invalid; local delivery retained');}
module.exports={BUCKET,TTL,parseManifest,storageCredentials,localSalonName,cloudRegistry,retainCloudRegistry,createPublicSalonDelivery,publicSalonDelivery};
