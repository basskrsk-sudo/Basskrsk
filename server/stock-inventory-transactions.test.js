'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {approveStockMovement,createStockMovement,receiveWarehouseStock}=require('./stock-inventory-transactions');

function fixture(){
  const db=new DatabaseSync(':memory:');
  db.exec(
    'PRAGMA foreign_keys=ON;'+
    'CREATE TABLE stock_movements(id INTEGER PRIMARY KEY,status TEXT NOT NULL DEFAULT \'pending\','+
      'point_id TEXT NOT NULL,city_id TEXT NOT NULL,reviewed_by TEXT,reviewed_at TEXT,manager_id INTEGER,comment TEXT);'+
    'CREATE TABLE managers(id INTEGER PRIMARY KEY,full_name TEXT,login TEXT,active INTEGER,city_id TEXT);'+
    'CREATE TABLE points(id TEXT PRIMARY KEY,name TEXT,city_id TEXT,manager_id INTEGER);'+
    'CREATE TABLE products(id INTEGER PRIMARY KEY,name TEXT);'+
    'CREATE TABLE product_variants(id INTEGER PRIMARY KEY,product_id INTEGER,weight TEXT);'+
    'CREATE TABLE manager_action_log(id INTEGER PRIMARY KEY,manager_id INTEGER,manager_name TEXT,manager_login TEXT,action TEXT,target_type TEXT,target_id TEXT,target_name TEXT,details TEXT);'+
    "INSERT INTO managers VALUES(9,'Manager','mgr',1,'spb');"+
    "INSERT INTO points VALUES('salon','Salon','krsk',9),('other','Other','krsk',10);"+
    "INSERT INTO products VALUES(1,'Treat');"+
    "INSERT INTO product_variants VALUES(1,1,'50 g'),(2,1,'100 g');"+
    'CREATE TABLE stock_movement_items(id INTEGER PRIMARY KEY,'+
      'movement_id INTEGER NOT NULL REFERENCES stock_movements(id),variant_id INTEGER NOT NULL,qty NUMERIC NOT NULL);'+
    'CREATE TABLE warehouse_stock(city_id TEXT NOT NULL,variant_id INTEGER NOT NULL,'+
      'qty INTEGER NOT NULL,PRIMARY KEY(city_id,variant_id));'+
    'CREATE TABLE stock(variant_id INTEGER NOT NULL,point_id TEXT NOT NULL,'+
      'qty INTEGER NOT NULL,PRIMARY KEY(variant_id,point_id));'+
    'CREATE TABLE warehouse_receipts(id INTEGER PRIMARY KEY,variant_id INTEGER NOT NULL,'+
      'qty INTEGER NOT NULL,supplier_note TEXT,keeper_id INTEGER,city_id TEXT NOT NULL);'+
    "INSERT INTO warehouse_stock(city_id,variant_id,qty) VALUES('krsk',1,12),('krsk',2,3),('spb',1,50);"+
    "INSERT INTO stock(variant_id,point_id,qty) VALUES (1,'salon',4);"+
    "INSERT INTO stock_movements(id,point_id,city_id) VALUES(1,'salon','krsk');"
  );
  return db;
}
function wh(db,variant,city='krsk'){
  return db.prepare('SELECT qty FROM warehouse_stock WHERE variant_id=? AND city_id=?').get(variant,city)?.qty??null;
}
function point(db,variant){
  return db.prepare("SELECT qty FROM stock WHERE variant_id=? AND point_id='salon'").get(variant)?.qty??null;
}

test('approval combines repeated variants and commits all stock movement lines only once',()=>{
  const db=fixture();
  try{
    db.exec("INSERT INTO stock_movement_items(movement_id,variant_id,qty) VALUES(1,1,3),(1,1,2),(1,2,2)");
    const result=approveStockMovement(db,1,'admin');
    assert.deepEqual(result,{ok:true,lines:2,quantity:7});
    assert.equal(wh(db,1),7);
    assert.equal(wh(db,2),1);
    assert.equal(wh(db,1,'spb'),50,'city boundary remains intact');
    assert.equal(point(db,1),9);
    assert.equal(point(db,2),2);
    const review=db.prepare('SELECT status,reviewed_by,reviewed_at FROM stock_movements WHERE id=1').get();
    assert.equal(review.status,'approved');
    assert.equal(review.reviewed_by,'admin');
    assert.ok(review.reviewed_at);
    const changesBefore=db.prepare('SELECT total_changes() AS value').get().value;
    const repeated=approveStockMovement(db,1,'admin');
    assert.equal(repeated.ok,false);
    assert.equal(repeated.code,'ALREADY_PROCESSED');
    assert.equal(wh(db,1),7);
    assert.equal(db.prepare('SELECT total_changes() AS value').get().value,changesBefore);
  }finally{db.close();}
});

