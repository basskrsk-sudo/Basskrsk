'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {initializeReports,generatePeriodReport,enrichReportOrders,snapshotPayout}=require('./payout-reports');

function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`
    CREATE TABLE points(id TEXT PRIMARY KEY,name TEXT,manager_id INTEGER);
    CREATE TABLE partners(id INTEGER PRIMARY KEY,full_name TEXT,partner_code TEXT,point_id TEXT,commission_rate REAL,inn TEXT);
    CREATE TABLE salon_owners(id INTEGER PRIMARY KEY,full_name TEXT,owner_code TEXT,point_id TEXT,commission_rate REAL);
    CREATE TABLE managers(id INTEGER PRIMARY KEY,full_name TEXT,mgr_code TEXT,inn TEXT);
    CREATE TABLE manager_points(id INTEGER PRIMARY KEY,manager_id INTEGER,point_id TEXT,point_name TEXT,commission_rate REAL,bonus_paid INTEGER DEFAULT 0,bonus_manager_amount INTEGER,referred_owner_id INTEGER,referred_owner_amount INTEGER,referred_groomer_id INTEGER,referred_groomer_amount INTEGER,referral_bonus_accrued_at TEXT);
    CREATE TABLE orders(id INTEGER PRIMARY KEY,order_code TEXT UNIQUE,created_at TEXT,total REAL,commission_rate REAL,partner_id INTEGER,point_id TEXT,status TEXT,refund_status TEXT,refunded_amount REAL);
    CREATE TABLE order_items(id INTEGER PRIMARY KEY,order_id INTEGER,name TEXT,weight TEXT,qty INTEGER);
    CREATE INDEX idx_order_items_order ON order_items(order_id);
    CREATE TABLE partner_payouts(id INTEGER PRIMARY KEY,partner_id INTEGER);
    CREATE TABLE owner_payouts(id INTEGER PRIMARY KEY,owner_id INTEGER);
    CREATE TABLE manager_commission_payouts(id INTEGER PRIMARY KEY,manager_id INTEGER);
    CREATE TABLE partner_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER UNIQUE,order_code TEXT,commission_amount REAL);
    CREATE TABLE owner_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER UNIQUE,order_code TEXT,commission_amount REAL);
    CREATE TABLE manager_commission_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER UNIQUE,order_code TEXT,point_name TEXT,point_id TEXT,commission_rate REAL,commission_amount REAL);
    CREATE TABLE manager_launch_bonus_payouts(id INTEGER PRIMARY KEY,manager_point_id INTEGER UNIQUE,manager_id INTEGER,paid_at TEXT,amount INTEGER);
    INSERT INTO points VALUES('a','Live salon',1);
    INSERT INTO partners VALUES(1,'Groomer','P1','a',0.15,'');
    INSERT INTO salon_owners VALUES(1,'Owner','O1','a',0.05);
    INSERT INTO managers VALUES(1,'Manager','M1','');
    INSERT INTO manager_points(id,manager_id,point_id,point_name,commission_rate) VALUES(1,1,'a','Live salon',0.07);
  `);
  initializeReports(db);
  const counters={products:0,dates:0,snapshots:0,maxParameters:0};
  const realPrepare=db.prepare.bind(db);
  const counted={prepare(sql){
    const type=/SELECT\s+o\.order_code,oi\.name/.test(sql)?'products':
      /SELECT\s+order_code,created_at FROM orders/.test(sql)?'dates':
      /SELECT\s+payout_id,snapshot_json FROM payout_reports/.test(sql)?'snapshots':null;
    const stmt=realPrepare(sql);
    if(type)return {all(...args){
      counters[type]++;counters.maxParameters=Math.max(counters.maxParameters,args.length);
      return stmt.all(...args);
    }};
    return stmt;
  }};
  return {db,counted,counters};
}
function insertOrders(db,count){
  const order=db.prepare("INSERT INTO orders VALUES(?,?, '2026-11-15 12:00:00',250,0.15,1,'a','paid','none',0)");
  const item=db.prepare('INSERT INTO order_items(order_id,name,weight,qty) VALUES(?,?,?,?)');
  for(let i=1;i<=count;i++){
    order.run(i,'ORDER-'+i);
    // Empty and multi-item orders must remain correctly grouped and ordered.
    if(i%11!==0){item.run(i,'First '+i,'50g',1);item.run(i,'Second '+i,'100g',2);}
  }
}
function expectedProducts(i){
  return i%11===0?[]:[
    {name:'First '+i,weight:'50g',qty:1},
    {name:'Second '+i,weight:'100g',qty:2},
  ];
}
function plain(x){return JSON.parse(JSON.stringify(x));}

