'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {BUCKET,createPublicMediaRedirect,parseManifest,redirect,createPublicMediaLookup,publicProductImage,publicMediaInventoryReference,downloadVerifiedPublicMedia}=require('./public-media-redirect.cjs');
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
test('committed manifest serves exactly the reviewed public images and can be disabled',()=>{
  const deployed=require('./public-media-manifest.json');
  const lookup=createPublicMediaLookup(deployed);
  const send=createPublicMediaRedirect(deployed);
  const disabled=createPublicMediaRedirect(deployed,{enabled:false});
  assert.ok(deployed.files.length>0);
  assert.equal(parseManifest(deployed).size,deployed.files.length);
  for(const item of deployed.files){
    const ref='/images/uploads/'+item.name;
    const target='https://storage.yandexcloud.net/'+BUCKET+'/product/'+item.sha256+'/'+item.name;
    assert.equal(lookup(ref).bytes,item.bytes);
    assert.equal(publicProductImage(ref,lookup),target);
    const res=response();
    assert.equal(send({method:'GET'},res,ref),true);
    assert.equal(res.headers.Location,target);
    assert.equal(disabled({method:'GET'},response(),ref),false);
  }
  assert.equal(redirect({method:'GET'},response(),'/images/uploads/'+name),false);
});

test('direct catalog image resolution only for approved names and local origin',()=>{
  const lookup=createPublicMediaLookup(manifest);
  const target='https://storage.yandexcloud.net/'+BUCKET+'/product/'+sha+'/'+name;
  for(const ref of ['images/uploads/'+name,'/images/uploads/'+name,
    'https://xn--80adktilqfjfx.xn--p1ai/images/uploads/'+name,
    'https://хвостмаркет.рф/images/uploads/'+name])
    assert.equal(publicProductImage(ref,lookup),target);
  for(const ref of [null,'images/a.jpg','/images/uploads/product-2222222222222222.webp',
    'https://other.invalid/images/uploads/'+name,'/images/uploads/'+name+'?v=1','/images/uploads/../'+name])
    assert.equal(publicProductImage(ref,lookup),ref);
  assert.equal(publicProductImage('/images/uploads/'+name,createPublicMediaLookup(manifest,{enabled:false})),'/images/uploads/'+name);
});
test('inventory includes only canonical product media references and no private or arbitrary URLs',()=>{
  const lookup=createPublicMediaLookup(manifest);
  const target='https://storage.yandexcloud.net/'+BUCKET+'/product/'+sha+'/'+name;
  assert.equal(publicMediaInventoryReference('/images/uploads/'+name,lookup),target);
  assert.equal(publicMediaInventoryReference('images/uploads/product-2222222222222222.webp',lookup),'/images/uploads/product-2222222222222222.webp');
  assert.equal(publicMediaInventoryReference(target,lookup),target);
  for(const ref of [null,'/images/uploads/'+name+'\n','/images/uploads/'+name+'?token=secret',
    '/images/uploads/salon-x-1234567890123456.webp','/data/expense-documents/a.pdf',
    'https://other.invalid/images/uploads/'+name,target+'?secret=x',target+'\n',target.replace(sha,sha+'\n')])
    assert.equal(publicMediaInventoryReference(ref,lookup),null,ref);
  assert.throws(()=>parseManifest({...manifest,files:[{...entry,name:name+'\n'}]}));
  assert.throws(()=>parseManifest({...manifest,files:[{...entry,sha256:sha+'\n'}]}));
});
function fixtureImage(){
  const raw=Buffer.concat([Buffer.from('RIFF'),Buffer.from([8,0,0,0]),Buffer.from('WEBPdata')]);
  const sha256=require('node:crypto').createHash('sha256').update(raw).digest('hex');
  const lookup=createPublicMediaLookup({version:1,bucket:BUCKET,files:[{name,sha256,bytes:raw.length}]});
  return {raw,item:lookup('/images/uploads/'+name)};
}
test('bot cloud download requires exact host, no redirects, bounded bytes and digest',async()=>{
  const {raw,item}=fixtureImage(),calls=[];
  const fetchImpl=async(url,opt)=>{calls.push(url);assert.equal(opt.redirect,'error');assert.equal(opt.credentials,'omit');
    assert.equal(opt.headers.Authorization,undefined);return new Response(raw,{headers:{'Content-Type':'image/webp'}});};
  assert.deepEqual(await downloadVerifiedPublicMedia(item,{fetchImpl}),raw);
  await assert.rejects(downloadVerifiedPublicMedia({...item,url:'https://other.invalid/a'},{fetchImpl}));
  assert.deepEqual(calls,[item.url]);
  for(const [body,headers] of [[Buffer.alloc(raw.length+1),{'Content-Type':'image/webp'}],
    [Buffer.alloc(raw.length),{'Content-Type':'image/webp'}],[raw,{'Content-Type':'text/html'}],
    [raw,{'Content-Type':'image/webp','Content-Length':'9999999'}]])
    await assert.rejects(downloadVerifiedPublicMedia(item,{fetchImpl:async()=>new Response(body,{headers})}));
});

test('cloud failure fallback explicitly bypasses old static redirect only for the exact local image',()=>{
  const send=createPublicMediaRedirect(manifest),p='/images/uploads/'+name;
  for(const method of ['GET','HEAD']){
    const local=response();
    assert.equal(send({method,url:p+'?local=1'},local,p),false);
    assert.equal(local.ended,false);
    for(const url of [p,p+'?local=0',p+'?local=1&x=1',p+'?local=1&local=1']){
      const res=response();
      assert.equal(send({method,url},res,p),true);
      assert.equal(res.status,302);
    }
  }
});
