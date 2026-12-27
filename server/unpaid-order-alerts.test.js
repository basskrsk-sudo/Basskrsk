'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-unpaid-point-manager-'));
process.env.UNPAID_ORDER_ALERT_MINUTES = '3'; // Old Amvera override must not keep the former delay.
const db = require('./db');
const {
  ALERT_DELAY_MINUTES, POLL_INTERVAL_MS, IDLE_INTERVAL_MS, UNROUTABLE_INTERVAL_MS,
  nextUnpaidAlertDelay, createUnpaidAlertScheduler, responsibleManagerChat,
  pendingOrderIds, runUnpaidOrderAlertCheck, sendUnpaidOrderAlert,
  buildUnpaidOrderMessage, buildUnpaidCustomerDraft, telegramDraftPhone, withUnpaidCustomerDraft,
} = require('./unpaid-order-alerts');

function manager(name, chat, active = 1) {
  const code = 'MGR-' + name.replace(/\W/g, '');
  return Number(db.prepare(
    'INSERT INTO managers (mgr_code,login,password_hash,full_name,phone,telegram_chat_id,active) ' +
    'VALUES (?,?,?,?,?,?,?)'
  ).run(code,code,'test-hash',name,'79130000001',chat,active).lastInsertRowid);
}
function point(id, managerId, active = 1) {
  db.prepare('INSERT INTO points (id,name,addr,icon,manager_id,active) VALUES (?,?,?,?,?,?)')
    .run(id, id, 'Красноярск', '🏪', managerId, active);
}
function order(code, pointId, age = '-3 minutes', status = 'pending', reserve = 'active') {
  const id = Number(db.prepare(
    "INSERT INTO orders (order_code,customer_name,customer_phone,pickup_point,point_id, " +
    "subtotal,total,payment_method,status,reservation_status,created_at) " +
    "VALUES (?,?,?,?,?,?,?,?,?,?,datetime('now',?))"
  ).run(code,'Тестовый покупатель','+79131234567',pointId || 'Точка',
    pointId,250,250,'yookassa',status,reserve,age).lastInsertRowid);
  db.prepare('INSERT INTO order_items (order_id,name,weight,price,qty) VALUES (?,?,?,?,?)')
    .run(id,'Лёгкое говяжье','50 г',250,1);
  return id;
}
function sender() {
  const calls = [];
  return { calls, sendToChat: async (chat,message,options) => {
    calls.push({chat,message,options});
    return {ok:true};
  }};
}

test('approved customer draft uses the item and salon, not internal order information',()=>{
  const order={customer_phone:'+79990000001',order_code:'TG-INTERNAL',total:999,
    pickup_point:'Тестовый салон — тестовый адрес',customer_name:'Тестовый клиент'};
  const items=[{name:'Печень говяжья',weight:'50 г',qty:1,draft_category:'treats'}];
  const expected=[
    'Добрый день!','','Это команда технической поддержки ХвостМаркет.','',
    'Увидели заявку на лакомство Печень говяжья (50 г) в салоне «Тестовый салон».','',
    'Подскажите, пожалуйста, возникли технические трудности при оплате или передумали?','',
    'Будем рады помочь! ☺️','','С уважением, команда ХвостМаркет',
  ].join('\n');
  assert.equal(buildUnpaidCustomerDraft(order,items,'Тестовый салон'),expected);
  const delivery=withUnpaidCustomerDraft('Служебное уведомление',order,items,'pending');
  const button=delivery.options.reply_markup.inline_keyboard[0][0];
  const url=new URL(button.url);
  assert.equal(url.origin,'https://t.me');
  assert.equal(url.pathname,'/+79990000001');
  assert.equal(url.searchParams.get('text'),expected);
  assert.match(delivery.message,/Готовое сообщение клиенту/);
  assert.ok(delivery.message.includes(expected));
  assert.doesNotMatch(expected,/TG-INTERNAL|999|тестовый адрес|Тестовый клиент/);
  assert.deepEqual(withUnpaidCustomerDraft('failed',order,items,'failed'),{message:'failed',options:{}});
});
test('draft link normalizes Russian phone formats and rejects unsafe or missing numbers',()=>{
  for(const number of ['+7 (999) 000-00-01','8 999 000 00 01','9990000001','79990000001']){
    assert.equal(telegramDraftPhone(number),'79990000001');
  }
  for(const number of ['', '123', '+7 999 000-00-01 ext 5','https://t.me/test']){
    assert.equal(telegramDraftPhone(number),null);
  }
  const fallback=withUnpaidCustomerDraft('alert',{customer_phone:'',pickup_point:'Точка'},
    [{name:'Игрушка <мяч>',weight:'1 шт.',qty:2}],'pending');
  assert.deepEqual(fallback.options,{});
  assert.match(fallback.message,/Игрушка &lt;мяч&gt;/);
  assert.doesNotMatch(fallback.message,/на лакомство/);
});
test('large baskets retain a bounded draft link and do not expose delivery address',()=>{
  const order={customer_phone:'+79990000001',fulfillment_type:'home_delivery',pickup_point:'Точка',
    delivery_address:'Закрытый адрес'};
  const items=Array.from({length:20},(_,i)=>({name:'Длинное название товара '.repeat(10)+i,weight:'50 г',qty:1}));
  const delivery=withUnpaidCustomerDraft('alert',order,items,'pending');
  const url=new URL(delivery.options.reply_markup.inline_keyboard[0][0].url);
  assert.ok(url.href.length<=2048);
  assert.match(url.searchParams.get('text'),/С уважением, команда ХвостМаркет$/);
  assert.doesNotMatch(url.searchParams.get('text'),/Закрытый адрес|в салоне/);
  const long='X'.repeat(4090);
  assert.equal(withUnpaidCustomerDraft(long,order,items,'pending').message,long);
});

