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
  assert.match(admin,/async function populateReceiptForm\(/);
  assert.match(navigation,/await loadStockTablePoints\(\)/);
  assert.match(navigation,/await populateReceiptForm\(\)/);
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
