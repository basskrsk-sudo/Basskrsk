'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Every test uses an isolated SQLite database, never /data from Amvera.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-manager-live-points-'));
const db = require('./db');
const { listCurrentManagerPoints } = require('./routes-managers');

function manager(code) {
  return Number(db.prepare(
    'INSERT INTO managers (mgr_code, login, password_hash, full_name, phone) VALUES (?, ?, ?, ?, ?)'
  ).run(code, code, 'hash', code, '79130000000').lastInsertRowid);
}

function point(id, name, managerId, active = 1) {
  db.prepare('INSERT INTO points (id,name,addr,icon,manager_id,active) VALUES (?,?,?,?,?,?)')
    .run(id, name, 'Красноярск, тест', '🏪', managerId, active);
}

function order(id, pointId, status, refundStatus, total) {
  db.prepare(
    'INSERT INTO orders (order_code, customer_name, customer_phone, pickup_point, point_id, ' +
    'subtotal, total, payment_method, status, refund_status) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).run(id, 'Покупатель', '79130000001', 'Точка', pointId, total, total, 'sbp', status, refundStatus);
}

test('current manager network only counts real active assigned points, not ghost history or another manager', () => {
  const angelina = manager('angelina-test');
  const another = manager('another-test');
  point('barklay-live', 'БаркЛай', angelina);
  point('second-live', 'Zveryuga', angelina);
  point('inactive', 'Старая закрытая', angelina, 0);
  point('other', 'Чужая точка', another);
  point('unassigned', 'Точка без менеджера', null);

  // Legacy referrals may contain no real point, an old name, or duplicates.
  db.prepare(
    'INSERT INTO manager_points (manager_id, point_id, point_name, point_type) VALUES (?,?,?,?)'
  ).run(angelina, null, 'Груминг Пушок', 'Груминг');
  db.prepare(
    'INSERT INTO manager_points (manager_id, point_id, point_name, point_type) VALUES (?,?,?,?)'
  ).run(angelina, 'barklay-live', 'Сир Барсик (старое название)', 'Груминг');
  db.prepare(
    'INSERT INTO manager_points (manager_id, point_id, point_name, point_type) VALUES (?,?,?,?)'
  ).run(angelina, 'barklay-live', 'Дубль', 'Груминг');

  order('paid-live', 'barklay-live', 'paid', 'none', 500);
  order('refunded-live', 'barklay-live', 'paid', 'refunded', 170);
  order('pending-live', 'barklay-live', 'pending', 'none', 400);
  order('paid-inactive', 'inactive', 'paid', 'none', 800);
  order('paid-other', 'other', 'paid', 'none', 900);

  const result = listCurrentManagerPoints(angelina);
  assert.deepEqual(result.map(row => row.point_name).sort(), ['Zveryuga','БаркЛай']);
  assert.equal(result.find(row => row.point_id === 'barklay-live').live_revenue, 500);
  assert.equal(result.find(row => row.point_id === 'second-live').live_revenue, 0);
  assert.equal(result.some(row => row.point_name.includes('Пушок')), false);
  assert.equal(result.some(row => row.point_id === 'inactive'), false);
  assert.equal(result.some(row => row.point_id === 'other'), false);
  assert.equal(result.some(row => row.point_id === 'unassigned'), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM manager_points WHERE manager_id=?')
    .get(angelina).n, 3, 'legacy referrals and payout history must not be deleted');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 5,
    'financial history is retained, even for inactive salons');
});

test('desktop manager reuses the authenticated point snapshot and one shared city directory',async()=>{
  const vm=require('node:vm');
  const html=fs.readFileSync(path.join(__dirname,'../public/taiga-manager.html'),'utf8');
  const first=html.indexOf('async function loadMyPoints(');
  const last=html.indexOf('function setRegFormMsg(',first);
  const cityStart=html.indexOf('let CITIES_CACHE = null;');
  const cityEnd=html.indexOf('async function onMgrLoginSuccess(',cityStart);
  assert.ok(first>=0&&last>first&&cityStart>=0&&cityEnd>cityStart);
  const calls=[];
  const profile={id:11,points:[{point_id:'p',point_name:'P',active:1}],current_points:[{point_id:'p',point_name:'P'}]};
  const elements={'newpt-city':{dataset:{},value:'',innerHTML:''},'np-point':{},'no-point':{}};
  let now=1000000,failCities=false;
  const ctx=vm.createContext({
    MY_POINTS:[],MY_LIVE_POINTS:[],myManagerId:11,myManagerCityId:'krsk',LAUNCH_BONUS:2000,
    Date:{now:()=>now},console,document:{getElementById:id=>elements[id]},
    authFetch:async url=>{
      calls.push(url);
      if(url==='/api/managers/me')return {ok:true,json:async()=>({manager:profile})};
      assert.equal(url,'/api/managers/me/registration-options');
      return {ok:true,json:async()=>({groomer_points:[{id:'p',name:'P',icon:'📍'}],owner_points:[]})};
    },
    fetch:async url=>{
      calls.push(url);assert.equal(url,'/api/cities');
      if(failCities)return {ok:false};
      return {ok:true,json:async()=>({cities:[{id:'krsk',name:'Красноярск'}]})};
    }
  });
  vm.runInContext(html.slice(first,last)+'\n'+html.slice(cityStart,cityEnd),ctx);
  await ctx.loadMyPoints(profile);
  assert.equal(calls.length,0);
  assert.equal(ctx.MY_LIVE_POINTS[0].pointId,'p');
  await ctx.loadMyPoints({id:11});
  assert.equal(calls.filter(x=>x==='/api/managers/me').length,1);
  await Promise.all([ctx.getCityName('krsk'),ctx.loadPointsForRegistrationForms()]);
  assert.equal(calls.filter(x=>x==='/api/cities').length,1,'concurrent forms and profile share the read');
  assert.equal(calls.filter(x=>x==='/api/managers/me/registration-options').length,1);
  assert.match(elements['np-point'].innerHTML,/value="p"/);
  assert.match(elements['no-point'].innerHTML,/Нет свободных точек/);
  assert.equal(elements['newpt-city'].value,'krsk');
  await ctx.getCityName('krsk');
  assert.equal(calls.filter(x=>x==='/api/cities').length,1);
  now+=600001;failCities=true;
  assert.equal(await ctx.getCityName('krsk'),'krsk');
  failCities=false;
  assert.equal(await ctx.getCityName('krsk'),'Красноярск');
  assert.equal(calls.filter(x=>x==='/api/cities').length,3,'failed directory read is not cached');
  assert.match(html,/await loadMyPoints\(found\);/);
});


