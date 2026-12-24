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







