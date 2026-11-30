'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {inspectCheckout,publicCheckoutResult,createCheckoutHealthProbe}=require('./checkout-health');
const {createBoundedProbe,readCheckoutHealth}=require('./health-probe-runner');

function seed(database){
  database.exec("CREATE TABLE points(id TEXT PRIMARY KEY,name TEXT,addr TEXT,city_id TEXT,active INTEGER,is_hub INTEGER);"+
    "CREATE TABLE products(id INTEGER PRIMARY KEY,slug TEXT,name TEXT,active INTEGER,archived_at TEXT);"+
    "CREATE TABLE product_variants(id INTEGER PRIMARY KEY,product_id INTEGER,weight TEXT,price INTEGER,active INTEGER);"+
    "CREATE TABLE stock(variant_id INTEGER,point_id TEXT,qty INTEGER,PRIMARY KEY(variant_id,point_id));"+
    "CREATE TABLE partners(id INTEGER,point_id TEXT,full_name TEXT,active INTEGER);"+
    "INSERT INTO points VALUES('shop','Private shop name','','krsk',1,0),('hub','Hub','','krsk',1,1),('closed','Closed','','krsk',0,0);"+
    "INSERT INTO products VALUES(1,'sample','Private product name',1,NULL),(2,'archived','Archived',1,'2026-01-01');"+
    "INSERT INTO product_variants VALUES(11,1,'50 g',257,1),(12,2,'100 g',300,1),(13,1,'25 g',100,0);"+
    "INSERT INTO stock VALUES(11,'shop',3),(11,'hub',5),(11,'closed',5),(12,'shop',5),(13,'shop',5);"+
    "INSERT INTO partners VALUES(1,'shop','Private partner name',1)");
}
function withDb(fn){
  const database=new DatabaseSync(':memory:');
  try{seed(database);return fn(database);}finally{database.close();}
}
test('real QR cart and authoritative price/receipt calculation are checked without writes or leaked data',()=>{
  withDb(database=>{
    const before=database.prepare('SELECT total_changes() n').get().n;
    assert.deepEqual(inspectCheckout(database),{status:'ok',code:'ok'});
    assert.equal(database.prepare("SELECT qty FROM stock WHERE point_id='shop' AND variant_id=11").get().qty,3);
    assert.equal(database.prepare('SELECT total_changes() n').get().n,before);
    assert.equal(Object.keys(require.cache).some(file=>file.endsWith('/server/db.js')),false);
  });
});
test('inactive, archived and warehouse stock cannot mask the lack of a valid sample',()=>{
  withDb(database=>{
    database.exec("UPDATE stock SET qty=0 WHERE point_id='shop' AND variant_id=11");
    assert.deepEqual(inspectCheckout(database),{status:'unverified',code:'no_stock'});
  });
});
test('invalid live price is detected rather than excluded from sample selection',()=>{
  withDb(database=>{
    database.exec('UPDATE product_variants SET price=0 WHERE id=11');
    assert.deepEqual(inspectCheckout(database),{status:'degraded',code:'invalid_price'});
  });
});
test('read-only worker checks a genuine SQLite file without changing it or initializing application data',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hm-checkout-health-'));
  const filename=path.join(directory,'sample.db');
  try{
    const database=new DatabaseSync(filename);seed(database);database.close();
    const before=fs.readFileSync(filename);
    const probe=createBoundedProbe(()=>readCheckoutHealth(filename));
    const result=await probe();
    assert.equal(result.failed,false);
    assert.deepEqual(result.value,{status:'ok',code:'ok'});
    assert.deepEqual(fs.readFileSync(filename),before);
    const missing=path.join(directory,'missing.db');
    const invalid=await createBoundedProbe(()=>readCheckoutHealth(missing))();
    assert.equal(invalid.failed,true);
    assert.equal(fs.existsSync(missing),false);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
test('requests share one probe, have a short cache, and check payment configuration without exposing credentials',async()=>{
  let t=1000,calls=0,configured=true,release;
  const probe=createCheckoutHealthProbe({
    run:()=>{calls++;return calls===1?new Promise(r=>{release=r;}):{status:'ok',code:'ok'};},
    isPaymentConfigured:()=>configured,now:()=>t,
  });
  const a=probe(),b=probe();
  await new Promise(r=>setImmediate(r));
  assert.equal(calls,1);
  release({status:'ok',code:'ok',secret:'must not leak'});
  assert.deepEqual(await a,{status:'ok',code:'ok'});
  assert.deepEqual(await b,{status:'ok',code:'ok'});
  await probe();assert.equal(calls,1);
  t+=5001;
  await probe();assert.equal(calls,2);
  configured=false;
  assert.deepEqual(await probe(),{status:'degraded',code:'payment_not_configured'});
  assert.equal(calls,2);
  assert.deepEqual(publicCheckoutResult({status:'degraded',code:'SECRET'}),{status:'degraded',code:'db_read_error'});
});
test('a stuck checkout diagnostic times out and never starts another worker until it ends',async()=>{
  let t=1000,calls=0,release;
  const probe=createCheckoutHealthProbe({
    run:()=>{calls++;return calls===1?new Promise(r=>{release=r;}):{status:'ok',code:'ok'};},
    isPaymentConfigured:()=>true,now:()=>t,timeoutMs:20,
  });
  assert.deepEqual(await probe(),{status:'degraded',code:'timeout'});
  t+=5001;
  assert.deepEqual(await probe(),{status:'degraded',code:'timeout'});
  assert.equal(calls,1);
  release({status:'ok',code:'ok'});
  await new Promise(r=>setImmediate(r));
  t+=5001;
  assert.deepEqual(await probe(),{status:'ok',code:'ok'});
  assert.equal(calls,2);
});
