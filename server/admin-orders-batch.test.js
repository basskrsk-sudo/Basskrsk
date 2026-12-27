'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-admin-orders-batch-'));
process.env.DATA_DIR = dir;

const db = require('./db');
const { signToken } = require('./auth');
const { registerOrderRoutes } = require('./routes-orders');

const routes = new Map();
registerOrderRoutes({
  get: (path, handler) => routes.set('GET ' + path, handler),
  post: (path, handler) => routes.set('POST ' + path, handler), put() {}, delete() {},
});

function list(query = {}, token = signToken({ role:'admin', id:1, login:'admin-batch-test', adminRole:'super' })) {
  const res = {
    statusCode: 0, payload: null,
    writeHead(code) { this.statusCode = code; return this; },
    end(raw) { this.payload = JSON.parse(raw); },
  };
  routes.get('GET /api/orders')({
    headers: token ? { authorization: 'Bearer ' + token } : {},
  }, res, { query, params:{} });
  return res;
}

const insertOrder = db.prepare(
  'INSERT INTO orders (order_code, customer_name, customer_phone, pickup_point, ' +
  'subtotal, total, payment_method, status, partner_name) VALUES (?,?,?,?,?,?,?,?,?)'
);
const insertItem = db.prepare(
  'INSERT INTO order_items (order_id, name, weight, price, qty, is_custom) VALUES (?,?,?,?,?,?)'
);
function order(code, status, itemNames = []) {
  const id = Number(insertOrder.run(code, 'Покупатель', '79990001122', 'БаркЛай',
    250, 250, 'sbp', status, 'Грумер').lastInsertRowid);
  itemNames.forEach((name, i) => insertItem.run(id, name, '50 г', 250, i + 1, 0));
  return id;
}

