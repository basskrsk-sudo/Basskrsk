'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const fs=require('node:fs');
const {createCloudProductImageConverter,validProductWebp,MAX_INPUT,MAX_OUTPUT,MAX_ATTEMPTS}=require('./cloud-product-image.cjs');
const now=Date.parse('2026-12-22T05:00:00Z'),id='d4e'+'a'.repeat(17);
const options={extension:'jpg',resize:'800x800>',quality:'85'};
const original=Buffer.concat([Buffer.from([255,216,255]),Buffer.alloc(20)]);
const env={HM_PRODUCT_IMAGE_CLOUD_MODE:'pilot',HM_PRODUCT_IMAGE_CLOUD_FUNCTION_ID:id,
  HM_PRODUCT_IMAGE_CLOUD_IAM_TOKEN:'synthetic-iam-token-not-real',HM_PRODUCT_IMAGE_CLOUD_UNTIL:'2026-12-22T06:00:00Z'};
function chunk(type,payload){
  const head=Buffer.alloc(8);head.write(type);head.writeUInt32LE(payload.length,4);
  return Buffer.concat([head,payload,Buffer.alloc(payload.length&1)]);
}
function riff(...chunks){
  const payload=Buffer.concat([Buffer.from('WEBP'),...chunks]),head=Buffer.alloc(8);
  head.write('RIFF');head.writeUInt32LE(payload.length,4);return Buffer.concat([head,payload]);
}
function webp(w=10,h=8){
  const data=Buffer.alloc(6);data[0]=0x2f;data.writeUInt32LE((w-1)|((h-1)<<14),1);
  return riff(chunk('VP8L',data));
}
const photo=webp();
function result(body=photo,headers={}){
  return new Response(body,{status:200,headers:{'Content-Type':'image/webp',
    'X-HM-Image-SHA256':createHash('sha256').update(body).digest('hex'),...headers}});
}
test('only explicit short lived pilot accepts a pinned function ID and eligible product upload',async()=>{
  for(const settings of [{},{...env,HM_PRODUCT_IMAGE_CLOUD_MODE:'off'},
    {...env,HM_PRODUCT_IMAGE_CLOUD_FUNCTION_ID:'https://evil.invalid'},
    {...env,HM_PRODUCT_IMAGE_CLOUD_UNTIL:'2026-12-22T04:00:00Z'},
    {...env,HM_PRODUCT_IMAGE_CLOUD_UNTIL:'2026-12-23T06:00:00Z'},
    {...env,HM_PRODUCT_IMAGE_CLOUD_IAM_TOKEN:'bad\nkey'}]){
    const f=createCloudProductImageConverter({env:settings,now:()=>now,fetchImpl:()=>assert.fail('must not fetch')});
    assert.equal(await f(original,options),null);
  }
  let calls=0;
  const f=createCloudProductImageConverter({env,now:()=>now,fetchImpl:async(url,opt)=>{
    calls++;assert.equal(url,'https://functions.yandexcloud.net/'+id+'?tag=product-photo-pilot-v1');
    assert.equal(opt.redirect,'error');assert.equal(opt.credentials,'omit');
    assert.equal(opt.headers.Authorization,'Bearer '+env.HM_PRODUCT_IMAGE_CLOUD_IAM_TOKEN);
    assert.deepEqual(JSON.parse(opt.body),{version:1,format:'jpg',image:original.toString('base64')});
    return result();
  }});
  for(const [raw,opt] of [[Buffer.alloc(MAX_INPUT+1),options],[original,{...options,extension:'gif'}],
    [original,{...options,resize:'1600x1200>'}],[Buffer.alloc(20),options]])
    assert.equal(await f(raw,opt),null);
  assert.deepEqual(await f(original,options),photo);assert.equal(calls,1);
});
test('at most one invocation, bounded attempts even on failure, no calls after expiry',async()=>{
  let t=now,calls=0,release;
  const pending=new Promise(resolve=>{release=resolve;});
  const f=createCloudProductImageConverter({env,now:()=>t,fetchImpl:async()=>{
    calls++;await pending;throw Error('offline');
  }});
  const first=f(original,options);
  assert.equal(await f(original,options),null);assert.equal(calls,1);
  release();assert.equal(await first,null);
  for(let i=0;i<MAX_ATTEMPTS+3;i++)assert.equal(await f(original,options),null);
  assert.equal(calls,MAX_ATTEMPTS);
  const other=createCloudProductImageConverter({env,now:()=>t,fetchImpl:()=>assert.fail('expired')});
  t+=3600001;assert.equal(await other(original,options),null);
});
test('rejects invalid hashes, content, oversized streams and non-success responses',async()=>{
  for(const response of [
    result(photo,{'X-HM-Image-SHA256':'a'.repeat(64)}),
    result(photo,{'Content-Type':'text/html'}),result(photo,{'Content-Length':String(MAX_OUTPUT+1)}),
    result(webp(801,1)),result(Buffer.alloc(MAX_OUTPUT+1)),new Response('busy',{status:429}),
    result(Buffer.from('not a webp'))]){
    let calls=0;
    const f=createCloudProductImageConverter({env,now:()=>now,fetchImpl:async()=>{calls++;return response;}});
    assert.equal(await f(original,options),null);assert.equal(calls,1);
  }
});
test('WebP envelope refuses metadata, animation, duplicate frames, bad padding and large dimensions',()=>{
  assert.equal(validProductWebp(photo),true);
  assert.equal(validProductWebp(webp(800,800)),true);
  assert.equal(validProductWebp(webp(801,2)),false);
  assert.equal(validProductWebp(riff(chunk('EXIF',Buffer.from('private')),photo.subarray(12))),false);
  assert.equal(validProductWebp(riff(photo.subarray(12),photo.subarray(12))),false);
  const invalid=Buffer.from(photo);invalid.writeUInt32LE(500,4);
  assert.equal(validProductWebp(invalid),false);
  const extended=Buffer.alloc(10);extended[0]=2;
  assert.equal(validProductWebp(riff(chunk('VP8X',extended),photo.subarray(12))),false);
});
test('only product upload opts in, not salon or review media',()=>{
  const routes=fs.readFileSync(require.resolve('./routes-products'),'utf8');
  assert.equal((routes.match(/remoteConvert:require\('\.\/cloud-product-image\.cjs'\)/g)||[]).length,1);
  const start=routes.indexOf("router.post('/api/products/upload-image'");
  const end=routes.indexOf("router.get('/api/products/public-media'",start);
  assert.ok(start>=0&&end>start);
  assert.match(routes.slice(start,end),/remoteConvert:require\('\.\/cloud-product-image\.cjs'\)/);
});
