'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-db-indexes-'));
const db=require('./db');

test('point, paid-order and stock lookups have usable SQLite indexes',()=>{
  const cases=[
    ['idx_orders_status_created',"SELECT id FROM orders INDEXED BY idx_orders_status_created WHERE status='paid' AND created_at>='2026-11-01'"],
    ['idx_orders_point_status_created',"SELECT id FROM orders INDEXED BY idx_orders_point_status_created WHERE point_id='x' AND status='paid'"],
    ['idx_order_items_order','SELECT id FROM order_items INDEXED BY idx_order_items_order WHERE order_id=1'],
    ['idx_stock_point_variant',"SELECT qty FROM stock INDEXED BY idx_stock_point_variant WHERE point_id='x'"],
    ['idx_partner_lead_notes_lead_latest',
      'SELECT id,note FROM partner_lead_notes INDEXED BY idx_partner_lead_notes_lead_latest WHERE lead_id=1 ORDER BY id DESC LIMIT 1'],
  ];
  for(const [index,sql] of cases){
    const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all();
    assert.ok(plan.some(step=>String(step.detail).includes(index)),
      index+' must be available for targeted queries: '+JSON.stringify(plan));
  }
});

test('expired reservation cleanup reads bounded ID pages, without client data',()=>{
  const {listExpiredActiveReservationsBatch}=require('./reservations');
  const insert=db.prepare(
    'INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,subtotal,total,'+
    'payment_method,status,reservation_status,reservation_expires_at,yookassa_payment_id) '+
    'VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  for(let i=1;i<=25;i++)insert.run(
    'CLEANUP-TEST-'+i,'Тест','79000000000','Тестовая точка',250,250,
    'yookassa','pending','active','2000-01-01 00:00:00','payment-'+i
  );
  insert.run('CLEANUP-TEST-FUTURE','Тест','79000000000','Тестовая точка',250,250,
    'yookassa','pending','active','2999-01-01 00:00:00','payment-future');
  insert.run('CLEANUP-TEST-PAID','Тест','79000000000','Тестовая точка',250,250,
    'yookassa','paid','consumed','2000-01-01 00:00:00','payment-paid');

  const pages=[];
  let afterId=0;
  for(let i=0;i<4;i++){
    const page=listExpiredActiveReservationsBatch(afterId,8);
    pages.push(page);
    if(page.length)afterId=page.at(-1).id;
  }
  assert.deepEqual(pages.map(page=>page.length),[8,8,8,1]);
  assert.equal(listExpiredActiveReservationsBatch(afterId,8).length,0);
  assert.deepEqual(
    pages.flat().map(row=>row.order_code),
    Array.from({length:25},(_,i)=>'CLEANUP-TEST-'+(i+1))
  );
  assert.deepEqual(Object.keys(pages[0][0]).sort(),['id','order_code','yookassa_payment_id']);
  assert.equal(listExpiredActiveReservationsBatch(0,999).length,20,
    'SQL batch size is clamped to at most 20');
  const explain=db.prepare(
    "EXPLAIN QUERY PLAN SELECT id,order_code,yookassa_payment_id FROM orders "+
    "INDEXED BY idx_orders_pending_reservation_cleanup WHERE status='pending' "+
    "AND reservation_status='active' AND reservation_expires_at IS NOT NULL "+
    "AND reservation_expires_at <= datetime('now') AND id > ? ORDER BY id LIMIT ?"
  ).all(0,8);
  assert.ok(explain.some(step=>String(step.detail).includes('idx_orders_pending_reservation_cleanup')),
    'The paged cleanup must use the partial ID index');
});

test('unforced payout lookups use recipient, rate and ledger-item indexes',()=>{
  const cases=[
    ['idx_orders_partner_status_created',`SELECT o.id,o.total,o.created_at
      FROM orders o JOIN partners p ON p.id=o.partner_id
      LEFT JOIN partner_payout_items pi ON pi.order_id=o.id
      WHERE o.partner_id=? AND o.status='paid' AND pi.id IS NULL
      ORDER BY o.created_at,o.id`,[1]],
    ['idx_manager_points_rate_lookup',`SELECT mp.commission_rate FROM manager_points mp
      WHERE mp.point_id=? AND mp.manager_id=? ORDER BY mp.active DESC,mp.id DESC LIMIT 1`,['point',1]],
    ['idx_points_manager','SELECT id FROM points WHERE manager_id=? ORDER BY id',[1]],
    ...['partner_payout_items','owner_payout_items','manager_commission_payout_items']
      .map(table=>['idx_'+table+'_payout','SELECT * FROM '+table+' WHERE payout_id=? ORDER BY id',[1]])
  ];
  for(const [index,sql,params] of cases){
    const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all(...params);
    assert.ok(plan.some(row=>row.detail.includes(index)),JSON.stringify({index,plan}));
    assert.ok(!plan.some(row=>row.detail.includes('USE TEMP B-TREE')),JSON.stringify(plan));
  }
});


