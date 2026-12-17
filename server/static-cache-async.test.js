'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStaticCache } = require('./static-cache');

test('production async static cache keeps CSS, image, ETag and no-store behavior', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-static-async-'));
  const fonts = path.join(dir, 'fonts'), images = path.join(dir,'images');
  const html = path.join(dir,'index.html');
  const css = path.join(fonts,'site.css'), font = path.join(fonts,'site.woff2');
  try {
    fs.mkdirSync(fonts); fs.mkdirSync(images);
    fs.writeFileSync(html,'<link href="/fonts/site.css" rel="stylesheet"><img src="/images/a.webp">');
    fs.writeFileSync(css,"@font-face{src:url('/fonts/site.woff2')}");
    fs.writeFileSync(font, 'font original');
    fs.writeFileSync(path.join(images,'a.webp'),'original image');
    const cache = createStaticCache(dir);
    const req = { method:'GET',url:'/',headers:{} };

    const originalRead = fs.readFileSync, originalStat=fs.statSync;
    let first;
    // Requests must use the async filesystem API even on cold-cache misses.
    fs.readFileSync = () => { throw new Error('sync read during HTTP request'); };
    fs.statSync = () => { throw new Error('sync stat during HTTP request'); };
    try {
      first=await cache.responseAsync(html,req,'text/html');
      const again=await cache.responseAsync(html,req,'text/html');
      assert.equal(again.body,first.body,'warm HTML must reuse prepared Buffer');
      assert.equal(again.headers.ETag,first.headers.ETag);
      const cssVersion=first.body.toString().match(/href="([^"]+)"/)?.[1];
      const cssResult=await cache.responseAsync(css,{...req,url:cssVersion},'text/css');
      assert.match(cssResult.body.toString(),/site\.woff2\?v=[0-9a-f]{20}/);
      assert.equal(cssResult.headers['Cache-Control'],'public, max-age=31536000, immutable');
      assert.equal((await cache.responseAsync(html,{...req,headers:{'if-none-match':first.headers.ETag}},'text/html')).status,304);
      assert.equal((await cache.responseAsync(path.join(dir,'miniapp.html'),req,'text/html').catch(e=>e)).code,'ENOENT');
    } finally {
      fs.readFileSync=originalRead; fs.statSync=originalStat;
    }

    fs.writeFileSync(font,'font new and different');
    const newer=await cache.responseAsync(html,req,'text/html');
    assert.notEqual(newer.headers.ETag,first.headers.ETag,
      'nested font changes must invalidate CSS and parent HTML');
    assert.notEqual(newer.body.toString(),first.body.toString());

    fs.writeFileSync(path.join(dir,'miniapp.html'),'<h1>Login</h1>');
    const privatePage=await cache.responseAsync(path.join(dir,'miniapp.html'),
      {...req,url:'/miniapp.html',headers:{'if-none-match':'*'}},'text/html');
    assert.equal(privatePage.headers['Cache-Control'],'no-store');
    assert.equal(privatePage.status,200);
    assert.equal(privatePage.headers.ETag,undefined);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('async static cache streams large resources and avoids resident full-file buffers', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-async-large-'));
  try {
    const p=path.join(dir,'big.pdf');
    fs.writeFileSync(p,Buffer.alloc(700*1024,22));
    const cache=createStaticCache(dir,{maxAssetBytes:1024,maxCacheBytes:4096});
    const req={method:'GET',url:'/big.pdf',headers:{}};
    const first=await cache.responseAsync(p,req,'application/pdf');
    assert.equal(first.body,null);
    assert.equal(first.streamPath,p);
    assert.match(first.headers.ETag,/^W\//);
    assert.equal(cache.stats().resident_bytes,0);
    const second=await cache.responseAsync(p,{...req,headers:{'if-none-match':first.headers.ETag}},'application/pdf');
    assert.equal(second.status,304);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('HTTP static-file handler uses the asynchronous response path',()=>{
  const s=fs.readFileSync(path.join(__dirname,'server.js'),'utf8');
  assert.match(s,/fs\.stat\(filePath, async \(err, stat\) =>/);
  assert.match(s,/await staticCache\.responseAsync\(/);
  assert.doesNotMatch(s,/staticCache\.response\(/);
});


test('inert Mini App module URLs are versioned without executing the script',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-lazy-static-'));
  try{
    const page=path.join(dir,'miniapp.html'),asset=path.join(dir,'feature.js');
    fs.writeFileSync(page,'<script type="application/json" data-hm-lazy="feature" data-src="/feature.js"></script>');
    fs.writeFileSync(asset,'window.Feature={ready:true};');
    const cache=createStaticCache(dir),req={method:'GET',url:'/miniapp.html',headers:{}};
    const first=await cache.responseAsync(page,req,'text/html');
    const html=first.body.toString();
    assert.match(html,/data-src="\/feature\.js\?v=[0-9a-f]{20}"/);
    assert.doesNotMatch(html,/<script\b[^>]*\ssrc=/);
    fs.writeFileSync(asset,'window.Feature={ready:true,version:2};');
    const second=await cache.responseAsync(page,req,'text/html');
    assert.notEqual(second.body.toString(),html);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});


test('static cache exposes only the asynchronous request interface',()=>{
  const cache=createStaticCache(os.tmpdir());
  assert.deepEqual(Object.keys(cache).sort(),['pruneIdle','responseAsync','stats']);
  const source=fs.readFileSync(path.join(__dirname,'static-cache.js'),'utf8');
  assert.doesNotMatch(source,/\bfs\.(?:statSync|readFileSync|readSync|openSync)\s*\(/);
  assert.doesNotMatch(source,/\bfunction (?:read|rendered|versionHtml|versionUrl|assetVersion|response)\s*\(/);
});

test('same cold asset requests share an asynchronous read without changing its validator',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-flight-'));
  const asset=path.join(dir,'sample.js');
  const original=fs.promises.readFile;
  try{
    fs.writeFileSync(asset,'window.Example={ready:true};');
    let reads=0;
    fs.promises.readFile=async function(file,...args){
      if(file===asset)reads++;
      return original.call(this,file,...args);
    };
    const cache=createStaticCache(dir);
    const req={method:'GET',url:'/sample.js',headers:{}};
    const results=await Promise.all(Array.from({length:16},()=>cache.responseAsync(asset,req,'application/javascript')));
    assert.equal(reads,1);
    assert.ok(results.every(r=>r.status===200&&r.body===results[0].body&&r.headers.ETag===results[0].headers.ETag));
  }finally{
    fs.promises.readFile=original;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});


test('concurrent eviction during dependency validation does not break or reinsert the previous representation',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-evict-flight-'));
  const page=path.join(dir,'index.html'),asset=path.join(dir,'images','a.webp'),other=path.join(dir,'other.js');
  const original=fs.promises.stat;
  let unblock,entered,block=false;
  try{
    fs.mkdirSync(path.dirname(asset));fs.writeFileSync(asset,'picture');
    fs.writeFileSync(page,'<img src="/images/a.webp">'+ 'x'.repeat(80));
    fs.writeFileSync(other,'z'.repeat(160));
    const cache=createStaticCache(dir,{maxCacheBytes:200,maxAssetBytes:200});
    const req={method:'GET',url:'/',headers:{}};
    const first=await cache.responseAsync(page,req,'text/html');
    const reached=new Promise(resolve=>{entered=resolve;});
    const gate=new Promise(resolve=>{unblock=resolve;});
    fs.promises.stat=async function(file,...args){
      if(block&&file===asset){entered();await gate;}
      return original.call(this,file,...args);
    };
    block=true;
    const warm=cache.responseAsync(page,req,'text/html');
    await reached;
    await cache.responseAsync(other,req,'application/javascript');
    assert.ok(cache.stats().resident_bytes<=200);
    unblock();
    const result=await warm;
    assert.equal(result.status,200);
    assert.strictEqual(result.body,first.body);
    assert.ok(cache.stats().resident_bytes<=200);
    block=false;
    const next=await cache.responseAsync(page,req,'text/html');
    assert.equal(next.body.toString(),first.body.toString());
    assert.equal(next.headers.ETag,first.headers.ETag);
    assert.ok(cache.stats().resident_bytes<=200);
  }finally{if(unblock)unblock();fs.promises.stat=original;fs.rmSync(dir,{recursive:true,force:true});}
});

test('parallel cold transformed pages can exceed the transient working set but not the resident cache budget',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-parallel-budget-'));
  try{
    const cache=createStaticCache(dir,{maxCacheBytes:400,maxEntries:2});
    const req={method:'GET',url:'/',headers:{}};
    const files=Array.from({length:10},(_,i)=>path.join(dir,i+'.html'));
    files.forEach((file,i)=>fs.writeFileSync(file,'<h1>'+i+'</h1>'+ 'x'.repeat(250)));
    const replies=await Promise.all(files.map(file=>cache.responseAsync(file,req,'text/html')));
    replies.forEach((reply,i)=>assert.match(reply.body.toString(),new RegExp('<h1>'+i+'</h1>')));
    assert.ok(cache.stats().resident_bytes<=400);
    assert.ok(cache.stats().entries<=2);
    assert.equal(cache.stats().streamed_assets,0);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});


test('idle static cache releases cold entries without changing warm validators or private HTML',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-idle-'));
  let now=1000;
  try{
    const cold=path.join(dir,'cold.js'),hot=path.join(dir,'hot.js'),page=path.join(dir,'miniapp.html');
    fs.writeFileSync(cold,'window.cold=true');fs.writeFileSync(hot,'window.hot=true');
    fs.writeFileSync(page,'<script src="/cold.js"></script>');
    const cache=createStaticCache(dir,{clock:()=>now,idleMs:300000});
    const req={method:'GET',url:'/cold.js',headers:{}};
    const first=await cache.responseAsync(cold,req,'application/javascript');
    await cache.responseAsync(hot,{...req,url:'/hot.js'},'application/javascript');
    const before=await cache.responseAsync(page,{...req,url:'/miniapp.html'},'text/html');
    assert.equal(before.headers['Cache-Control'],'no-store');
    now+=299999;
    const warm=await cache.responseAsync(hot,{...req,url:'/hot.js'},'application/javascript');
    assert.equal(cache.pruneIdle(),0);
    now++;
    assert.equal(cache.pruneIdle(),2);
    assert.equal(cache.stats().entries,1);
    assert.equal(cache.stats().resident_bytes,warm.body.length);
    assert.equal(cache.stats().idle_evictions,2);
    const again=await cache.responseAsync(cold,{...req,headers:{'if-none-match':first.headers.ETag}},'application/javascript');
    assert.equal(again.status,304);
    assert.equal(again.headers.ETag,first.headers.ETag);
    const after=await cache.responseAsync(page,{...req,url:'/miniapp.html'},'text/html');
    assert.equal(after.body.toString(),before.body.toString());
    assert.equal(after.headers['Cache-Control'],'no-store');
    now+=300000;
    assert.equal(cache.pruneIdle(),3);
    assert.equal(cache.stats().resident_bytes,0);
    assert.equal(cache.stats().entries,0);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('idle pruning preserves an active validation flight and its prepared representation',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-static-idle-flight-'));
  const page=path.join(dir,'index.html'),asset=path.join(dir,'images','a.webp');
  const original=fs.promises.stat;
  let now=0,unblock,entered,block=false;
  try{
    fs.mkdirSync(path.dirname(asset));fs.writeFileSync(asset,'picture');
    fs.writeFileSync(page,'<img src="/images/a.webp">');
    const cache=createStaticCache(dir,{clock:()=>now,idleMs:1000});
    const req={method:'GET',url:'/',headers:{}};
    const first=await cache.responseAsync(page,req,'text/html');
    const reached=new Promise(resolve=>{entered=resolve;});
    const wait=new Promise(resolve=>{unblock=resolve;});
    fs.promises.stat=async function(file,...args){
      if(block&&file===asset){entered();await wait;}
      return original.call(this,file,...args);
    };
    now=1000;block=true;
    const inFlight=cache.responseAsync(page,req,'text/html');
    await reached;
    assert.equal(cache.pruneIdle(),0);
    assert.equal(cache.stats().entries,2);
    unblock();
    assert.strictEqual((await inFlight).body,first.body);
    block=false;
    now=2000;
    assert.equal(cache.pruneIdle(),2);
    assert.equal(cache.stats().resident_bytes,0);
  }finally{if(unblock)unblock();fs.promises.stat=original;fs.rmSync(dir,{recursive:true,force:true});}
});
