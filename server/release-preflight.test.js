'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {DatabaseSync}=require('node:sqlite');
const {inspect,readOrders,createActivity,evaluate,createPreflight,MAX_BACKUP_AGE}=require('./release-preflight');
const now=Date.parse('2026-12-28T05:30:00Z');
const empty={pending:0,active_reservations:0,attached_pending:0,unattached_pending:0,expired_reservations:0};
const green={started:now-50,now,counts:empty,before:{revision:1,count:0},after:{revision:1,count:0},
 health:{status:'ok',checks:{database:'ok',storage:'ok'}},checkout:{status:'ok',code:'ok'},
 backup:{configured:true,schedule_known:true,running:false,last_success_at_cached:new Date(now-3600000).toISOString(),last_attempt_at:new Date(now-3600000).toISOString()},
 maintenance:{active:null,backup_waiting:false,render_active:false},fingerprint:'a'.repeat(64)};
test('a fresh zero-order sample is only local evidence, never automatic release permission',()=>{
 const r=evaluate(green);
 a.equal(r.status,'local_checks_clear');a.equal(r.release_allowed,false);
 a.equal(r.advisory_only,true);a.deepEqual(r.counts,empty);a.deepEqual(r.blockers,[]);
 a.ok(r.external_checks_required.includes('reserve_pending_payments'));
 a.ok(r.external_checks_required.includes('candidate_ci_and_release_lock'));
});
test('all missing, active, uncertain and stale conditions block preflight',()=>{
 const cases=[
  [{counts:null},'orders_unconfirmed'],
  [{counts:{...empty,pending:1}},'orders_unconfirmed'],
  [{counts:{...empty,pending:1,unattached_pending:1}},'pending_orders'],
  [{counts:{...empty,active_reservations:1,expired_reservations:1}},'active_reservations'],
  [{after:{revision:3,count:0}},'api_activity'],
  [{before:{revision:1,count:1}},'api_activity'],
  [{started:now-10001},'stale_check'],
  [{health:null},'main_unconfirmed'],
  [{checkout:{status:'unverified',code:'no_stock'}},'checkout_unconfirmed'],
  [{backup:null},'backup_unconfirmed'],
  [{backup:{...green.backup,last_success_at_cached:new Date(now-MAX_BACKUP_AGE-1).toISOString()}},'backup_unconfirmed'],
  [{backup:{...green.backup,last_success_at_cached:new Date(now+1).toISOString()}},'backup_unconfirmed'],
  [{backup:{...green.backup,last_attempt_at:new Date(now).toISOString()}},'backup_unconfirmed'],
  [{backup:{...green.backup,running:true}},'maintenance_active_or_unknown'],
  [{maintenance:null},'maintenance_active_or_unknown'],
  [{maintenance:{active:{name:'backup'},backup_waiting:false,render_active:false}},'maintenance_active_or_unknown'],
  [{fingerprint:null},'release_fingerprint_unknown'],
 ];
 for(const [changes,reason] of cases){
  const r=evaluate({...green,...changes});a.equal(r.status,'blocked',reason);
  a.ok(r.blockers.includes(reason),reason);a.equal(r.release_allowed,false);
 }
});
test('read-only aggregate includes expired and unknown reservations and never exposes identities',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-release-preflight-')),source=path.join(dir,'sample.db');
 const db=new DatabaseSync(source);
 try{
  db.exec("CREATE TABLE orders(id INTEGER, status TEXT, reservation_status TEXT, reservation_expires_at TEXT, yookassa_payment_id TEXT,customer_phone TEXT);"+
    "INSERT INTO orders VALUES(1,'pending','active','2000-01-01 00:00:00','one','secret-one'),(2,'pending','active','2999-01-01 00:00:00',NULL,'secret-two'),(3,'pending','none',NULL,'three','secret-three'),(4,'paid','consumed',NULL,'four','secret-four'),(5,'failed','active',NULL,'five','secret-five'),(6,'failed','released',NULL,'six','secret-six');");
  const expected={pending:3,active_reservations:3,attached_pending:2,unattached_pending:1,expired_reservations:2};
  const before=JSON.stringify(db.prepare('SELECT * FROM orders ORDER BY id').all());
  db.exec('PRAGMA query_only=ON');
  a.deepEqual(inspect(db),expected);
  a.deepEqual(await readOrders(source),expected);
  a.equal(JSON.stringify(db.prepare('SELECT * FROM orders ORDER BY id').all()),before);
 }finally{db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('payment and staff mutations, including status reads, are tracked through completion exactly once',()=>{
 const activity=createActivity();
 activity.begin('GET','/api/admin/release-preflight')();
 a.deepEqual(activity.snapshot(),{revision:0,count:0});
 for(const route of ['/api/create-payment','/api/redirect-payment/:orderCode/resume','/api/redirect-payment/:orderCode/retry','/api/yookassa-webhook','/api/max/webhook']){
  const end=activity.begin('POST',route);a.equal(activity.snapshot().count,1);end();end();a.equal(activity.snapshot().count,0);
 }
 const before=activity.snapshot();
 const one=activity.begin('GET','/api/payment-status/:id'),two=activity.begin('GET','/api/order-payment-status/:orderCode');
 a.equal(activity.snapshot().count,2);one();two();
 a.equal(activity.snapshot().revision,before.revision+4);
 const server=fs.readFileSync(path.join(__dirname,'server.js'),'utf8');
 a.match(server,/const finishReleaseActivity=releaseActivity.begin\(req.method,match.routePath\);\s*try \{/);
 a.match(server,/finally \{\s*finishReleaseActivity\(\);/);
});
test('simultaneous checks share one sample; new activity during the read prevents a clear verdict',async()=>{
 const activity=createActivity();let readCount=0,release;
 const check=createPreflight({read:()=>{readCount++;return new Promise(resolve=>{release=resolve;});},
  health:()=>green.health,checkout:()=>green.checkout,backup:()=>green.backup,maintenance:()=>green.maintenance,
  snapshot:activity.snapshot,fingerprint:green.fingerprint,clock:()=>now});
 const p=check(),q=check();
 for(let i=0;i<5&&!release;i++)await new Promise(r=>setImmediate(r));
 a.equal(readCount,1);const finish=activity.begin('POST','/api/create-payment');finish();release(empty);
 const [first,second]=await Promise.all([p,q]);
 a.deepEqual(first,second);a.equal(first.status,'blocked');a.ok(first.blockers.includes('api_activity'));
});
test('database read failure and missing backup evidence never look like an empty queue',async()=>{
 const check=createPreflight({read:()=>Promise.reject(Error('offline')),health:()=>green.health,
  checkout:()=>green.checkout,backup:()=>null,maintenance:()=>green.maintenance,fingerprint:green.fingerprint,clock:()=>now});
 const result=await check();a.equal(result.counts,null);a.equal(result.release_allowed,false);
 a.ok(result.blockers.includes('orders_unconfirmed'));a.ok(result.blockers.includes('backup_unconfirmed'));
});