test('frequent unpaid-order scans load only required routing columns, not full orders',()=>{
  const source=fs.readFileSync(path.join(__dirname,'unpaid-order-alerts.js'),'utf8');
  assert.match(source,/SELECT o\.id, o\.point_id, ml\.order_id AS manager_logged/);
  assert.match(source,/WHERE o\.status='pending' AND o\.reservation_status='active'/);
  assert.match(source,/LEFT JOIN unpaid_order_admin_alert_log al/);
  assert.doesNotMatch(source,/adminDeliveryDue\(/);
  assert.doesNotMatch(source,/SELECT \* FROM orders WHERE status='pending' AND reservation_status='active'/);
});

test('two-minute rule ignores legacy three-minute env, polls every 15 seconds', () => {
  assert.equal(ALERT_DELAY_MINUTES,2);
  assert.equal(POLL_INTERVAL_MS,15000);
  assert.match(buildUnpaidOrderMessage({
    customer_name:'Клиент',order_code:'TG-SLA',customer_phone:'79131111111',
    pickup_point:'Zveryuga',payment_method:'sbp',total:250,
  },[], 'pending'),/Заказ не оплачен 2 минуты/);
});


test('scheduler only probes an empty queue every five minutes, waking on new paid-checkout reservations',async()=>{
  const tasks=new Map();let nextId=0;let runs=0;
  const fakeTimer=(fn,delay)=>{const task={id:++nextId,fn,delay,unref(){}};tasks.set(task.id,task);return task;};
  const scheduler=createUnpaidAlertScheduler({
    database:db,scan:async()=>{runs++;},
    setTimer:fakeTimer,clearTimer:(task)=>tasks.delete(task.id),
    now:Date.now,
  });
  const delay=()=>[...tasks.values()][0]?.delay;
  async function tick(){
    const task=[...tasks.values()][0];assert.ok(task);
    tasks.delete(task.id);task.fn();
    await new Promise(resolve=>setImmediate(resolve));
    await new Promise(resolve=>setImmediate(resolve));
  }
  try {
    scheduler.start();scheduler.start();
    assert.equal(tasks.size,1);
    assert.equal(delay(),3000);
    await tick();
    // Fixture contains no pending orders yet: an idle worker should sleep.
    assert.equal(delay(),IDLE_INTERVAL_MS);
    const id=order('TG-SCHED-NEW',null,'-10 seconds');
    scheduler.wake();
    assert.equal(delay(),0,'new orders must preempt the idle sleep');
    await tick();
    assert.ok(delay()>=108000 && delay()<=112000,'wake near the two-minute threshold');
    db.prepare("UPDATE orders SET created_at=datetime('now','-3 minutes') WHERE id=?").run(id);
    scheduler.wake();
    await tick();
    assert.equal(delay(),UNROUTABLE_INTERVAL_MS,'an overdue order without recipients should not hot-poll SQLite');
    db.prepare("UPDATE orders SET status='paid' WHERE id=?").run(id);
    scheduler.wake();
    await tick();
    assert.equal(delay(),IDLE_INTERVAL_MS,'cleared order returns to idle mode');
    assert.equal(runs,4);
  } finally {
    scheduler.stop();
  }
});

test('the SQL scan scheduler selects deadlines without selecting private customer records',()=>{
  const id=order('TG-SCHED-DEADLINE',null,'-5 seconds');
  try {
    const next=nextUnpaidAlertDelay();
    assert.ok(next>=113000&&next<=117000,'pending order wakes close to 120 seconds');
    db.prepare("UPDATE orders SET created_at=datetime('now','-3 minutes') WHERE id=?").run(id);
    assert.equal(nextUnpaidAlertDelay(),UNROUTABLE_INTERVAL_MS);
    db.prepare("UPDATE orders SET reservation_status='released' WHERE id=?").run(id);
    assert.equal(nextUnpaidAlertDelay(),IDLE_INTERVAL_MS);
  } finally {
    db.prepare("DELETE FROM orders WHERE id=?").run(id);
  }
});

test('pending orders alert only their active point manager, once', async () => {
  const a=manager('angelina-a','900000000001');
  const b=manager('manager-b','900000000002');
  point('zveryuga-unpaid',a);
  point('barklay-unpaid',b);
  const x=order('TG-UNPAID-TWO-MIN','zveryuga-unpaid','-3 minutes');
  const y=order('TG-UNPAID-OTHER','barklay-unpaid','-3 minutes');
  const fresh=order('TG-UNPAID-FRESH','zveryuga-unpaid','-30 seconds');
  assert.equal(responsibleManagerChat(db.prepare('SELECT * FROM orders WHERE id=?').get(x)),'900000000001');
  assert.ok(pendingOrderIds().includes(x));
  assert.ok(pendingOrderIds().includes(y));
  assert.ok(!pendingOrderIds().includes(fresh));

  const send=sender();
  const results=await runUnpaidOrderAlertCheck(send);
  assert.equal(results.filter(z=>z.ok).length,2);
  assert.deepEqual(send.calls.map(z=>z.chat).sort(),['900000000001','900000000002']);
  const z=send.calls.find(q=>q.chat==='900000000001');
  assert.match(z.message,/TG-UNPAID-TWO-MIN/);
  assert.match(z.message,/79131234567/);
  assert.doesNotMatch(z.message,/TG-UNPAID-OTHER/);
  assert.match(z.message,/Заказ не оплачен 2 минуты/);
  assert.ok(z.options.reply_markup.inline_keyboard[0][0].url.startsWith('https://t.me/+79131234567?text='));
  assert.match(new URL(z.options.reply_markup.inline_keyboard[0][0].url).searchParams.get('text'),/Лёгкое говяжье \(50 г\).*zveryuga-unpaid/);
  assert.equal((await runUnpaidOrderAlertCheck(send)).length,0);
  assert.equal(send.calls.length,2);
  assert.deepEqual(db.prepare("SELECT status FROM unpaid_order_alert_log WHERE alert_type='pending' ORDER BY order_id").all()
    .map(row=>row.status),['sent','sent']);
});

test('already paid, failed and released orders never receive pending alerts', async () => {
  const mgr=manager('manager-paid','900000000003');
  point('paid-unpaid',mgr);
  const paid=order('TG-PAID-TEST','paid-unpaid','-4 minutes','paid');
  const failed=order('TG-CANCEL-TEST','paid-unpaid','-4 minutes','failed');
  const released=order('TG-RELEASE-TEST','paid-unpaid','-4 minutes','pending','released');
  const send=sender();
  for(const id of [paid,failed,released]){
    assert.ok(!pendingOrderIds().includes(id));
    assert.equal((await sendUnpaidOrderAlert(id,'pending',null,send)).skipped,true);
  }
  assert.equal(send.calls.length,0);
});

test('unlinked and inactive managers never receive private numbers or reserve alert', async () => {
  const active=manager('awaiting-connect',null);
  const inactive=manager('manager-inactive','900000000004',0);
  point('missing-chat-unpaid',active);
  point('inactive-unpaid',inactive);
  const unlinked=order('TG-UNPAID-NO-CHAT','missing-chat-unpaid');
  const off=order('TG-UNPAID-INACTIVE','inactive-unpaid');
  const send=sender();
  assert.equal((await sendUnpaidOrderAlert(unlinked,'pending',null,send)).skipped,true);
  assert.equal((await sendUnpaidOrderAlert(off,'pending',null,send)).skipped,true);
  assert.equal(send.calls.length,0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM unpaid_order_alert_log WHERE order_id=?').get(unlinked).n,0);
  db.prepare('UPDATE managers SET telegram_chat_id=? WHERE id=?').run('900000000005',active);
  assert.equal((await sendUnpaidOrderAlert(unlinked,'pending',null,send)).ok,true);
  assert.deepEqual(send.calls.map(z=>z.chat),['900000000005']);
});

test('inactive primary manager cannot fall back to a historical manager', async () => {
  const inactive=manager('inactive-primary','900000000006',0);
  const historical=manager('stale-referral','900000000007');
  point('old-points-unpaid',inactive);
  db.prepare('INSERT INTO manager_points(manager_id,point_id,point_name,point_type) VALUES (?,?,?,?)')
    .run(historical,'old-points-unpaid','История','Груминг');
  const id=order('TG-UNPAID-OLD-MANAGER','old-points-unpaid');
  const send=sender();
  assert.equal(responsibleManagerChat(db.prepare('SELECT * FROM orders WHERE id=?').get(id)),null);
  assert.equal((await sendUnpaidOrderAlert(id,'pending',null,send)).skipped,true);
  assert.equal(send.calls.length,0);
});

test('legacy point without primary manager allows only one active manager', async () => {
  const a=manager('legacy-a','900000000008');
  const b=manager('legacy-b','900000000009');
  point('legacy-point-unpaid',null);
  db.prepare('INSERT INTO manager_points(manager_id,point_id,point_name,point_type) VALUES (?,?,?,?)')
    .run(a,'legacy-point-unpaid','Точка','Груминг');
  const id=order('TG-UNPAID-LEGACY','legacy-point-unpaid');
  assert.equal(responsibleManagerChat(db.prepare('SELECT * FROM orders WHERE id=?').get(id)),'900000000008');
  db.prepare('INSERT INTO manager_points(manager_id,point_id,point_name,point_type) VALUES (?,?,?,?)')
    .run(b,'legacy-point-unpaid','Точка 2','Груминг');
  assert.equal(responsibleManagerChat(db.prepare('SELECT * FROM orders WHERE id=?').get(id)),null);
});

test('failed payment alerts point manager immediately, not the shared service chat', async () => {
  const mgr=manager('failed-manager','900000000010');
  point('failed-point-unpaid',mgr);
  const id=order('TG-FAILED-IN-POINT','failed-point-unpaid','-10 seconds','failed','released');
  const send=sender();
  assert.equal((await sendUnpaidOrderAlert(id,'failed','ЮKassa: отменён платеж',send)).ok,true);
  assert.deepEqual(send.calls.map(z=>z.chat),['900000000010']);
  assert.match(send.calls[0].message,/Платёж не состоялся/);
  assert.match(send.calls[0].message,/Причина:/);
  assert.equal((await sendUnpaidOrderAlert(id,'failed',null,send)).skipped,true);
  assert.equal(send.calls.length,1);
});


function admin(name, chat, active=1) {
  const login='unpaid-'+name;
  return Number(db.prepare(
    'INSERT INTO admins (login,password_hash,full_name,telegram_chat_id,active) VALUES (?,?,?,?,?)'
  ).run(login,'test-hash',name,chat,active).lastInsertRowid);
}
function isolateAdminAlerts() {
  db.prepare('DELETE FROM admins').run();
  // Prevent a new admin's enrollment in a test from picking up old pending
  // fixtures from unrelated tests. Paid orders are excluded by the scheduler.
  db.prepare("UPDATE orders SET status='paid' WHERE status='pending'").run();
}

test('manager and administrator get independent two-minute notices with manager name', async () => {
  isolateAdminAlerts();
  const m=manager('dual-manager','900000000021');
  point('dual-unpaid',m);
  const a=admin('admin-one','900000000022');
  const b=admin('admin-two','900000000023');
  const id=order('TG-UNPAID-ADMIN-ONE','dual-unpaid');
  const send=sender();
  const opts={...send,businessChatId:''};
  const summary=await runUnpaidOrderAlertCheck(opts);
  assert.equal(summary.length,1);
  assert.equal(summary[0].manager_sent,true);
  assert.equal(summary[0].admin_sent,true);
  assert.equal(summary[0].sent_count,3);
  assert.deepEqual(send.calls.map(x=>x.chat).sort(),[
    '900000000021','900000000022','900000000023']);
  const notice=send.calls.find(x=>x.chat==='900000000022').message;
  assert.ok(send.calls.every(x=>x.options.reply_markup.inline_keyboard[0][0].url.startsWith('https://t.me/+79131234567?text=')));
  assert.match(notice,/Готовое сообщение клиенту/);
  assert.match(notice,/Ответственный менеджер: dual-manager/);
  assert.match(notice,/TG-UNPAID-ADMIN-ONE/);
  assert.match(notice,/79131234567/);
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS n FROM unpaid_order_admin_alert_log WHERE order_id=? AND status=?'
  ).get(id,'sent').n,2);
  assert.equal((await runUnpaidOrderAlertCheck(opts)).length,0);
  assert.equal(send.calls.length,3);
  assert.equal(a>0&&b>0,true);
});

