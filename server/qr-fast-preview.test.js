'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadQrPreview, loadQrCartPreview } = require('./qr-fast-preview');
test('compact QR route uses one product and live stock', () => {
  const calls = [];
  const database = { prepare(sql) { return {
    get(...args) { calls.push(sql); if(sql.includes('FROM points'))return {id:'salon',name:'Dog Style'}; if(sql.includes('FROM products'))return {id:11,slug:'lung',name:'Лёгкое'}; throw Error(sql); },
    all(...args) { calls.push(sql); if(sql.includes('FROM product_variants'))return [{id:5,weight:'50 г',price:250,qty:3}]; if(sql.includes('FROM partners'))return [{id:1,full_name:'Грумер'}]; throw Error(sql); },
  }; } };
  const data = loadQrPreview(database,'salon','lung');
  assert.equal(data.point.name, 'Dog Style');
  assert.equal(data.product.variants[0].qty,3);
  assert.equal(data.default_partner_id,1);
  assert.equal(calls.length,4);
  assert.ok(calls.every(sql=>!sql.includes('product_reviews')&&!sql.includes('order_items')));
});
test('inactive salon never proceeds to catalog',()=>{
  assert.equal(loadQrPreview({prepare(){return{get(){return null}}}},'closed','lung'),null);
});

test('SQL fast lookup works with a real SQLite database', () => {
  const { DatabaseSync } = require('node:sqlite');
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('CREATE TABLE points(id TEXT,name TEXT,addr TEXT,city_id TEXT,active INTEGER,is_hub INTEGER DEFAULT 0);' +
      'CREATE TABLE products(id INTEGER,slug TEXT,name TEXT,category TEXT,icon TEXT,badge TEXT,img TEXT,"desc" TEXT,comp TEXT,active INTEGER,archived_at TEXT);' +
      'CREATE TABLE product_variants(id INTEGER,product_id INTEGER,weight TEXT,price INTEGER,active INTEGER,sort_order INTEGER);' +
      'CREATE TABLE stock(variant_id INTEGER,point_id TEXT,qty INTEGER);' +
      'CREATE TABLE partners(id INTEGER,point_id TEXT,full_name TEXT,active INTEGER,phone TEXT);');
    database.exec("INSERT INTO points VALUES('salon','Dog Style','Красноярск','krsk',1,0),('legacy','Legacy','','krsk',1,1);" +
      "INSERT INTO products VALUES(11,'lung','Лёгкое','treats',NULL,NULL,NULL,'Натуральное','[]',1,NULL);" +
      "INSERT INTO product_variants VALUES(5,11,'50 г',250,1,1);" +
      "INSERT INTO stock VALUES(5,'salon',3);" +
      "INSERT INTO partners VALUES(1,'salon','Грумер',1,'+79130000001');");
    const preview = loadQrPreview(database, 'salon', 'lung');
    assert.equal(preview.product.name, 'Лёгкое');
    assert.equal(preview.product.variants[0].stock.salon, 3);
    assert.equal(preview.partners.length, 1);
    assert.equal(loadQrPreview(database, 'legacy', 'lung'), null);
  } finally { database.close(); }
});