test('270 orders use three indexed product queries per role and preserve every amount and line',t=>{
  const {db,counted,counters}=fixture(t);
  insertOrders(db,270);
  for(const [role,amount] of [['partner',38],['owner',13],['manager',18]]){
    const before=counters.products;
    const report=generatePeriodReport(counted,role,1,'2026-11-01','2026-11-30');
    assert.equal(counters.products-before,3);
    assert.equal(report.items.length,270);
    assert.equal(report.accrued,270*amount);
    assert.equal(report.unpaid,270*amount);
    for(const row of report.items){
      const i=Number(row.order_code.slice(6));
      assert.equal(row.amount,amount);
      assert.deepEqual(plain(row.products),expectedProducts(i));
    }
  }
  assert.ok(counters.maxParameters<=128);
});

test('historic payout snapshots are batched by payout ID and matched by role, order code and frozen amount',t=>{
  const {db,counted,counters}=fixture(t);
  insertOrders(db,270);
  const insert=db.prepare("INSERT INTO payout_reports(role,recipient_id,payout_id,snapshot_json) VALUES(?,1,?,?)");
  const paid=db.prepare("INSERT INTO partner_payout_items(payout_id,order_id,order_code,commission_amount) VALUES(?,?,?,?)");
  const originals=new Map();
  for(let i=1;i<=270;i++){
    const payoutId=i<=260?i:1;
    paid.run(payoutId,i,'ORDER-'+i,38);
    if(!originals.has(payoutId))originals.set(payoutId,[]);
    const rows=originals.get(payoutId);
    rows.push({order_code:'ORDER-'+i,amount:39,base:99999,rate:0.99});
    rows.push({order_code:'ORDER-'+i,amount:'38',base:200+i,rate:0.2,point:'Historic salon',point_id:'old',
      ...(i===1?{refunded_amount:50,original_total:251}:{})});
    rows.push({order_code:'ORDER-'+i,amount:38,base:99999,rate:0.99});
  }
  for(const [id,items] of originals){
    // Missing snapshots keep unknown historical base/rate.
    if(id===260)continue;
    insert.run('partner',id,JSON.stringify({items}));
    if(id===1)insert.run('owner',id,JSON.stringify({items:[{order_code:'ORDER-1',amount:38,base:888,rate:0.88}]}));
  }
  db.exec("UPDATE orders SET total=50000,commission_rate=0.9");
  const r=generatePeriodReport(counted,'partner',1,'2026-11-01','2026-11-30');
  assert.equal(counters.snapshots,3);
  assert.equal(counters.products,3);
  assert.equal(r.accrued,270*38);
  assert.equal(r.already_paid,270*38);
  assert.equal(r.unpaid,0);
  for(const item of r.items){
    const i=Number(item.order_code.slice(6));
    assert.equal(item.amount,38);
    assert.equal(item.base,i===260?null:200+i);
    assert.equal(item.rate,i===260?null:0.2);
    if(i!==260){assert.equal(item.point,'Historic salon');assert.equal(item.point_id,'old');}
    if(i===1){assert.equal(item.refunded_amount,50);assert.equal(item.original_total,251);}
  }
  assert.ok(counters.maxParameters<=129);
});