test('manager registry batches 65 managers and aggregates shared historical/current points exactly once',()=>{
  const {readManagerRegistryDetails}=require('./manager-registry-data');
  const {getManagerUnpaidSummary}=require('./manager-payouts');
  const {registerManagerRoutes}=require('./routes-managers');
  const {signToken}=require('./auth');
  const ids=Array.from({length:65},(_,i)=>manager('registry-batch-'+i));
  const owner=ids[0],previous=ids[64];
  point('registry-live','Рабочая точка',owner);
  point('registry-empty','Пустая точка',owner);
  point('registry-disabled','Закрытая точка',owner,0);
  point('registry-hub','Склад',owner);
  db.prepare("UPDATE points SET is_hub=1 WHERE id='registry-hub'").run();
  const ledger=db.prepare('INSERT INTO manager_points(manager_id,point_id,point_name,point_type,bonus_paid,bonus_manager_amount) VALUES(?,?,?,?,?,?)');
  const paidLedger=Number(ledger.run(owner,'registry-live','Старое название','Груминг',1,2000).lastInsertRowid);
  ledger.run(owner,'registry-live','Дубль','Груминг',1,2500);
  ledger.run(owner,null,'Без точки','Груминг',1,null);
  ledger.run(previous,'registry-live','Историческая точка','Груминг',0,null);
  db.prepare('INSERT INTO manager_commission_payouts(manager_id,manager_name,amount) VALUES(?,?,?)').run(owner,'Manager',70);
  db.prepare('INSERT INTO manager_launch_bonus_payouts(manager_point_id,manager_id,manager_name,point_name,amount) VALUES(?,?,?,?,?)')
    .run(paidLedger,owner,'Manager','Салон',2000);
  order('registry-paid','registry-live','paid','none',500);
  order('registry-return','registry-live','paid','refunded',200);
  order('registry-pending','registry-live','pending','none',700);
  order('registry-hub-sale','registry-hub','paid','none',1000);
  const sql=[];
  const measured={prepare(query){sql.push(query);return db.prepare(query);}};
  assert.equal(readManagerRegistryDetails(measured,[]).size,0);
  assert.equal(sql.length,0);
  const all=readManagerRegistryDetails(measured,ids);
  assert.equal(all.size,65);
  assert.equal(sql.length,7,'three reads per manager batch plus a single unique-point revenue read');
  const revenueSql=sql.filter(s=>/FROM orders WHERE point_id IN/.test(s));
  assert.equal(revenueSql.length,1);
  assert.equal(all.get(owner).points.length,3);
  assert.deepEqual(all.get(owner).points.map(p=>p.revenue),[700,700,0]);
  assert.equal(all.get(previous).points[0].revenue,700);
  assert.deepEqual(all.get(previous).current_points,[]);
  assert.equal(all.get(owner).launch_bonus_unpaid,4500);
  assert.equal(all.get(owner).launch_bonus_paid_total,2000);
  assert.equal(all.get(owner).commission_paid_total,70);
  for(const id of ids)assert.deepEqual(all.get(id).current_points,listCurrentManagerPoints(id));
  assert.equal(all.get(owner).current_points.find(p=>p.point_id==='registry-live').revenue,500);
  assert.deepEqual(all.get(ids[1]),{points:[],current_points:[],commission_paid_total:0,launch_bonus_unpaid:0,launch_bonus_paid_total:0});
  assert.equal(readManagerRegistryDetails(db,[owner]).get(owner).points[0].revenue,700);
  order('registry-new-sale','registry-live','paid','none',360);
  assert.equal(readManagerRegistryDetails(db,[owner]).get(owner).points[0].revenue,1060);
  const routes=new Map(),router={};
  for(const verb of ['get','post','put','delete','patch'])router[verb]=(url,fn)=>routes.set(verb.toUpperCase()+' '+url,fn);
  registerManagerRoutes(router);
  function call(url,role,id,query={}){
    const res={status:0,writeHead(status){this.status=status;return this;},end(raw){this.body=JSON.parse(raw);}};
    routes.get('GET '+url)({headers:{authorization:'Bearer '+signToken({role,id})}},res,{query,params:{}});
    return res;
  }
  const registry=call('/api/managers','admin',1);
  assert.equal(registry.status,200);
  const entry=registry.body.managers.find(m=>m.id===owner);
  const me=call('/api/managers/me','manager',owner);
  assert.equal(me.status,200);
  assert.deepEqual(entry,me.body.manager);
  assert.equal(entry.commission_unpaid,getManagerUnpaidSummary(owner).amount);
  assert.equal(entry.commission_unpaid_orders,getManagerUnpaidSummary(owner).orders_count);
  assert.equal(Object.hasOwn(entry,'password_hash'),false);
  assert.equal(call('/api/managers','manager',owner).status,401);
  const options=call('/api/managers','admin',1,{view:'options'});
  assert.deepEqual(Object.keys(options.body.managers.find(m=>m.id===owner)).sort(),['full_name','id','mgr_code']);
});