test('insufficient inventory rolls back earlier successful SKU updates and leaves movement pending',()=>{
  const db=fixture();
  try{
    db.exec("INSERT INTO stock_movement_items(movement_id,variant_id,qty) VALUES(1,1,5),(1,2,4)");
    const result=approveStockMovement(db,1,'admin');
    assert.equal(result.ok,false);
    assert.equal(result.code,'STOCK_UNAVAILABLE');
    assert.equal(result.variantId,2);
    assert.equal(result.required,4);
    assert.equal(result.available,3);
    assert.equal(wh(db,1),12,'first SKU was rolled back');
    assert.equal(wh(db,2),3);
    assert.equal(point(db,1),4);
    assert.equal(point(db,2),null);
    assert.equal(db.prepare('SELECT status FROM stock_movements WHERE id=1').get().status,'pending');
  }finally{db.close();}
});

test('duplicated SKU cannot bypass aggregated stock check',()=>{
  const db=fixture();
  try{
    db.exec("INSERT INTO stock_movement_items(movement_id,variant_id,qty) VALUES(1,2,2),(1,2,2)");
    const result=approveStockMovement(db,1,'admin');
    assert.equal(result.code,'STOCK_UNAVAILABLE');
    assert.equal(result.required,4);
    assert.equal(wh(db,2),3);
    assert.equal(point(db,2),null);
  }finally{db.close();}
});

test('empty/invalid movement and downstream SQL failure never produce partial inventory',()=>{
  const db=fixture();
  try{
    assert.equal(approveStockMovement(db,1,'admin').code,'EMPTY_MOVEMENT');
    db.exec("INSERT INTO stock_movement_items(movement_id,variant_id,qty) VALUES(1,1,1.5)");
    assert.equal(approveStockMovement(db,1,'admin').code,'INVALID_QUANTITY');
    db.exec("DELETE FROM stock_movement_items WHERE movement_id=1");
    db.exec("INSERT INTO stock_movement_items(movement_id,variant_id,qty) VALUES(1,1,4)");
    db.exec("CREATE TRIGGER reject_stock_update BEFORE UPDATE ON stock BEGIN SELECT RAISE(ABORT,'test stock failure'); END;");
    assert.throws(()=>approveStockMovement(db,1,'admin'),/test stock failure/);
    assert.equal(wh(db,1),12);
    assert.equal(point(db,1),4);
    assert.equal(db.prepare('SELECT status FROM stock_movements WHERE id=1').get().status,'pending');
  }finally{db.close();}
});