test('QR event retries do not execute INSERT or advance the sequence, and report attribution uses targeted indexes',async()=>{
  const {registerQrAnalyticsRoutes}=require('./routes-qr-analytics');
  const {Router}=require('./http-utils');
  const {signToken}=require('./auth');
  const router=new Router();
  registerQrAnalyticsRoutes(router);
  const point='qr-index-test-point';
  db.prepare('INSERT INTO points(id,name,addr,icon,active) VALUES(?,?,?,?,1)').run(point,'QR test','Address','P');
  const product=db.prepare("INSERT INTO products(slug,name,category,icon,desc,comp,active) VALUES(?,?,'treats','P','Test','[]',1)");
  const p1=Number(product.run('qr-index-product-1','Product 1').lastInsertRowid);
  const p2=Number(product.run('qr-index-product-2','Product 2').lastInsertRowid);
  const variant=db.prepare('INSERT INTO product_variants(product_id,weight,price) VALUES(?,?,?)');
  const v1=Number(variant.run(p1,'50 г',250).lastInsertRowid);
  const v2=Number(variant.run(p2,'50 г',250).lastInsertRowid);
  const insertOrder=db.prepare(`INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,subtotal,total,payment_method,status,refund_status)
    VALUES(?,?,?,?,?,500,500,'sbp',?,?)`);
  const item=db.prepare('INSERT INTO order_items(order_id,variant_id,name,weight,price,qty) VALUES(?,?,?,?,250,1)');
  const order=(code,status='paid',refund='none')=>{
    const id=Number(insertOrder.run(code,'Test','79130000000','QR test',point,status,refund).lastInsertRowid);
    item.run(id,v1,'Product 1','50 г');item.run(id,v2,'Product 2','50 г');return id;
  };
  order('TG-qr-index-paid');order('TG-qr-index-refund','paid','refunded');order('TG-qr-index-pending','pending');
  order('TG-qr-index-retry');
  const headers={authorization:'Bearer '+signToken({role:'admin',id:1})};
  async function api(method,url,body={},query={},authorized=false){
    const res={status:0,writeHead(status){this.status=status;return this;},end(raw){this.body=JSON.parse(raw);}};
    const match=router.match(method,url);
    assert.ok(match);
    await match.handler({headers:authorized?headers:{}},res,{body,query,params:match.params});
    return res;
  }
  const visit='qr-index-visit-123';
  function event(type,product_id=p1,order_code=null,visit_id=visit){
    return api('POST','/api/qr-analytics/event',{point_id:point,product_id,event_type:type,visit_id,order_code});
  }
  assert.equal((await event('open')).status,200);
  const sequence=()=>db.prepare("SELECT seq FROM sqlite_sequence WHERE name='qr_funnel_events'").get().seq;
  const before=sequence();
  const original=db.prepare,reads=[];
  db.prepare=function(sql){reads.push(String(sql));return original.call(this,sql);};
  try{
    for(let i=0;i<20;i++)assert.equal((await event('open')).status,200);
    assert.equal(reads.length,0,'neither dedup nor eligibility reads may use the main SQLite connection');
  }finally{db.prepare=original;}
  assert.equal(sequence(),before);
  assert.equal((await event('open',p2)).status,200);
  assert.equal((await event('checkout')).status,200);
  assert.equal((await event('checkout')).status,200);
  assert.equal((await event('payment_created')).status,400);
  assert.equal((await event('payment_created',p1,'TG-does-not-exist')).status,404);
  assert.equal((await event('payment_created',p1,'TG-qr-index-paid')).status,200);
  assert.equal((await event('payment_created',p2,'TG-qr-index-paid')).status,200);
  const paidSequence=sequence();
  assert.equal((await event('payment_created',p1,'TG-qr-index-paid')).status,200);
  assert.equal((await event('payment_created',p1,'TG-does-not-exist')).status,404,'even duplicates must verify the order');
  assert.equal((await event('payment_created',p1,'TG-qr-index-retry')).status,200,'existing visit semantics remain unchanged');
  assert.equal(sequence(),paidSequence);
  assert.equal((await event('payment_created',p1,'TG-qr-index-refund','qr-index-refund-visit')).status,200);
  assert.equal((await event('payment_created',p1,'TG-qr-index-pending','qr-index-pending-visit')).status,200);
  db.prepare('UPDATE products SET active=0 WHERE id=?').run(p1);
  assert.equal((await event('open')).status,404,'repeat events still validate current availability');
  db.prepare('UPDATE products SET active=1 WHERE id=?').run(p1);
  assert.equal((await api('GET','/api/admin/qr-analytics',{}, {days:'7',point})).status,401);
  const report=await api('GET','/api/admin/qr-analytics',{}, {days:'7',point},true);
  assert.equal(report.status,200);
  assert.deepEqual(report.body.points,[{point_id:point,point_name:'QR test',opens:2,visits:1,checkouts:1,payment_requests:4,paid_orders:1,revenue:500}]);
  assert.deepEqual(report.body.totals,{opens:2,visits:1,checkouts:1,paid_orders:1,revenue:500});
  const all=await api('GET','/api/admin/qr-analytics',{}, {days:'7'},true);
  assert.deepEqual(all.body.points.find(p=>p.point_id===point),report.body.points[0]);
  const cases=[
    ['idx_qr_funnel_dedup',"SELECT 1 FROM qr_funnel_events WHERE visit_id=? AND point_id=? AND product_id=? AND event_type=?", [visit,point,p1,'open']],
    ['idx_qr_funnel_payment_order_point_date',"SELECT 1 FROM qr_funnel_events WHERE order_code=? AND event_type='payment_created'",['TG-qr-index-paid']],
    ['idx_qr_funnel_payment_order_point_date',"SELECT 1 FROM qr_funnel_events WHERE order_code=? AND point_id=? AND event_type='payment_created' AND created_at>=? AND created_at<?",['TG-qr-index-paid',point,'2000-01-01','2999-01-01']],
    ['idx_qr_funnel_created_point',"SELECT point_id,COUNT(*) FROM qr_funnel_events WHERE created_at>=? AND created_at<? GROUP BY point_id",['2000-01-01','2999-01-01']]
  ];
  for(const [index,sql,args] of cases){
    const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args);
    assert.ok(plan.some(row=>row.detail.includes(index)),JSON.stringify({index,plan}));
  }
  const {readWeeklyPointStats}=require('./qr-weekly-telegram');
  const weekly=readWeeklyPointStats({startUtc:'2000-01-01 00:00:00',endExclusiveUtc:'2999-01-01 00:00:00'});
  const row=weekly.points.find(p=>p.id===point);
  assert.equal(row.opens,2);assert.equal(row.visits,1);assert.equal(row.payments,3);
  assert.equal(row.paid_orders,1);assert.equal(row.revenue,500);
});


