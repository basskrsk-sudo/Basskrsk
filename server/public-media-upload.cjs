'use strict';
// On-demand public-product copying, after publication only. All unverified
// bytes, private/draft images, arbitrary URLs and filesystem traversal rejected.
const crypto=require('node:crypto'),fs=require('node:fs/promises'),path=require('node:path');
const {constants}=require('node:fs');
const {validProductWebp}=require('./cloud-product-image.cjs');
const {existingCloud}=require('./existing-cloud-storage.cjs');
const {BUCKET,lookupPublicMedia,runtimePublicMediaCanAdd,saveRuntimePublicMedia,downloadVerifiedPublicMedia}=require('./public-media-redirect.cjs');
const HOST='storage.yandexcloud.net',BASE='https://'+HOST+'/'+BUCKET;
const MAX_FILE=1024*1024,MAX_ATTEMPTS=10,MAX_BYTES=5*1024*1024,TIMEOUT=5000;
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
const hmac=(key,x)=>crypto.createHmac('sha256',key).update(x).digest();
function credentials(env,shared=existingCloud){
 const id=env.HM_PRODUCT_MEDIA_S3_ACCESS_KEY_ID,secret=env.HM_PRODUCT_MEDIA_S3_SECRET_ACCESS_KEY;
 if(env.HM_PRODUCT_MEDIA_UPLOAD==='0'||env.HM_PUBLIC_MEDIA_MIRROR==='0')return null;
 if(shared.enabled(env)&&env.HM_PRODUCT_MEDIA_UPLOAD!=='1')return {iam:true};
 if(env.HM_PRODUCT_MEDIA_UPLOAD!=='1'||
    typeof id!=='string'||id.length<12||id.length>128||!/^[A-Za-z0-9_-]+$/.test(id)||
    typeof secret!=='string'||secret.length<20||secret.length>256||!/^[A-Za-z0-9_+/=-]+$/.test(secret))return shared.enabled(env)?{iam:true}:null;
 return {id,secret};
}
function productMediaUploadEnabled(env=process.env){return !!credentials(env);}
function localProductName(ref){
 if(typeof ref!=='string')return null;
 const m=/^\/?images\/uploads\/(product-[a-f0-9]{16}\.webp)$/.exec(ref);
 return m&&m[0]===ref?m[1]:null;
}
function publishedRef(db,id){
 return db.prepare("SELECT img FROM products p WHERE id=? AND active=1 AND archived_at IS NULL AND EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id=p.id AND v.active=1)").get(id)?.img||null;
}
async function readProductFile(uploadsDir,name){
 if(!localProductName('/images/uploads/'+name))return null;
 const file=await fs.open(path.join(uploadsDir,name),constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const stat=await file.stat();
  if(!stat.isFile()||stat.size<20||stat.size>MAX_FILE)return null;
  const raw=Buffer.alloc(stat.size+1);let n=0;
  while(n<raw.length){const r=await file.read(raw,n,raw.length-n,n);if(!r.bytesRead)break;n+=r.bytesRead;}
  return n===stat.size?raw.subarray(0,n):null;
 }finally{await file.close();}
}
function signedPut(entry,c,now,raw){
 if(!localProductName('/images/uploads/'+entry.name)||!validProductWebp(raw)||
    raw.length!==entry.bytes||hash(raw)!==entry.sha256)throw Error('Invalid public image');
 if(c.iamToken)return {url:BASE+'/product/'+entry.sha256+'/'+entry.name,headers:{
  Authorization:'Bearer '+c.iamToken,'content-type':'image/webp','cache-control':'public, max-age=31536000, immutable',
  'if-none-match':'*','content-md5':crypto.createHash('md5').update(raw).digest('base64')}};
 const stamp=new Date(now).toISOString().replace(/[-:]|\.\d{3}/g,''),date=stamp.slice(0,8);
 const scope=date+'/ru-central1/s3/aws4_request';
 const objectPath='/'+BUCKET+'/product/'+entry.sha256+'/'+entry.name;
 const headers={host:HOST,'x-amz-content-sha256':entry.sha256,'x-amz-date':stamp,
   'cache-control':'public, max-age=31536000, immutable','content-type':'image/webp',
   'if-none-match':'*','content-md5':crypto.createHash('md5').update(raw).digest('base64')};
 const keys=Object.keys(headers).sort(),signed=keys.join(';');
 const canonical=['PUT',objectPath,'',keys.map(k=>k+':'+headers[k]+'\n').join(''),signed,entry.sha256].join('\n');
 const key=hmac(hmac(hmac(hmac('AWS4'+c.secret,date),'ru-central1'),'s3'),'aws4_request');
 const signature=hmac(key,['AWS4-HMAC-SHA256',stamp,scope,hash(canonical)].join('\n')).toString('hex');
 const {host,...out}=headers;
 out.Authorization='AWS4-HMAC-SHA256 Credential='+c.id+'/'+scope+', SignedHeaders='+signed+', Signature='+signature;
 return {url:'https://'+HOST+objectPath,headers:out};
}
async function cancel(response){try{await response?.body?.cancel();}catch{}}
function createPublishedProductMirror({env=process.env,clock=Date.now,fetchImpl=globalThis.fetch,
 readFile=readProductFile,lookup=lookupPublicMedia,canAdd=runtimePublicMediaCanAdd,
 save=saveRuntimePublicMedia,readPublished=publishedRef,shared=existingCloud}={}){
 let day='',attempts=0,bytes=0,active=false;
 return async function mirror({db,uploadsDir,productId,authorize}={}){
  const c=credentials(env,shared);
  if(!c||active||typeof authorize!=='function')return false;
  active=true;
  try{
   const today=new Date(clock()).toISOString().slice(0,10);
   if(day!==today){day=today;attempts=0;bytes=0;}
   if(attempts>=MAX_ATTEMPTS||bytes>=MAX_BYTES||!authorize())return false;
   const ref=readPublished(db,productId),name=localProductName(ref);
   if(!name||lookup(ref)||!canAdd(name))return false;
   const stillPublished=()=>authorize()&&readPublished(db,productId)===ref;
   const raw=await readFile(uploadsDir,name);
   if(!validProductWebp(raw)||bytes+raw.length>MAX_BYTES||!canAdd(name,raw.length)||!stillPublished())return false;
   const entry={name,sha256:hash(raw),bytes:raw.length};
   attempts++;bytes+=raw.length;
   const opts={redirect:'error',credentials:'omit',cache:'no-store'};
   const list=await fetchImpl(BASE+'?list-type=2&max-keys=1',{...opts,method:'GET',signal:AbortSignal.timeout(TIMEOUT)});
   const denied=[401,403].includes(list.status)&&!list.redirected;await cancel(list);
   if(!denied||!stillPublished())return false;
   const write=c.iam?{iamToken:await shared.token(env)}:c;
   if(!stillPublished()||(c.iam&&(!write.iamToken||!shared.enabled(env))))return false;
   const put=signedPut(entry,write,clock(),raw);
   const wrote=await fetchImpl(put.url,{...opts,method:'PUT',headers:put.headers,body:raw,signal:AbortSignal.timeout(TIMEOUT)});
   const accepted=[200,201,412].includes(wrote.status)&&!wrote.redirected;await cancel(wrote);
   if(!accepted)return false;
   // Reuse the exact bounded public GET verifier, with no write credentials.
   await downloadVerifiedPublicMedia({...entry,url:put.url},{fetchImpl});
   if(!stillPublished())return false;
   return !!save(entry);
  }catch{return false;}
  finally{active=false;}
 };
}
const mirrorPublishedProduct=createPublishedProductMirror();
module.exports={productMediaUploadEnabled,mirrorPublishedProduct,createPublishedProductMirror,localProductName,readProductFile,signedPut,MAX_ATTEMPTS};