test('administrator still receives message when manager has no Telegram or is unassigned', async () => {
  isolateAdminAlerts();
  admin('admin-no-manager','900000000024');
  const inactive=manager('no-telegram-manager',null);
  point('admin-only-point',inactive);
  const id=order('TG-UNPAID-ADMIN-ONLY','admin-only-point');
  const unassigned=order('TG-UNPAID-UNASSIGNED','no-matching-point');
  const send=sender();
  const opts={...send,businessChatId:''};
  const first=await sendUnpaidOrderAlert(id,'pending',null,opts);
  assert.equal(first.ok,true);
  assert.equal(first.manager_sent,false);
  assert.equal(first.admin_sent,true);
  assert.deepEqual(send.calls.map(x=>x.chat),['900000000024']);
  const second=await sendUnpaidOrderAlert(unassigned,'pending',null,opts);
  assert.equal(second.admin_sent,true);
  assert.equal(second.manager_sent,false);
  assert.match(send.calls[1].message,/не назначен/);
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS n FROM unpaid_order_alert_log WHERE order_id=?'
  ).get(id).n,0,'manager ledger must not be falsely marked sent');
});

test('one chat having both manager and admin roles gets a single administrative message', async () => {
  isolateAdminAlerts();
  const m=manager('dual-role-manager','900000000025');
  point('dual-role-point',m);
  admin('also-admin','900000000025');
  admin('second-admin-same-chat','900000000025');
  const id=order('TG-UNPAID-DUAL-ROLE','dual-role-point');
  const send=sender();
  const opts={...send,businessChatId:'900000000025'};
  const result=await sendUnpaidOrderAlert(id,'pending',null,opts);
  assert.equal(result.sent_count,1);
  assert.deepEqual(send.calls.map(x=>x.chat),['900000000025']);
  assert.match(send.calls[0].message,/Ответственный менеджер: dual-role-manager/);
  assert.equal((await sendUnpaidOrderAlert(id,'pending',null,opts)).skipped,true);
  assert.equal(send.calls.length,1);
});

