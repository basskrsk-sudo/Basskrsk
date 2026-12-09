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
