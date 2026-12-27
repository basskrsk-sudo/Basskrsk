'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {createSalonMediaMirror,signedRequest,validSalonWebp,MAX_ATTEMPTS}=require('./salon-media-upload.cjs');
const {BUCKET,createPublicSalonDelivery,retainCloudRegistry}=require('./salon-media-delivery.cjs');
const raw=Buffer.from('UklGRjYAAABXRUJQVlA4ICoAAACwAQCdASoCAAIAAQAeJaACdLoABQIAAP7Lt//PzP90/zv16/Fb6gZpAAA=','base64');
const name='salon-test-point-1111111111111111.webp',pointId='test-point',ref='/images/uploads/'+name;
const sha256=crypto.createHash('sha256').update(raw).digest('hex'),entry={name,sha256,bytes:raw.length};
const clock=()=>Date.parse('2026-12-27T12:00:00Z');
const env={HM_SALON_MEDIA_DELIVERY:'1',HM_SALON_MEDIA_UPLOAD:'1',HM_SALON_MEDIA_S3_ACCESS_KEY_ID:'TESTACCESSKEY123456',HM_SALON_MEDIA_S3_SECRET_ACCESS_KEY:'test-secret-for-signature-0123456789'};
const input={temporary:'/tmp/converted.webp',pointId,name,authorize:()=>true};
function fixture({list=403,put=200,back=raw,anonymous=403}={}){
 const calls=[];
 const fetchImpl=async(url,opts)=>{
  calls.push({url,method:opts.method,headers:opts.headers,body:opts.body});
  assert.equal(opts.redirect,'error');
  if(url.endsWith('?list-type=2&max-keys=1'))return new Response(null,{status:list});
  if(opts.method==='PUT')return new Response(null,{status:put});
  if(opts.method==='HEAD')return new Response(null,{status:anonymous});
  return new Response(back,{headers:{'Content-Type':'image/webp','Content-Length':String(back.length)}});
 };
 return {calls,fetchImpl};
}
test('real metadata-free WebP accepted, originals, metadata and malformed RIFF rejected',()=>{
 assert.ok(validSalonWebp(raw));
 assert.equal(validSalonWebp(Buffer.from('%PDF-1.7')),false);
 const extra=Buffer.concat([raw,Buffer.from('EXIF'),Buffer.from([2,0,0,0,1,2])]);
 extra.writeUInt32LE(extra.length-8,4);
 assert.equal(validSalonWebp(extra),false);
 assert.equal(validSalonWebp(raw.subarray(0,-1)),false);
});
test('PUT signature matches independently computed botocore S3 SigV4 fixture',()=>{
 const req=signedRequest('PUT',entry,{id:env.HM_SALON_MEDIA_S3_ACCESS_KEY_ID,secret:env.HM_SALON_MEDIA_S3_SECRET_ACCESS_KEY},clock(),raw);
 assert.equal(req.url,'https://storage.yandexcloud.net/'+BUCKET+'/salon/'+sha256+'/'+name);
 assert.match(req.headers.Authorization,/Signature=672f257a6310dbd7c93997c8cd115fdcfecaedb96bdbc9ce119592cb973b684d$/);
 assert.equal(req.headers['if-none-match'],'*');
 assert.equal(req.headers['cache-control'],'private, no-store');
 assert.equal(req.url.includes('Signature'),false);
});
test('verified optional mirror uses conditional PUT, authenticated readback, anonymous denial and bounded registry',async()=>{
 const f=fixture(),mirror=createSalonMediaMirror({env,clock,readFile:async()=>raw,fetchImpl:f.fetchImpl});
 assert.deepEqual(await mirror(input),entry);
 assert.deepEqual(f.calls.map(x=>x.method),['GET','PUT','GET','HEAD']);
 assert.equal(f.calls[0].headers,undefined);assert.equal(f.calls[3].headers,undefined);
 assert.ok(f.calls[1].headers.Authorization);assert.ok(f.calls[2].headers.Authorization);
 assert.deepEqual(f.calls[1].body,raw);
 const registry=retainCloudRegistry('[]',pointId,[ref],entry);
 assert.deepEqual(JSON.parse(registry),[entry]);
 assert.equal(retainCloudRegistry(registry,pointId,[]),'[]');
 const deliver=createPublicSalonDelivery({version:1,bucket:BUCKET,files:[]},{env,clock});
 assert.ok(deliver(pointId,[ref],true,registry)[0].includes(sha256));
 assert.equal(deliver(pointId,[ref],false,registry),null);
 assert.equal(deliver('different',[ref],true,registry),null);
 assert.equal(deliver(pointId,[ref],true,JSON.stringify([{...entry,sha256:'bad'}])),null);
});
test('default disabled, revoked access, public list, failed PUT, invalid readback and anonymous exposure fall back locally',async()=>{
 for(const config of [{list:200},{put:403},{back:Buffer.alloc(raw.length)},{anonymous:200}]){
  const f=fixture(config),m=createSalonMediaMirror({env,clock,readFile:async()=>raw,fetchImpl:f.fetchImpl});
  assert.equal(await m(input),null);
 }
 const f=fixture(),opts={clock,readFile:async()=>raw,fetchImpl:f.fetchImpl};
 assert.equal(await createSalonMediaMirror({...opts,env:{...env,HM_SALON_MEDIA_UPLOAD:'0'}})(input),null);
 assert.equal(await createSalonMediaMirror({...opts,env})({...input,authorize:()=>false}),null);
 assert.equal(await createSalonMediaMirror({...opts,env})({...input,pointId:'other'}),null);
 assert.equal(f.calls.length,0);
});
test('bounded process-local attempt cap, no background or retry',async()=>{
 const f=fixture({put:503}),mirror=createSalonMediaMirror({env,clock,readFile:async()=>raw,fetchImpl:f.fetchImpl});
 for(let i=0;i<MAX_ATTEMPTS+2;i++)assert.equal(await mirror(input),null);
 assert.equal(f.calls.filter(x=>x.method==='PUT').length,MAX_ATTEMPTS);
 assert.equal(f.calls.filter(x=>x.method==='GET').length,MAX_ATTEMPTS);
});
