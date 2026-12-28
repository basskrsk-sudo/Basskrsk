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
  for(const page of ['index.html','p.html','taiga-admin.html','taiga-manager.html','taiga-groomer.html']){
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
  assert.doesNotMatch(admin,/async function populateReceiptForm\(/);
  assert.match(navigation,/await loadStockTablePoints\(\)/);
  assert.doesNotMatch(navigation,/await populateReceiptForm\(\)/);
  assert.match(admin,/async function renderWarehouse\(/);
  assert.match(navigation,/await renderWarehouse\(\)/);
  assert.match(admin,/function openNetworkActions\(/);
  assert.match(admin,/function openCurrentPointActions\(/);
  assert.match(read('index.html'),/function getCartSubtotal\(/);
  assert.match(read('p.html'),/function renderCard\(/);
});


test('retired cabinet estimates, mock funnel and obsolete manager contract stay removed',()=>{
  const manager=read('taiga-manager.html'),groomer=read('taiga-groomer.html'),admin=read('taiga-admin.html');
  for(const html of [manager,groomer]){
    assert.doesNotMatch(html,/renderCalculator|sec-calculator|id="calc-|\['calculator','Калькулятор'\]/);
    assert.match(html,/if\(id==='calculator'\) id='earnings'/);
    assert.match(html,/function renderEarnings\(/);
    assert.match(html,/id="sec-earnings"/);
    const source=html.slice(html.indexOf('function showSec(id){'),html.indexOf('function setPeriod('));
    const visits=[],section={classList:{add:v=>visits.push(v)}};
    const document={getElementById:id=>id==='sec-earnings'?section:id==='sec-title'?{}:null,querySelectorAll:()=>[]};
    const sandbox={document,window:{},SECS:{earnings:'Начисления'},currentSec:'home',HvostCabinetNavigation:{activate:id=>visits.push(id)},renderSec:id=>visits.push(id)};
    const show=new vm.Script(source+';showSec').runInNewContext(sandbox);
    show('calculator');assert.deepEqual(visits,['active','earnings','earnings']);
    show('unknown');assert.deepEqual(visits,['active','earnings','earnings']);
  }
  assert.doesNotMatch(manager,/funnel-(?:contact|meet|reg|active)|Воронка привлечения/);
  assert.match(manager,/function renderManagerCustomerRestock\(/);
  assert.match(manager,/function updateManagerCustomerRestock\(/);
  assert.match(manager,/function submitNewPartner\(/);
  assert.match(manager,/function submitNewOwner\(/);
  assert.doesNotMatch(admin,/manager-contract-|ManagerContract|MGR_LEGAL_LABELS|fillMgrField/);
  assert.match(admin,/openPayoutApproval\('manager_commission',a\.id\)/);
  assert.match(admin,/manager_commission: \{ preview:/);
});


test('groomer profile and payout UI contain no fake save/request actions or fixed demo identity and rate',()=>{
  const html=read('taiga-groomer.html');
  assert.doesNotMatch(html,/requestPayout\(|saveProfile\(|prof-email|Анна Николаева|Комиссия 18%|мой уровень|seededRand|escapePayoutCell/);
  assert.match(html,/id="prof-name" value="" readonly/);
  assert.match(html,/id="prof-phone" value="" readonly/);
  assert.match(html,/id="partner-payout-mode"/);
  assert.match(html,/function saveDisplayFormat\(/);
  assert.match(html,/function renderPayoutHistory\(/);
  assert.match(html,/currentUser.name = data.user.full_name/);
  const admin=read('taiga-admin.html');
  const bulk=admin.slice(admin.indexOf('async function bulkDeleteOrders()'),admin.indexOf('// ── ИСПРАВЛЕНИЕ ГРУМЕРА'));
  assert.match(bulk,/\/api\/orders\/bulk-delete/);
  assert.doesNotMatch(bulk,/force:\s*true|wipeAll|restore_stock/);
});


test('retired cabinet components no longer leave unused styles or markup',()=>{
  const retired={
    'taiga-groomer.html':['grid-3','ref-stats','ref-stat-val','ref-stat-lbl','payout-btn'],
    'taiga-owner.html':['topbar-logo','manager-stats','manager-stat','manager-stat-value','manager-stat-label'],
    'taiga-admin.html':['partner-actions-toggle','modal-row-3']
  };
  for(const [page,names] of Object.entries(retired)){
    const html=read(page);
    for(const name of names)
      assert.doesNotMatch(html,new RegExp('(^|[^\\w-])'+name+'([^\\w-]|$)'),page+': '+name);
  }
  assert.match(read('taiga-groomer.html'),/id="partner-payout-mode"/);
  assert.match(read('taiga-owner.html'),/owner-tabs/);
  assert.match(read('taiga-admin.html'),/function openNetworkActions\(/);
});


function chartFixture(){
  const source=read('cabinet-navigation.js');
  const scripts=[],notes=[],made=[],destroyed=[],timers=new Map();
  let timer=0,clock=1000;
  const parent={appendChild(node){notes.push(node);node.parentNode=this;}};
  const canvases={one:{parentNode:parent,hidden:false},two:{parentNode:parent,hidden:false}};
  const document={addEventListener(){},head:{appendChild(node){scripts.push(node);}},
    getElementById:id=>canvases[id],
    createElement(tag){return {tag,style:{},children:[],textContent:'',removed:false,
      setAttribute(){},appendChild(node){this.children.push(node);},
      replaceChildren(){this.children=[];},remove(){this.removed=true;}};}
  };
  const window={addEventListener(){}};
  const ctx={document,window,Date:{now:()=>clock},
    setTimeout(fn){timers.set(++timer,fn);return timer;},clearTimeout(id){timers.delete(id);}};
  new vm.Script(source).runInNewContext(ctx);
  function Chart(canvas,config){made.push({canvas,config});this.destroy=()=>destroyed.push(canvas);}
  const config={data:{labels:['Товар'],datasets:[{data:[250]}]}};
  return {api:window.HvostCabinetCharts,window,Chart,config,canvases,scripts,notes,made,destroyed,timers,
    advance(ms){clock+=ms;},timeout(){for(const fn of [...timers.values()])fn();}};
}

test('charts are not requested until data is rendered; simultaneous charts share one lazy script',async()=>{
  const f=chartFixture();
  assert.equal(f.scripts.length,0);
  assert.equal(await f.api.draw('one',f.config,()=>false),false);
  assert.equal(f.scripts.length,0);
  const a=f.api.draw('one',f.config),b=f.api.draw('two',f.config);
  assert.equal(f.scripts.length,1);
  assert.equal(f.scripts[0].async,true);
  f.window.Chart=f.Chart;
  f.scripts[0].onload();
  assert.deepEqual(await Promise.all([a,b]),[true,true]);
  assert.equal(f.made.length,2);
  assert.equal(f.canvases.one.hidden,false);
  await f.api.draw('one',f.config);
  assert.equal(f.scripts.length,1);
  assert.equal(f.destroyed.length,1);
  f.api.reset();
  assert.equal(f.destroyed.length,3);
});

test('CDN timeout produces readable text and prevents repeated downloads during cooldown',async()=>{
  const f=chartFixture(),p=f.api.draw('one',f.config);
  f.timeout();
  assert.equal(await p,false);
  assert.equal(f.canvases.one.hidden,true);
  assert.equal(f.scripts[0].removed,true);
  assert.match(f.notes.at(-1).children[1].textContent,/Товар: 250 ₽/);
  assert.equal(await f.api.draw('two',f.config),false);
  assert.equal(f.scripts.length,1);
  f.advance(60001);
  const retry=f.api.draw('two',f.config);
  assert.equal(f.scripts.length,2);
  f.scripts[1].onerror();
  assert.equal(await retry,false);
});

test('old chart renders cannot replace latest period or paint after logout',async()=>{
  const f=chartFixture();
  const old=f.api.draw('one',f.config),fresh=f.api.draw('one',{data:{labels:['Новый'],datasets:[{data:[300]}]}});
  f.window.Chart=f.Chart;f.scripts[0].onload();
  assert.equal(await old,false);
  assert.equal(await fresh,true);
  assert.equal(f.made.length,1);
  assert.equal(f.made[0].config.data.labels[0],'Новый');
  const g=chartFixture();
  const pending=g.api.draw('one',g.config);
  g.api.reset();g.window.Chart=g.Chart;g.scripts[0].onload();
  assert.equal(await pending,false);
  assert.equal(g.made.length,0);
});

test('CDN-dependent charts never block login or rendering of partner financial tables',()=>{
  for(const [page,token] of [['taiga-groomer.html','getPartnerToken'],['taiga-manager.html','getMgrToken']]){
    const html=read(page);
    assert.doesNotMatch(html,/<script[^>]+(?:cdnjs\.cloudflare\.com\/ajax\/libs\/Chart\.js|chart\.umd\.js)/);
    assert.match(html,/cabinet-navigation\.js\?v=47-charts/);
    assert.equal((html.match(/\bdrawChart\('chart/g)||[]).length,3);
    assert.doesNotMatch(html,/\bawait drawChart\(/);
    assert.match(html,/chartViewSequence\+\+;\s*window\.HvostCabinetCharts\?\.reset\(\)/);
    assert.match(html,new RegExp(token+'\\(\\)===token'));
    assert.match(html,/earn-tbody/);
  }
});


test('groomer stock is fetched on demand, coalesces overlapping reads and ignores former sessions',async()=>{
  const html=read('taiga-groomer.html');
  assert.doesNotMatch(html.slice(html.indexOf('async function onPartnerLoginSuccess'),html.indexOf('function togglePasswordVisibility',html.indexOf('async function onPartnerLoginSuccess'))),/loadMyStock\(/);
  const source=html.slice(html.indexOf('let stockRead=null'),html.indexOf('async function submitRestockSignal()'));
  const elements=new Map(),requests=[];
  let token='first';
  function element(id){if(!elements.has(id))elements.set(id,{textContent:'',disabled:false,replaceChildren(){}});return elements.get(id);}
  const sandbox={document:{getElementById:element},window:{},PRODUCTS:[],PRICES:[],MY_STOCK:[],
    myPointId:'p1',currentSec:'home',getPartnerToken:()=>token,
    authFetch:url=>new Promise(resolve=>requests.push({url,resolve})),renderStockData(){}};
  new vm.Script(source+';this.stock={renderStock,resetStockState,ready:()=>stockReady}').runInNewContext(sandbox);
  const api=sandbox.stock,rows=[{product_name:'Лакомство',weight:'50 г',price:250,qty:2,variant_id:7}];
  api.resetStockState();assert.equal(requests.length,0);
  sandbox.currentSec='stock';
  const a=api.renderStock(),b=api.renderStock();
  assert.equal(requests.length,1);assert.equal(requests[0].url,'/api/partners/me/stock');
  requests[0].resolve({ok:true,json:async()=>({stock:rows})});await Promise.all([a,b]);
  assert.equal(api.ready(),true);assert.equal(sandbox.MY_STOCK[0],2);assert.equal(element('restock-signal-button').disabled,false);
  const old=api.renderStock();token='second';api.resetStockState();sandbox.myPointId='p2';
  const fresh=api.renderStock();assert.equal(requests.length,3);
  requests[1].resolve({ok:true,json:async()=>({stock:rows})});await old;
  assert.equal(api.ready(),false);assert.equal(sandbox.MY_STOCK.length,0);
  requests[2].resolve({ok:false,json:async()=>({})});await fresh;
  assert.match(element('stock-bars').textContent,/Не удалось/);assert.equal(element('restock-signal-button').disabled,true);
  sandbox.myPointId=null;await api.renderStock();assert.equal(requests.length,3);
  assert.match(element('stock-bars').textContent,/не подключена/);
});

test('owner salon editor loads only on its tab, coalesces reads, preserves edits and rejects stale data',async()=>{
  const html=read('taiga-owner.html');
  assert.match(html,/id="owner-salon-editor" disabled/);
  assert.match(html,/if\(id==='salon'\)void loadOwnerSalonPage\(\)/);
  assert.match(html,/if\(ownerActiveTab==='salon'\)void loadOwnerSalonPage\(\)/);
  assert.match(html,/if \(!myOwnerPointId\|\|!ownerSalonReady\) return/);
  const source=html.slice(html.indexOf('let myOwnerPointId = null;'),html.indexOf('function updateOwnerSalonLink()'));
  const elements=new Map(),requests=[],photos=[];
  let token='first';
  function element(id){if(!elements.has(id))elements.set(id,{style:{},textContent:'',value:'',replaceChildren(){}});return elements.get(id);}
  const sandbox={document:{getElementById:element},getToken:()=>token,
    authFetch:url=>new Promise(resolve=>requests.push({url,resolve})),updateOwnerSalonLink(){},
    SalonPhotoGallery:{init(){},set(key,urls){photos.push(urls);}}};
  new vm.Script(source+";this.salon={load:loadOwnerSalonPage,reset:resetOwnerSalon,point:v=>myOwnerPointId=v,tab:v=>ownerActiveTab=v}").runInNewContext(sandbox);
  const api=sandbox.salon;
  api.reset();api.point('p1');await api.load();assert.equal(requests.length,0);
  api.tab('salon');const a=api.load(),b=api.load();
  assert.equal(requests.length,1);assert.equal(element('owner-salon-editor').disabled,true);
  requests[0].resolve({ok:true,json:async()=>({point:{salon_tagline:'Салон 1',salon_photo_urls:['/old.jpg']}})});
  await Promise.all([a,b]);assert.equal(element('owner-salon-editor').disabled,false);
  element('owner-salon-tagline').value='Несохранённое изменение';
  api.tab('overview');api.tab('salon');await api.load();
  assert.equal(requests.length,1);assert.equal(element('owner-salon-tagline').value,'Несохранённое изменение');
  api.reset();api.point('p1');const old=api.load();
  token='second';api.reset();api.point('p2');const fresh=api.load();
  requests[1].resolve({ok:true,json:async()=>({point:{salon_tagline:'Старый',salon_photo_urls:['/old.jpg']}})});
  await old;assert.equal(element('owner-salon-tagline').value,'');assert.equal(element('owner-salon-editor').disabled,true);
  requests[2].resolve({ok:false,json:async()=>({})});await fresh;
  assert.equal(element('owner-salon-editor').disabled,true);
  assert.match(element('owner-salon-error').textContent,/Откройте вкладку ещё раз/);
  const retry=api.load();requests[3].resolve({ok:true,json:async()=>({point:{salon_tagline:'Салон 2',salon_photo_urls:[]}})});
  await retry;assert.equal(element('owner-salon-tagline').value,'Салон 2');assert.equal(photos.length,2);
});


test('retired public partner estimate and inert analytics calls cannot return',()=>{
  const index=read('index.html'),qr=read('p.html');
  for(const page of [index,qr]){
    assert.doesNotMatch(page,/\btrackGoal(?:Once)?\b|\bfunnelKey\b/);
  }
  assert.doesNotMatch(index,/partnerIncomeAnchor|pcalc-|renderPublicCalculator|2 000 ₽ за грумера/);
  assert.match(index,/id="partnerFormAnchor"/);
  assert.match(index,/async function submitPartnerForm\(/);
  const referralPolicy=fs.readFileSync(path.join(__dirname,'referral-policy.js'),'utf8');
  assert.match(referralPolicy,/REFERRAL_SPLIT=1000;/);
  assert.match(referralPolicy,/REFERRAL_REVENUE_THRESHOLD=1000;/);
  assert.match(index,/1 000 ₽ за новую точку после достижения 1 000 ₽ оплаченной выручки за вычетом возвратов/);
  assert.match(qr,/window\.HvostQrMetrika\?\.verified\(\)/);
});


test('retired home delivery is unavailable for new checkouts; recovery and existing bone balances remain',async()=>{
  const html=read('index.html');
  assert.doesNotMatch(html,/fulfill-btn-delivery|oDeliveryAddress|delivery-section|HOME_DELIVERY_FEE|setFulfillmentType\(/);
  assert.match(html,/const fulfillmentType = 'pickup'/);
  assert.match(html,/const total = goodsTotal - bonesToUse/);
  assert.match(html,/function getMaxUsableBones\(/);
  assert.match(html,/successType === 'home_delivery'/);
  const code=fs.readFileSync(path.join(__dirname,'routes-payment.js'),'utf8');
  const handler=code.slice(code.indexOf('const createPaymentHandler ='),code.indexOf("router.post('/api/create-payment'"));
  const start=handler.indexOf("if (fulfillmentType === 'home_delivery')");
  assert.ok(start>handler.indexOf('if (existingOrder)'));
  assert.ok(start<handler.indexOf('priceCatalogCart(cartItems)'));
  const boundary=handler.indexOf('// Браузер не является источником цены.',start);
  assert.ok(boundary>start);
  const sendJson=(res,status,body)=>Object.assign(res,{status,body});
  const guard=new Function('fulfillmentType','res','sendJson',handler.slice(start,boundary));
  const rejected={};guard('home_delivery',rejected,sendJson);
  assert.equal(rejected.status,410);
  assert.equal(rejected.body.code,'HOME_DELIVERY_RETIRED');
  const pickup={};guard('pickup',pickup,sendJson);
  assert.deepEqual(pickup,{});
  assert.match(handler,/const authoritativeFulfillment = 'pickup'/);
  assert.match(handler,/const authoritativeDeliveryFee = 0/);
});
