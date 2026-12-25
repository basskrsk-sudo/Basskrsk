'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {classify,versionOnly}=require('./ci-scope.cjs');
const choose=(files,options={})=>classify({event:'pull_request',files,...options});
test('isolated reserve import, cloud and uptime changes use an explicit scope',()=>{
  assert.equal(choose(['server/reserve-order-import.js','scripts/reserve-order-import.test.cjs']).scope,'reserve-import');
  assert.equal(choose(['scripts/reserve-event-journal.cjs']).scope,'reserve-cloud');
  assert.equal(choose(['scripts/site-uptime-monitor.js']).scope,'uptime-monitor');
});
test('shared admin HTML is fast only when the reserve-import script version alone changes',()=>{
  const a='<body><script src="/reserve-order-import.js?v=20261207"></script></body>';
  const b=a.replace('20261207','20261207-r2'),html='public/taiga-admin.html';
  assert.equal(versionOnly(a,b),true);
  assert.equal(choose([html,'server/reserve-order-import.js'],{readBefore:()=>a,readAfter:()=>b}).full,false);
  assert.equal(choose([html],{readBefore:()=>a,readAfter:()=>b.replace('<body>','<body>Other change')}).full,true);
  assert.equal(choose([html]).full,true);
});
test('payment core, database, PDF, workflow and unknown files keep the full suite',()=>{
  for(const file of ['server/db.js','server/routes-payment.js','server/routes-orders.js','server/owner-month-report-pdf.js',
    'Dockerfile','.github/workflows/miniapp-checks.yml','scripts/new-module.js','public/miniapp.html'])
    assert.equal(choose([file]).full,true,file);
  assert.equal(choose(['scripts/reserve-flow.cjs','scripts/site-uptime-monitor.js']).full,true);
  assert.equal(choose(['scripts/reserve-flow.cjs'],{exists:()=>false}).full,true);
  assert.equal(choose([]).full,true);
  assert.equal(classify({event:'schedule',files:['scripts/reserve-flow.cjs']}).full,true);
  assert.equal(classify({event:'workflow_dispatch',files:[]}).full,true);
});
test('workflow retains critical, stress, full manual and nightly runs, and bounded image setup',()=>{
  const y=fs.readFileSync('.github/workflows/miniapp-checks.yml','utf8');
  for(const s of ['workflow_dispatch:','schedule:','critical:','checkout-stress:','full-core:','full-integrations:',
    "needs.plan.outputs.full == 'true'","node --test scripts/reserve-*.test.cjs",
    'server/order-recovery.test.js','server/stock-inventory-transactions.test.js',
    'server/checkout-storage-stress.test.js','server/retired-owner-pdf.test.js','timeout 90s','timeout 120s'])
    assert.ok(y.includes(s),s);
});

test('isolated presentation scopes keep critical and stress checks; finance and shared assets stay full',()=>{
  const map='public/miniapp-network-map.css',leads='public/miniapp-leads.css';
  assert.equal(choose([map,leads]).scope,'presentation-ui');
  for(const path of ['public/max-admin-reward-reports.js','public/miniapp-work.css','public/max-miniapp.css','public/miniapp-home-screen.css','public/max-miniapp.html','server/max-settlement-center.js','server/partner-deposit-ledger.js','scripts/ci-scope.test.cjs']){
    assert.equal(choose([path]).full,true,path);
    assert.equal(choose([map,path]).full,true,path);
  }
  assert.equal(choose([map,'scripts/site-uptime-monitor.js']).full,true);
  assert.equal(choose([map],{exists:()=>false}).full,true);
  assert.equal(classify({event:'schedule',files:[map]}).full,true);
});
test('parallel UI suite is required by the merge gate and does not install image dependencies',()=>{
  const y=fs.readFileSync('.github/workflows/miniapp-checks.yml','utf8');
  const ui=y.slice(y.indexOf('  ui-regressions:\n'),y.indexOf('  merge-ready:\n'));
  assert.ok(ui.length>100);
  assert.ok(ui.includes("needs.plan.outputs.full == 'true' || needs.plan.outputs.scope == 'presentation-ui'"));
  for(const path of ['server/miniapp-leads-ui.test.js','server/miniapp-network-map-ui.test.js','server/partner-network-map-ui.test.js','server/miniapp-telegram-rollback.test.js','server/miniapp-module-loader.test.js','server/miniapp-work-ui.test.js'])assert.ok(ui.includes(path),path);
  assert.doesNotMatch(ui,/apt-get|imagemagick/);
  assert.match(y,/needs: \[plan, critical, checkout-stress, full-core, full-integrations, ui-regressions\]/);
  const critical=y.slice(y.indexOf('  critical:\n'),y.indexOf('  full-core:\n'));
  assert.doesNotMatch(critical,/\n    if:/);
});
