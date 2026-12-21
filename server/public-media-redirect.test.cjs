'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {BUCKET,createPublicMediaRedirect,parseManifest,redirect}=require('./public-media-redirect.cjs');
const name='product-1111111111111111.webp',sha='a'.repeat(64),entry={name,sha256:sha,bytes:1024};
const manifest={version:1,bucket:BUCKET,files:[entry]};
function response(){return {status:null,headers:null,ended:false,writeHead(status,headers){this.status=status;this.headers=headers;},end(){this.ended=true;}};}
test('verified photo has one reversible 302 to fixed object URL for GET or HEAD',()=>{
  const send=createPublicMediaRedirect(manifest);
  for(const method of ['GET','HEAD']){
    const res=response();
    assert.equal(send({method},res,'/images/uploads/'+name),true);
    assert.equal(res.status,302);assert.equal(res.ended,true);
    assert.equal(res.headers.Location,'https://storage.yandexcloud.net/'+BUCKET+'/product/'+sha+'/'+name);
    assert.equal(res.headers['Cache-Control'],'no-store');
  }
});
test('unverified paths, non-images, payment routes, other methods and disabled mode stay local',()=>{
  const send=createPublicMediaRedirect(manifest);
  for(const p of ['/images/uploads/product-2222222222222222.webp','/images/uploads/salon-secret.webp',
    '/images/uploads/../'+name,'/images/uploads/%2e%2e/'+name,'/api/pay','/api/expenses/1/documents',
    '/images/uploads/'+name+'?x=1']){
    const res=response();assert.equal(send({method:'GET'},res,p),false);assert.equal(res.ended,false);
  }
  assert.equal(send({method:'POST'},response(),'/images/uploads/'+name),false);
  assert.equal(createPublicMediaRedirect(manifest,{enabled:false})({method:'GET'},response(),'/images/uploads/'+name),false);
});
test('strict manifest rejects any foreign bucket, extra fields, duplicate name, unbounded bytes or non-product path',()=>{
  for(const m of [{...manifest,bucket:'foreign'},{...manifest,url:'https://evil.test'},
    {...manifest,files:[entry,entry]},{...manifest,files:[{...entry,bytes:3*1024*1024}]},
    {...manifest,files:[{...entry,name:'../taiga.db'}]},{...manifest,files:[{...entry,sha256:'bad'}]}])
    assert.throws(()=>parseManifest(m));
});
test('committed empty pilot manifest does not redirect production requests',()=>{
  assert.equal(redirect({method:'GET'},response(),'/images/uploads/'+name),false);
});