test('archive enrichment reads only missing fields, batches duplicate codes and keeps frozen values',t=>{
  const {db,counted,counters}=fixture(t);
  insertOrders(db,270);
  const rows=Array.from({length:270},(_,index)=>{
    const i=index+1;
    return {order_code:'ORDER-'+i,amount:7,base:22,rate:0.3,already_paid:true,
      ...(i===1?{date:'frozen-date',products:[{name:'Frozen'}]}:{}),
      ...(i===2?{date:'frozen-date'}:{}),
      ...(i===3?{products:[{name:'Frozen'}]}:{})};
  });
  rows.push({...rows[4]}, {order_code:'missing',amount:99});
  const report={items:rows,accrued:12345};
  const original=JSON.stringify(report);
  const r=enrichReportOrders(counted,report);
  assert.equal(counters.products,3);
  assert.equal(counters.dates,3);
  assert.equal(JSON.stringify(report),original);
  assert.equal(r.accrued,12345);
  assert.equal(r.items[0],rows[0]);
  assert.equal(r.items[1].date,'frozen-date');
  assert.deepEqual(plain(r.items[1].products),expectedProducts(2));
  assert.deepEqual(r.items[2].products,[{name:'Frozen'}]);
  assert.equal(r.items[2].date,'2026-11-15 12:00:00');
  for(let i=4;i<=270;i++){
    assert.deepEqual(plain(r.items[i-1].products),expectedProducts(i));
    assert.equal(r.items[i-1].amount,7);
    assert.equal(r.items[i-1].base,22);
    assert.equal(r.items[i-1].rate,0.3);
    assert.equal(r.items[i-1].already_paid,true);
  }
  assert.deepEqual(plain(r.items[270].products),expectedProducts(5));
  assert.equal(r.items[271].date,null);assert.deepEqual(r.items[271].products,[]);
  // No cross-request caching, including when a previously missing order changes.
  db.prepare("UPDATE order_items SET name='Corrected' WHERE order_id=2 AND qty=1").run();
  assert.equal(enrichReportOrders(counted,{items:[rows[1]]}).items[0].products[0].name,'Corrected');
  const before=JSON.stringify(counters);
  assert.equal(enrichReportOrders(counted,{items:[rows[0]]}).items[0],rows[0]);
  assert.equal(JSON.stringify(counters),before);
});

test('new payout snapshot batches products and preserves explicitly supplied empty or historical product arrays',t=>{
  const {db,counted,counters}=fixture(t);
  insertOrders(db,270);
  const orders=Array.from({length:270},(_,index)=>{
    const i=index+1;
    return {order_code:'ORDER-'+i,created_at:'2026-11-15 12:00:00',total:250,commission_rate:0.15,commission_amount:38,
      ...(i===1?{products:[]}:i===2?{products:[{name:'Frozen',qty:1}]}:{})};
  });
  const result=snapshotPayout(counted,'partner',{id:1,full_name:'Groomer'},orders,{id:55,amount:270*38,paid_at:'2026-12-01'},1);
  assert.equal(counters.products,3);
  assert.deepEqual(result.items[0].products,[]);
  assert.deepEqual(result.items[1].products,[{name:'Frozen',qty:1}]);
  assert.deepEqual(plain(result.items[2].products),expectedProducts(3));
  assert.equal(result.accrued,270*38);
  const stored=JSON.parse(db.prepare('SELECT snapshot_json FROM payout_reports WHERE id=?').get(result.id).snapshot_json);
  assert.deepEqual(stored.items,plain(result.items));
});

