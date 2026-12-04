'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.join(__dirname,'..','public');
const source=fs.readFileSync(path.join(root,'miniapp-module-loader.js'),'utf8');
const telegramSource=fs.readFileSync(path.join(root,'telegram-20261203','miniapp-module-loader.js'),'utf8');
function harness(manifest,moduleSource=source){
  const window={},scripts=[];
  const head={appendChild(script){scripts.push(script);script.parentNode=head;},
    removeChild(script){script.parentNode=null;}};
  const document={head,querySelector(selector){
    const key=selector.match(/data-hm-lazy="([^"]+)"/)?.[1];
    return manifest[key]?{getAttribute:(attr)=>typeof manifest[key]==='string'?manifest[key]:manifest[key][attr]}:null;
  },createElement:()=>({})};
  vm.runInNewContext(moduleSource,{window,document});
  return {window,scripts,loader:window.HvostMiniAppModules};
}
test('loader performs no initial requests; concurrent loads share a script and preserve its version',async()=>{
  const h=harness({'warehouse':'/miniapp-admin-warehouse.js?v=0123456789abcdef0123'});
  assert.equal(h.scripts.length,0);
  assert.equal(h.loader.has('warehouse'),true);
  assert.equal(h.loader.has('founder'),false);
  await assert.rejects(h.loader.load('founder'));
  const first=h.loader.load('warehouse'),second=h.loader.load('warehouse');
  assert.equal(first,second);
  assert.equal(h.scripts.length,1);
  assert.equal(h.scripts[0].src,'/miniapp-admin-warehouse.js?v=0123456789abcdef0123');
  h.window.HvostAdminWarehouse={open(){}};
  h.scripts[0].onload();
  assert.equal(await first,h.window.HvostAdminWarehouse);
  assert.equal(await h.loader.load('warehouse'),h.window.HvostAdminWarehouse);
  assert.equal(h.scripts.length,1);
});
test('failed loads may retry and an absent export is not accepted',async()=>{
  const h=harness({'network-map':'/partner-network-map.js?v=10'});
  let p=h.loader.load('network-map');h.scripts[0].onerror();
  await assert.rejects(p,/Не удалось загрузить/);
  p=h.loader.load('network-map');h.scripts[1].onload();
  await assert.rejects(p,/Не удалось загрузить/);
  p=h.loader.load('network-map');h.window.HvostPartnerNetworkMap={mount(){}};
  h.scripts[2].onload();
  assert.equal(await p,h.window.HvostPartnerNetworkMap);
});
test('loader rejects arbitrary URLs, unknown keys and prototype names',async()=>{
  const h=harness({'warehouse':'https://example.test/evil.js','network-map':'/partner-network-map.js?token=bad'});
  for(const name of ['warehouse','network-map','__proto__','constructor','unknown'])await assert.rejects(h.loader.load(name));
  assert.equal(h.scripts.length,0);
});
test('both shells defer heavy role modules, keep access checks and checkout dependencies eager',()=>{
  const tg=fs.readFileSync(path.join(root,'miniapp.html'),'utf8');
  const max=fs.readFileSync(path.join(root,'max-miniapp.html'),'utf8');
  for(const html of [tg,max]){
    for(const file of ['miniapp-admin-warehouse.js','miniapp-admin-product-create.js','manager-leads.js','partner-network-map.js']){
      assert.ok(html.includes('data-src="/'+file),file);
      assert.ok(!new RegExp('<script\\b[^>]*\\ssrc="/'+file.replaceAll('.','\\.')+'(?:[?" ])').test(html),file);
    }
    const prefix=html===tg?'/telegram-20261203/':'/';
    const loaderTag='src="'+prefix+'miniapp-module-loader.js"';
    assert.ok(html.includes(loaderTag));
    assert.ok(html.indexOf(loaderTag)<html.indexOf('src="'+prefix+'miniapp-work.js'));
    assert.ok(html.includes('data-hm-lazy="key-stock"')===(html===max));
    assert.equal(/data-hm-lazy="key-stock"/.test(html),html===max);
  }
  assert.match(tg,/<script src="\/miniapp-identity\.js"/);
  assert.match(tg,/<script src="\/android-payment\.js/);
  assert.match(tg,/<script src="\/miniapp-customer\.js"/);
  assert.match(tg,/data-hm-lazy="founder"/);
  assert.match(max,/data-hm-lazy="max-rewards"/);
  assert.match(max,/<script defer src="\/max-miniapp-identity\.js/);
});

test('key stock requests neither its script nor styles at startup, and waits for both on open',async()=>{
  const h=harness({'key-stock':{'data-src':'/key-treat-stock.js?v=1','data-css':'/key-treat-stock.css?v=1'}});
  assert.equal(h.scripts.length,0);
  const a=h.loader.load('key-stock'),b=h.loader.load('key-stock');
  assert.equal(a,b);
  assert.equal(h.scripts.length,2);
  const [script,link]=h.scripts;
  assert.equal(script.src,'/key-treat-stock.js?v=1');
  assert.equal(link.href,'/key-treat-stock.css?v=1');
  assert.equal(link.rel,'stylesheet');
  h.window.HvostKeyStock={mount(){}};
  script.onload();
  let resolved=false;a.then(()=>resolved=true);
  await Promise.resolve();
  assert.equal(resolved,false);
  link.onload();
  assert.equal(await a,h.window.HvostKeyStock);
  assert.equal(await h.loader.load('key-stock'),h.window.HvostKeyStock);
  assert.equal(h.scripts.length,2);
});
test('MAX retains lazy key stock styles; Telegram rollback omits the new stock section',()=>{
  for(const file of ['miniapp.html','max-miniapp.html']){
    const html=fs.readFileSync(path.join(root,file),'utf8');
    if(file==='max-miniapp.html')assert.match(html,/data-hm-lazy="key-stock"[^>]+data-css="\/key-treat-stock\.css\?v=1"/);
    else assert.doesNotMatch(html,/key-treat-stock|data-hm-lazy="key-stock"/);
    assert.doesNotMatch(html,/<link\b[^>]+href="\/key-treat-stock\.css/);
  }
});

test('restored Telegram loader is independent from MAX and still lazily loads authorized modules',async()=>{
  const h=harness({'warehouse':'/miniapp-admin-warehouse.js','key-stock':'/key-treat-stock.js'},telegramSource);
  assert.equal(h.scripts.length,0);
  assert.equal(h.loader.has('key-stock'),false);
  await assert.rejects(h.loader.load('key-stock'));
  const load=h.loader.load('warehouse');
  h.window.HvostAdminWarehouse={open(){}};
  h.scripts[0].onload();
  assert.equal(await load,h.window.HvostAdminWarehouse);
});