test('service admin chat receives one copy and inactive admins are excluded', async () => {
  isolateAdminAlerts();
  admin('inactive-admin','900000000026',0);
  admin('service-admin','900000000027');
  const id=order('TG-UNPAID-SERVICE','unassigned-service-point');
  const send=sender();
  const opts={...send,businessChatId:'-1009000000001'};
  const result=await sendUnpaidOrderAlert(id,'pending',null,opts);
  assert.equal(result.admin_sent,true);
  assert.deepEqual(send.calls.map(x=>x.chat).sort(),['-1009000000001','900000000027']);
  assert.ok(send.calls.every(x=>x.chat!=='900000000026'));
  assert.equal((await sendUnpaidOrderAlert(id,'pending',null,opts)).skipped,true);
});

test('an already paid order does not alert any manager or administrator', async () => {
  isolateAdminAlerts();
  const a=admin('paid-admin','900000000028');
  const m=manager('paid-manager-two','900000000029');
  point('paid-two-point',m);
  const id=order('TG-PAID-NO-ADMIN','paid-two-point','-3 minutes','paid');
  const send=sender();
  assert.equal((await sendUnpaidOrderAlert(id,'pending',null,{...send,businessChatId:''})).skipped,true);
  assert.equal(send.calls.length,0);
  assert.equal(a>0,true);
});