test('multi-product preview returns only requested live variants and shop-specific stock',()=>{
  const {DatabaseSync}=require('node:sqlite'),db=new DatabaseSync(':memory:');
  try{
    db.exec("CREATE TABLE points(id TEXT,name TEXT,addr TEXT,city_id TEXT,active INTEGER,is_hub INTEGER DEFAULT 0);"+
      "CREATE TABLE products(id INTEGER,slug TEXT,name TEXT,active INTEGER,archived_at TEXT);"+
      "CREATE TABLE product_variants(id INTEGER,product_id INTEGER,weight TEXT,price INTEGER,active INTEGER);"+
      "CREATE TABLE stock(variant_id INTEGER,point_id TEXT,qty INTEGER);"+
      "CREATE TABLE partners(id INTEGER,point_id TEXT,full_name TEXT,active INTEGER,phone TEXT);"+
      "INSERT INTO points VALUES('salon','Салон','','krsk',1,0),('closed','Closed','','krsk',0,0),('legacy','Legacy','','krsk',1,1);"+
      "INSERT INTO products VALUES(11,'lung','Лёгкое',1,NULL),(12,'toy','Игрушка',1,NULL),(13,'old','Старый',0,NULL);"+
      "INSERT INTO product_variants VALUES(5,11,'50 г',250,1),(9,12,'1 шт.',300,1),(10,13,'1 шт.',100,1);"+
      "INSERT INTO stock VALUES(5,'salon',3),(5,'other',50),(9,'salon',1);");
    const result=loadQrCartPreview(db,'salon',[5,9,10]);
    assert.equal(result.items.length,2);
    assert.equal(result.items.find(i=>i.variantId===5).available,3);
    assert.equal(result.items.find(i=>i.variantId===9).price,300);
    assert.equal(loadQrCartPreview(db,'salon',[5,5]),null);
    assert.equal(loadQrCartPreview(db,'closed',[5]),null);
    assert.equal(loadQrCartPreview(db,'legacy',[5]),null);
  }finally{db.close();}
});

test('shared live groomer choices preserve owner rules, SQL name order and privacy',()=>{
  const {DatabaseSync}=require('node:sqlite');
  const {readPublicGroomerChoices}=require('./groomer-choices');
  const database=new DatabaseSync(':memory:');
  const reads=[];
  const measured={prepare(sql){reads.push(sql);return database.prepare(sql);}};
  try{
    database.exec("CREATE TABLE partners(id INTEGER,point_id TEXT,full_name TEXT,active INTEGER,phone TEXT);"+
      "CREATE TABLE salon_owners(id INTEGER,point_id TEXT,active INTEGER,phone TEXT,groomer_partner_id INTEGER);"+
      "INSERT INTO partners VALUES(2,'s','Zed',1,'+7 (913) 555-00-01'),(1,'s','Ana',1,'8 (913) 555-00-02'),(3,'s','Hidden',0,'+79135550003'),(4,'other','Other',1,'+79135550001');");
    const read=()=>{reads.length=0;return readPublicGroomerChoices(measured,'s');};
    let result=read();
    assert.deepEqual(result.partners,[{id:1,full_name:'Ana'},{id:2,full_name:'Zed'}]);
    assert.equal(result.default_partner_id,null);
    assert.equal(reads.length,2);
    assert.equal(reads.filter(s=>s.includes('FROM partners')).length,1);
    database.exec("INSERT INTO salon_owners VALUES(1,'s',1,'89135550001',NULL);");
    result=read();
    assert.equal(result.default_partner_id,2);assert.equal(result.default_source,'auto_owner_phone');
    assert.equal(reads.length,2);
    database.exec('UPDATE salon_owners SET groomer_partner_id=1');
    result=read();assert.equal(result.default_partner_id,1);assert.equal(result.default_source,'auto_owner_link');
    database.exec('UPDATE salon_owners SET groomer_partner_id=4');
    result=read();assert.equal(result.default_partner_id,null);assert.equal(result.default_source,null);
    database.exec("UPDATE salon_owners SET groomer_partner_id=NULL;UPDATE partners SET phone='+79135550001' WHERE id=1;");
    assert.equal(read().default_partner_id,null,'ambiguous owner phone cannot select a groomer');
    database.exec('UPDATE partners SET active=0 WHERE id=1');
    result=read();assert.equal(result.default_partner_id,2);assert.equal(result.default_source,'auto_single');
    assert.equal(reads.length,1,'no owner query when only one active groomer');
    database.exec('UPDATE partners SET active=0 WHERE id=2');
    result=read();assert.deepEqual(result,{partners:[],default_partner_id:null,default_source:null});
    assert.equal(reads.length,1);
  }finally{database.close();}
});