for(const role of ['owner','partner']){
  test(role+' individual bonus reports batch net revenue and preserve held, pending and paid rows',t=>{
    const {db}=fixture(t);
    const {getBonuses,getPendingBonusesBatch,periodBonuses}=require('./report-bonuses');
    const field=role==='owner'?'referred_owner':'referred_groomer';
    const point=db.prepare(`INSERT INTO manager_points(manager_id,point_id,point_name,commission_rate,
      ${field}_id,${field}_amount,referral_bonus_accrued_at)
      VALUES(1,?,?,0.07,1,1000,'2026-11-15 12:00:00')`);
    const order=db.prepare(`INSERT INTO orders(order_code,created_at,total,point_id,status,refund_status,refunded_amount)
      VALUES(?,'2026-11-15 12:00:00',?,?,?,?,?)`);
    const pending=[],held=[];
    for(let i=1;i<=135;i++){
      const pointId='ref-'+i;
      const id=Number(point.run(pointId,pointId).lastInsertRowid);
      if(i%4===1){
        // Exactly the threshold, including a partial refund and two paid orders.
        order.run('ref-a-'+i,700,pointId,'paid','none',0);
        order.run('ref-b-'+i,500,pointId,'paid','refunded',200);
        pending.push(id);
      }else{
        if(i%4===0)order.run('ref-a-'+i,1200,pointId,'paid','refunded',0);
        if(i%4===2)order.run('ref-a-'+i,1200,pointId,'paid','refunded',201);
        if(i%4===3)order.run('ref-a-'+i,2000,pointId,'pending','none',0);
        held.push(id);
      }
    }
    pending.push(Number(point.run('ref-1','Duplicate eligible').lastInsertRowid));
    held.push(Number(point.run('ref-2','Duplicate held').lastInsertRowid));
    pending.push(Number(point.run(null,'Legacy without point').lastInsertRowid));
    const paidId=Number(point.run('ref-2','Already paid').lastInsertRowid);
    db.prepare(`INSERT INTO referral_bonus_payouts(role,manager_point_id,recipient_id,recipient_name,
      point_id,point_name,amount,paid_at) VALUES(?,?,1,'Recipient','ref-2','Already paid',1000,'2026-11-20 12:00:00')`).run(role,paidId);
    let revenueQueries=0,maxParameters=0;
    const counted={prepare(sql){
      const stmt=db.prepare(sql);
      if(!/FROM orders\b/i.test(sql))return stmt;
      return {
        all(...args){revenueQueries++;maxParameters=Math.max(maxParameters,args.length);return stmt.all(...args);},
        get(...args){revenueQueries++;maxParameters=Math.max(maxParameters,args.length);return stmt.get(...args);}
      };
    }};
    const individual=getBonuses(counted,role,1);
    assert.equal(revenueQueries,3);
    assert.ok(maxParameters<=64);
    assert.deepEqual(individual.pending.map(x=>x.manager_point_id),pending);
    assert.deepEqual(individual.held.map(x=>x.manager_point_id),held);
    assert.ok(individual.held.every(x=>x.reason==='После возвратов выручка ниже 1 000 ₽'));
    assert.equal(individual.paid.length,1);
    assert.equal(individual.paid[0].manager_point_id,paidId);
    assert.equal(individual.paid[0].amount,1000);
    assert.equal(individual.paid[0].already_paid,true);
    const bulk=getPendingBonusesBatch(counted,role,[1]);
    assert.equal(revenueQueries,6);
    assert.deepEqual(plain(bulk.get(1)),plain(individual.pending));
    const period=periodBonuses(counted,role,1,'2026-11-01','2026-11-30');
    assert.equal(revenueQueries,9);
    assert.deepEqual(period.bonuses.map(x=>x.manager_point_id),[...pending,paidId]);
    assert.equal(period.bonus_payments.length,1);
    // Totals remain request-local: the next read sees a refund.
    db.prepare("UPDATE orders SET refunded_amount=201 WHERE order_code='ref-b-1'").run();
    const refreshed=getBonuses(counted,role,1);
    assert.equal(revenueQueries,12);
    assert.equal(refreshed.pending.length,pending.length-2);
    assert.equal(refreshed.held.length,held.length+2);
    assert.equal(refreshed.paid.length,1);
    assert.equal(getBonuses(counted,role,999).pending.length,0);
    db.prepare('UPDATE manager_points SET bonus_paid=1,bonus_manager_amount=2000 WHERE id=1').run();
    assert.equal(getBonuses(counted,'manager',1).pending.length,1);
    assert.equal(revenueQueries,12,'no revenue queries for empty recipient or manager');
  });
}