test('if admin send fails only that recipient may be retried, without resending others', async () => {
  isolateAdminAlerts();
  const m=manager('retry-manager','900000000030');
  point('retry-point',m);
  admin('retry-admin-a','900000000031');
  admin('retry-admin-b','900000000032');
  const id=order('TG-UNPAID-RETRY','retry-point');
  const calls=[];
  const opts={
    businessChatId:'',
    sendToChat:async(chat,text)=>{
      calls.push(chat);
      return chat==='900000000031' && calls.filter(x=>x===chat).length===1
        ? {ok:false,error:'Temporary Telegram failure'} : {ok:true};
    },
  };
  const first=await sendUnpaidOrderAlert(id,'pending',null,opts);
  assert.equal(first.sent_count,2);
  assert.equal(first.failed_count,1);
  assert.equal((await sendUnpaidOrderAlert(id,'pending',null,opts)).skipped,true);
  assert.equal(calls.length,3);
  // Make the retry due, without introducing actual waiting into the test.
  db.prepare(
    "UPDATE unpaid_order_admin_alert_log SET created_at=datetime('now','-31 seconds') " +
    "WHERE order_id=? AND target_chat_id=?"
  ).run(id,'900000000031');
  assert.ok(pendingOrderIds(opts).includes(id));
  const retry=await runUnpaidOrderAlertCheck(opts);
  assert.equal(retry.length,1);
  assert.equal(retry[0].sent_count,1);
  assert.deepEqual(calls,['900000000030','900000000031','900000000032','900000000031']);
  assert.equal((await runUnpaidOrderAlertCheck(opts)).length,0);
});

test('canceled payment reaches administrator immediately, only once per type', async () => {
  isolateAdminAlerts();
  admin('failed-payment-admin','900000000033');
  const id=order('TG-FAILED-ADMIN','unassigned-failed-point','-10 seconds','failed','released');
  const send=sender();
  const opts={...send,businessChatId:''};
  const result=await sendUnpaidOrderAlert(id,'failed','ЮKassa: отмена',opts);
  assert.equal(result.admin_sent,true);
  assert.match(send.calls[0].message,/Платёж не состоялся/);
  assert.match(send.calls[0].message,/Причина: ЮKassa: отмена/);
  assert.equal((await sendUnpaidOrderAlert(id,'failed','ЮKassa: отмена',opts)).skipped,true);
  assert.equal(send.calls.length,1);
});


test('pending-order polling uses a partial index instead of scanning paid order history',()=>{
  const row=db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_orders_pending_notification_scan'"
  ).get();
  assert.ok(row?.sql,'expected the partial index for the 15-second poller');
  assert.match(row.sql,/WHERE status='pending' AND reservation_status='active'/);
  // The indexed condition matches the actual scheduled query verbatim.
  assert.ok(!row.sql.includes("status='paid'"));
});


