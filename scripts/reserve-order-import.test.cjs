'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {initializeRecovery}=require('../server/order-recovery');
const {previewReserveImport,importReserveOrder}=require('../server/reserve-order-import');
const paymentId='12345678-0000-4000-8000-0123456789ab';
const admin={id:1,login:'operator'};
function setup(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE admins(id INTEGER PRIMARY KEY,active INTEGER,role TEXT);"+
    "INSERT INTO admins VALUES(1,1,'super');"+
    "CREATE TABLE points(id TEXT PRIMARY KEY,name TEXT,addr TEXT);INSERT INTO points VALUES('OWN-123','Salon','Address');"+
    "CREATE TABLE partners(id INTEGER PRIMARY KEY,full_name TEXT,point_id TEXT,commission_rate REAL);INSERT INTO partners VALUES(11,'Groomer','OWN-123',0.2);"+
    "CREATE TABLE products(id INTEGER PRIMARY KEY,name TEXT);INSERT INTO products VALUES(1,'Treat');"+
    "CREATE TABLE product_variants(id INTEGER PRIMARY KEY,product_id INTEGER,weight TEXT);INSERT INTO product_variants VALUES(10,1,'20 g');"+
    "CREATE TABLE stock(point_id TEXT,variant_id INTEGER,qty INTEGER,PRIMARY KEY(point_id,variant_id));INSERT INTO stock VALUES('OWN-123',10,5);"+
    "CREATE TABLE orders(id INTEGER PRIMARY KEY,order_code TEXT UNIQUE,display_number TEXT,customer_name TEXT NOT NULL,customer_phone TEXT NOT NULL,pickup_point TEXT,point_id TEXT,partner_id INTEGER,partner_name TEXT,subtotal INTEGER,discount INTEGER,total INTEGER,payment_method TEXT,commission_rate REAL,is_partner_self_order INTEGER,bones_used INTEGER,status TEXT,reservation_status TEXT,inventory_source_type TEXT,inventory_source_id TEXT,yookassa_payment_id TEXT,created_at TEXT,comment TEXT);"+
    "CREATE TABLE order_items(order_id INTEGER,variant_id INTEGER,name TEXT,weight TEXT,price INTEGER,qty INTEGER);");
  initializeRecovery(db);
  const payment={id:paymentId,test:false,paid:true,status:'succeeded',recipient:{account_id:'1409606'},
    amount:{currency:'RUB',value:'90.00'},created_at:'2025-01-01T12:00:00Z',receipt_registration:'succeeded',
    metadata:{source:'hvostmarket_emergency_v2',emergency_order:'EM-'+'a'.repeat(32),point_id:'OWN-123',partner_id:'11',
      advisor_source:'auto_owner_link',items:'[["10",2,4500]]',catalog_version:'b'.repeat(24)}};
  let calls=0;
  const gateway={isConfigured:()=>true,getPayment:async id=>{assert.equal(id,paymentId);calls++;return payment;}};
  const preview=()=>previewReserveImport(db,gateway,paymentId);
  const request=p=>({payment_id:paymentId,fingerprint:p.fingerprint,inventory_mode:'deduct',commission_percent:15});
  const apply=b=>importReserveOrder(db,gateway,b,admin);
  const stock=()=>db.prepare('SELECT qty FROM stock').get().qty;
  const count=table=>db.prepare('SELECT COUNT(*) AS n FROM '+table).get().n;
  return {db,payment,preview,request,apply,stock,count,calls:()=>calls};
}
test('verified reserve import preserves historical amount and rate, no phone, atomic stock and audit, duplicate rejected',async t=>{
  const f=setup(t),p=await f.preview();
  assert.equal(p.read_only,true);assert.equal(p.total,90);assert.equal(p.items[0].price,45);
  assert.equal(p.partner.commission_rate,0.2);assert.equal(f.count('orders'),0);assert.equal(f.stock(),5);
  const r=await f.apply(f.request(p));
  assert.equal(r.total,90);assert.equal(r.display_number,'ХМ-00001');assert.equal(f.stock(),3);
  assert.equal(f.count('order_items'),1);assert.equal(f.count('order_recovery_log'),1);
  const row=f.db.prepare('SELECT * FROM orders').get();
  assert.equal(row.customer_phone,'');assert.equal(row.commission_rate,0.15);assert.equal(row.partner_id,11);
  assert.equal(row.status,'paid');assert.equal(row.reservation_status,'consumed');
  assert.equal(row.yookassa_payment_id,paymentId);assert.equal(f.calls(),2);
  await assert.rejects(f.apply(f.request(p)),/уже/);assert.equal(f.stock(),3);
  f.db.exec('DELETE FROM orders');
  await assert.rejects(f.preview(),/уже/);assert.equal(f.count('order_recovery_log'),1);
});
test('stale preview, insufficient stock and audit-write failure leave no partial accounting',async t=>{
  const f=setup(t),p=await f.preview();
  f.db.exec('UPDATE stock SET qty=1');
  await assert.rejects(f.apply(f.request(p)),/изменились/);
  const low=await f.preview();
  assert.equal(low.stock_sufficient,false);
  await assert.rejects(f.apply(f.request(low)),/Недостаточно/);
  assert.equal(f.count('orders'),0);assert.equal(f.stock(),1);
  f.db.exec("UPDATE stock SET qty=5; CREATE TRIGGER reject_audit BEFORE INSERT ON order_recovery_log BEGIN SELECT RAISE(ABORT,'audit failure'); END;");
  await assert.rejects(f.apply(f.request(await f.preview())),/audit failure/);
  assert.equal(f.count('orders'),0);assert.equal(f.count('order_items'),0);assert.equal(f.stock(),5);
});
test('already accounted stock unchanged; test, refund, wrong merchant and mismatched point denied',async t=>{
  const f=setup(t);
  f.payment.test=true;await assert.rejects(f.preview());f.payment.test=false;
  f.payment.refunded_amount={currency:'RUB',value:'90.00'};await assert.rejects(f.preview());delete f.payment.refunded_amount;
  f.payment.recipient.account_id='other';await assert.rejects(f.preview());f.payment.recipient.account_id='1409606';
  f.db.exec("UPDATE partners SET point_id='other'");await assert.rejects(f.preview(),/не связан/);
  f.db.exec("UPDATE partners SET point_id='OWN-123'; UPDATE stock SET qty=0");
  const p=await f.preview();
  f.db.exec("UPDATE admins SET active=0");
  await assert.rejects(f.apply({...f.request(p),inventory_mode:'already_accounted'}),/Доступ/);
  f.db.exec("UPDATE admins SET active=1");
  await f.apply({...f.request(p),inventory_mode:'already_accounted'});
  assert.equal(f.stock(),0);assert.equal(f.count('orders'),1);
});
test('no advisor cannot receive commission and only exact source is accepted',async t=>{
  const f=setup(t);f.payment.metadata.partner_id='';f.payment.metadata.advisor_source='self';
  const p=await f.preview();
  await assert.rejects(f.apply(f.request(p)),/комиссия/);
  await f.apply({...f.request(p),commission_percent:0});
  assert.equal(f.db.prepare('SELECT commission_rate FROM orders').get().commission_rate,0);
});