test('receipt and inventory increase are one transaction with non-destructive UPSERT',()=>{
  const db=fixture();
  try{
    const first=receiveWarehouseStock(db,{variantId:1,quantity:3,supplierNote:'new batch',keeperId:5,cityId:'krsk'});
    assert.equal(first.new_qty,15);
    assert.equal(wh(db,1),15);
    assert.deepEqual(db.prepare('SELECT variant_id,qty,supplier_note,keeper_id,city_id FROM warehouse_receipts').all().map(row=>({...row})),
      [{variant_id:1,qty:3,supplier_note:'new batch',keeper_id:5,city_id:'krsk'}]);
    assert.equal(receiveWarehouseStock(db,{variantId:9,quantity:2,cityId:'krsk'}).new_qty,2);
    assert.equal(wh(db,9),2);
    assert.throws(()=>receiveWarehouseStock(db,{variantId:9,quantity:0,cityId:'krsk'}),/positive integer/);
    db.exec("CREATE TRIGGER reject_receipt_stock BEFORE UPDATE ON warehouse_stock BEGIN SELECT RAISE(ABORT,'stock failed'); END");
    const oldCount=db.prepare('SELECT COUNT(*) AS n FROM warehouse_receipts').get().n;
    assert.throws(()=>receiveWarehouseStock(db,{variantId:1,quantity:1,cityId:'krsk'}),/stock failed/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM warehouse_receipts').get().n,oldCount);
    assert.equal(wh(db,1),15);
  }finally{db.close();}
});

test('both stock APIs use atomic helper; payment creation reuses one order summary',()=>{
  const warehouse=fs.readFileSync(path.join(__dirname,'routes-warehouse.js'),'utf8');
  const alternate=fs.readFileSync(path.join(__dirname,'routes-stock-movements.js'),'utf8');
  const checkout=fs.readFileSync(path.join(__dirname,'routes-payment.js'),'utf8');
  assert.match(warehouse,/approveStockMovement\(db,ctx\.params\.id,payload\.login\)/);
  assert.match(alternate,/approveStockMovement\(db,ctx\.params\.id,payload\.login\)/);
  assert.match(warehouse,/receiveWarehouseStock\(db,/);
  assert.match(checkout,/RETURNING id,created_at,reservation_expires_at/);
  assert.match(checkout,/return \{id:orderRowId,display_number:displayNumber,created_at:info\.created_at,/);
  assert.match(checkout,/paymentSummary = createReservedOrder\(/);
  assert.match(checkout,/orderRowId=paymentSummary\.id/);
  assert.doesNotMatch(checkout,/SELECT display_number,reservation_expires_at FROM orders WHERE id=\?/);
  assert.doesNotMatch(checkout,/SELECT reservation_expires_at FROM orders WHERE id = \?/);
  const approval=warehouse.split("router.put('/api/stock-movements/:id/approve'")[1].split('router.put(\'/api/stock-movements/:id/reject\'')[0];
  assert.doesNotMatch(approval,/INSERT OR REPLACE INTO stock \(variant_id, point_id, qty\)/);
});

test('manager submission immediately moves the grouped items from the point city, with an audit entry',()=>{
  const db=fixture();
  try{
    const result=createStockMovement(db,{managerId:9,pointId:'salon',items:[{variant_id:1,qty:3},{variant_id:1,qty:2},{variant_id:2,qty:2}],comment:'delivery'});
    assert.deepEqual(result,{ok:true,lines:2,quantity:7,movement_id:2,status:'approved'});
    assert.equal(wh(db,1),7);
    assert.equal(wh(db,2),1);
    assert.equal(wh(db,1,'spb'),50);
    assert.equal(point(db,1),9);
    assert.equal(point(db,2),2);
    const saved=db.prepare('SELECT * FROM stock_movements WHERE id=2').get();
    assert.equal(saved.status,'approved');
    assert.equal(saved.reviewed_by,'mgr');
    assert.equal(saved.manager_id,9);
    const audit=db.prepare('SELECT * FROM manager_action_log').get();
    assert.equal(audit.target_id,'2');
    assert.equal(audit.manager_login,'mgr');
    assert.equal(audit.target_name,'Salon');
    assert.match(audit.details,/Treat/);
    assert.match(audit.details,/delivery/);
    assert.equal(approveStockMovement(db,2,'admin').code,'ALREADY_PROCESSED');
    assert.equal(wh(db,1),7);
    assert.equal(db.prepare('SELECT status FROM stock_movements WHERE id=1').get().status,'pending');
  }finally{db.close();}
});

test('direct movement rejects insufficient stock, other managers points and invalid quantities without side effects',()=>{
  const db=fixture();
  try{
    const send=(items,pointId='salon',managerId=9)=>createStockMovement(db,{managerId,pointId,items});
    assert.equal(send([{variant_id:1,qty:4},{variant_id:2,qty:4}]).code,'STOCK_UNAVAILABLE');
    assert.equal(send([{variant_id:2,qty:2},{variant_id:2,qty:2}]).code,'STOCK_UNAVAILABLE');
    assert.equal(send([{variant_id:1,qty:1}],'other').code,'POINT_UNAVAILABLE');
    assert.equal(send([{variant_id:1,qty:1}],'salon',100).code,'MANAGER_UNAVAILABLE');
    assert.equal(send([{variant_id:1,qty:1.5}]).code,'INVALID_QUANTITY');
    assert.equal(send([{variant_id:1,qty:0}]).code,'INVALID_QUANTITY');
    assert.equal(send([{variant_id:999,qty:1}]).code,'VARIANT_UNAVAILABLE');
    assert.equal(wh(db,1),12);
    assert.equal(wh(db,2),3);
    assert.equal(point(db,1),4);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_movements').get().n,1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_movement_items').get().n,0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM manager_action_log').get().n,0);
  }finally{db.close();}
});

test('mandatory audit failure rolls back the new movement and both inventories',()=>{
  const db=fixture();
  try{
    db.exec("CREATE TRIGGER reject_manager_audit BEFORE INSERT ON manager_action_log BEGIN SELECT RAISE(ABORT,'audit failed'); END;");
    assert.throws(()=>createStockMovement(db,{managerId:9,pointId:'salon',items:[{variant_id:1,qty:4}]}),/audit failed/);
    assert.equal(wh(db,1),12);
    assert.equal(point(db,1),4);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_movements').get().n,1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_movement_items').get().n,0);
  }finally{db.close();}
});

test('both POST registrations share the immediate audited handler and manager UI no longer requests approval',()=>{
  const warehouse=fs.readFileSync(path.join(__dirname,'routes-warehouse.js'),'utf8');
  const alternate=fs.readFileSync(path.join(__dirname,'routes-stock-movements.js'),'utf8');
  const manager=fs.readFileSync(path.join(__dirname,'../public/taiga-manager.html'),'utf8');
  for(const source of [warehouse,alternate])
    assert.ok(source.includes("router.post('/api/stock-movements',submitStockMovement)"));
  assert.ok(alternate.includes('createStockMovement(db,'));
  assert.ok(manager.includes('Товар перемещён на точку. Остатки обновлены.'));
  assert.ok(!manager.includes('ждите проверки администратором'));
});
