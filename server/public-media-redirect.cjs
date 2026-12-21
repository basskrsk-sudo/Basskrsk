'use strict';
// A deployment-time manifest of verified public product images only.
// No database, file stat, HTTP client, credentials, background tasks or proxy.
const BUCKET='hvostmarket-public-media-b1ga2ubagm7oghmjb5i1';
const MAX_BUCKET=64*1024*1024,MAX_FILE=2*1024*1024;
const NAME=/^product-[a-f0-9]{16}\.webp$/,SHA=/^[a-f0-9]{64}$/;
function exact(value,keys){
  return value&&typeof value==='object'&&!Array.isArray(value)&&
    Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
}
function parseManifest(value){
  if(!exact(value,['version','bucket','files'])||value.version!==1||
    value.bucket!==BUCKET||!Array.isArray(value.files)||value.files.length>300)
    throw Error('Invalid public-media manifest');
  const map=new Map();let total=0;
  for(const item of value.files){
    if(!exact(item,['name','sha256','bytes'])||typeof item.name!=='string'||!NAME.test(item.name)||
      typeof item.sha256!=='string'||!SHA.test(item.sha256)||!Number.isSafeInteger(item.bytes)||
      item.bytes<12||item.bytes>MAX_FILE||map.has(item.name))throw Error('Invalid public-media entry');
    total+=item.bytes;if(total>MAX_BUCKET)throw Error('Public-media size limit');
    map.set(item.name,'https://storage.yandexcloud.net/'+BUCKET+'/product/'+item.sha256+'/'+item.name);
  }
  return map;
}
function createPublicMediaRedirect(manifest,{enabled=true}={}){
  const files=enabled?parseManifest(manifest):new Map();
  return function redirect(req,res,pathname){
    if(!['GET','HEAD'].includes(req.method)||typeof pathname!=='string')return false;
    const prefix='/images/uploads/';
    if(!pathname.startsWith(prefix))return false;
    const name=pathname.slice(prefix.length);
    if(!NAME.test(name))return false;
    const location=files.get(name);
    if(!location)return false;
    res.writeHead(302,{Location:location,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
    res.end();return true;
  };
}
let redirect=()=>false;
try{
  redirect=createPublicMediaRedirect(require('./public-media-manifest.json'),{enabled:process.env.HM_PUBLIC_MEDIA_MIRROR!=='0'});
}catch{console.warn('[public-media] invalid manifest; using local assets');}
module.exports={redirect,createPublicMediaRedirect,parseManifest,BUCKET};