test('unattributed legacy sale requires explicit confirmation and never pays a guessed advisor',async t=>{
  const f=setup(t);
  delete f.payment.metadata.partner_id;
  delete f.payment.metadata.advisor_source;
  const p=await f.preview();
  assert.equal(p.partner,null);
  assert.equal(p.advisor_source,null);
  assert.equal(p.attribution_needs_review,true);
  assert.equal(f.count('orders'),0);
  assert.equal(f.stock(),5);
  const request={...f.request(p),commission_percent:0};
  await assert.rejects(f.apply(request),/Подтвердите импорт/);
  await assert.rejects(f.apply({...request,confirm_unattributed:false}),/Подтвердите импорт/);
  await assert.rejects(f.apply({...request,confirm_unattributed:true,commission_percent:15}),/комиссия/);
  assert.equal(f.count('orders'),0);
  assert.equal(f.stock(),5);
  await f.apply({...request,confirm_unattributed:true});
  const row=f.db.prepare('SELECT * FROM orders').get();
  assert.equal(row.partner_id,null);
  assert.equal(row.commission_rate,0);
  assert.equal(f.stock(),3);
  const log=f.db.prepare('SELECT * FROM order_recovery_log').get();
  const snapshot=JSON.parse(log.snapshot);
  assert.equal(snapshot.confirmed_unattributed,true);
  assert.equal(snapshot.preview.attribution_needs_review,true);
  assert.equal(snapshot.preview.advisor_source,null);
  await assert.rejects(f.apply({...request,confirm_unattributed:true}),/уже/);
  assert.equal(f.stock(),3);
});
test('unknown advisor source without recipient is flagged, not automatically assigned; explicit self selection is unchanged',async t=>{
  const f=setup(t);f.payment.metadata.partner_id='';f.payment.metadata.advisor_source='legacy_auto';
  const p=await f.preview();assert.equal(p.attribution_needs_review,true);assert.equal(p.partner,null);
  f.payment.metadata.advisor_source='self';
  const self=await f.preview();assert.equal(self.attribution_needs_review,false);
  await assert.rejects(f.apply({...f.request(self),commission_percent:0,confirm_unattributed:true}),/неприменимо/);
  f.payment.metadata.partner_id='11';f.payment.metadata.advisor_source='unknown';
  await assert.rejects(f.preview(),/Неизвестный источник/);
});