test('batched polling preserves each admin recipient retry and manager deduplication',()=>{
  isolateAdminAlerts();
  const mgr=manager('batch-loop-manager','900000000101');
  point('batch-loop-point',mgr);
  admin('batch-loop-a','900000000102');
  admin('batch-loop-b','900000000103');
  const first=order('TG-BATCH-01','batch-loop-point','-3 minutes');
  const second=order('TG-BATCH-02','batch-loop-point','-3 minutes');
  const third=order('TG-BATCH-03','batch-loop-point','-3 minutes');
  const opts={businessChatId:''};
  const initially=pendingOrderIds(opts);
  for(const id of [first,second,third])assert.ok(initially.includes(id));
  // The manager already received all three; admin A received the first
  // and failed on the second, while admin B has not received anything.
  for(const id of [first,second,third]){
    db.prepare("INSERT INTO unpaid_order_alert_log(order_id,alert_type,status) VALUES(?,'pending','sent')")
      .run(id);
  }
  db.prepare("INSERT INTO unpaid_order_admin_alert_log(order_id,alert_type,target_chat_id,status) VALUES(?,'pending',?,'sent')")
    .run(first,'900000000102');
  db.prepare("INSERT INTO unpaid_order_admin_alert_log(order_id,alert_type,target_chat_id,status,created_at) " +
    "VALUES(?,'pending',?,'failed',datetime('now','-31 seconds'))").run(second,'900000000102');
  db.prepare("INSERT INTO unpaid_order_admin_alert_log(order_id,alert_type,target_chat_id,status) " +
    "VALUES(?,'pending',?,'sent')").run(second,'900000000103');
  assert.ok(pendingOrderIds(opts).includes(first),'admin B has not received first order');
  assert.ok(pendingOrderIds(opts).includes(second),'admin A failed and retry is due');
  assert.ok(pendingOrderIds(opts).includes(third),'admin A and B never received third');
  // Once both admins have received, the manager ledger suppresses duplicates.
  db.prepare("INSERT INTO unpaid_order_admin_alert_log(order_id,alert_type,target_chat_id,status) VALUES(?,'pending',?,'sent')")
    .run(first,'900000000103');
  db.prepare("UPDATE unpaid_order_admin_alert_log SET status='sent' WHERE order_id=? AND target_chat_id=?")
    .run(second,'900000000102');
  db.prepare("INSERT INTO unpaid_order_admin_alert_log(order_id,alert_type,target_chat_id,status) VALUES(?,'pending',?,'sent')")
    .run(third,'900000000102');
  db.prepare("INSERT INTO unpaid_order_admin_alert_log(order_id,alert_type,target_chat_id,status) VALUES(?,'pending',?,'sent')")
    .run(third,'900000000103');
  for(const id of [first,second,third])assert.ok(!pendingOrderIds(opts).includes(id));
  // A new admin must still receive every pending order.
  admin('batch-loop-new','900000000104');
  for(const id of [first,second,third])assert.ok(pendingOrderIds(opts).includes(id));
});

test('batched pending scan uses the existing partial and ledger indexes',()=>{
  const sql=[
    "SELECT o.id, o.point_id, ml.order_id AS manager_logged,",
    "al.target_chat_id AS admin_chat_id, al.status AS admin_status",
    "FROM orders o",
    "LEFT JOIN unpaid_order_alert_log ml ON ml.order_id=o.id AND ml.alert_type='pending'",
    "LEFT JOIN unpaid_order_admin_alert_log al ON al.order_id=o.id AND al.alert_type='pending'",
    "WHERE o.status='pending' AND o.reservation_status='active'",
    "AND o.created_at<=datetime('now','-2 minutes')",
    "AND o.created_at>=datetime('now','-30 minutes') ORDER BY o.id"
  ].join(' ');
  const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all().map(row=>String(row.detail)).join('\n');
  // SQLite may prefer the selective status+date index for this range scan,
  // or the smaller partial index when the pending queue is sparse.
  assert.match(plan,/idx_orders_(?:pending_notification_scan|status_created)/);
  assert.doesNotMatch(plan,/SCAN o\b/);
  assert.match(plan,/sqlite_autoindex_unpaid_order_alert_log_1/);
  assert.match(plan,/sqlite_autoindex_unpaid_order_admin_alert_log_1/);
  // Never load raw phone, buyer names or order items in the frequent scan.
  const source=fs.readFileSync(path.join(__dirname,'unpaid-order-alerts.js'),'utf8');
  const scan=source.split('function pendingOrderIds(options = {}) {')[1]
    .split('async function runUnpaidOrderAlertCheck')[0];
  assert.doesNotMatch(scan,/customer_phone|customer_name|order_items|SELECT \*/);
  assert.equal((scan.match(/\.all\(\)/g)||[]).length,1,
    'the scan must use one SQLite query even for multiple pending orders and admins');
});

test('fresh orders, released reservations and payments never trigger batched alerts',()=>{
  isolateAdminAlerts();
  admin('batch-only-admin','900000000105');
  const fresh=order('TG-BATCH-FRESH',null,'-10 seconds');
  const released=order('TG-BATCH-RELEASED',null,'-3 minutes','pending','released');
  const paid=order('TG-BATCH-PAID',null,'-3 minutes','paid','active');
  const old=order('TG-BATCH-OLD',null,'-40 minutes','pending','active');
  const ids=pendingOrderIds({businessChatId:''});
  for(const id of [fresh,released,paid,old])assert.ok(!ids.includes(id));
});