test('manager sale QR API only returns current assigned point and sellable in-stock products',()=>{
 const {registerManagerRoutes}=require('./routes-managers'),{signToken}=require('./auth');
 const a=manager('sale-qr-manager'),b=manager('sale-qr-other');
 point('sale-qr-a','Own shop',a);point('sale-qr-b','Other shop',b);
 point('sale-qr-disabled','Closed',a,0);point('sale-qr-hub','Old hub',a);
 db.prepare("UPDATE points SET is_hub=1 WHERE id='sale-qr-hub'").run();
 const prod=(slug,active=1)=>Number(db.prepare("INSERT INTO products(slug,name,category,icon,desc,comp,active) VALUES(?,?,'treats','X','Test','[]',?)").run(slug,slug,active).lastInsertRowid);
 const variant=(id,weight,price,active=1)=>Number(db.prepare("INSERT INTO product_variants(product_id,weight,price,active) VALUES(?,?,?,?)").run(id,weight,price,active).lastInsertRowid);
 const p=prod('sale-qr-lung'),v=variant(p,'50 г',250),v2=variant(p,'100 г',400),zero=variant(p,'20 г',150),inactive=variant(p,'30 г',200,0),free=variant(p,'10 г',0);
 const archived=prod('sale-qr-archived');db.prepare('UPDATE products SET archived_at=CURRENT_TIMESTAMP WHERE id=?').run(archived);
 const ap=variant(archived,'1 шт.',200),hidden=variant(prod('sale-qr-hidden',0),'1 шт.',300);
 const stock=db.prepare('INSERT INTO stock(variant_id,point_id,qty) VALUES(?,?,?)');
 for(const [id,qty] of [[v,2],[v2,3],[zero,0],[inactive,1],[free,1],[ap,1],[hidden,1]])stock.run(id,'sale-qr-a',qty);
 stock.run(v,'sale-qr-b',99);
 const routes=new Map(),router={};for(const verb of ['get','post','put','delete','patch'])router[verb]=(url,fn)=>routes.set(verb+' '+url,fn);
 registerManagerRoutes(router);
 const call=(query={},role='manager',id=a)=>{
  const res={status:0,headers:{},setHeader(k,v){this.headers[k]=v;},writeHead(s){this.status=s;},end(raw){this.body=JSON.parse(raw);}};
  routes.get('get /api/managers/me/sale-qr')({headers:{authorization:'Bearer '+signToken({role,id})}},res,{query,params:{}});
  return res;
 };
 const before=db.prepare('SELECT count(*) n FROM orders').get().n;
 const list=call();assert.equal(list.status,200);assert.deepEqual(list.body.points.map(p=>p.id),['sale-qr-a']);
 const own=call({point_id:'sale-qr-a'});assert.equal(own.status,200);assert.equal(own.headers['Cache-Control'],'private, no-store');
 assert.equal(own.body.products.length,1);assert.equal(own.body.products[0].slug,'sale-qr-lung');
 assert.deepEqual(own.body.products[0].variants.map(x=>[x.id,x.qty,x.price]),[[v,2,250],[v2,3,400]]);
 assert.equal(call({point_id:'sale-qr-b'}).status,404);assert.equal(call({point_id:'sale-qr-disabled'}).status,404);assert.equal(call({point_id:'sale-qr-hub'}).status,404);
 assert.equal(call({},'partner',a).status,401);
 db.prepare("UPDATE points SET manager_id=? WHERE id='sale-qr-a'").run(b);
 assert.equal(call({point_id:'sale-qr-a'}).status,404);
 assert.equal(db.prepare('SELECT count(*) n FROM orders').get().n,before);
});
