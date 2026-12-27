'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {BUCKET,createRuntimeRegistry}=require('./public-media-redirect.cjs');
const {createPublishedProductMirror,localProductName,MAX_ATTEMPTS}=require('./public-media-upload.cjs');
const raw=Buffer.from('UklGRjYAAABXRUJQVlA4ICoAAACwAQCdASoCAAIAAQAeJaACdLoABQIAAP7Lt//PzP90/zv16/Fb6gZpAAA=','base64');
const name='product-1111111111111111.webp',ref='/images/uploads/'+name;
const entry={name,sha256:crypto.createHash('sha256').update(raw).digest('hex'),bytes:raw.length};
const clock=()=>Date.parse('2026-12-27T12:00:00Z');
const env={HM_PRODUCT_MEDIA_UPLOAD:'1',HM_PRODUCT_MEDIA_S3_ACCESS_KEY_ID:'TESTACCESSKEY123456',HM_PRODUCT_MEDIA_S3_SECRET_ACCESS_KEY:'test-secret-for-signature-0123456789'};
function fixture({list=403,put=200,back=raw}={}){
 const calls=[],saved=[];
 let current=ref;
 const options={env,clock,lookup:()=>null,canAdd:()=>true,save:e=>{saved.push(e);return true;},readPublished:()=>current,
  readFile:async(dir,n)=>{assert.equal(n,name);return raw;},
  fetchImpl:async(url,opt)=>{
   calls.push({url,opt});assert.equal(opt.redirect,'error');
   if(url.endsWith('?list-type=2&max-keys=1'))return new Response(null,{status:list});
   if(opt.method==='PUT')return new Response(null,{status:put});
   return new Response(back,{headers:{'Content-Type':'image/webp','Content-Length':String(back.length)}});
  }};
 return {options,calls,saved,setRef:r=>{current=r;}};
}
const input={productId:1,authorize:()=>true,uploadsDir:'/tmp/uploads'};
test('published product is copied conditionally and read back without credentials',async()=>{
 const f=fixture(),m=createPublishedProductMirror(f.options);
 assert.equal(await m(input),true);
 assert.deepEqual(f.saved,[entry]);
 assert.deepEqual(f.calls.map(x=>x.opt.method),['GET','PUT','GET']);
 assert.equal(f.calls[1].url,'https://storage.yandexcloud.net/'+BUCKET+'/product/'+entry.sha256+'/'+name);
 assert.equal(f.calls[1].opt.headers['if-none-match'],'*');
 assert.match(f.calls[1].opt.headers.Authorization,/^AWS4-HMAC-SHA256 Credential=TESTACCESSKEY123456\/20261227\/ru-central1\/s3\/aws4_request/);
 assert.equal(f.calls[2].opt.headers.Authorization,undefined);
 assert.deepEqual(f.calls[1].opt.body,raw);
});
test('disabled, unpublished, archived/absent, nonlocal, known, capped, revoked and changed references stay local',async()=>{
 for(const bad of [null,'https://foreign.invalid/'+name,ref+'?x=1',ref+'\n','/images/uploads/../'+name,'/images/uploads/salon-x-1111111111111111.webp']){
  const f=fixture();f.setRef(bad);assert.equal(await createPublishedProductMirror(f.options)(input),false);assert.equal(f.calls.length,0);
 }
 for(const change of [{env:{}},{env:{...env,HM_PUBLIC_MEDIA_MIRROR:'0'}},{lookup:()=>entry},{canAdd:()=>false}]){
  const f=fixture();assert.equal(await createPublishedProductMirror({...f.options,...change})(input),false);assert.equal(f.calls.length,0);
 }
 const f=fixture();
 assert.equal(await createPublishedProductMirror(f.options)({...input,authorize:()=>false}),false);
 const fetchImpl=async(...args)=>{const r=await f.options.fetchImpl(...args);f.setRef(null);return r;};
 assert.equal(await createPublishedProductMirror({...f.options,fetchImpl})(input),false);
 assert.deepEqual(f.calls.map(x=>x.opt.method),['GET']);
});
test('public listing, rejected PUT or incorrect readback never enter the registry; no retry',async()=>{
 for(const failure of [{list:200},{put:403},{back:Buffer.alloc(raw.length)}]){
  const f=fixture(failure);assert.equal(await createPublishedProductMirror(f.options)(input),false);assert.equal(f.saved.length,0);
 }
 const f=fixture({put:503}),m=createPublishedProductMirror(f.options);
 for(let i=0;i<MAX_ATTEMPTS+2;i++)assert.equal(await m(input),false);
 assert.equal(f.calls.filter(x=>x.opt.method==='PUT').length,MAX_ATTEMPTS);
});
test('runtime registry persists exact verified entries, is bounded and does not change static fallback redirects',()=>{
 const rows=[],db={prepare(sql){
  if(sql.startsWith('SELECT'))return {all:()=>rows.slice()};
  return {run:(name,sha256,bytes)=>{if(rows.some(e=>e.name===name))return {changes:0};rows.push({name,sha256,bytes});return {changes:1};}};
 }};
 const manifest={version:1,bucket:BUCKET,files:[]};
 const registry=createRuntimeRegistry(manifest,db);
 assert.equal(registry.lookup(ref),null);
 assert.equal(registry.save({...entry,sha256:'bad'}),false);
 assert.equal(registry.save(entry),true);assert.equal(registry.save(entry),false);
 const next=createRuntimeRegistry(manifest,db),found=next.lookup(ref);
 assert.equal(found.sha256,entry.sha256);
 assert.deepEqual(next.advertised([{img:found.url}]),[entry]);assert.deepEqual(next.advertised([{img:ref}]),[]);
 assert.equal(next.lookup('https://foreign.invalid'+ref),null);
 assert.throws(()=>createRuntimeRegistry({...manifest,files:[{...entry,bytes:entry.bytes+1}]},db));
});
test('website and QR retry the canonical local image once only',()=>{
 for(const filename of ['index.html','p.html']){
  const s=fs.readFileSync(path.join(__dirname,'../public',filename),'utf8');
  const start=s.indexOf('function productPhotoRetryLocal('),end=s.indexOf('\nfunction ',start+1);
  assert.ok(start>=0&&end>start);
  const context={};vm.runInNewContext(s.slice(start,end),context);
  const url='https://storage.yandexcloud.net/'+BUCKET+'/product/'+entry.sha256+'/'+name;
  const img={dataset:{},getAttribute:()=>url,src:url};
  assert.equal(context.productPhotoRetryLocal(img),true);assert.equal(img.src,ref+'?local=1');
  assert.equal(context.productPhotoRetryLocal(img),false);
  assert.equal(context.productPhotoRetryLocal({dataset:{},getAttribute:()=>url+'?x=1'}),false);
 }
});
