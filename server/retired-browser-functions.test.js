'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.join(__dirname,'..','public');
function walk(dir){
  return fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>{
    const file=path.join(dir,entry.name);
    return entry.isDirectory()?walk(file):[file];
  });
}
const read=name=>fs.readFileSync(path.join(root,name),'utf8');

test('obsolete storefront and admin functions have no references anywhere in browser source',()=>{
  const retired=/\b(?:getCartTotal|findAlts|openPartnerActions)\b/;
  for(const file of walk(root)){
    if(!/\.(?:js|html)$/.test(file))continue;
    assert.doesNotMatch(fs.readFileSync(file,'utf8'),retired,path.relative(root,file));
  }
});

test('modified pages retain syntactically valid inline scripts',()=>{
  for(const page of ['index.html','p.html','taiga-admin.html']){
    let count=0;
    for(const match of read(page).matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)){
      const attrs=match[1],body=match[2];
      if(/\bsrc\s*=/.test(attrs)||/\btype\s*=\s*['"]application\/(?:ld\+)?json['"]/i.test(attrs)||!body.trim())continue;
      assert.doesNotThrow(()=>new vm.Script(body,{filename:page+':inline-'+count}));
      count++;
    }
    assert.ok(count>0,page);
  }
});

test('cross-file stock, warehouse and partner actions remain available',()=>{
  const admin=read('taiga-admin.html'),navigation=read('admin-navigation.js');
  assert.match(admin,/async function loadStockTablePoints\(/);
  assert.match(admin,/async function populateReceiptForm\(/);
  assert.match(navigation,/await loadStockTablePoints\(\)/);
  assert.match(navigation,/await populateReceiptForm\(\)/);
  assert.match(admin,/function openNetworkActions\(/);
  assert.match(admin,/function openCurrentPointActions\(/);
  assert.match(read('index.html'),/function getCartSubtotal\(/);
  assert.match(read('p.html'),/function renderCard\(/);
});