test('payment status and webhook resolve provider IDs through an unforced index, without rewriting legacy rows',()=>{
  const add=db.prepare(`INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,subtotal,total,
    payment_method,status,yookassa_payment_id) VALUES(?,?,?,?,?,?,?,?,?)`);
  db.exec('BEGIN IMMEDIATE');
  try{
    const first=Number(add.run('PAY-LOOKUP-1','Test','79000000000','Point',250,250,'sbp','pending','provider-lookup-1').lastInsertRowid);
    const second=Number(add.run('PAY-LOOKUP-2','Test','79000000000','Point',250,250,'sbp','paid','provider-lookup-2').lastInsertRowid);
    const without=Number(add.run('PAY-LOOKUP-3','Test','79000000000','Point',250,250,'sbp','pending',null).lastInsertRowid);
    // An old database may contain duplicate payment IDs. A performance-only
    // migration must not reject them or rewrite them at startup.
    const duplicate=Number(add.run('PAY-LOOKUP-4','Test','79000000000','Point',250,250,'sbp','paid','provider-lookup-1').lastInsertRowid);
    const sql='SELECT * FROM orders WHERE yookassa_payment_id = ?';
    const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all('provider-lookup-1');
    assert.ok(plan.some(row=>row.detail.includes('SEARCH')&&row.detail.includes('idx_orders_yookassa_payment_lookup')),JSON.stringify(plan));
    assert.deepEqual(db.prepare(sql).all('provider-lookup-1').map(row=>row.id),[first,duplicate]);
    assert.equal(db.prepare(sql).get('provider-lookup-2').id,second);
    assert.equal(db.prepare(sql).get('provider-not-found'),undefined);
    assert.equal(db.prepare(sql).get(null),undefined);
    db.prepare('UPDATE orders SET yookassa_payment_id=? WHERE id=?').run('provider-attached-later',without);
    assert.equal(db.prepare(sql).get('provider-attached-later').id,without);
    db.prepare('UPDATE orders SET yookassa_payment_id=NULL WHERE id=?').run(without);
    assert.equal(db.prepare(sql).get('provider-attached-later'),undefined);
  }finally{db.exec('ROLLBACK');}
});

