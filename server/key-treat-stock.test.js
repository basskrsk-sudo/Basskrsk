'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {KEYS,TARGET,buildSummary,fromManager,fromAdmin,visibleRows}=require('../public/key-treat-stock');
const catalog=KEYS.map((k,i)=>({variant_id:i+1,name:k.name,slug:k.slug,weight:k.weight}));
test('separate pack sizes, zero rows, delivery targets and urgency sorting',()=>{
  const data=buildSummary([{id:'ok',name:'А',stock:{1:5,2:5,3:5,4:5,5:7,6:5}},
    {id:'low',name:'Б',stock:{1:2,2:1,3:5,4:5,5:5,6:5}},{id:'empty',name:'В',stock:{}}],catalog);
  assert.equal(TARGET,5);
  assert.deepEqual(data.rows.map(r=>r.id),['empty','low','ok']);
  assert.equal(data.rows[0].need,30);assert.equal(data.rows[1].need,7);
  assert.equal(data.rows[1].cells[0].qty,2);assert.equal(data.rows[1].cells[4].qty,5);
  assert.equal(data.needsPoints,2);assert.equal(data.outPoints,1);assert.equal(data.need,37);
  assert.deepEqual(visibleRows(data.rows,'','out').map(r=>r.id),['empty']);
  assert.deepEqual(visibleRows(data.rows,'б','need').map(r=>r.id),['low']);
});
test('unknown or inactive pack is not reported as zero or added to suggested delivery',()=>{
  const data=buildSummary([{name:'Точка',stock:{}}],catalog.slice(0,5));
  assert.equal(data.missing.length,1);assert.equal(data.rows[0].cells[5].qty,null);
  assert.equal(data.need,25);
});
test('manager and admin show the same stock; inactive points and hubs excluded',()=>{
  const items=catalog.map((v,i)=>({...v,qty:i}));
  const mgr=fromManager({key_catalog:catalog,points:[{point_id:'p',point_name:'Точка',active:1,items},{point_id:'h',point_name:'Склад',active:1,is_hub:1,items},{point_id:'off',active:0,items}]});
  const products=catalog.map((v,i)=>({active:true,category:'treats',slug:v.slug,name:v.name,variants:[{id:v.variant_id,active:true,weight:v.weight,stock:{p:i}}]}));
  const admin=fromAdmin([{id:'p',name:'Точка',active:true},{id:'h',name:'Склад',active:true,is_hub:1},{id:'off',name:'Старая',active:false}],products,[]);
  assert.equal(mgr.rows.length,1);assert.deepEqual(mgr.rows,admin.rows);
  products[0].variants[0].active=false;
  assert.equal(fromAdmin([{id:'p',name:'Точка',active:true}],products,[]).rows[0].cells[0].qty,null);
});
test('normalizes reversed product name and punctuation in weight',()=>{
  const r=buildSummary([{name:'Точка',stock:{77:4}}],[{variant_id:77,name:'Лапки кроличьи',weight:'5шт'}]);
  assert.equal(r.rows[0].cells[3].qty,4);assert.equal(r.rows[0].need,1);
});
test('both cabinets use common module, manager stock data is scoped to manager',()=>{
  const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
  for(const p of ['public/taiga-admin.html','public/taiga-manager.html']){
    const s=read(p);assert.match(s,/key-treat-stock\.js/);assert.match(s,/key-treat-stock\.css/);
    assert.match(s,/HvostKeyStock\.mount/);
  }
  const route=read('server/routes-managers.js');
  assert.match(route,/key_catalog: keyCatalog/);
  assert.match(route,/WHERE pt\.manager_id = \?/);
});
