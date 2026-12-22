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