test('manual Telegram login and MAX contact lookup use narrow indexes and preserve the latest eligible token',()=>{
  const tg=db.prepare(`INSERT INTO telegram_login_tokens(token,phone,role,code,verified,expires_at)
    VALUES(?,?,?,?,?,?)`);
  const max=db.prepare(`INSERT INTO max_login_tokens(token,phone,role,chat_id,verified,expires_at)
    VALUES(?,?,?,?,?,?)`);
  const valid='2999-01-01 00:00:00',expired='2000-01-01 00:00:00';
  const phone='79000004404',chat='4404001',code='4404';
  db.exec('BEGIN IMMEDIATE');
  try{
    for(const role of ['customer','partner','manager']){
      const prefix='INDEX-TG-'+role;
      tg.run(prefix+'-older',phone,role,code,1,valid);
      const latest=Number(tg.run(prefix+'-latest',phone,role,code,1,valid).lastInsertRowid);
      tg.run(prefix+'-expired',phone,role,code,1,expired);
      tg.run(prefix+'-unverified',phone,role,code,0,valid);
      tg.run(prefix+'-wrong-code',phone,role,'9999',1,valid);
      tg.run(prefix+'-wrong-phone','79000004405',role,code,1,valid);
      const sql=`SELECT * FROM telegram_login_tokens
        WHERE phone = ? AND code = ? AND verified = 1 AND role = '${role}' AND expires_at > datetime('now')
        ORDER BY id DESC LIMIT 1`;
      const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all(phone,code);
      assert.ok(plan.some(row=>row.detail.includes('SEARCH')&&row.detail.includes('idx_telegram_login_verified_phone_code_role')),JSON.stringify(plan));
      assert.ok(!plan.some(row=>row.detail.includes('USE TEMP B-TREE')),JSON.stringify(plan));
      assert.equal(db.prepare(sql).get(phone,code).id,latest);
      assert.equal(db.prepare(sql).get(phone,'0000'),undefined);
    }
    max.run('INDEX-MAX-old',phone,'customer',chat,0,valid);
    const newest=Number(max.run('INDEX-MAX-latest',phone,'partner_login',chat,0,valid).lastInsertRowid);
    max.run('INDEX-MAX-expired',phone,'customer',chat,0,expired);
    max.run('INDEX-MAX-verified',phone,'customer',chat,1,valid);
    max.run('INDEX-MAX-other-chat',phone,'customer','4404002',0,valid);
    max.run('INDEX-MAX-unbound',phone,'customer',null,0,valid);
    const sql=`SELECT * FROM max_login_tokens
      WHERE chat_id = ? AND verified = 0 AND datetime(expires_at) > datetime('now')
      ORDER BY id DESC LIMIT 1`;
    const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all(chat);
    assert.ok(plan.some(row=>row.detail.includes('SEARCH')&&row.detail.includes('idx_max_login_pending_chat')),JSON.stringify(plan));
    assert.ok(!plan.some(row=>row.detail.includes('USE TEMP B-TREE')),JSON.stringify(plan));
    assert.equal(db.prepare(sql).get(chat).id,newest);
    db.prepare('UPDATE max_login_tokens SET verified=1 WHERE id=?').run(newest);
    assert.equal(db.prepare(sql).get(chat).token,'INDEX-MAX-old');
    assert.equal(db.prepare(sql).get('unknown-chat'),undefined);
  }finally{db.exec('ROLLBACK');}
});