test('refund corrections read each needed historical payout once in bounded batches, preserving exact debts and reviews',t=>{
  const {db}=fixture(t);
  const {corrections,debtByRecipient}=require('./commission-refunds');
  insertOrders(db,270);
  db.exec("UPDATE orders SET refund_status='refunded',refunded_amount=100;"+
    "UPDATE orders SET refunded_amount=250 WHERE id=134;"+
    "UPDATE orders SET refunded_amount=0 WHERE id=132");
  const count={queries:0,snapshots:0,params:0};
  const counted={prepare(sql){
    const stmt=db.prepare(sql);
    if(!/SELECT payout_id,snapshot_json FROM payout_reports/.test(sql)){
      assert.doesNotMatch(sql,/snapshot_json/);
      return stmt;
    }
    return {all(...args){
      count.queries++;count.params=Math.max(count.params,args.length);
      const rows=stmt.all(...args);count.snapshots+=rows.length;return rows;
    }};
  }};
  const insertReport=db.prepare('INSERT INTO payout_reports(role,recipient_id,payout_id,snapshot_json) VALUES(?,1,?,?)');
  for(const role of ['partner','owner','manager']){
    const table=role==='manager'?'manager_commission_payouts':role+'_payouts';
    const itemTable=role==='manager'?'manager_commission_payout_items':role+'_payout_items';
    const idField=role+'_id';
    const payout=db.prepare('INSERT INTO '+table+'(id,'+idField+') VALUES(?,1)');
    const item=db.prepare('INSERT INTO '+itemTable+'(payout_id,order_id,order_code,commission_amount'+
      (role==='manager'?',commission_rate':'')+') VALUES(?,?,?,?'+(role==='manager'?',?':'')+')');
    const snapshots=new Map();
    for(let i=1;i<=270;i++){
      const payoutId=i<=135?i:1;
      if(i<=135)payout.run(payoutId);
      item.run(payoutId,i,'ORDER-'+i,38,...(role==='manager'?[i===1?null:0.1]:[]));
      if(!snapshots.has(payoutId))snapshots.set(payoutId,[]);
      snapshots.get(payoutId).push({order_code:'ORDER-'+i,amount:39,rate:0.9},
        {order_code:'ORDER-'+i,amount:'38',rate:i===135?null:0.2},
        {order_code:'ORDER-'+i,amount:38,rate:0.9});
    }
    for(const [id,items] of snapshots){
      if(id===131||id===134)continue;
      insertReport.run(role,id,id===133?'not JSON':JSON.stringify({items}));
    }
    db.prepare(`INSERT INTO commission_refund_offsets(role,recipient_id,original_item_id,
      original_payout_id,order_code,payout_id,amount,refunded_amount)
      VALUES(?,1,1,1,'ORDER-1',999,3,100)`).run(role);
    count.queries=0;count.snapshots=0;count.params=0;
    const r=corrections(counted,role,1);
    assert.equal(count.queries,role==='manager'?1:2);
    assert.equal(count.snapshots,role==='manager'?1:131);
    assert.ok(count.params<=129);
    const expectedReview=role==='manager'?[]:[131,133,135];
    assert.deepEqual(r.review.map(x=>x.order_id),expectedReview);
    assert.equal(r.due.length,270-expectedReview.length);
    for(const x of r.due){
      const full=x.order_id===132||x.order_id===134;
      const expected=full?38:x.order_id===1?5:role==='manager'?23:8;
      assert.equal(x.amount,expected);
      assert.equal(x.corrected_commission,full?0:role==='manager'&&x.order_id!==1?15:30);
    }
    assert.deepEqual(plain(corrections(db,role,[1])),plain(r));
    assert.deepEqual(plain(corrections(db,role)),plain(r));
    assert.equal(debtByRecipient(db,role).get(1),r.due.reduce((s,x)=>s+x.amount,0));
    // No persistent cache: a corrected historical snapshot is visible next time.
    db.prepare("UPDATE payout_reports SET snapshot_json=? WHERE role=? AND payout_id=1")
      .run(JSON.stringify({items:[{order_code:'ORDER-1',amount:38,rate:0.1}]}),role);
    assert.equal(corrections(db,role,1).due.find(x=>x.order_id===1).amount,20);
    count.queries=0;
    assert.deepEqual(corrections(counted,role,999),{due:[],review:[]});
    assert.equal(count.queries,0);
  }
});