test('empty list preserves shape and does not generate a batch IN () query', () => {
  const res = list({ limit:'500' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.payload.orders, []);
});

test('admin list preserves order, item sequence and fields with status filter', () => {
  const first = order('batch-1', 'paid', ['Лёгкое', 'Сердце']);
  const second = order('batch-2', 'pending');
  order('batch-3', 'paid', ['Печень']);

  const res = list({ limit:'20' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.payload.orders.map(o=>o.order_code), ['batch-3','batch-2','batch-1']);
  assert.deepEqual(res.payload.orders[2].items.map(i=>i.name), ['Лёгкое','Сердце']);
  assert.deepEqual(res.payload.orders[1].items, []);
  assert.equal(res.payload.orders[2].items[0].qty, 1);
  assert.equal(res.payload.orders[2].items[1].qty, 2);
  assert.equal(res.payload.orders[2].items[0].is_custom, 0);
  assert.equal(res.payload.orders[2].partner_name, 'Грумер');
  assert.equal(res.payload.orders[2].recovered, 0);
  assert.equal(res.payload.orders[2].id, first);
  assert.equal(res.payload.orders[1].id, second);
  assert.deepEqual(Object.keys(res.payload.orders[2].items[0]).sort(),
    ['variant_id','name','weight','price','qty','is_custom'].sort());

  const paid = list({ status:'paid', limit:'10' });
  assert.deepEqual(paid.payload.orders.map(o=>o.order_code), ['batch-3','batch-1']);
  assert.equal(list({}, '').statusCode, 401);
});

test('500-order request stays within SQLite binding limit and returns correct items', () => {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < 510; i++) {
      order('batch-extra-' + i, 'paid', i % 3 === 0 ? ['Игрушка'] : []);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const res = list({ limit:'99999' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.orders.length, 500, 'legacy maximum remains 500');
  assert.equal(res.payload.orders[0].order_code, 'batch-extra-509');
  assert.equal(res.payload.orders[0].items.length, 0);
  assert.equal(res.payload.orders[2].items[0].name, 'Игрушка');
});

test('batch uses existing order-items index and avoids per-order SQL calls', () => {
  const source = fs.readFileSync(path.join(__dirname, 'routes-orders.js'), 'utf8');
  const section = source.split("router.get('/api/orders',")[1].split("router.get('/api/orders/:id'")[0];
  assert.doesNotMatch(section, /getItems\.all\(o\.id\)/);
  assert.match(section, /WHERE order_id IN \(\$\{markers\}\)/);
  assert.match(section, /ORDER BY order_id, id/);
  const details = db.prepare(
    'EXPLAIN QUERY PLAN SELECT order_id, name FROM order_items ' +
    'WHERE order_id IN (?,?,?) ORDER BY order_id,id'
  ).all(1,2,3).map(row => String(row.detail)).join(' ');
  assert.match(details, /idx_order_items_order/);
});


test('opt-in pages cap items at 50, visit all historic orders and survive a new sale',()=>{
  const existing=db.prepare("SELECT id FROM orders ORDER BY id DESC").all().map(row=>row.id);
  const first=list({paged:'1',limit:'99999',status:'all'});
  assert.equal(first.statusCode,200);
  assert.equal(first.payload.orders.length,50);
  assert.equal(first.payload.next_before_id,first.payload.orders.at(-1).id);
  assert.deepEqual(first.payload.orders.map(o=>o.id),existing.slice(0,50));
  order('AFTER-FIRST-PAGE','paid',['New']);
  let cursor=first.payload.next_before_id;
  const seen=first.payload.orders.map(o=>o.id);
  while(cursor!==null){
    const res=list({paged:'1',before_id:String(cursor)});
    assert.equal(res.statusCode,200);
    assert.ok(res.payload.orders.length<=50);
    seen.push(...res.payload.orders.map(o=>o.id));
    cursor=res.payload.next_before_id;
  }
  assert.deepEqual(seen,existing);
  assert.equal(new Set(seen).size,existing.length);
  assert.equal(list({paged:'1',limit:'-1'}).payload.orders.length,1);
  for(const cursor of ['0','-1','1.5','9007199254740992','1 OR 1=1'])
    assert.equal(list({paged:'1',before_id:cursor}).statusCode,400);
  assert.equal(list({paged:'1',status:'invalid'}).statusCode,400);
  assert.equal(list({paged:'1',q:'x'.repeat(101)}).statusCode,400);
  assert.equal(list({paged:'1'},'').statusCode,401);
});
test('status filter and full order number search include matches beyond the latest 500',()=>{
  const problem=order('OLDER-FAILED','failed',['Old']);
  const legacy=db.prepare("SELECT id FROM orders WHERE order_code='batch-1'").get().id;
  const number=require('./order-display-number').assignDisplayNumber(db,problem);
  const statuses=list({paged:'1',status:'problem'}).payload.orders;
  assert.ok(statuses.some(o=>o.order_code==='batch-2'));
  assert.ok(statuses.some(o=>o.id===problem));
  assert.ok(statuses.every(o=>['pending','failed'].includes(o.status)));
  assert.deepEqual(list({paged:'1',q:'batch-1'}).payload.orders.map(o=>o.id),[legacy]);
  for(const q of [number,number.toLowerCase(),String(problem),'XM-'+problem])
    assert.deepEqual(list({paged:'1',q}).payload.orders.map(o=>o.id),[problem]);
  assert.deepEqual(list({paged:'1',q:number,status:'paid'}).payload.orders,[]);
  assert.deepEqual(list({paged:'1',q:'%'}).payload.orders,[]);
});
test('historical recovery reference excludes secrets and referrers, and correction narrows to active salon groomers',()=>{
  const adminId=Number(db.prepare("INSERT INTO admins(login,password_hash,role,active) VALUES('orders-options-super','hash','super',1)").run().lastInsertRowid);
  db.prepare("INSERT INTO points(id,name,addr,icon) VALUES('orders-ref-a','Salon A','Address','X'),('orders-ref-b','Salon B','Address','X')").run();
  const p=db.prepare("INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_id,point_name,active,commission_rate) VALUES(?,?,?,?,?,?,?,?,?)");
  const a=Number(p.run('ORD-A','ord-a','hash','Active','79990010001','orders-ref-a','Salon A',1,.15).lastInsertRowid);
  const b=Number(p.run('ORD-B','ord-b','hash','Inactive','79990010002','orders-ref-a','Salon A',0,.2).lastInsertRowid);
  const c=Number(p.run('ORD-C','ord-c','hash','Other','79990010003','orders-ref-b','Salon B',1,.15).lastInsertRowid);
  const d=Number(p.run('ORD-D','ord-d','hash','Referrer','79990010004',null,'Referral',1,0).lastInsertRowid);
  const token=signToken({role:'admin',id:adminId,adminRole:'super',login:'orders-options-super'});
  function options(query={},auth=token){
    const res={statusCode:0,payload:null,writeHead(code){this.statusCode=code;return this;},end(raw){this.payload=JSON.parse(raw);}};
    routes.get('GET /api/orders/partner-options')({headers:auth?{authorization:'Bearer '+auth}:{}},res,{query,params:{}});
    return res;
  }
  const all=options();
  assert.equal(all.statusCode,200);
  assert.ok([a,b,c].every(id=>all.payload.partners.some(row=>row.id===id)));
  assert.ok(!all.payload.partners.some(row=>row.id===d));
  for(const row of all.payload.partners)
    assert.deepEqual(Object.keys(row).sort(),['active','commission_rate','full_name','id','point_id'].sort());
  assert.deepEqual(options({point_id:'orders-ref-a',active_only:'1'}).payload.partners.map(row=>row.id),[a]);
  assert.deepEqual(options({point_id:'orders-ref-a'}).payload.partners.map(row=>row.id),[b,a]);
  assert.equal(options({point_id:''}).statusCode,400);
  assert.equal(options({active_only:'0'}).statusCode,400);
  assert.equal(options({},'').statusCode,401);
  assert.equal(options({},signToken({role:'admin',id:adminId,adminRole:'admin'})).statusCode,403);
  db.prepare('UPDATE admins SET active=0 WHERE id=?').run(adminId);
  assert.equal(options().statusCode,403);
});
test('admin page requests server pages and ignores stale responses; errors hide stale order rows',async()=>{
  const vm=require('node:vm');
  const source=fs.readFileSync(path.join(__dirname,'../public/taiga-admin.html'),'utf8');
  const section=source.slice(source.indexOf('let allOrders = [];'),source.indexOf('function periodDays()'));
  const elements={'orders-status-filter':{value:'all'},'orders-search':{value:''}};
  const calls=[];
  const ctx=vm.createContext({URLSearchParams,document:{getElementById:id=>elements[id]},renderOrders(){},
    authFetch(url){return new Promise(resolve=>calls.push({url,resolve}));}});
  vm.runInContext(section+';globalThis.ui={loadOrders,reloadOrdersFilter,goOrdersPage,clearOrdersSearch,state:()=>({orderPage,allOrders,ordersLoading,ordersLoadError})};',ctx);
  const respond=(call,ids,next,ok=true)=>call.resolve({ok,json:async()=>ok?{orders:ids.map(id=>({id})),next_before_id:next}:{error:'offline'}});
  const plain=value=>JSON.parse(JSON.stringify(value));
  const first=ctx.ui.loadOrders({reset:true});
  assert.equal(calls[0].url,'/api/orders?paged=1&limit=50&status=all');
  respond(calls[0],[100,99],99);assert.equal(await first,true);
  const second=ctx.ui.goOrdersPage(1);
  assert.match(calls[1].url,/before_id=99/);
  respond(calls[1],[98,97],null);await second;
  assert.deepEqual(plain(ctx.ui.state().orderPage.previous),[null]);
  const back=ctx.ui.goOrdersPage(-1);
  assert.doesNotMatch(calls[2].url,/before_id/);
  respond(calls[2],[100,99],99);await back;
  const stale=ctx.ui.reloadOrdersFilter();
  elements['orders-status-filter'].value='problem';
  elements['orders-search'].value='old code';
  const latest=ctx.ui.reloadOrdersFilter();
  assert.match(calls[4].url,/status=problem&q=old\+code/);
  respond(calls[4],[1],null);await latest;
  respond(calls[3],[100],99);assert.equal(await stale,false);
  assert.deepEqual(plain(ctx.ui.state().allOrders),[{id:1}]);
  assert.equal(ctx.ui.state().orderPage.status,'problem');
  const failed=ctx.ui.clearOrdersSearch();respond(calls[5],[],null,false);await failed;
  assert.deepEqual(plain(ctx.ui.state().allOrders),[]);
  assert.equal(ctx.ui.state().ordersLoadError,'offline');
  assert.match(source,/\/api\/orders\/partner-options/);
  assert.doesNotMatch(source,/\/api\/partners\?days=365/);
});

test.after(() => {
  try { db.close(); } catch (_) {}
  fs.rmSync(dir, { recursive:true, force:true });
});


test('MAX admin summary preserves the last 100 order window, exact refund rules and eight compact rows',()=>{
  const adminId=Number(db.prepare("INSERT INTO admins(login,password_hash,role,active) VALUES(?,?,?,1)")
    .run('compact-summary-test','hash','admin').lastInsertRowid);
  const adminToken=signToken({role:'admin',id:adminId});
  function summary(token=adminToken){
    const res={statusCode:0,payload:null,setHeader(){},writeHead(s){this.statusCode=s;},end(raw){this.payload=JSON.parse(raw);}};
    routes.get('GET /api/admin/miniapp-summary')({headers:token?{authorization:'Bearer '+token}:{}},res,{query:{limit:'1'},params:{}});
    return res;
  }
  const created=[];
  const pointIds=['compact-live','compact-hub','compact-disabled'];
  try{
    const addPoint=db.prepare('INSERT INTO points(id,name,addr,icon,active,is_hub) VALUES(?,?,?,?,?,?)');
    addPoint.run(pointIds[0],'Live','Address','P',1,0);
    addPoint.run(pointIds[1],'Hub','Address','P',1,1);
    addPoint.run(pointIds[2],'Off','Address','P',0,0);
    for(let i=0;i<105;i++)created.push(order('compact-test-'+i,'paid',['Не передавать']));
    const update=db.prepare('UPDATE orders SET status=?,total=?,refund_status=?,refunded_amount=? WHERE id=?');
    update.run('pending',900,'none',null,created[104]);
    update.run('paid',250,'refunded',100,created[103]);
    update.run('paid',250,'refunded',250,created[102]);
    update.run('paid',250,'refunded',null,created[101]);
    update.run('paid',250,'refunded',0,created[100]);
    update.run('paid',250,'refunded',350,created[99]);
    const old=list({limit:'100'},adminToken).payload.orders;
    const net=o=>o.status!=='paid'||(o.refund_status==='refunded'&&o.refunded_amount==null)?0:Math.max(0,Number(o.total||0)-Number(o.refunded_amount||0));
    const expected=old.map(net);
    const result=summary();
    assert.equal(result.statusCode,200);
    assert.equal(result.payload.paid_orders_count,expected.filter(n=>n>0).length);
    assert.equal(result.payload.revenue,expected.reduce((a,b)=>a+b,0));
    assert.equal(result.payload.active_points_count,db.prepare('SELECT COUNT(*) AS n FROM points WHERE active=1 AND COALESCE(is_hub,0)=0').get().n);
    assert.deepEqual(result.payload.orders,old.slice(0,8).map(o=>({
      pickup_point:o.pickup_point,created_at:o.created_at,status:o.status,total:o.total,
      refund_status:o.refund_status,refunded_amount:o.refunded_amount
    })));
    assert.ok(JSON.stringify(result.payload).length<JSON.stringify(old).length);
    assert.equal(summary('').statusCode,401);
    assert.equal(summary(signToken({role:'manager',id:adminId})).statusCode,401);
    db.prepare('UPDATE admins SET active=0 WHERE id=?').run(adminId);
    assert.equal(summary().statusCode,401);
  }finally{
    db.prepare("DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE order_code LIKE 'compact-test-%')").run();
    db.prepare("DELETE FROM orders WHERE order_code LIKE 'compact-test-%'").run();
    for(const id of pointIds)db.prepare('DELETE FROM points WHERE id=?').run(id);
    db.prepare('DELETE FROM admins WHERE id=?').run(adminId);
  }
});


test('retired bulk paid-order wipe is denied even for a super admin; unpaid cleanup still works',()=>{
  const before=db.prepare('SELECT id,status,total FROM orders ORDER BY id').all();
  const paid=before.filter(o=>o.status==='paid');
  assert.ok(paid.length>0);
  function call(body,role='super'){
    const token=signToken({role:'admin',id:1,login:'admin-batch-test',adminRole:role});
    const res={statusCode:0,payload:null,writeHead(code){this.statusCode=code;return this;},end(raw){this.payload=JSON.parse(raw);}};
    routes.get('POST /api/orders/bulk-delete')({headers:{authorization:'Bearer '+token}},res,{body,query:{},params:{}});
    return res;
  }
  for(const role of ['super','admin']){
    const rejected=call({force:true,restore_stock:true},role);
    assert.equal(rejected.statusCode,403);
    assert.deepEqual(db.prepare('SELECT id,status,total FROM orders ORDER BY id').all(),before);
  }
  const normal=call({});
  assert.equal(normal.statusCode,200);
  assert.equal(normal.payload.skipped_paid,paid.length);
  assert.equal(normal.payload.deleted,before.length-paid.length);
  assert.deepEqual(db.prepare('SELECT id,status,total FROM orders ORDER BY id').all(),paid);
});
