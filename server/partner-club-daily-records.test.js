'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createDailySalesRecords,bounds,previousReceiptSql,MAX_CHECK_SQL,RECORD_AMOUNT_INDEX}=require('./partner-club-daily-records');

function fixture(){
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE points(id TEXT PRIMARY KEY,name TEXT);
    CREATE TABLE orders(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      point_id TEXT,status TEXT,yookassa_payment_id TEXT,
      is_partner_self_order INTEGER DEFAULT 0, refund_status TEXT DEFAULT 'none',
      total INTEGER,refunded_amount INTEGER DEFAULT 0,created_at TEXT NOT NULL
    );`);
  db.prepare('INSERT INTO points(id,name) VALUES(?,?)').run('lapochki','Лапочки');
  db.prepare('INSERT INTO points(id,name) VALUES(?,?)').run('barsik','Сэр Барсик');
  const reads={historical:0,validation:0,seen:0,marked:0};
  let failNextMark=false;
  const service=createDailySalesRecords({
    exec:sql=>db.exec(sql),
    prepare:sql=>{
      const stmt=db.prepare(sql);
      // Count actual executions, not statement preparation at service startup.
      return {get(...args){
        if(sql.includes('FROM partner_club_daily_record_checks'))reads.seen++;
        if(sql.includes('WITH days AS'))reads.validation++;
        else if(sql.includes('GROUP BY day ORDER BY sales DESC'))reads.historical++;
        return stmt.get(...args);
      },run(...args){
        if(sql.includes('INSERT OR IGNORE INTO partner_club_daily_record_checks')){
          reads.marked++;
          if(failNextMark){failNextMark=false;throw Error('SQLITE_BUSY');}
        }
        return stmt.run(...args);
      },all:(...args)=>stmt.all(...args)};
    },
  });
  let number=0;
  const add=(datetime,point='lapochki',opts={})=>db.prepare(`
    INSERT INTO orders(point_id,status,yookassa_payment_id,
      is_partner_self_order,refund_status,total,refunded_amount,created_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(
      point,opts.status||'paid',opts.demo?null:'payment-'+(++number),
      opts.self?1:0,opts.refunded?'refunded':'none',opts.total??250,
      Number(opts.refundAmount||0),datetime).lastInsertRowid;
  return {db,service,add,reads,failNextMark:()=>{failNextMark=true;},close:()=>db.close()};
}
const now=new Date('2026-11-03T10:00:00.000Z');

test('Krasnoyarsk day boundaries split 17:00 UTC correctly',()=>{
  const b=bounds(now);
  assert.equal(b.today,'2026-11-03');
  assert.equal(b.yesterday,'2026-11-02');
  assert.equal(b.yesterdayStart,'2026-11-01 17:00:00');
  assert.equal(b.todayStart,'2026-11-02 17:00:00');
  assert.equal(b.tomorrowStart,'2026-11-03 17:00:00');
});
test('metrics track maximum daily sales and strongest point alongside maximum receipt',()=>{
  const f=fixture();
  try{
    f.add('2026-11-01 16:59:59','barsik');
    f.add('2026-11-01 17:00:00');
    f.add('2026-11-02 00:00:00');
    f.add('2026-11-02 16:59:59','barsik');
    f.add('2026-11-02 11:00:00','barsik',{demo:true});
    f.add('2026-11-02 11:01:00','barsik',{self:true});
    f.add('2026-11-02 11:02:00','barsik',{status:'pending'});
    f.add('2026-11-02 11:03:00','barsik',{refunded:true});
    f.add('2026-11-02 11:04:00','barsik',{refundAmount:250});
    f.add('2026-11-02 17:00:00');
    const data=f.service.metrics(now);
    assert.equal(data.timezone,'Asia/Krasnoyarsk');
    assert.deepEqual(data.max_daily_sales,{day:'2026-11-02',sales:3});
    assert.deepEqual(data.max_point_daily_sales,{
      day:'2026-11-02',sales:2,point_id:'lapochki',point_name:'Лапочки',
    });
    assert.equal(data.today_sales,1);
    assert.equal(data.yesterday_sales,3);
    assert.equal(data.max_check,250);
    assert.ok(!JSON.stringify(data).includes('payment-'));
  }finally{f.close();}
});
test('one moderated record draft per completed day, no duplicate or baseline alert',()=>{
  const f=fixture(),queued=[];
  const cfg={record_day:true,enabled:true,chat_id:'-100100',
    club_started_at:'2026-11-01 00:00:00'};
  try{
    f.add('2026-11-01 15:00:00');
    f.add('2026-11-01 17:30:00');
    f.add('2026-11-01 18:00:00','barsik');
    const enqueue=(...args)=>{queued.push(args);return true;};
    assert.equal(f.service.checkYesterday(now,cfg,enqueue),true);
    assert.equal(queued.length,1);
    assert.equal(queued[0][0],'record-day:2026-11-02:2');
    assert.equal(queued[0][1],'record_day');
    assert.match(queued[0][2],/02\.11\.2026/);
    assert.match(queued[0][2],/Предыдущий рекорд: 1/);
    assert.match(queued[0][2],/Продаж за день: 2/);
    assert.equal(f.service.validate(queued[0][0],now),true);
    assert.equal(f.service.checkYesterday(now,cfg,enqueue),false);
    assert.equal(queued.length,1);
    f.db.prepare("UPDATE orders SET refund_status='refunded' WHERE point_id='barsik' AND created_at='2026-11-01 18:00:00'").run();
    assert.equal(f.service.validate(queued[0][0],now),false);
    assert.equal(f.service.checkYesterday(now,cfg,enqueue),false);
  }finally{f.close();}
});
test('do not announce first-ever day, tied records or dates before club activation',()=>{
  let calls=0;
  const cfg={record_day:true,enabled:true,chat_id:'-100100',
    club_started_at:'2026-11-01 00:00:00'};
  const f=fixture();
  try{
    f.add('2026-11-01 18:00:00');
    assert.equal(f.service.checkYesterday(now,cfg,()=>{calls++;return true}),false);
    assert.equal(calls,0);
  }finally{f.close();}
  const g=fixture();
  try{
    g.add('2026-11-01 15:00:00');
    g.add('2026-11-01 18:00:00');
    assert.equal(g.service.checkYesterday(now,cfg,()=>{calls++;return true}),false);
    assert.equal(calls,0);
  }finally{g.close();}
  const k=fixture();
  try{
    k.add('2026-11-01 14:00:00');
    k.add('2026-11-01 18:00:00');
    k.add('2026-11-01 18:30:00');
    assert.equal(k.service.checkYesterday(now,{...cfg,club_started_at:'2026-11-02 08:00:00'},()=>{calls++;return true}),false);
    assert.equal(calls,0);
  }finally{k.close();}
});
test('disabled record check does not mark the day as checked',()=>{
  const f=fixture();let calls=0;
  try{
    assert.equal(f.service.checkYesterday(now,{
      enabled:false,record_day:true,chat_id:'-100100',
      club_started_at:'2026-11-01 00:00:00',
    },()=>{calls++;return true}),false);
    assert.equal(calls,0);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM partner_club_daily_record_checks').get().n,0);
  }finally{f.close();}
});


test('ordered partial index finds the same receipt maximum, including queued-sale exclusion and later changes',()=>{
  const f=fixture(),stamp='2026-11-01 15:00:00';
  try{
    f.db.exec('CREATE TABLE partner_club_sale_jobs(order_id INTEGER PRIMARY KEY)');
    const baseline=f.add(stamp,'lapochki',{total:400});
    const candidate=f.add(stamp,'lapochki',{total:750});
    const queued=f.add(stamp,'lapochki',{total:950});
    f.add(stamp,'lapochki',{total:9000,self:true});
    f.add(stamp,'lapochki',{total:8000,demo:true});
    f.add(stamp,'lapochki',{total:7000,refunded:true});
    f.add(stamp,'lapochki',{total:6000,status:'pending'});
    f.db.prepare('INSERT INTO partner_club_sale_jobs VALUES(?)').run(queued);
    const normal=f.db.prepare(previousReceiptSql(false));
    const deferred=f.db.prepare(previousReceiptSql(true));
    assert.equal(normal.get(candidate).previous_max,950);
    assert.equal(deferred.get(candidate).previous_max,400);
    assert.equal(f.service.metrics(now).max_check,950);
    // Both query shapes use the ordered index and require no temporary sort.
    for(const [sql,params] of [[previousReceiptSql(false),[candidate]],[previousReceiptSql(true),[candidate]],[MAX_CHECK_SQL,[]]]){
      const plan=f.db.prepare('EXPLAIN QUERY PLAN '+sql).all(...params);
      assert.ok(plan.some(row=>row.detail.includes(RECORD_AMOUNT_INDEX)),JSON.stringify(plan));
      assert.ok(!plan.some(row=>row.detail.includes('TEMP B-TREE')),JSON.stringify(plan));
    }
    // A refund, deletion, or restored historical receipt must immediately
    // change the indexed maximum; no cache invalidation or repair needed.
    f.db.prepare("UPDATE orders SET refund_status='refunded' WHERE id=?").run(queued);
    assert.equal(normal.get(candidate).previous_max,400);
    f.db.prepare("UPDATE orders SET refunded_amount=total WHERE id=?").run(candidate);
    assert.equal(f.service.metrics(now).max_check,400);
    f.db.prepare('DELETE FROM orders WHERE id=?').run(baseline);
    assert.equal(deferred.get(candidate),undefined);
    assert.equal(f.service.metrics(now).max_check,null);
    const restored=f.add('2026-10-25 13:00:00','barsik',{total:620});
    assert.equal(deferred.get(candidate).previous_max,620);
    assert.equal(f.service.metrics(now).max_check,620);
    f.db.prepare('DELETE FROM orders WHERE id=?').run(restored);
    assert.equal(f.service.metrics(now).max_check,null);
  }finally{f.close();}
});

test('quiet days and already obsolete drafts never group the whole history',()=>{
  const cfg={record_day:true,enabled:true,chat_id:'-100100',club_started_at:'2026-10-01 00:00:00'};
  for(const count of [0,1]){
    const f=fixture();
    try{
      f.add('2026-11-01 15:00:00');
      if(count===1)f.add('2026-11-01 18:00:00');
      assert.equal(f.service.checkYesterday(now,cfg,()=>assert.fail('cannot break a prior record')),false);
      assert.equal(f.reads.historical,0);
      assert.equal(f.service.validate('record-day:2026-11-02:2',now),false);
      assert.equal(f.reads.validation,0);
    }finally{f.close();}
  }
});

test('daily validation needs just one historical grouping and sees recovered older sales',()=>{
  const f=fixture();
  try{
    const previous=f.add('2026-11-01 15:00:00');
    f.add('2026-11-01 18:00:00');
    const candidate=f.add('2026-11-02 00:00:00');
    const key='record-day:2026-11-02:2';
    assert.equal(f.service.validate(key,now),true);
    assert.equal(f.reads.historical,0);
    assert.equal(f.reads.validation,1);
    const restored=f.add('2026-11-01 16:00:00');
    assert.equal(f.service.validate(key,now),false,'a restored older sale ties the candidate');
    f.db.prepare('DELETE FROM orders WHERE id=?').run(restored);
    assert.equal(f.service.validate(key,now),true);
    f.db.prepare("UPDATE orders SET refund_status='refunded' WHERE id=?").run(previous);
    assert.equal(f.service.validate(key,now),false,'a first-ever completed day is not a record');
    const before=f.reads.validation;
    f.db.prepare("UPDATE orders SET refunded_amount=total WHERE id=?").run(candidate);
    assert.equal(f.service.validate(key,now),false);
    assert.equal(f.reads.validation,before,'obsolete candidate exits before historical scan');
  }finally{f.close();}
});


test('confirmed daily marker eliminates repeat SQLite reads and survives process restart',()=>{
  const f=fixture(),cfg={record_day:true,enabled:true,chat_id:'-100100',club_started_at:'2026-10-01 00:00:00'};
  try{
    assert.equal(f.service.checkYesterday(now,cfg),false);
    for(let i=0;i<1000;i++)assert.equal(f.service.checkYesterday(now,cfg),false);
    assert.equal(f.reads.seen,1);
    assert.equal(f.reads.marked,1);
    const nextDay=new Date(now.getTime()+86400000);
    assert.equal(f.service.checkYesterday(nextDay,{...cfg,record_day:false}),false);
    assert.equal(f.reads.seen,1);
    assert.equal(f.service.checkYesterday(nextDay,cfg),false);
    assert.equal(f.reads.seen,2);
    assert.equal(f.reads.marked,2);
    const restarted=createDailySalesRecords(f.db);
    assert.equal(restarted.checkYesterday(nextDay,cfg,()=>assert.fail('duplicate draft')),false);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM partner_club_daily_record_checks').get().n,2);
  }finally{f.close();}
});

test('failed durable marker or draft does not cache a completed day',()=>{
  const f=fixture(),cfg={record_day:true,enabled:true,chat_id:'-100100',club_started_at:'2026-10-01 00:00:00'};
  try{
    f.add('2026-11-01 15:00:00');
    f.add('2026-11-01 18:00:00');
    f.add('2026-11-01 19:00:00');
    assert.throws(()=>f.service.checkYesterday(now,cfg,()=>{throw Error('queue unavailable');}),/queue unavailable/);
    assert.equal(f.reads.marked,0);
    f.failNextMark();
    assert.throws(()=>f.service.checkYesterday(now,cfg,()=>true),/SQLITE_BUSY/);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM partner_club_daily_record_checks').get().n,0);
    assert.equal(f.service.checkYesterday(now,cfg,()=>true),true);
    assert.equal(f.reads.seen,3);
    assert.equal(f.reads.marked,2);
    assert.equal(f.service.checkYesterday(now,cfg,()=>assert.fail('duplicate draft')),false);
    assert.equal(f.reads.seen,3);
  }finally{f.close();}
});