test('QR analytics waits on a worker under a real SQLite write lock, not on the HTTP event loop',async()=>{
  const {registerQrAnalyticsRoutes}=require('./routes-qr-analytics');
  const {Router}=require('./http-utils');
  const {createDiagnosticWriter}=require('./miniapp-diagnostic-writer');
  const writer=createDiagnosticWriter(db.DB_PATH,{delayMs:0});
  const router=new Router();
  registerQrAnalyticsRoutes(router,{enqueue:writer.enqueueQrEvent});
  const point='qr-index-test-point';
  const product=Number(db.prepare("SELECT id FROM products WHERE slug='qr-index-product-1'").get().id);
  const event={point_id:point,product_id:product,event_type:'open',visit_id:'qr-worker-lock-visit-20261217'};
  const res={status:0,writeHead(status){this.status=status;},end(raw){this.body=JSON.parse(raw);}};
  const handle=router.match('POST','/api/qr-analytics/event').handler;
  let completed=false,timerRan=false;
  db.exec('BEGIN IMMEDIATE');
  try{
    const pending=handle({},res,{body:event}).then(()=>{completed=true;});
    await new Promise(resolve=>setTimeout(resolve,200));
    timerRan=true;
    assert.equal(completed,false,'analytics must not report success before the locked write commits');
    db.exec('ROLLBACK');
    await pending;
    assert.equal(timerRan,true);
    assert.equal(res.status,200);
    assert.equal(writer.snapshot().qr_events.inserted_events,1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM qr_funnel_events WHERE visit_id=?').get(event.visit_id).n,1);
  }finally{if(db.isTransaction)db.exec('ROLLBACK');}
});

test('sample QR preserves redirects and exact scan counts without using the main SQLite connection',async()=>{
  const {registerSampleQrRoutes}=require('./routes-sample-qr');
  const {Router}=require('./http-utils');
  const {createDiagnosticWriter}=require('./miniapp-diagnostic-writer');
  const writer=createDiagnosticWriter(db.DB_PATH,{delayMs:0});
  const router=new Router();
  registerSampleQrRoutes(router,{enqueue:writer.enqueueSampleScan});
  const point='sample-worker-test';
  const insert=db.prepare('INSERT INTO points(id,name,addr,icon,active,is_hub) VALUES(?,?,?,?,?,?)');
  insert.run(point,'Sample point','Address','P',1,0);
  insert.run(point+'-inactive','Inactive point','Address','P',0,0);
  insert.run(point+'-hub','Hub','Address','P',1,1);
  const city=db.prepare('SELECT city_id FROM points WHERE id=?').get(point).city_id;
  async function scan(id){
    const res={status:0,headers:{},writeHead(status,headers){this.status=status;this.headers=headers;},
      end(raw){this.body=raw?JSON.parse(raw):null;}};
    await router.match('GET','/api/sample-qr/scan').handler({},res,{query:{point:id}});
    return res;
  }
  const original=db.prepare;
  db.prepare=function(){throw Error('sample scan must not access the main database connection');};
  try{
    for(const result of await Promise.all([scan(point),scan(point)])){
      assert.equal(result.status,302);
      const url=new URL(result.headers.Location,'https://test.local');
      assert.equal(url.pathname,'/purchase-guide.html');
      assert.equal(url.searchParams.get('ref'),point);
      assert.equal(url.searchParams.get('sample'),'1');
      assert.equal(url.searchParams.get('city'),city||null);
      assert.equal(result.headers['Cache-Control'],'no-store, private');
    }
    for(const id of [point+'-inactive',point+'-hub','not-a-point'])
      assert.equal((await scan(id)).status,404);
    assert.equal((await scan('../invalid')).status,400);
  }finally{db.prepare=original;}
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sample_qr_scans WHERE point_id=?').get(point).n,2);
  assert.equal(writer.snapshot().sample_scans.invalid_events,3);

  let done=false;
  db.exec('BEGIN IMMEDIATE');
  try{
    const pending=scan(point).then(result=>{done=true;return result;});
    await new Promise(resolve=>setTimeout(resolve,200));
    assert.equal(done,false,'the timer must run while the worker waits on the write lock');
    db.exec('ROLLBACK');
    assert.equal((await pending).status,302);
  }finally{if(db.isTransaction)db.exec('ROLLBACK');}
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sample_qr_scans WHERE point_id=?').get(point).n,3);
  assert.equal(writer.snapshot().sample_scans.inserted_events,3);
});


test('QR bursts use one atomic INSERT, retain validation, exact dedup and first-order attribution',()=>{
  const {writeQrEvents,writeSampleScans}=require('./qr-analytics-write');
  const point='qr-batch-point',inactive='qr-batch-inactive';
  db.prepare('INSERT INTO points(id,name,addr,icon,active) VALUES(?,?,?,?,1)').run(point,'QR batch','Address','P');
  db.prepare('INSERT INTO points(id,name,addr,icon,active) VALUES(?,?,?,?,0)').run(inactive,'Inactive','Address','P');
  const product=Number(db.prepare("INSERT INTO products(slug,name,category,icon,desc,comp,active) VALUES(?,?,'treats','P','Test','[]',1)").run('qr-batch-product','QR batch').lastInsertRowid);
  const variant=Number(db.prepare('INSERT INTO product_variants(product_id,weight,price) VALUES(?,?,?)').run(product,'50 g',250).lastInsertRowid);
  const order=Number(db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,subtotal,total,payment_method,status) VALUES(?,?,?,?,?,250,250,'sbp','paid')").run('TG-qr-batch-paid','Test','79130000000','QR batch',point).lastInsertRowid);
  db.prepare('INSERT INTO order_items(order_id,variant_id,name,weight,price,qty) VALUES(?,?,?,?,250,1)').run(order,variant,'QR batch','50 g');
  const writes=[];
  const observed={prepare(sql){if(/\bINSERT(?: OR IGNORE)? INTO (?:qr_funnel_events|sample_qr_scans)/i.test(sql))writes.push(sql);return db.prepare(sql);}};
  const base={pointId:point,productId:product,visitId:'qr-batch-visit-123',orderCode:null};
  const ev=(eventType,overrides={})=>({...base,eventType,...overrides});
  const seq=()=>Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='qr_funnel_events'").get()?.seq||0);
  const before=seq();
  const events=[ev('open'),ev('open'),ev('checkout'),ev('payment_created',{orderCode:'TG-qr-batch-paid'}),
    ev('payment_created',{orderCode:'TG-does-not-exist'}),ev('payment_created',{orderCode:'TG-qr-batch-paid'}),
    ev('open',{pointId:inactive}),ev('payment_created',{visitId:'qr-batch-visit-456'})];
  assert.deepEqual(writeQrEvents(observed,events),['inserted','duplicate','inserted','inserted','order_missing','duplicate','unavailable','order_required']);
  assert.equal(writes.length,1);
  assert.equal(seq(),before+3);
  assert.equal(db.prepare("SELECT order_code FROM qr_funnel_events WHERE visit_id=? AND event_type='payment_created'").get(base.visitId).order_code,'TG-qr-batch-paid');
  assert.deepEqual(writeQrEvents(observed,events),['duplicate','duplicate','duplicate','duplicate','order_missing','duplicate','unavailable','order_required']);
  assert.equal(writes.length,1,'confirmed duplicates never execute INSERT');
  assert.equal(seq(),before+3);
  const scans=[{pointId:point},{pointId:point},{pointId:inactive},{pointId:point}];
  const saved=writeSampleScans(observed,scans);
  assert.deepEqual(saved.map(x=>x?.id||null),[point,point,null,point]);
  assert.equal(writes.length,2,'three valid scans share one INSERT');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sample_qr_scans WHERE point_id=?').get(point).n,3);
  db.exec("CREATE TEMP TRIGGER qr_batch_test_abort BEFORE INSERT ON sample_qr_scans WHEN NEW.point_id='qr-batch-point' BEGIN SELECT RAISE(ABORT,'test write failed'); END");
  try{
    assert.throws(()=>writeSampleScans(observed,scans),/test write failed/);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sample_qr_scans WHERE point_id=?').get(point).n,3);
  }finally{db.exec('DROP TRIGGER qr_batch_test_abort');}
});
