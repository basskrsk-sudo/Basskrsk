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


test('full catalog includes every active SKU even with no stock row, keeps variants separate, and leaves unplanned quantities without a target',()=>{
  const {fromManagerCatalog,catalogSelection}=require('../public/key-treat-stock');
  const full=[...catalog.map(v=>({...v,category:'treats'})),
    {variant_id:8,name:'Мяч',weight:'1 шт.',category:'toys'},
    {variant_id:9,name:'Лёгкое — подарок',weight:'30 г',category:'gifts'},
    {variant_id:10,name:'Лёгкое говяжье (мелкое)',slug:'legkoe-melkoe',weight:'100 г',category:'treats'}];
  const d=fromManagerCatalog({stock_catalog:full,points:[
    {point_id:'mine',point_name:'Моя',active:1,items:[{variant_id:1,qty:3},{variant_id:8,qty:7},{variant_id:9,qty:2}]},
    {point_id:'off',active:0,items:[]},{point_id:'hub',active:1,is_hub:1,items:[]}]});
  assert.equal(d.rows.length,1);assert.equal(d.columns.length,9);assert.equal(d.need,27);
  const c=id=>d.rows[0].cells[d.columns.findIndex(v=>v.variant_id===String(id))];
  assert.equal(c(8).qty,7);assert.equal(c(8).need,null);assert.equal(c(9).qty,2);
  assert.equal(c(10).qty,0);assert.equal(c(10).state,'out');assert.equal(c(10).need,null);
  assert.equal(c(1).need,2);
  assert.equal(catalogSelection(d,{mode:'point',category:'toys',filter:'all'}).indices.length,1);
  assert.equal(catalogSelection(d,{mode:'summary',filter:'out'}).indices.length,6);
  assert.equal(catalogSelection(d,{mode:'delivery',filter:'out',category:'toys'}).rows.length,1);
  assert.equal(catalogSelection(d,{pointQuery:'чужая'}).rows.length,0);
});
test('full catalog admin includes inactive physical gift but excludes archived and inactive merchandise',()=>{
  const {fromAdminCatalog}=require('../public/key-treat-stock');
  const d=fromAdminCatalog([{id:'p',name:'Точка',active:true},{id:'h',active:true,is_hub:true}],
    [{name:'Мяч',category:'toys',active:true,variants:[{id:1,active:true,stock:{p:4}},{id:2,active:false}]},
     {name:'Архив',active:true,archived:true,variants:[{id:3,active:true}]},
     {name:'Выключен',active:false,variants:[{id:4,active:true}]},
     {name:'Подарок',slug:'strizhka-so-vkusom-gift-lung-30g',active:false,variants:[{id:5,weight:'30 г',price:0,active:false,stock:{p:6}}]}],[]);
  assert.deepEqual(d.columns.map(c=>c.variant_id),['1','5']);
  assert.deepEqual(d.rows[0].cells.map(c=>c.qty),[4,6]);
  assert.equal(d.need,0);assert.equal(d.columns[1].category,'gifts');
});
test('legacy aliases have one delivery target and exports do not double count or execute formulas',()=>{
  const {buildCatalogSummary,deliveryText,deliveryCsv}=require('../public/key-treat-stock');
  const c=[{variant_id:1,name:'Кроличьи лапки',weight:'5 шт.',category:'treats'},
    {variant_id:2,name:'Лапки кроличьи',weight:'5шт',category:'treats'}];
  const d=buildCatalogSummary([{id:'p',name:'=1+1',stock:{1:1,2:2}}],c);
  assert.equal(d.need,2);assert.equal(d.rows[0].delivery.length,1);
  assert.ok(d.rows[0].cells.every(c=>c.sharedTarget&&c.need===null));
  assert.match(deliveryText(d.rows),/довезти 2 шт\./);
  assert.ok(deliveryCsv(d.rows).includes("\"'=1+1\""));
  assert.equal(deliveryCsv(d.rows).split('\r\n').length,2);
});
test('full stock dashboard is mounted in both cabinets; server preserves manager-scoped stock and uses one complete catalog query',()=>{
  const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
  for(const p of ['public/taiga-admin.html','public/taiga-manager.html']){
    const s=read(p);assert.match(s,/HvostKeyStock\.mountCatalog/);assert.match(s,/key-treat-stock\.js\?v=20261215-full/);
  }
  const route=read('server/routes-managers.js').split("router.get('/api/managers/me/stock'")[1].split("router.get(")[0];
  assert.match(route,/WHERE pt\.manager_id = \?/);
  assert.match(route,/stock_catalog: stockCatalog/);
  assert.equal((route.match(/db\.prepare\(/g)||[]).length,3);
  assert.match(route,/strizhka-so-vkusom-gift-lung-30g/);
  const css=read('public/key-treat-stock.css');assert.match(css,/@media\(max-width:760px\)/);assert.match(css,/position:sticky/);
});


test('full staff stock is sparse, fixed-read, includes gifts, and excludes foreign, closed, hub and archived inventory',()=>{
  const {DatabaseSync}=require('node:sqlite');
  const {loadFullPointStock}=require('./key-treat-stock-data');
  const {fromManagerCatalog}=require('../public/key-treat-stock');
  const db=new DatabaseSync(':memory:');
  try{
    db.exec(
      "CREATE TABLE products(id INTEGER PRIMARY KEY,slug TEXT,name TEXT,category TEXT,active INT,archived_at TEXT);"+
      "CREATE TABLE product_variants(id INTEGER PRIMARY KEY,product_id INT,weight TEXT,active INT,price INT,sort_order INT);"+
      "CREATE TABLE cities(id TEXT PRIMARY KEY,name TEXT,active INT);"+
      "CREATE TABLE points(id TEXT PRIMARY KEY,name TEXT,city_id TEXT,manager_id INT,active INT,is_hub INT);"+
      "CREATE TABLE stock(variant_id INT,point_id TEXT,qty INT,PRIMARY KEY(variant_id,point_id));"+
      "INSERT INTO cities VALUES('krsk','Красноярск',1);"+
      "INSERT INTO points VALUES('mine','Моя','krsk',7,1,0),('empty','Пустая','krsk',7,1,0),('foreign','Чужая','krsk',8,1,0),('off','Закрыта','krsk',7,0,0),('hub','Склад','krsk',7,1,1);"+
      "INSERT INTO products VALUES(1,'legkoe-melkoe','Лёгкое говяжье (мелкое)','treats',1,NULL),(2,'ball','Мяч','toys',1,NULL),(3,'strizhka-so-vkusom-gift-lung-30g','Подарок','treats',0,NULL),(4,'archived','Архив','toys',1,'2026-01-01'),(5,'inactive','Выключен','toys',0,NULL);"+
      "INSERT INTO product_variants VALUES(1,1,'50 г',1,250,0),(2,2,'1 шт.',1,200,0),(3,3,'30 г',0,0,0),(4,4,'1 шт.',1,200,0),(5,5,'1 шт.',1,100,0),(6,2,'2 шт.',0,200,1),(7,1,'20 г',1,150,1);"
    );
    const put=db.prepare('INSERT INTO stock VALUES(?,?,?)');
    for(const p of ['mine','foreign','off','hub'])for(let i=1;i<=7;i++)put.run(i,p,i===2?0:i===3?4:2);
    let reads=0;
    const connection={prepare(sql){reads++;return db.prepare(sql);}};
    const mgr=loadFullPointStock(connection,{managerId:7});
    assert.equal(reads,3);
    assert.deepEqual(mgr.points.map(p=>p.point_id).sort(),['empty','mine']);
    assert.deepEqual(mgr.stock_catalog.map(v=>v.variant_id).sort((a,b)=>a-b),[1,2,3,7]);
    assert.deepEqual(mgr.points.find(p=>p.point_id==='mine').items.map(x=>x.variant_id).sort((a,b)=>a-b),[1,3,7]);
    assert.ok(mgr.points.every(p=>p.city_name==='Красноярск'));
    assert.equal(mgr.stock_catalog.find(v=>v.variant_id===3).category,'gifts');
    const data=fromManagerCatalog(mgr);
    assert.equal(data.columns.length,4);assert.equal(data.rows.length,2);
    const mine=data.rows.find(r=>r.id==='mine');
    const i=data.columns.findIndex(v=>v.variant_id==='2');
    assert.equal(mine.cells[i].qty,0);assert.equal(mine.cells[i].need,null);assert.equal(mine.need,6);
    reads=0;
    const admin=loadFullPointStock(connection);
    assert.equal(reads,3);
    assert.deepEqual(admin.points.map(p=>p.point_id).sort(),['empty','foreign','mine']);
    const nobody=loadFullPointStock(db,{managerId:999});
    assert.deepEqual(nobody.points,[]);
    const route=fs.readFileSync(path.join(__dirname,'routes-products.js'),'utf8').split("router.get('/api/staff/point-stock'")[1].split('router.get(')[0];
    assert.match(route,/requireAuth\(\['admin','manager'\]\)/);
    assert.match(route,/active=1/);
    assert.match(route,/managerId:actor.role==='manager'\?actor.id:null/);
    assert.match(route,/private, no-store/);
    assert.doesNotMatch(route,/ctx\.query/);
  }finally{db.close();}
});


test('priority delivery ranks zero before low, aggregates selected needs and preserves group targets',()=>{
  const {buildCatalogSummary,prioritySelection,pickingText,deliveryText,deliveryCsv,catalogSelection}=require('../public/key-treat-stock');
  const variants=[
    {variant_id:1,name:'Кроличьи лапки',weight:'5 шт.',category:'treats'},
    {variant_id:2,name:'Лапки кроличьи',weight:'5шт',category:'treats'},
    {variant_id:3,name:'Сердце говяжье',weight:'50 г',category:'treats'},
    {variant_id:4,name:'Мяч',weight:'1 шт.',category:'toys'}
  ];
  const data=buildCatalogSummary([
    {id:'plan',name:'А плановая',city:'Красноярск',stock:{1:2,2:2,3:3}},
    {id:'critical',name:'В срочная',city:'Красноярск',stock:{1:0,2:0,3:4}},
    {id:'urgent',name:'Б мало',city:'Дивногорск',stock:{1:1,2:0,3:2,4:2}},
    {id:'ok',name:'Г в норме',city:'Дивногорск',stock:{1:5,3:5,4:1}}
  ],variants);
  const plan=prioritySelection(data);
  assert.deepEqual(plan.rows.map(r=>r.id),['critical','urgent','plan']);
  assert.deepEqual(plan.rows.map(r=>r.need),[6,7,3]);
  assert.deepEqual(plan.levelNeeds,[5,7,4]);
  assert.deepEqual(plan.levelPoints,[1,1,2]);
  assert.equal(plan.total,data.need);
  assert.equal(plan.unplannedZero,2);
  assert.deepEqual(plan.pickList.map(d=>[d.label,d.need,d.critical,d.urgent,d.points]),[
    ['Кроличьи лапки',10,5,9,3],['Сердце',6,0,3,3]
  ]);
  assert.match(pickingText(plan),/Итого: 16 шт\./);
  assert.doesNotMatch(pickingText(plan),/Мяч/);
  const critical=prioritySelection(data,{priority:'critical'});
  assert.deepEqual(critical.rows.map(r=>[r.id,r.need]),[['critical',5]]);
  assert.equal(critical.pickList.length,1);
  assert.equal(critical.total,5);
  assert.equal(deliveryCsv(critical.rows).split('\r\n').length,2);
  assert.doesNotMatch(deliveryText(critical.rows),/Сердце/);
  const urgent=prioritySelection(data,{priority:'urgent'});
  assert.deepEqual(urgent.rows.map(r=>r.id),['critical','urgent']);
  assert.equal(urgent.total,12);
  assert.equal(urgent.pickList.reduce((s,d)=>s+d.need,0),12);
  const planned=prioritySelection(data,{pointQuery:'красноярск',priority:'planned'});
  assert.equal(planned.total,4);
  assert.equal(planned.pickList.reduce((s,d)=>s+d.need,0),4);
  assert.deepEqual(planned.rows.map(r=>r.id),['plan','critical']);
  const noNorm=catalogSelection(data,{mode:'point',filter:'unplanned'});
  assert.deepEqual(noNorm.rows.map(r=>r.id).sort(),['critical','plan']);
  assert.deepEqual(noNorm.indices.filter(i=>noNorm.matchesCell(noNorm.rows[0].cells[i])).map(i=>data.columns[i].name),['Мяч']);
  assert.equal(prioritySelection(data,{pointQuery:'нет такой точки'}).total,0);
  assert.equal(pickingText(prioritySelection(data,{pointQuery:'нет такой точки'})),'');
  assert.equal(data.rows.find(r=>r.id==='critical').delivery.length,2,'priority filtering must not mutate the source');
});
test('both staff surfaces share priority view, scoped copy and picking list without new network calls',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','public','key-treat-stock.js'),'utf8');
  assert.match(source,/mode:'delivery',priority:'all'/);
  assert.match(source,/data-ks-priority/);
  assert.match(source,/data-ks-copy-picking/);
  assert.match(source,/prioritySelection\(data,state\)/);
  assert.match(source,/\(plan\?plan.rows:data.rows\).filter/);
  assert.match(source,/deliveryCsv\(selection.rows\)/);
  assert.doesNotMatch(source,/\bfetch\s*\(|setInterval\s*\(/);
});
