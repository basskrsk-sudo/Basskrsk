'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStaticCache } = require('./static-cache');

test('HTML validates with ETag and changes when an image is replaced', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-cache-'));
  try {
    fs.mkdirSync(path.join(dir, 'images'));
    fs.writeFileSync(path.join(dir, 'images/a.webp'), 'first image');
    const html = path.join(dir, 'index.html');
    fs.writeFileSync(html, '<img src="images/a.webp?v=old"><img src="/images/uploads/a.jpg">');
    const cache = createStaticCache(dir);
    const request = { method: 'GET', url: '/', headers: {} };
    const first = await cache.responseAsync(html, request, 'text/html');
    assert.equal(first.headers['Cache-Control'], 'no-cache');
    assert.match(first.body.toString(), /a\.webp\?v=[a-f0-9]{20}/);
    assert.match(first.body.toString(), /src="\/images\/uploads\/a.jpg"/);
    const same = await cache.responseAsync(html, { ...request, headers: { 'if-none-match': 'W/' + first.headers.ETag } }, 'text/html');
    assert.equal(same.status, 304);
    fs.writeFileSync(path.join(dir, 'images/a.webp'), 'replacement image');
    const changed = await cache.responseAsync(html, { ...request, headers: { 'if-none-match': first.headers.ETag } }, 'text/html');
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.ETag, first.headers.ETag);
    assert.notEqual(changed.body.toString(), first.body.toString());
    const versionedUrl = changed.body.toString().match(/src="([^"]+)"/)[1];
    const image = await cache.responseAsync(path.join(dir, 'images/a.webp'), { ...request, url: '/' + versionedUrl }, 'image/webp');
    assert.match(image.headers['Cache-Control'], /immutable/);
    const unversioned = await cache.responseAsync(path.join(dir, 'images/a.webp'), { ...request, url: '/images/a.webp?v=old' }, 'image/webp');
    assert.equal(unversioned.headers['Cache-Control'], 'no-cache');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('configuration and cabinet pages remain no-store even with a matching validator', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-private-'));
  try {
    const cache = createStaticCache(dir);
    for (const name of ['config.js', 'sw.js', 'taiga-admin.html', 'miniapp.html']) {
      fs.writeFileSync(path.join(dir, name), 'private settings');
      const response = await cache.responseAsync(path.join(dir, name), { method: 'GET', url: '/' + name, headers: { 'if-none-match': '*' } }, 'text/plain');
      assert.equal(response.headers['Cache-Control'], 'no-store');
      assert.equal(response.status, 200);
      assert.equal(response.headers.ETag, undefined);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('font replacement updates stylesheet version and its parent HTML validator', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-font-'));
  try {
    fs.mkdirSync(path.join(dir, 'fonts'));
    fs.writeFileSync(path.join(dir, 'fonts/font.woff2'), 'font one');
    fs.writeFileSync(path.join(dir, 'fonts/site.css'), "@font-face{src:url('/fonts/font.woff2')}");
    fs.writeFileSync(path.join(dir, 'index.html'), '<link href="/fonts/site.css" rel="stylesheet">');
    const cache = createStaticCache(dir);
    const req = { method: 'GET', url: '/', headers: {} };
    const first = await cache.responseAsync(path.join(dir, 'index.html'), req, 'text/html');
    fs.writeFileSync(path.join(dir, 'fonts/font.woff2'), 'updated font two');
    const next = await cache.responseAsync(path.join(dir, 'index.html'), req, 'text/html');
    assert.notEqual(first.headers.ETag, next.headers.ETag);
    const stylesheetUrl = next.body.toString().match(/href="([^"]+)"/)[1];
    const css = await cache.responseAsync(path.join(dir, 'fonts/site.css'), { ...req, url: stylesheetUrl }, 'text/css');
    assert.match(css.headers['Cache-Control'], /immutable/);
    assert.match(css.body.toString(), /font\.woff2\?v=[a-f0-9]{20}/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('warm HTML and CSS requests reuse prepared output without repetitive hashing', async () => {
  const crypto = require('node:crypto');
  const originalHash = crypto.createHash;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-perf-'));
  try {
    fs.mkdirSync(path.join(dir,'fonts'));
    fs.writeFileSync(path.join(dir,'fonts/site.woff2'),'font-one');
    fs.writeFileSync(path.join(dir,'style.css'),"@font-face{src:url('/fonts/site.woff2')}");
    fs.writeFileSync(path.join(dir,'index.html'),'<link href="style.css" rel="stylesheet"><h1>Hi</h1>');
    const cache=createStaticCache(dir);
    const page=path.join(dir,'index.html'),req={method:'GET',url:'/',headers:{}};
    let hashCount=0;
    crypto.createHash=function(...args){hashCount++;return originalHash.apply(this,args);};
    const first=await cache.responseAsync(page,req,'text/html');
    const hashAfterFirst=hashCount;
    assert.ok(hashAfterFirst>0,'cold request must prepare and hash representations');
    for(let i=0;i<40;i++){
      const cached=await cache.responseAsync(page,req,'text/html');
      assert.equal(cached.body,first.body,'must reuse the same prepared Buffer');
      assert.equal(cached.headers.ETag,first.headers.ETag);
    }
    assert.equal(hashCount,hashAfterFirst,'warm HTML requests must not repeat SHA256');
    const css=path.join(dir,'style.css');
    const firstCss=await cache.responseAsync(css,{...req,url:'/style.css'},'text/css');
    const hashesAfterCss=hashCount;
    for(let i=0;i<20;i++){
      const warm=await cache.responseAsync(css,{...req,url:'/style.css'},'text/css');
      assert.equal(warm.body,firstCss.body);
    }
    assert.equal(hashCount,hashesAfterCss,'warm CSS requests must not repeat SHA256');
    fs.writeFileSync(path.join(dir,'fonts/site.woff2'),'font-two-with-new-content');
    const next=await cache.responseAsync(page,req,'text/html');
    assert.notEqual(next.headers.ETag,first.headers.ETag,'changed nested font invalidates parent HTML');
    assert.notEqual(next.body,first.body);
    assert.ok(hashCount>hashesAfterCss,'dependency changes must trigger re-render');
  } finally {
    crypto.createHash=originalHash;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});


test('large static files are streamed with stable ETags and no retained file bodies', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-stream-'));
  try {
    const pdf=path.join(dir,'guide.pdf');
    fs.writeFileSync(pdf,Buffer.alloc(1024,7));
    const cache=createStaticCache(dir,{maxCacheBytes:256,maxAssetBytes:128});
    const req={method:'GET',url:'/guide.pdf',headers:{}};
    const first=await cache.responseAsync(pdf,req,'application/pdf');
    assert.equal(first.status,200);
    assert.equal(first.body,null);
    assert.equal(first.streamPath,pdf);
    assert.match(first.headers.ETag,/^W\//,'streamed assets must use weak metadata validators');
    assert.equal(cache.stats().resident_bytes,0);
    const check=await cache.responseAsync(pdf,{...req,headers:{'if-none-match':first.headers.ETag}},'application/pdf');
    assert.equal(check.status,304);
    fs.writeFileSync(pdf,Buffer.alloc(1024,8));
    const changed=await cache.responseAsync(pdf,req,'application/pdf');
    assert.notEqual(changed.headers.ETag,first.headers.ETag);
    assert.equal(cache.stats().resident_bytes,0);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('small assets are LRU-limited without losing their content on the next request', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-bounded-'));
  try {
    const cache=createStaticCache(dir,{maxCacheBytes:140,maxAssetBytes:120});
    const paths=['a.js','b.js','c.js'].map(name=>path.join(dir,name));
    paths.forEach((p,i)=>fs.writeFileSync(p,String(i).repeat(90)));
    const req={method:'GET',url:'/a.js',headers:{}};
    for(const p of paths)assert.equal((await cache.responseAsync(p,req,'application/javascript')).body.length,90);
    assert.ok(cache.stats().resident_bytes<=140);
    assert.equal((await cache.responseAsync(paths[0],req,'application/javascript')).body.toString(),'0'.repeat(90));
    assert.ok(cache.stats().resident_bytes<=140);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('large static assets never synchronously read every byte to generate ETags', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-nonblocking-'));
  const file=path.join(dir,'large-image.webp');
  fs.writeFileSync(file,Buffer.alloc(512*1024,1));
  const original=fs.readSync,originalRead=fs.promises.readFile;
  try {
    fs.readSync=()=>{throw new Error('synchronous full-file read blocked the event loop');};
    fs.promises.readFile=async()=>{throw new Error('streamed file must not be read into a full buffer');};
    const cache=createStaticCache(dir,{maxAssetBytes:1024});
    const response=await cache.responseAsync(file,{method:'GET',url:'/large-image.webp',headers:{}},'image/webp');
    assert.equal(response.body,null);
    assert.equal(response.streamPath,file);
    assert.match(response.headers.ETag,/^W\//);
  } finally {
    fs.readSync=original;
    fs.promises.readFile=originalRead;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});


test('transformed HTML retains only one copy and rereads source only on a dependency change',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-single-copy-'));
  const page=path.join(dir,'index.html'),img=path.join(dir,'images','a.webp');
  const original=fs.promises.readFile;
  try{
    fs.mkdirSync(path.dirname(img));
    fs.writeFileSync(img,'abc');
    fs.writeFileSync(page,'<img src="/images/a.webp">'+ 'x'.repeat(100000));
    let reads=0;
    fs.promises.readFile=async function(file,...args){
      if(file===page)reads++;
      return original.call(this,file,...args);
    };
    const cache=createStaticCache(dir),req={method:'GET',url:'/',headers:{}};
    const first=await cache.responseAsync(page,req,'text/html');
    assert.equal(cache.stats().resident_bytes,first.body.length+3);
    assert.equal(cache.stats().streamed_assets,0,'transformed HTML is not a streamed asset');
    for(let i=0;i<5;i++){
      const warm=await cache.responseAsync(page,req,'text/html');
      assert.strictEqual(warm.body,first.body);
    }
    assert.equal(reads,1);
    fs.writeFileSync(img,'new image');
    const changed=await cache.responseAsync(page,req,'text/html');
    assert.notEqual(changed.headers.ETag,first.headers.ETag);
    assert.equal(reads,2);
    assert.equal(cache.stats().resident_bytes,changed.body.length+9);
  }finally{fs.promises.readFile=original;fs.rmSync(dir,{recursive:true,force:true});}
});

test('oversized HTML is served correctly without ever remaining in the byte cache',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-strict-budget-'));
  try{
    const page=path.join(dir,'index.html');
    const source='<h1>'+ 'a'.repeat(4096)+'</h1>';
    fs.writeFileSync(page,source);
    const cache=createStaticCache(dir,{maxCacheBytes:100,maxEntries:4});
    const req={method:'GET',url:'/',headers:{}};
    const first=await cache.responseAsync(page,req,'text/html');
    assert.equal(first.body.toString(),source);
    assert.equal(cache.stats().resident_bytes,0);
    assert.equal(cache.stats().entries,0);
    const second=await cache.responseAsync(page,{...req,headers:{'if-none-match':first.headers.ETag}},'text/html');
    assert.equal(second.status,304);
    assert.equal(cache.stats().resident_bytes,0);
    const disabled=createStaticCache(dir,{maxCacheBytes:0,maxEntries:0});
    assert.equal((await disabled.responseAsync(page,req,'text/html')).body.toString(),source);
    assert.equal(disabled.stats().entries,0);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('large-file metadata obeys an entry bound without changing weak validators',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-meta-budget-'));
  try{
    const cache=createStaticCache(dir,{maxCacheBytes:32,maxAssetBytes:16,maxEntries:3});
    const req={method:'GET',url:'/asset',headers:{}};
    let first;
    for(let i=0;i<20;i++){
      const asset=path.join(dir,i+'.webp');fs.writeFileSync(asset,Buffer.alloc(64,i));
      const result=await cache.responseAsync(asset,req,'image/webp');
      if(i===0)first=result;
      assert.equal(result.body,null);
      assert.ok(cache.stats().entries<=3);
      assert.equal(cache.stats().resident_bytes,0);
    }
    assert.equal(cache.stats().entries,3);
    assert.equal(cache.stats().streamed_assets,3);
    const next=await cache.responseAsync(path.join(dir,'0.webp'),{...req,headers:{'if-none-match':first.headers.ETag}},'image/webp');
    assert.equal(next.status,304);
    assert.equal(cache.stats().entries,3);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('production default static cache retains at most two MiB without changing response bytes',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-memory-'));
  try{
    const cache=createStaticCache(dir);
    const req={method:'GET',url:'/asset.js',headers:{}};
    const body=Buffer.alloc(200*1024,65);
    const files=[];
    for(let i=0;i<16;i++){
      const file=path.join(dir,i+'.js');files.push(file);
      fs.writeFileSync(file,body);
      const response=await cache.responseAsync(file,req,'application/javascript');
      assert.deepEqual(response.body,body);
    }
    assert.equal(cache.stats().limit_bytes,2*1024*1024);
    assert.ok(cache.stats().resident_bytes<=2*1024*1024);
    assert.ok(cache.stats().resident_bytes<16*body.length);
    assert.deepEqual((await cache.responseAsync(files[0],req,'application/javascript')).body,body);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('public uploaded images revalidate without reading their content or retaining a buffer',()=>{
  const {uploadedImageResponse}=require('./static-cache');
  const stat={dev:1,ino:2,size:250000,mtimeMs:123,ctimeMs:456};
  const first=uploadedImageResponse(stat,{method:'GET',headers:{}},'image/webp');
  assert.equal(first.status,200);
  assert.equal(first.headers['Cache-Control'],'public, max-age=300, must-revalidate');
  assert.match(first.headers.ETag,/^W\//);
  const headers={'if-none-match':first.headers.ETag};
  for(const method of ['GET','HEAD'])
    assert.equal(uploadedImageResponse(stat,{method,headers},'image/webp').status,304);
  assert.equal(uploadedImageResponse({...stat,ctimeMs:457},{method:'GET',headers},'image/webp').status,200);
  assert.equal(Object.hasOwn(first,'body'),false);
});