test('notified old orders go idle while fresh orders still wake on their two-minute deadline',()=>{
  isolateAdminAlerts();
  const previousChat=process.env.TG_CHAT_ID;
  delete process.env.TG_CHAT_ID;
  const m=manager('already-notified-manager','900000000111');
  point('already-notified-point',m);
  const old=order('TG-SENT-OLD','already-notified-point','-3 minutes');
  let fresh=null;
  try {
    db.prepare("INSERT INTO unpaid_order_alert_log(order_id,alert_type,status) VALUES(?,'pending','sent')").run(old);
    assert.equal(nextUnpaidAlertDelay(),IDLE_INTERVAL_MS,
      'sent notification must not force a 15-second check for 30 minutes');
    fresh=order('TG-NEW-DEADLINE','already-notified-point','-20 seconds');
    const delay=nextUnpaidAlertDelay();
    assert.ok(delay>=99000 && delay<=102000,
      'next unnotified order wakes at about 120 seconds from its creation');
    db.prepare("UPDATE orders SET created_at=datetime('now','-3 minutes') WHERE id=?").run(fresh);
    assert.equal(nextUnpaidAlertDelay(),POLL_INTERVAL_MS,
      'the due unnotified order still needs a short retry interval');
  } finally {
    db.prepare("UPDATE orders SET status='paid' WHERE id=?").run(old);
    if(fresh)db.prepare("UPDATE orders SET status='paid' WHERE id=?").run(fresh);
    if(previousChat===undefined)delete process.env.TG_CHAT_ID;
    else process.env.TG_CHAT_ID=previousChat;
  }
});

test('failed admin alert wakes at retry deadline without replaying sent messages',()=>{
  isolateAdminAlerts();
  const previousChat=process.env.TG_CHAT_ID;
  delete process.env.TG_CHAT_ID;
  const m=manager('backoff-manager','900000000112');
  point('backoff-point',m);
  const adminId=admin('backoff-admin','900000000113');
  const id=order('TG-BACKOFF','backoff-point','-3 minutes');
  try {
    assert.equal(nextUnpaidAlertDelay(),POLL_INTERVAL_MS);
    db.prepare("INSERT INTO unpaid_order_alert_log(order_id,alert_type,status) VALUES(?,'pending','sent')").run(id);
    db.prepare("INSERT INTO unpaid_order_admin_alert_log(order_id,alert_type,target_chat_id,status) " +
      "VALUES(?,'pending',?,'failed')").run(id,'900000000113');
    assert.ok(!pendingOrderIds({businessChatId:''}).includes(id),
      'Telegram failure is not retried before cooldown');
    const delay=nextUnpaidAlertDelay();
    assert.ok(delay>=25000 && delay<=32000,
      'retry should be scheduled close to 30 seconds after failure');
    db.prepare("UPDATE unpaid_order_admin_alert_log SET created_at=datetime('now','-31 seconds') " +
      "WHERE order_id=? AND target_chat_id=?").run(id,'900000000113');
    assert.equal(nextUnpaidAlertDelay(),POLL_INTERVAL_MS);
  } finally {
    db.prepare("UPDATE orders SET status='paid' WHERE id=?").run(id);
    db.prepare("DELETE FROM admins WHERE id=?").run(adminId);
    if(previousChat===undefined)delete process.env.TG_CHAT_ID;
    else process.env.TG_CHAT_ID=previousChat;
  }
});


test('read-only background unpaid-order scan returns routing columns without customer details', async () => {
  const {createPendingOrderSnapshotBroker}=require('./pending-order-snapshot');
  const broker=createPendingOrderSnapshotBroker();
  const due = order('TG-BG-READER-DUE',null,'-3 minutes');
  const future = order('TG-BG-READER-FRESH',null,'-10 seconds');
  const completed = order('TG-BG-READER-PAID',null,'-3 minutes','paid');
  try {
    const rows = await broker.rows(db.DB_PATH);
    assert.ok(rows.some(row => row.id === due));
    assert.ok(rows.some(row => row.id === future));
    assert.ok(!rows.some(row => row.id === completed));
    const row = rows.find(row => row.id === due);
    assert.deepEqual(Object.keys(row).sort(), [
      'admin_chat_id','admin_created_at','admin_retry_due','admin_status',
      'created_at','id','manager_logged','point_id'
    ]);
    assert.ok(!Object.hasOwn(row, 'customer_phone'));
  } finally {
    for (const id of [due,future,completed])
      db.prepare('DELETE FROM orders WHERE id=?').run(id);
  }
});

test('worker snapshot schedules overdue unrouteable orders without hot polling', () => {
  const { nextUnpaidAlertDelayFromRows } = require('./unpaid-order-alerts');
  const now = Date.now();
  const createdAt = ms => new Date(ms).toISOString().slice(0,19).replace('T',' ');
  const fresh = [{ created_at: createdAt(now-10000), manager_logged:null, admin_chat_id:null }];
  const overdue = [{ created_at: createdAt(now-180000), manager_logged:null, admin_chat_id:null }];
  const routed = [{ created_at: createdAt(now-180000), manager_logged:1, admin_chat_id:null }];
  assert.ok(nextUnpaidAlertDelayFromRows(now, fresh, []) >= 109000);
  assert.ok(nextUnpaidAlertDelayFromRows(now, fresh, []) <= 112000);
  assert.equal(nextUnpaidAlertDelayFromRows(now, overdue, []), UNROUTABLE_INTERVAL_MS);
  assert.equal(nextUnpaidAlertDelayFromRows(now, overdue, [17]), POLL_INTERVAL_MS);
  assert.equal(nextUnpaidAlertDelayFromRows(now, routed, []), IDLE_INTERVAL_MS);
});


