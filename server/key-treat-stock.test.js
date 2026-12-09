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

test('targeted stock selects only matching active variants and preserves existing counts, aliases and scope',()=>{
  const {DatabaseSync}=require('node:sqlite');
  const {loadKeyTreatSummary}=require('./key-treat-stock-data');
  const db=new DatabaseSync(':memory:');
  try{
    db.exec(`
      CREATE TABLE products(id INTEGER PRIMARY KEY,slug TEXT,name TEXT,category TEXT,active INT,archived_at TEXT);
      CREATE TABLE product_variants(id INTEGER PRIMARY KEY,product_id INT,weight TEXT,active INT);
      CREATE TABLE cities(id TEXT PRIMARY KEY,name TEXT,active INT);
      CREATE TABLE points(id TEXT PRIMARY KEY,name TEXT,city_id TEXT,manager_id INT,active INT,is_hub INT);
      CREATE TABLE stock(variant_id INT,point_id TEXT,qty INT,PRIMARY KEY(variant_id,point_id));
      INSERT INTO cities VALUES('krsk','Красноярск',1);
      INSERT INTO points VALUES('mine','Моя точка','krsk',7,1,0),('other','Чужая','krsk',8,1,0),
        ('empty','Пустая','krsk',7,1,0),('hub','Склад','krsk',7,1,1),('off','Закрыта','krsk',7,0,0);
    `);
    const product=db.prepare('INSERT INTO products VALUES(?,?,?,?,?,?)');
    const variant=db.prepare('INSERT INTO product_variants VALUES(?,?,?,?)');
    for(let i=0;i<KEYS.length;i++){
      const k=KEYS[i];product.run(i+1,k.slug||'rabbit',k.name,'treats',1,null);
      variant.run(i+1,i+1,k.weight,1);
    }
    product.run(7,'legacy-rabbit','Лапки кроличьи','treats',1,null);variant.run(7,7,'5шт',1);
    product.run(8,'unrelated','Кость','treats',1,null);variant.run(8,8,'50 г',1);
    product.run(9,'archived-rabbit','Лапки кроличьи','treats',1,'2026-01-01');variant.run(9,9,'5 шт.',1);
    product.run(10,'toy-rabbit','Лапки кроличьи','toys',1,null);variant.run(10,10,'5 шт.',1);
    variant.run(11,1,'50 г',0);
    const insert=db.prepare('INSERT INTO stock VALUES(?,?,?)');
    for(const p of ['mine','other','hub','off'])for(let i=1;i<=11;i++)insert.run(i,p,i===1?2:1);
    // Duplicate aliases must sum rather than overwrite; missing inventory means zero.
    const allProducts=db.prepare('SELECT * FROM products').all().map(p=>({
      ...p,archived:!!p.archived_at,variants:db.prepare('SELECT * FROM product_variants WHERE product_id=?').all(p.id).map(v=>({
        ...v,stock:Object.fromEntries(db.prepare('SELECT point_id,qty FROM stock WHERE variant_id=?').all(v.id).map(r=>[r.point_id,r.qty]))
      }))
    }));
    const points=db.prepare('SELECT * FROM points').all(),cities=db.prepare('SELECT * FROM cities').all();
    const seen=[];
    const conn={prepare(sql){
      const statement=db.prepare(sql);return {all(...args){const result=statement.all(...args);seen.push({sql,args,result});return result;}};
    }};
    const admin=loadKeyTreatSummary(conn);
    assert.deepEqual(admin,fromAdmin(points,allProducts,cities));
    assert.equal(seen.length,3);
    const stockRead=seen.find(x=>x.sql.includes('FROM stock s'));
    assert.deepEqual([...stockRead.args].sort((a,b)=>a-b),[1,2,3,4,5,6,7]);
    assert.ok(stockRead.result.every(r=>['mine','other'].includes(r.point_id)&&r.variant_id<=7));
    assert.equal(admin.rows.find(p=>p.id==='mine').cells[3].qty,2);
    const mgr=loadKeyTreatSummary(db,{managerId:7});
    assert.deepEqual(mgr.rows.map(p=>p.id).sort(),['empty','mine']);
    assert.ok(mgr.rows.every(p=>p.city===''));
    db.prepare('UPDATE stock SET qty=5 WHERE variant_id=1 AND point_id=?').run('mine');
    assert.equal(loadKeyTreatSummary(db,{managerId:7}).rows.find(p=>p.id==='mine').cells[0].need,0);
    db.prepare('UPDATE product_variants SET active=0 WHERE id=6').run();
    const missing=loadKeyTreatSummary(db);
    assert.equal(missing.rows[0].cells[5].qty,null);
  }finally{db.close();}
});
