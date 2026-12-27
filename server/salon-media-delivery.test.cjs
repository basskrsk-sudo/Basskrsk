'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {BUCKET,TTL,parseManifest,createPublicSalonDelivery}=require('./salon-media-delivery.cjs');
const name='salon-test-point-1111111111111111.webp',ref='/images/uploads/'+name;
const manifest={version:1,bucket:BUCKET,files:[{name,sha256:'a'.repeat(64),bytes:1024}]};
const env={HM_SALON_MEDIA_DELIVERY:'1',HM_SALON_MEDIA_S3_ACCESS_KEY_ID:'TESTACCESSKEY123456',HM_SALON_MEDIA_S3_SECRET_ACCESS_KEY:'test-secret-for-signature-0123456789'};
const clock=()=>Date.parse('2026-12-27T12:00:00Z');
test('reviewed stage has all 29 distinct private object identities and exact byte count',()=>{
 const staged=require('./salon-media-manifest.json'),m=parseManifest(staged);
 assert.equal(m.size,29);assert.equal(staged.files.reduce((n,x)=>n+x.bytes,0),3250964);
});
test('fixed path, short GET lifetime and independently computed SigV4 fixture',()=>{
 const get=createPublicSalonDelivery(manifest,{env,clock});
 const url=new URL(get('test-point',[ref],true)[0]);
 assert.equal(url.origin,'https://storage.yandexcloud.net');
 assert.equal(url.pathname,'/'+BUCKET+'/salon/'+'a'.repeat(64)+'/'+name);
 assert.equal(url.searchParams.get('X-Amz-Expires'),String(TTL));
 assert.equal(url.searchParams.get('X-Amz-Signature'),'4bca4828431fae7a79c6b9aa8596e2a02d75df57b7b2964d3a37c43dcfd0e784');
 assert.equal(url.href.includes(env.HM_SALON_MEDIA_S3_SECRET_ACCESS_KEY),false);
});
test('disabled, unpublished, other owner, unknown or malformed references stay local',()=>{
 const get=createPublicSalonDelivery(manifest,{env,clock});
 assert.equal(get('test-point',[ref],false),null);
 assert.equal(get('different',[ref],true),null);
 for(const x of [ref+'?x=1',ref+'\n','https://evil.invalid'+ref,'/images/uploads/../'+name,
  '/images/uploads/product-1111111111111111.webp','/images/uploads/salon-test-point-2222222222222222.webp']){
  assert.equal(get('test-point',[x],true),null);
 }
 const original=[ref,'https://example.invalid/a.jpg'];
 const result=get('test-point',original,true);
 assert.equal(result[1],null);assert.equal(original[0],ref);
 assert.equal(createPublicSalonDelivery(manifest,{env:{...env,HM_SALON_MEDIA_DELIVERY:'0'},clock})('test-point',[ref],true),null);
 assert.equal(createPublicSalonDelivery(manifest,{env:{HM_SALON_MEDIA_DELIVERY:'1'},clock})('test-point',[ref],true),null);
 for(const bad of [{...manifest,bucket:'foreign'},{...manifest,files:[...manifest.files,...manifest.files]},
   {...manifest,files:[{...manifest.files[0],name:name+'\n'}]}])assert.throws(()=>parseManifest(bad));
});
test('website fallback attempts the stable original exactly once',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../public/index.html'),'utf8');
 const start=source.indexOf('function salonPhotoAttrs('),end=source.indexOf('let currentSalonGalleryPhotos',start);
 assert.ok(start>=0&&end>start);
 const context={escapeHtml:v=>String(v).replace(/&/g,'&amp;').replace(/"/g,'&quot;')};
 vm.runInNewContext(source.slice(start,end),context);
 const link=createPublicSalonDelivery(manifest,{env,clock})('test-point',[ref],true)[0];
 assert.match(context.salonPhotoAttrs(ref,link),/data-salon-fallback=/);
 assert.doesNotMatch(context.salonPhotoAttrs(ref,'https://evil.invalid'),/data-salon-fallback=/);
 const image={src:link,dataset:{salonFallback:ref}};
 assert.equal(context.salonPhotoRetryLocal(image),true);assert.equal(image.src,ref);
 assert.equal(context.salonPhotoRetryLocal(image),false);
});
