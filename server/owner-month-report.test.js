'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {DatabaseSync}=require('node:sqlite');
const {resolveOwnerMonth,collectOwnerMonthReport}=require('./owner-month-report-data');
const reportModule=require('./owner-month-report');
const {buildMonthPages,renderMonthPdf}=require('./owner-month-report-pdf');
const now=new Date('2026-12-01T01:00:00Z');
const period=resolveOwnerMonth(undefined,now);

function seed(database){
  database.exec("CREATE TABLE points(id TEXT PRIMARY KEY,name TEXT,active INT,created_at TEXT,is_hub INT);"+
    "CREATE TABLE products(id INT PRIMARY KEY,active INT,archived_at TEXT);"+
    "CREATE TABLE product_variants(id INT PRIMARY KEY,product_id INT,active INT);"+
    "CREATE TABLE stock(point_id TEXT,variant_id INT,qty INT);"+
    "CREATE TABLE orders(id INTEGER PRIMARY KEY,point_id TEXT,created_at TEXT,customer_phone TEXT,total INT,status TEXT,refund_status TEXT,refunded_amount INT,is_partner_self_order INT);"+
    "CREATE TABLE order_items(order_id INT,name TEXT,weight TEXT,qty INT);"+
    "CREATE TABLE expenses(expense_date TEXT,category TEXT,amount INT);"+
    "INSERT INTO points VALUES('a','Точка А',1,'2026-10-01 10:00:00',0),('b','Точка Б',1,'2026-11-12 08:00:00',0),('c','Дата неизвестна',1,NULL,0),('d','Закрытая',0,'2026-09-10 10:00:00',0),('future','Декабрьская точка',1,'2026-11-30 17:00:00',0),('hub','Демо',1,'2026-09-01 10:00:00',1);"+
    "INSERT INTO products VALUES(1,1,NULL),(2,1,'2026-11-01'),(3,0,NULL);"+
    "INSERT INTO product_variants VALUES(1,1,1),(2,2,1),(3,3,1),(4,1,0);"+
    "INSERT INTO stock VALUES('a',1,5),('a',2,3),('a',3,2),('a',4,4),('b',1,0);"+
    "INSERT INTO expenses VALUES('2026-10-31','Закупки',600),('2026-11-01','Стойки',100),('2026-11-30','Закупки',350),('2026-12-01','Не в ноябре',9999)");
  const insert=database.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?,?)');
  const item=database.prepare('INSERT INTO order_items VALUES(?,?,?,?)');
  const rows=[
    [1,'a','2026-10-31 16:59:59','79991112233',700,'paid','none',0,0],
    [2,'a','2026-10-31 17:00:00','+7 (999) 111-22-33',1000,'paid','none',0,0],
    [3,'a','2026-11-10 10:00:00','89991112233',500,'paid','refunded',100,1],
    [4,'a','2026-11-11 10:00:00','79994445566',200,'paid','refunded',null,0],
    [5,'b','2026-11-12 10:00:00','79994445566',250,'paid','refunded',250,0],
    [6,'b','2026-11-30 16:59:59','79994445566',300,'paid','none',0,0],
    [7,null,'2026-11-15 12:00:00','',50,'paid','none',0,0],
    [8,'hub','2026-11-15 12:01:00','',100,'paid','none',0,0],
    [9,'b','2026-11-15 12:02:00','79991112233',999,'pending','none',0,0],
    [10,'b','2026-11-30 17:00:00','79991112233',900,'paid','none',0,0],
    [11,'a','2026-09-20 10:00:00','79991112233',400,'paid','none',0,0],
  ];
  rows.forEach(row=>{insert.run(...row);item.run(row[0],'Лёгкое говяжье','50 г',2);});
}
function fixture(){
  const db=new DatabaseSync(':memory:');seed(db);
  try{return collectOwnerMonthReport(db,period,now);}finally{db.close();}
}
test('completed calendar month is selected in Krasnoyarsk, including midnight and January rollover',()=>{
  assert.equal(period.key,'2026-11');
  assert.equal(period.start_utc,'2026-10-31 17:00:00');
  assert.equal(period.end_utc,'2026-11-30 17:00:00');
  assert.equal(period.start_local,'2026-11-01');
  assert.equal(period.end_local,'2026-11-30');
  assert.equal(period.previous.key,'2026-10');
  assert.equal(period.previous.days,31);
  assert.equal(resolveOwnerMonth(undefined,new Date('2026-11-30T16:59:59Z')).key,'2026-10');
  assert.equal(resolveOwnerMonth(undefined,new Date('2026-11-30T17:00:00Z')).key,'2026-11');
  assert.equal(resolveOwnerMonth(undefined,new Date('2026-12-31T17:00:00Z')).key,'2026-12');
  assert.equal(resolveOwnerMonth('2026-10',now).days,31);
  assert.equal(resolveOwnerMonth('2028-02',new Date('2028-03-01T00:00:00Z')).days,29);
  for(const key of ['2026-12','2026-13','2026-08','2026-1','2026-11-01','anything'])
    assert.throws(()=>resolveOwnerMonth(key,now),{code:'INVALID_OWNER_MONTH'});
});
test('monthly report uses actual net paid sales, includes self-orders and reconciles every point and day',()=>{
  const r=fixture();
  assert.equal(r.current.sales,5);
  assert.equal(r.current.revenue,1850);
  assert.equal(r.current.refunds,550);
  assert.equal(r.current.self_orders,1);
  assert.equal(r.current.self_revenue,400);
  assert.equal(r.current.average_check,370);
  assert.equal(r.max_check,1000);
  assert.equal(r.previous.revenue,700);
  assert.deepEqual(r.trend.map(x=>x.revenue),[400,700,1850]);
  assert.equal(r.daily.length,30);
  assert.equal(r.daily[0].revenue,1000);
  assert.equal(r.daily.at(-1).revenue,300);
  assert.equal(r.daily.reduce((s,x)=>s+x.revenue,0),r.current.revenue);
  assert.equal(r.points.length,4);
  assert.equal(r.points.find(p=>p.id==='a').revenue,1400);
  assert.equal(r.points.find(p=>p.id==='a').sku,1);
  assert.equal(r.points.find(p=>p.id==='c').created_date,null);
  assert.equal(r.points.some(p=>p.id==='future'||p.id==='hub'),false);
  assert.equal(r.other.revenue,150);
  assert.equal(r.other.sales,2);
  assert.equal(r.points.reduce((s,x)=>s+x.revenue,0)+r.other.revenue,r.current.revenue);
  assert.equal(r.network.registered_known,3);
  assert.equal(r.network.new_points,1);
  assert.equal(r.network.unknown_dates,1);
  assert.equal(r.network.stocked_now,1);
  assert.equal(r.customers.unique,2);
  assert.equal(r.customers.repeat,1);
  assert.equal(r.customers.repeat_7d,1);
  assert.equal(r.customers.with_phone,3);
  assert.equal(r.expense_total,450);
  assert.equal(r.previous_expense_total,600);
  assert.equal(r.products[0].units,10);
  assert.equal(r.forecast.base_count,3);
  assert.equal(r.forecast.per_point_30d,566.67);
  assert.equal(JSON.stringify(r).includes('79991112233'),false);
});
test('zero-sales and first operating month reports remain valid without inventing a baseline',()=>{
  const db=new DatabaseSync(':memory:');seed(db);
  try{
    db.exec('DELETE FROM orders; DELETE FROM expenses;');
    const r=collectOwnerMonthReport(db,resolveOwnerMonth('2026-09',now),now);
    assert.equal(r.current.revenue,0);
    assert.equal(r.current.average_check,0);
    assert.equal(r.max_check,0);
    assert.deepEqual(r.expenses,[]);
    assert.equal(r.expense_total,0);
    assert.equal(r.previous_expense_total,0);
    assert.equal(r.customers.unique,0);
    assert.equal(r.daily.length,30);
    assert.equal(r.other.previous_revenue,0);
    assert.doesNotMatch(buildMonthPages(r,'/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf').join('\n'),/NaN|undefined|Infinity/);
  }finally{db.close();}
});
test('read-only worker returns report without rewriting the source or importing the production database',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hm-owner-month-reader-'));
  const filename=path.join(directory,'sample.db');
  try{
    const db=new DatabaseSync(filename);seed(db);db.close();
    const before=fs.readFileSync(filename);
    const r=await reportModule.readOwnerMonthReport(filename,period);
    assert.equal(r.current.revenue,1850);
    assert.deepEqual(fs.readFileSync(filename),before);
    assert.equal(Object.keys(require.cache).some(p=>p.endsWith('/server/db.js')),false);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
test('all points are paginated and actual PDF renders in six pages for a small network',async()=>{
  const r=fixture();
  const font=require('./weekly-report-pdf').findFont();
  const pages=buildMonthPages(r,font);
  assert.equal(pages.length,6);
  assert.match(pages[0],/1 850 ₽/);
  assert.match(pages[0],/01\.11\.2026 — 30\.11\.2026/);
  assert.match(pages[1],/Точка А/);
  assert.match(pages[4],/не является чистой прибылью/i);
  assert.match(pages[5],/иллюстрация, а не гарантированный прогноз/);
  for(const page of pages)assert.doesNotMatch(page,/NaN|undefined|Infinity/);
  const expanded={...r,points:Array.from({length:34},(_,i)=>({...r.points[0],name:'Точка '+(i+1)}))};
  const multi=buildMonthPages(expanded,font);
  assert.equal(multi.length,8);
  assert.match(multi[3],/Точка 34/);
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hm-owner-month-pdf-'));
  const filename=path.join(directory,'month.pdf');
  try{
    await renderMonthPdf(r,filename);
    assert.ok(fs.statSync(filename).size>1000);
    const info=execFileSync('pdfinfo',[filename],{encoding:'utf8'});
    assert.match(info,/Pages:\s+6\b/);
    const result=await reportModule.uploadMonthPdf('9111101',filename,period,async(url,opts)=>{
      assert.match(url,/\/sendDocument$/);
      assert.equal(opts.body.get('chat_id'),'9111101');
      assert.equal(opts.body.get('document').name,'HvostMarket_Otchet_Sobstvennikam_2026-11.pdf');
      assert.equal(opts.body.get('document').type,'application/pdf');
      assert.match(opts.body.get('caption'),/Ноябрь 2026/);
      return {ok:true,json:async()=>({ok:true,result:{message_id:123}})};
    },'mock-token');
    assert.equal(result.message_id,123);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
test('owner sender checks access, limits duplicate requests and removes the temporary file',async()=>{
  let t=now.getTime(),collects=0,uploads=0,releases=0,maintenance=0,release;
  let output;
  const sender=reportModule.createOwnerMonthSender({
    authorize:(chat,from)=>String(chat)==='9111101'&&String(from)==='9111101',
    now:()=>new Date(t),
    collect:async()=>{collects++;if(collects===1)await new Promise(r=>{release=r;});return fixture();},
    render:async(r,file)=>{output=file;await fs.promises.writeFile(file,'test PDF');},
    upload:async(chat,file,p)=>{uploads++;assert.equal(p.key,'2026-11');assert.equal(fs.existsSync(file),true);return {message_id:321};},
    acquirePdf:()=>({checkpoint(){},release(){releases++;}}),
    acquireMaintenance:()=>()=>{maintenance++;},
  });
  assert.equal((await sender('9111102','9111102')).ok,false);
  assert.equal((await sender('9111101','9111102')).ok,false);
  assert.equal(collects,0);
  const first=sender('9111101','9111101');
  assert.equal((await sender('9111101','9111101')).ok,false);
  release();
  assert.equal((await first).ok,true);
  assert.equal(fs.existsSync(output),false);
  assert.equal((await sender('9111101','9111101')).skipped,true);
  assert.equal(uploads,1);
  t+=46000;
  assert.equal((await sender('9111101','9111101')).ok,true);
  assert.equal(collects,2);
  assert.equal(uploads,2);
  assert.equal(releases,2);
  assert.equal(maintenance,2);
});
test('Telegram command and existing button use the current monthly report, not the historical snapshot',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hm-owner-month-bot-'));
  process.env.DATA_DIR=directory;
  process.env.TG_TOKEN='mock-owner-month-bot';
  const db=require('./db');
  const poller=require('./telegram-login-poller');
  const approvals=require('./report-approvals');
  const old=reportModule.sendOwnerMonthReport,oldFetch=global.fetch;
  const calls=[];
  try{
    db.prepare('INSERT INTO admins(login,password_hash,role,active,telegram_chat_id) VALUES(?,?,?,?,?)').run('owner-month-super','hash','super',1,'9111101');
    db.prepare('INSERT INTO admins(login,password_hash,role,active,telegram_chat_id) VALUES(?,?,?,?,?)').run('owner-month-admin','hash','admin',1,'9111102');
    reportModule.sendOwnerMonthReport=async(chat,from,month)=>{calls.push({chat,from,month});return {ok:true,message:'test delivered'};};
    global.fetch=async()=>({ok:true,status:200,json:async()=>({ok:true,result:{message_id:555}})});
    assert.equal(approvals.canRequest('9111101','ownerpdf'),true);
    assert.equal(approvals.canRequest('9111102','ownerpdf'),false);
    assert.ok(approvals.groupMenu('9111101','management').reply_markup.inline_keyboard.flat().some(x=>x.callback_data==='report:new:ownerpdf'));
    await poller.processUpdate({message:{chat:{type:'private',id:9111101},from:{id:9111101},text:'/ownerpdf'}});
    await poller.processUpdate({message:{chat:{type:'private',id:9111101},from:{id:9111101},text:'/ownerpdf 2026-11'}});
    await poller.processUpdate({message:{chat:{type:'group',id:-100101},from:{id:9111101},text:'/ownerpdf'}});
    await poller.processUpdate({callback_query:{id:'owner-month-button',from:{id:9111101},message:{chat:{type:'private',id:9111101}},data:'ownerpdf:send'}});
    await poller.processUpdate({callback_query:{id:'owner-month-denied',from:{id:9111102},message:{chat:{type:'private',id:9111102}},data:'ownerpdf:send'}});
    await new Promise(r=>setImmediate(r));
    assert.deepEqual(calls.map(x=>x.month),[undefined,'2026-11',undefined]);
    assert.ok(calls.every(x=>String(x.chat)==='9111101'));
  }finally{
    reportModule.sendOwnerMonthReport=old;
    global.fetch=oldFetch;
    try{db.close();}catch(_){}
    fs.rmSync(directory,{recursive:true,force:true});
  }
});

test('monthly report avoids a separate maximum-check scan and reads both expense months in one query',()=>{
  const db=new DatabaseSync(':memory:');seed(db);
  try{
    // Largest gross payments outside the month, pending, or fully returned
    // must not enter the maximum net check of November.
    db.exec("UPDATE orders SET total=9000 WHERE id=1;"+
      "UPDATE orders SET total=1200.75,refund_status='refunded',refunded_amount=200.5 WHERE id=2;"+
      "UPDATE orders SET total=11000 WHERE id=4;"+
      "UPDATE orders SET total=8000,refunded_amount=8000 WHERE id=5;"+
      "UPDATE orders SET total=10000 WHERE id=9;"+
      "UPDATE orders SET total=20000 WHERE id=10;"+
      "INSERT INTO expenses VALUES('2026-09-30','Outside',9999),('2026-10-01',NULL,55.25),"+
      "('2026-11-03','Стойки',250),('2026-11-04',NULL,50.75),('2026-11-05','Стойки',-5)");
    let orderQueries=0,expenseQueries=0;
    const counted={prepare(sql){
      if(/\bFROM orders o\b/i.test(sql))orderQueries++;
      if(/\bFROM expenses\b/i.test(sql))expenseQueries++;
      return db.prepare(sql);
    }};
    const r=collectOwnerMonthReport(counted,period,now);
    assert.equal(orderQueries,5,'one fewer scan of paid orders');
    assert.equal(expenseQueries,1,'both adjacent expense months in one query');
    assert.equal(r.max_check,1000.25);
    assert.equal(r.current.revenue,1850.25);
    assert.equal(r.current.sales,5);
    assert.equal(r.previous.revenue,9000);
    assert.deepEqual(r.expenses.map(({category,amount})=>({category,amount})),[
      {category:'Закупки',amount:350},{category:'Стойки',amount:345},{category:null,amount:50.75},
    ]);
    assert.equal(r.expense_total,745.75);
    assert.equal(r.previous_expense_total,655.25);
    // Either month may be empty; prior expenses never leak into categories.
    db.exec("DELETE FROM expenses WHERE expense_date>='2026-11-01'");
    const priorOnly=collectOwnerMonthReport(db,period,now);
    assert.deepEqual(priorOnly.expenses,[]);
    assert.equal(priorOnly.expense_total,0);
    assert.equal(priorOnly.previous_expense_total,655.25);
    db.exec("DELETE FROM expenses; INSERT INTO expenses VALUES('2026-11-01','Стойки',100)");
    const currentOnly=collectOwnerMonthReport(db,period,now);
    assert.equal(currentOnly.expense_total,100);
    assert.equal(currentOnly.previous_expense_total,0);
  }finally{db.close();}
});