test('pending reminder cannot send at 119 seconds; at 120 seconds both recipients get a single notice', async()=>{
  isolateAdminAlerts();
  const mgr=manager('two-minute-boundary','900000000201');
  point('two-minute-boundary-point',mgr);
  admin('two-minute-boundary-admin','900000000202');
  const id=order('TG-TWO-MINUTE-BOUNDARY','two-minute-boundary-point','-119 seconds');
  const send=sender();
  const opts={...send,businessChatId:''};
  try{
    // Keep the negative case robust across a wall-clock second rollover.
    db.prepare("UPDATE orders SET created_at=datetime('now','-90 seconds') WHERE id=?").run(id);
    assert.ok(!pendingOrderIds(opts).includes(id));
    assert.equal((await sendUnpaidOrderAlert(id,'pending',null,opts)).skipped,true);
    assert.equal(send.calls.length,0);
    const now=Date.now();
    const timestamp=ms=>new Date(ms).toISOString().slice(0,19).replace('T',' ');
    const exactNow=Math.floor(now/1000)*1000;
    const rows=[{id,point_id:'two-minute-boundary-point',created_at:timestamp(exactNow-119000),manager_logged:null,admin_chat_id:null}];
    assert.ok(!pendingOrderIds({...opts,prefetchedRows:rows,nowMs:exactNow}).includes(id));
    assert.ok(pendingOrderIds({...opts,prefetchedRows:rows,nowMs:exactNow+1000}).includes(id));
    db.prepare("UPDATE orders SET created_at=datetime('now','-120 seconds') WHERE id=?").run(id);
    assert.ok(pendingOrderIds(opts).includes(id));
    assert.equal((await sendUnpaidOrderAlert(id,'pending',null,opts)).sent_count,2);
    assert.ok(send.calls.every(c=>c.message.includes('Заказ не оплачен 2 минуты')));
    assert.equal((await sendUnpaidOrderAlert(id,'pending',null,opts)).skipped,true);
    assert.equal(send.calls.length,2);
  }finally{isolateAdminAlerts();}
});

test('background unpaid scheduler aligns healthy empty reads but wakes immediately',async()=>{
  const {nextIdlePendingRecheckDelay}=require('./pending-order-snapshot');
  let now=Date.parse('2026-12-18T00:00:05Z'),timer=null,reads=0;
  const scheduler=createUnpaidAlertScheduler({
    database:{prepare(){throw Error('empty queue must not query main connection');}},
    backgroundRead:async()=>{reads++;return [];},
    now:()=>now,
    setTimer:(fn,delay)=>{timer={fn,delay,unref(){}};return timer;},
    clearTimer:t=>{if(timer===t)timer=null;},
  });
  async function fire(){
    const t=timer;assert.ok(t);timer=null;t.fn();
    await new Promise(resolve=>setImmediate(resolve));
  }
  try{
    scheduler.start();assert.equal(timer.delay,3000);
    now+=3000;await fire();
    assert.equal(reads,1);
    assert.equal(timer.delay,nextIdlePendingRecheckDelay(now));
    scheduler.wake();assert.equal(timer.delay,0);
    await fire();assert.equal(reads,2);
    assert.equal(timer.delay,nextIdlePendingRecheckDelay(now));
  }finally{scheduler.stop();}
  assert.equal(timer,null);
});

test('committed creation time schedules a two-minute reminder without an immediate extra read',async()=>{
  let now=Date.parse('2026-12-18T00:01:00Z'),timer=null,reads=0,release;
  const stamp=ms=>new Date(ms).toISOString().slice(0,19).replace('T',' ');
  const scheduler=createUnpaidAlertScheduler({
    database:{prepare(){throw Error('deadline hint must not read SQLite');}},
    backgroundRead:()=>{reads++;return new Promise(resolve=>{release=resolve;});},
    now:()=>now,setTimer:(fn,delay)=>{timer={fn,delay,unref(){}};return timer;},
    clearTimer:t=>{if(timer===t)timer=null;}
  });
  try{
    scheduler.start();scheduler.wakeForCreatedAt(stamp(now));
    assert.equal(timer.delay,3000,'startup read retains priority');
    now+=3000;const t=timer;timer=null;t.fn();
    assert.equal(reads,1);
    scheduler.wakeForCreatedAt(stamp(now));
    scheduler.wakeForCreatedAt(stamp(now-30000));
    scheduler.wakeForCreatedAt(stamp(now+1000));
    assert.equal(timer,null);
    now+=5000;release([]);await new Promise(resolve=>setImmediate(resolve));
    assert.equal(timer.delay,86000);
    scheduler.wakeForCreatedAt(stamp(now));
    assert.equal(timer.delay,86000,'a later order must not postpone the earlier alert');
    scheduler.wakeForCreatedAt(stamp(now-60000));
    assert.equal(timer.delay,61000);
    assert.equal(reads,1);
    scheduler.wakeForCreatedAt('invalid');
    assert.equal(timer.delay,0);
  }finally{scheduler.stop();}
});
