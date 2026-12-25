'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Dependency-free UI regression tests. No Telegram account, DB or external
// payments are needed: every API response is explicitly mocked per scenario.
const maxSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'miniapp-work.js'), 'utf8');
const telegramSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'telegram-20261127', 'miniapp-work.js'), 'utf8');

function createHarness(fixtures = {}, initialStorage = {}, phoneIdentity = null, extras = {}) {
  const values = { ...initialStorage };
  const elements = {};
  const events = {};
  const calls = [];
  const navigation = [];
  const assets = [];
  const root = {
    innerHTML: '',
    addEventListener(name, handler) { events[name] = handler; },
  };
  const document = {
    createElement(tag){return {tagName:tag.toUpperCase()};},
    head:{appendChild(node){assets.push(node);node.parentNode=this;if(extras.testAssetLoad)extras.testAssetLoad(node,window);},
      removeChild(node){node.parentNode=null;}},
    getElementById(id) {
      if (id === 'workPage') return root;
      if (!elements[id]) elements[id] = {
        id, value: '', innerHTML: '', textContent: '', disabled: false,
      };
      return elements[id];
    },
  };
  const localStorage = {
    getItem(key) { return values[key] || null; },
    setItem(key, val) { values[key] = String(val); },
    removeItem(key) { delete values[key]; },
  };
  const sessionStorage = { setItem() {} };
  const fetch = async (url, opts = {}) => {
    calls.push({ url, opts });
    const item = fixtures[url];
    if (!item) return { ok: false, status: 404, json: async () => ({ error: 'Not mocked: ' + url }) };
    const status = item.status || 200;
    return { ok: status < 400, status, json: async () => item.body || item };
  };
  // Most legacy staff dashboard tests start AFTER successful phone entry.
  // Explicit phoneIdentity fixtures exercise locked and role-filtered states.
  const postCheck = phoneIdentity || {
    getStatus() { return { loaded:true, verified:true, contactVerified:true,
      accounts:['partner','manager','owner','founder','admin'].map(role=>({role})),
      ambiguousRoles:[], phoneMasked:'', error:'', busy:false }; },
    onChange() {},
  };
  const window = { location: { assign(url) { navigation.push(url); } },
    HvostMiniAppIdentity: postCheck, ...extras };
  const context = vm.createContext({ document, window, localStorage, sessionStorage, fetch });
  vm.runInContext(extras.HvostMiniAppPlatform==='max'?maxSource:telegramSource, context, { filename: 'miniapp-work.js', timeout: 3000 });
  return {
    root, document, elements, events, values, calls, navigation, assets, window,
    submit(id) { return events.submit({ target: { id }, preventDefault() {} }); },
    click(action, role) {
      return events.click({
        target: {
          closest() { return { dataset: { workAction: action, workRole: role || '' } }; },
        },
      });
    },
  };
}
async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test('work role picker is locked until phone confirmation, then shows only linked roles', async () => {
  const locked = createHarness({}, {}, {
    getStatus(){return {loaded:true,verified:false,contactVerified:true,accounts:[],ambiguousRoles:[],error:''};},
    onChange(){},
  });
  locked.window.HvostMiniAppWork.render();
  assert.deepEqual(Array.from(locked.window.HvostMiniAppWork.roles), ['salon','partner','manager','owner','founder','admin']);
  assert.match(locked.root.innerHTML, /Сначала подтвердите свой номер/);
  assert.doesNotMatch(locked.root.innerHTML, /class="work-role"/);
  await locked.window.HvostMiniAppWork.chooseRole('admin');
  assert.doesNotMatch(locked.root.innerHTML, /workLoginForm/);
  assert.equal(locked.calls.length, 0);

  const verified = createHarness({}, {}, {
    getStatus(){return {loaded:true,verified:true,contactVerified:true,phoneMasked:'+7 (***) ***-**-06',
      accounts:[{role:'customer',name:'Покупатель'},{role:'admin',name:'Администратор'}],ambiguousRoles:[],error:''};},
    onChange(){},
    async session(){ return {}; },
  });
  verified.window.HvostMiniAppWork.render();
  assert.match(verified.root.innerHTML, /data-work-role="admin"/);
  for (const role of ['partner','manager','owner','founder']) {
    assert.doesNotMatch(verified.root.innerHTML, new RegExp('data-work-role="'+role+'"'));
  }
  await verified.window.HvostMiniAppWork.chooseRole('admin');
  assert.match(verified.root.innerHTML, /workLoginForm/);
  assert.equal(verified.calls.length,0);
});

test('groomer signs in through existing auth and only reads own partner data', async () => {
  const h = createHarness({
    '/api/auth/login': { token: 'partner-token', user: { id: 20, full_name: 'Рабочий грумер', role: 'partner' } },
    '/api/partners/me': { partner: { id: 20, full_name: 'Рабочий грумер', commission_rate: 0.1, active: 1 } },
    '/api/partners/me/orders?days=30': { orders: [{
      product: 'Сердце говяжье', sum: 360, commission: 36, date: '2026-10-20 09:30:00', order_code: 'TG-1',
    }] },
    '/api/partners/me/payouts?limit=10': { unpaid_amount: 72 },
    '/api/partners/me/stock': { stock: [{ variant_id: 10, product_name: 'Сердце говяжье', weight: '50 г', qty: 1 }] },
  });
  await h.window.HvostMiniAppWork.chooseRole('partner');
  h.document.getElementById('workLogin').value = 'groomer-login';
  h.document.getElementById('workPassword').value = 'secure-password';
  h.submit('workLoginForm');
  await flush();
  const loginCall = h.calls.find((c) => c.url === '/api/auth/login');
  assert.equal(JSON.parse(loginCall.opts.body).role, 'partner');
  assert.equal(h.values.taiga_partner_token, 'partner-token');
  assert.match(h.root.innerHTML, /Сердце говяжье/);
  assert.match(h.root.innerHTML, /72 ₽/);
  assert.match(h.root.innerHTML, /Запросить пополнение/);
  assert.ok(h.calls.filter((c) => c.url !== '/api/auth/login').every(
    (c) => c.opts.headers.Authorization === 'Bearer partner-token'
  ));
  assert.equal(h.calls.some((c) => c.url.startsWith('/api/orders?')), false);
});

test('groomer can send precisely one restock item with authorized token', async () => {
  const h = createHarness({
    '/api/partners/me': { partner: { id: 10, full_name: 'Грумер', active: 1 } },
    '/api/partners/me/orders?days=30': { orders: [] },
    '/api/partners/me/payouts?limit=10': { unpaid_amount: 0 },
    '/api/partners/me/stock': { stock: [{ variant_id: 42, product_name: 'Лёгкое', weight: '50 г', qty: 0 }] },
    '/api/partners/me/restock-signal': { ok: true, request_id: 202 },
  }, { taiga_partner_token: 'existing-partner-token' });
  await h.window.HvostMiniAppWork.chooseRole('partner');
  h.document.getElementById('workRestockItem').value = '42';
  h.document.getElementById('workRestockQty').value = '7';
  h.submit('workRestockForm');
  await flush();
  const sent = h.calls.find((c) => c.url === '/api/partners/me/restock-signal');
  assert.ok(sent);
  assert.equal(sent.opts.headers.Authorization, 'Bearer existing-partner-token');
  assert.deepEqual(JSON.parse(sent.opts.body), { items: [{ variant_id: 42, qty: 7 }] });
  assert.match(h.document.getElementById('workRestockMessage').innerHTML, /202/);
});


test('groomer never shows a stale salon label as current and warns for a deleted point', async () => {
 const common={
  '/api/partners/me/orders?days=30':{orders:[]},
  '/api/partners/me/payouts?limit=10':{unpaid_amount:0,payouts:[]},
  '/api/partners/me/stock':{stock:[],point_unavailable:true},
 };
 const archived=createHarness({
   ...common,
   '/api/partners/me':{partner:{id:7,active:1,full_name:'Грумер',
     point_name:'Груминг Пушок',point_unavailable:true,current_point:null}},
 }, {taiga_partner_token:'partner-token'});
 await archived.window.HvostMiniAppWork.chooseRole('partner');
 assert.match(archived.root.innerHTML,/Назначенный салон закрыт или удалён/);
 assert.doesNotMatch(archived.root.innerHTML,/Груминг Пушок/);
 const live=createHarness({
   ...common,
   '/api/partners/me':{partner:{id:8,active:1,full_name:'Грумер',
     point_name:'Старое название',point_unavailable:false,
     current_point:{id:'bark',name:'БаркЛай',addr:'Молокова 40'}}},
 }, {taiga_partner_token:'partner-token'});
 await live.window.HvostMiniAppWork.chooseRole('partner');
 assert.match(live.root.innerHTML,/БаркЛай/);
 assert.doesNotMatch(live.root.innerHTML,/Старое название/);
});


test('manager creates a minimarket in Telegram, auto-selects their city and can register staff right away',async()=>{
  const fixtures={
    '/api/managers/me':{manager:{id:18,active:1,city_id:'krsk',
      full_name:'Перепадова Ангелина',current_points:[]}},
    '/api/managers/me/orders?days=30&limit=200':{orders:[]},
    '/api/managers/me/stock':{points:[]},
    '/api/managers/me/compensation?days=30':{commission_unpaid:0,launch_bonus_unpaid:0,period_residual:0},
    '/api/cities':{cities:[{id:'krsk',name:'Красноярск'},{id:'spb',name:'Санкт-Петербург'}]},
    '/api/points':{status:201,body:{ok:true,id:'new-market',lat:56.0,lng:92.0,geocoded:true}},
    '/api/managers/me/registration-options':{
      groomer_points:[{id:'new-market',name:'Новый салон'}],
      owner_points:[{id:'new-market',name:'Новый салон'}],groomers:[],
    },
  };
  const h=createHarness(fixtures,{taiga_manager_token:'signed-manager-token'});
  const get=id=>h.document.getElementById(id);
  await h.window.HvostMiniAppWork.chooseRole('manager');
  assert.match(h.root.innerHTML,/data-work-action="manager-point-new"/);
  await h.click('manager-point-new');
  assert.match(h.root.innerHTML,/id="workManagerNewPointForm"/);
  assert.match(h.root.innerHTML,/Красноярск/);
  assert.equal(get('workPointCity').value,'krsk');
  get('workPointName').value='Новый салон';
  get('workPointAddr').value='ул. Молокова, 40';
  get('workPointIcon').value='🐾';
  await h.submit('workManagerNewPointForm');
  const request=h.calls.find(call=>call.url==='/api/points'&&call.opts.method==='POST');
  assert.ok(request,'actual protected points API is called');
  assert.equal(request.opts.headers.Authorization,'Bearer signed-manager-token');
  assert.deepEqual(JSON.parse(request.opts.body),{
    name:'Новый салон',addr:'ул. Молокова, 40',city_id:'krsk',icon:'🐾',
  });
  assert.equal(JSON.parse(request.opts.body).manager_id,undefined,'client cannot choose someone else as manager');
  assert.match(h.root.innerHTML,/Минимаркет создан/);
  assert.match(h.root.innerHTML,/Новый салон/);
  assert.match(h.root.innerHTML,/data-work-action="manager-point-groomer"/);
  await h.click('manager-point-groomer');
  assert.match(h.root.innerHTML,/id="workManagerRegisterForm"/);
  assert.equal(get('workRegPoint').value,'new-market','new salon preselected for groomer');
  // The owner form also automatically selects this newly created salon.
  await h.click('manager-point-back');
  await h.click('manager-point-new');
  get('workPointName').value='Новый салон';
  get('workPointAddr').value='ул. Молокова, 40';
  await h.submit('workManagerNewPointForm');
  await h.click('manager-point-owner');
  assert.equal(get('workRegPoint').value,'new-market','new salon preselected for owner');
});

test('new point validation blocks incomplete city or address and never duplicates on 409 response',async()=>{
  const fixtures={
    '/api/managers/me':{manager:{id:18,active:1,full_name:'Перепадова Ангелина',current_points:[]}},
    '/api/managers/me/orders?days=30&limit=200':{orders:[]},
    '/api/managers/me/stock':{points:[]},
    '/api/managers/me/compensation?days=30':{commission_unpaid:0},
    '/api/cities':{cities:[{id:'krsk',name:'Красноярск'}]},
    '/api/points':{status:409,body:{error:'Минимаркет с таким названием и адресом уже зарегистрирован. Проверьте список точек.'}},
  };
  const h=createHarness(fixtures,{taiga_manager_token:'signed-manager-token'});
  const get=id=>h.document.getElementById(id);
  await h.window.HvostMiniAppWork.chooseRole('manager');
  await h.click('manager-point-new');
  get('workPointName').value='Повторная точка';
  get('workPointAddr').value='ул. Молокова, 40';
  get('workPointCity').value='';
  await h.submit('workManagerNewPointForm');
  assert.match(get('workPointStatus').innerHTML,/Выберите город/);
  assert.equal(h.calls.some(c=>c.url==='/api/points'),false);
  get('workPointCity').value='krsk';
  get('workPointAddr').value='дом';
  await h.submit('workManagerNewPointForm');
  assert.match(get('workPointStatus').innerHTML,/точный адрес/);
  assert.equal(h.calls.some(c=>c.url==='/api/points'),false);
  get('workPointAddr').value='ул. Молокова, 40';
  await h.submit('workManagerNewPointForm');
  assert.match(get('workPointStatus').innerHTML,/уже зарегистрирован/);
  assert.match(h.root.innerHTML,/id="workManagerNewPointForm"/,'form remains open after server rejection');
  assert.equal(get('workPointSubmit').disabled,false,'submit is reenabled after server error');
  assert.equal(h.calls.filter(c=>c.url==='/api/points').length,1);
});

test('new point creation cannot open from non-manager cabinet or unverified Telegram phone',async()=>{
  const h=createHarness({
    '/api/owner/me':{owner:{id:2,full_name:'Владелец',active:1}},
    '/api/owner/dashboard':{noPoint:true},
  },{taiga_owner_token:'owner-token'});
  await h.window.HvostMiniAppWork.chooseRole('owner');
  assert.doesNotMatch(h.root.innerHTML,/manager-point-new/);
  await h.click('manager-point-new');
  assert.equal(h.calls.some(c=>c.url==='/api/cities'||c.url==='/api/points'),false);
  const unverified=createHarness({}, {taiga_manager_token:'old-token'}, {
    getStatus(){return {verified:false,loaded:true,accounts:[],ambiguousRoles:[]};},
    onChange(){},
  });
  await unverified.window.HvostMiniAppWork.chooseRole('manager');
  await unverified.click('manager-point-new');
  assert.equal(unverified.calls.some(c=>c.url==='/api/cities'||c.url==='/api/points'),false);
});

test('manager Telegram Mini App registers groomers on own salons with consent and manager token', async () => {
  const fixtures={
    '/api/managers/me':{manager:{id:15,active:1,full_name:'Перепадова Ангелина',
      current_points:[{point_id:'a',point_name:'БаркЛай'}]}},
    '/api/managers/me/orders?days=30&limit=200':{orders:[]},
    '/api/managers/me/stock':{points:[]},
    '/api/managers/me/compensation?days=30':{commission_unpaid:0,launch_bonus_unpaid:0,period_residual:0},
    '/api/managers/me/registration-options':{groomer_points:[
      {id:'a',name:'БаркЛай',addr:'Молокова 40'}, {id:'b',name:'Zveryuga',addr:'Семафорная'}
    ],owner_points:[{id:'a',name:'БаркЛай',addr:'Молокова 40'}],
    groomers:[{id:31,point_id:'a',full_name:'Грумер салона'},
      {id:32,point_id:'b',full_name:'Чужой для БаркЛай'}]},
    '/api/managers/me/register-groomer':{status:201,body:{ok:true,partner_code:'GR-777'}},
  };
  const h=createHarness(fixtures,{taiga_manager_token:'manager-token'});
  await h.window.HvostMiniAppWork.chooseRole('manager');
  assert.match(h.root.innerHTML,/data-work-action="manager-reg-groomer"/);
  assert.match(h.root.innerHTML,/data-work-action="manager-reg-owner"/);
  await h.click('manager-reg-groomer');
  assert.match(h.root.innerHTML,/id="workManagerRegisterForm"/);
  assert.match(h.root.innerHTML,/БаркЛай/);
  assert.match(h.root.innerHTML,/Zveryuga/);
  assert.doesNotMatch(h.root.innerHTML,/Чужая точка/);
  h.document.getElementById('workRegPoint').value='a';
  h.document.getElementById('workRegName').value='Новая Грумерова';
  h.document.getElementById('workRegPhone').value='+7 913 444-55-66';
  h.document.getElementById('workRegLogin').value='new-groomer';
  h.document.getElementById('workRegPassword').value='safe-secret';
  h.document.getElementById('workRegPayout').value='sbp';
  h.document.getElementById('workRegConsent').checked=false;
  await h.submit('workManagerRegisterForm');
  assert.match(h.document.getElementById('workRegStatus').innerHTML,/Нужно получить согласие/);
  assert.equal(h.calls.some(c=>c.url==='/api/managers/me/register-groomer'),false);
  h.document.getElementById('workRegConsent').checked=true;
  await h.submit('workManagerRegisterForm');
  const request=h.calls.find(c=>c.url==='/api/managers/me/register-groomer');
  assert.ok(request);
  assert.equal(request.opts.headers.Authorization,'Bearer manager-token');
  assert.equal(request.opts.method,'POST');
  assert.deepEqual(JSON.parse(request.opts.body),{
    point_id:'a',full_name:'Новая Грумерова',phone:'+7 913 444-55-66',
    login:'new-groomer',password:'safe-secret',personal_data_consent:true,payout_method:'sbp',
  });
  assert.equal(h.calls.some(c=>c.url==='/api/partners/register'),false);
  assert.match(h.root.innerHTML,/GR-777/);
  assert.doesNotMatch(h.root.innerHTML,/safe-secret/);
  assert.match(h.root.innerHTML,/Зарегистрировать ещё/);
});

test('manager Mini App owner form links only groomer on chosen salon and uses protected owner endpoint', async () => {
  const fixtures={
    '/api/managers/me':{manager:{id:15,active:1,full_name:'Перепадова Ангелина',
      current_points:[{point_id:'a',point_name:'БаркЛай'}]}},
    '/api/managers/me/orders?days=30&limit=200':{orders:[]},
    '/api/managers/me/stock':{points:[]},
    '/api/managers/me/compensation?days=30':{commission_unpaid:0,launch_bonus_unpaid:0,period_residual:0},
    '/api/managers/me/registration-options':{
      groomer_points:[{id:'a',name:'БаркЛай'}],
      owner_points:[{id:'a',name:'БаркЛай'}, {id:'b',name:'Zveryuga'}],
      groomers:[{id:13,point_id:'a',full_name:'Барсукова Юлия'},
        {id:14,point_id:'b',full_name:'Чужой грумер'}]},
    '/api/salon-owners':{status:201,body:{ok:true,owner_code:'OWN-777'}},
  };
  const h=createHarness(fixtures,{taiga_manager_token:'manager-token'});
  await h.window.HvostMiniAppWork.chooseRole('manager');
  await h.click('manager-reg-owner');
  assert.match(h.root.innerHTML,/id="workRegLinkedGroomer"/);
  assert.doesNotMatch(h.root.innerHTML,/data-work-action="manager-reg-groomer"/);
  h.document.getElementById('workRegPoint').value='a';
  h.events.change({target:{id:'workRegPoint'}});
  assert.match(h.document.getElementById('workRegLinkedGroomer').innerHTML,/Барсукова Юлия/);
  assert.doesNotMatch(h.document.getElementById('workRegLinkedGroomer').innerHTML,/Чужой грумер/);
  h.document.getElementById('workRegName').value='Барсукова Юлия';
  h.document.getElementById('workRegPhone').value='79131112233';
  h.document.getElementById('workRegLogin').value='bar-owner';
  h.document.getElementById('workRegPassword').value='temporary-pass';
  h.document.getElementById('workRegPayout').value='bank_account';
  h.document.getElementById('workRegLinkedGroomer').value='14';
  h.document.getElementById('workRegConsent').checked=true;
  await h.submit('workManagerRegisterForm');
  assert.match(h.document.getElementById('workRegStatus').innerHTML,/не относится к этому минимаркету/);
  assert.equal(h.calls.some(c=>c.url==='/api/salon-owners'),false);
  h.document.getElementById('workRegLinkedGroomer').value='13';
  await h.submit('workManagerRegisterForm');
  const request=h.calls.find(c=>c.url==='/api/salon-owners');
  assert.equal(request.opts.headers.Authorization,'Bearer manager-token');
  assert.deepEqual(JSON.parse(request.opts.body),{
    point_id:'a',full_name:'Барсукова Юлия',phone:'79131112233',
    login:'bar-owner',password:'temporary-pass',groomer_partner_id:13,payout_method:'bank_account',
  });
  assert.match(h.root.innerHTML,/OWN-777/);
  assert.doesNotMatch(h.root.innerHTML,/temporary-pass/);
});

test('registration is not exposed from non-manager cabinet, and empty owned salon list blocks form', async () => {
  const owner=createHarness({
    '/api/owner/me':{owner:{id:9,full_name:'Владелец',active:1}},
    '/api/owner/dashboard':{noPoint:true,message:'Не назначена точка'},
  },{taiga_owner_token:'owner-session'});
  await owner.window.HvostMiniAppWork.chooseRole('owner');
  assert.doesNotMatch(owner.root.innerHTML,/manager-reg-owner|manager-reg-groomer/);
  owner.click('manager-reg-groomer');
  assert.equal(owner.calls.some(c=>c.url.includes('registration-options')),false);

  const m=createHarness({
    '/api/managers/me':{manager:{id:9,full_name:'Менеджер',active:1,current_points:[]}},
    '/api/managers/me/orders?days=30&limit=200':{orders:[]},
    '/api/managers/me/stock':{points:[]},
    '/api/managers/me/compensation?days=30':{commission_unpaid:0},
    '/api/managers/me/registration-options':{groomer_points:[],owner_points:[],groomers:[]},
  },{taiga_manager_token:'manager-session'});
  await m.window.HvostMiniAppWork.chooseRole('manager');
  await m.click('manager-reg-owner');
  assert.match(m.root.innerHTML,/нет доступных минимаркетов/);
  assert.doesNotMatch(m.root.innerHTML,/id="workManagerRegisterForm"/);
});

test('manager sees only manager-scoped points and 30-day orders', async () => {
  const h = createHarness({
    '/api/managers/me': { manager: { id: 5, full_name: 'Менеджер', active: 1,
      points: [{ point_id: null, point_name: 'Груминг Пушок', live_revenue: 0 },
        { point_id: 3, point_name: 'Устаревшее название', live_revenue: 2100 }],
      current_points: [{ point_id: 3, point_name: 'БаркЛай', live_revenue: 2100 }],
      commission_unpaid: 142, launch_bonus_unpaid: 500 } },
    '/api/managers/me/orders?days=30&limit=200': { orders: [{
      status: 'paid', total: 500, point_name: 'БаркЛай', created_at: '2026-10-29 09:00:00',
    }] },
    '/api/managers/me/stock': { points: [{ point_id: 3, point_name: 'БаркЛай', items: [] }] },
    '/api/managers/me/compensation?days=30': {
      period_residual: 35, commission_unpaid: 142, launch_bonus_unpaid: 500, total_unpaid: 642,
    },
  }, { taiga_manager_token: 'manager-token' });
  await h.window.HvostMiniAppWork.chooseRole('manager');
  assert.match(h.root.innerHTML, /БаркЛай/);
  assert.doesNotMatch(h.root.innerHTML, /Груминг Пушок|Устаревшее название/);
  assert.match(h.root.innerHTML, /Мои точки/);
  assert.match(h.root.innerHTML, /142 ₽/);
  assert.equal(h.calls.some((c) => c.url === '/api/orders'), false);
});



test('manager Mini App never substitutes accumulated lifetime earnings for actual unpaid balance', async () => {
 const h=createHarness({
   '/api/managers/me':{manager:{id:1,full_name:'Перепадова Ангелина',active:1,
     current_points:[{point_id:'real',point_name:'БаркЛай'}],
     points:[{point_id:'real',point_name:'БаркЛай',live_revenue:9240}],
     commission_unpaid:648,launch_bonus_unpaid:0}},
   '/api/managers/me/orders?days=30&limit=200':{orders:[]},
   '/api/managers/me/stock':{points:[]},
   '/api/managers/me/compensation?days=30':{
     commission_unpaid:201,launch_bonus_unpaid:0,total_unpaid:201,
     period_residual:70,period_orders_count:1},
 },{taiga_manager_token:'manager-token'});
 await h.window.HvostMiniAppWork.chooseRole('manager');
 assert.match(h.root.innerHTML,/<small>Ожидает выплаты<\/small><strong>201 ₽<\/strong>/);
 assert.match(h.root.innerHTML,/<small>Начислено за 30 дней<\/small><strong>70 ₽<\/strong>/);
 assert.doesNotMatch(h.root.innerHTML,/648 ₽/);
 assert.ok(h.calls.some(call=>call.url==='/api/managers/me/compensation?days=30'));
});

test('miniapp manager does not show ghost, inactive or duplicate historical rows and has no 14-item cap', async () => {
  const current = Array.from({length:15}, (_,i) => ({
    point_id: 'active-'+i, point_name: 'Точка '+String(i+1).padStart(2,'0'),
    point_addr: 'Красноярск', live_revenue: 0,
  }));
  const h = createHarness({
    '/api/managers/me': { manager: { id: 5, full_name: 'Перепадова Ангелина', active: 1,
      points: [{point_id:null, point_name:'Груминг Пушок'},
        {point_id:'inactive', point_name:'Закрытый салон'},
        {point_id:'active-0', point_name:'Старое название'}],
      current_points:current, commission_unpaid:0, launch_bonus_unpaid:0 }},
    '/api/managers/me/orders?days=30&limit=200':{orders:[]},
    '/api/managers/me/stock':{points:[]},
  }, {taiga_manager_token:'manager-token'});
  await h.window.HvostMiniAppWork.chooseRole('manager');
  assert.doesNotMatch(h.root.innerHTML, /Груминг Пушок|Закрытый салон|Старое название/);
  assert.match(h.root.innerHTML,/Точка 15/,'all 15 live salons should be visible');
  assert.match(h.root.innerHTML,/Мои точки/);
  assert.match(h.root.innerHTML,/15/);
});


test('owner sees only assigned salon and owner earnings', async () => {
  const h = createHarness({
    '/api/owner/me': { owner: { id: 3, full_name: 'Хозяин салона', active: 1 } },
    '/api/owner/dashboard': {
      point: { id: 2, name: 'Zveryuga', addr: 'Мира 10' },
      totals: { revenue: 6000, orders: 15, avg_order: 400, this_month_revenue: 1500, this_month_orders: 4 },
      owner_earnings: { unpaid: 75 },
      groomers: [{ full_name: 'Грумер салона', orders_count: 4, tier_percent: 10, revenue: 1500 }],
      recent_orders: [],
    },
  }, { taiga_owner_token: 'owner-token' });
  await h.window.HvostMiniAppWork.chooseRole('owner');
  assert.match(h.root.innerHTML, /Zveryuga/);
  assert.match(h.root.innerHTML, /75 ₽/);
  assert.match(h.root.innerHTML, /Грумер салона/);
});

test('admin Mini App offers all four network registration actions with active admin token',async()=>{
 const data={
   '/api/admin/me':{admin:{id:5,full_name:'Администратор',active:1,role:'admin'}},
   '/api/points':{points:[]},'/api/orders?limit=100':{orders:[]},
   '/api/operations-center':{summary:{total:0},issues:[]},
   '/api/miniapp/admin/registration-options':{
     cities:[{id:'krsk',name:'Красноярск'},{id:'spb',name:'Санкт-Петербург'}],
     managers:[{id:7,full_name:'Менеджер А',city_id:'krsk'}],
     points:[{id:'bark',name:'БаркЛай',addr:'Молокова, 40'},
             {id:'new-point',name:'Новый минимаркет',addr:'Ленина, 3'}],
     owner_points:[{id:'bark',name:'БаркЛай'}, {id:'new-point',name:'Новый минимаркет'}],
     groomers:[{id:44,full_name:'Грумер БаркЛай',point_id:'bark'}],
   },
   '/api/points':{status:201,body:{ok:true,id:'new-point',geocoded:true}},
   '/api/miniapp/admin/register-groomer':{status:201,body:{ok:true,partner_code:'GR-777'}},
 };
 const h=createHarness(data,{taiga_admin_token:'admin-token'});
 const get=id=>h.document.getElementById(id);
 await h.window.HvostMiniAppWork.chooseRole('admin');
 for(const action of ['point','owner','manager','groomer']){
   assert.match(h.root.innerHTML,new RegExp('data-work-action="admin-reg-'+action+'"'));
 }
 await h.click('admin-reg-point');
 assert.match(h.root.innerHTML,/id="workAdminRegistrationForm"/);
 assert.match(h.root.innerHTML,/Ответственный менеджер/);
 get('workAdminPointName').value='Новый минимаркет';
 get('workAdminPointAddr').value='ул. Ленина, 3';
 get('workAdminPointCity').value='';
 await h.submit('workAdminRegistrationForm');
 assert.match(get('workAdminRegStatus').innerHTML,/Выберите действующий город/);
 assert.equal(h.calls.some(c=>c.url==='/api/points'&&c.opts.method==='POST'),false);
 get('workAdminPointCity').value='krsk';
 get('workAdminPointManager').value='7';
 get('workAdminPointIcon').value='🐾';
 get('workAdminPointEquipment').value='none';
 await h.submit('workAdminRegistrationForm');
 const created=h.calls.find(c=>c.url==='/api/points'&&c.opts.method==='POST');
 assert.ok(created,'uses original real points API');
 assert.equal(created.opts.headers.Authorization,'Bearer admin-token');
 assert.deepEqual(JSON.parse(created.opts.body),{
   name:'Новый минимаркет',addr:'ул. Ленина, 3',city_id:'krsk',
   icon:'🐾',manager_id:7,equipment:{type:'none'},
 });
 assert.match(h.root.innerHTML,/Регистрация выполнена/);
 assert.match(h.root.innerHTML,/admin-reg-owner/);
 assert.match(h.root.innerHTML,/admin-reg-groomer/);
 await h.click('admin-reg-groomer');
 assert.match(h.root.innerHTML,/id="workAdminPersonPoint"/);
 assert.equal(get('workAdminPersonPoint').value,'new-point','newly created salon is preselected');
 get('workAdminPersonName').value='Грумер Новый';
 get('workAdminPersonPhone').value='+7 913 222-33-44';
 get('workAdminPersonLogin').value='test-groomer';
 get('workAdminPersonPassword').value='secret123';
 get('workAdminPersonPayout').value='card';
 get('workAdminConsent').checked=true;
 await h.submit('workAdminRegistrationForm');
 const groomer=h.calls.find(c=>c.url==='/api/miniapp/admin/register-groomer');
 assert.ok(groomer);
 assert.equal(groomer.opts.headers.Authorization,'Bearer admin-token');
 assert.deepEqual(JSON.parse(groomer.opts.body),{
   full_name:'Грумер Новый',phone:'+7 913 222-33-44',
   login:'test-groomer',password:'secret123',
   point_id:'new-point',personal_data_consent:true,payout_method:'card',
 });
 assert.doesNotMatch(h.root.innerHTML,/secret123/);
});
test('admin Mini App registers a manager in chosen city and offers assigning new points',async()=>{
 const fixture={
  '/api/admin/me':{admin:{id:5,active:1,role:'admin'}},
  '/api/points':{points:[]},'/api/orders?limit=100':{orders:[]},
  '/api/operations-center':{summary:{total:0},issues:[]},
  '/api/miniapp/admin/registration-options':{
    cities:[{id:'krsk',name:'Красноярск'}],
    managers:[{id:24,full_name:'Новый менеджер',city_id:'krsk'}],
    points:[],owner_points:[],groomers:[],
  },
  '/api/managers':{status:201,body:{id:24,mgr_code:'MGR-2026-024',ok:true}},
 };
 const h=createHarness(fixture,{taiga_admin_token:'admin-token'});
 const get=id=>h.document.getElementById(id);
 await h.window.HvostMiniAppWork.chooseRole('admin');
 await h.click('admin-reg-manager');
 assert.match(h.root.innerHTML,/Новый менеджер/);
 get('workAdminPersonName').value='Новый менеджер';
 get('workAdminPersonPhone').value='79132223344';
 get('workAdminPersonLogin').value='new-manager';
 get('workAdminPersonPassword').value='pass12345';
 get('workAdminPersonCity').value='krsk';
 get('workAdminPersonEmail').value='manager@example.ru';
 get('workAdminConsent').checked=false;
 await h.submit('workAdminRegistrationForm');
 assert.match(get('workAdminRegStatus').innerHTML,/Необходимо получить согласие/);
 assert.equal(h.calls.some(c=>c.url==='/api/managers'),false);
 get('workAdminConsent').checked=true;
 await h.submit('workAdminRegistrationForm');
 const req=h.calls.find(c=>c.url==='/api/managers'&&c.opts.method==='POST');
 assert.ok(req);
 assert.equal(req.opts.headers.Authorization,'Bearer admin-token');
 assert.deepEqual(JSON.parse(req.opts.body),{
   full_name:'Новый менеджер',phone:'79132223344',
   login:'new-manager',password:'pass12345',city_id:'krsk',email:'manager@example.ru',
 });
 assert.match(h.root.innerHTML,/Регистрация выполнена/);
 await h.click('admin-reg-back');
 await h.click('admin-reg-point');
 assert.equal(get('workAdminPointManager').value,'24','new manager is preselected for next salon');
});
test('admin owner registration validates same-point groomer and uses protected owner endpoint',async()=>{
 const fixture={
  '/api/admin/me':{admin:{id:5,active:1,role:'admin'}},
  '/api/points':{points:[]},'/api/orders?limit=100':{orders:[]},
  '/api/operations-center':{summary:{total:0},issues:[]},
  '/api/miniapp/admin/registration-options':{
    cities:[{id:'krsk',name:'Красноярск'}],managers:[],
    points:[{id:'salon-a',name:'БаркЛай'},{id:'salon-b',name:'Zveryuga'}],
    owner_points:[{id:'salon-a',name:'БаркЛай'}],
    groomers:[{id:30,point_id:'salon-a',full_name:'Юлия Барсукова'},
      {id:31,point_id:'salon-b',full_name:'Чужой грумер'}],
  },
  '/api/salon-owners':{status:201,body:{id:61,owner_code:'OWN-061',ok:true}},
 };
 const h=createHarness(fixture,{taiga_admin_token:'admin-token'});
 const get=id=>h.document.getElementById(id);
 await h.window.HvostMiniAppWork.chooseRole('admin');
 await h.click('admin-reg-owner');
 assert.match(h.root.innerHTML,/id="workAdminPersonPoint"/);
 assert.doesNotMatch(h.root.innerHTML,/Zveryuga/,'already-owned points must not be offered to owners');
 get('workAdminPersonPoint').value='salon-a';
 h.events.change({target:{id:'workAdminPersonPoint'}});
 assert.match(get('workAdminPersonGroomer').innerHTML,/Юлия Барсукова/);
 assert.doesNotMatch(get('workAdminPersonGroomer').innerHTML,/Чужой грумер/);
 get('workAdminPersonName').value='Юлия Барсукова';
 get('workAdminPersonPhone').value='79131112233';
 get('workAdminPersonLogin').value='owner-julia';
 get('workAdminPersonPassword').value='pass12345';
 get('workAdminPersonPayout').value='cash';
 get('workAdminConsent').checked=true;
 get('workAdminPersonGroomer').value='31';
 await h.submit('workAdminRegistrationForm');
 assert.match(get('workAdminRegStatus').innerHTML,/Грумер не относится к выбранному минимаркету/);
 assert.equal(h.calls.some(c=>c.url==='/api/salon-owners'),false);
 get('workAdminPersonGroomer').value='30';
 await h.submit('workAdminRegistrationForm');
 const req=h.calls.find(c=>c.url==='/api/salon-owners');
 assert.ok(req);
 assert.equal(req.opts.headers.Authorization,'Bearer admin-token');
 assert.deepEqual(JSON.parse(req.opts.body),{
   full_name:'Юлия Барсукова',phone:'79131112233',login:'owner-julia',
   password:'pass12345',point_id:'salon-a',groomer_partner_id:30,payout_method:'cash',
 });
 assert.match(h.root.innerHTML,/Регистрация выполнена/);
});
test('admin Mini App creation cannot be opened by managers, owners or an unverified phone',async()=>{
 const manager=createHarness({
   '/api/managers/me':{manager:{id:5,active:1,current_points:[]}},
   '/api/managers/me/orders?days=30&limit=200':{orders:[]},
   '/api/managers/me/stock':{points:[]},
   '/api/managers/me/compensation?days=30':{commission_unpaid:0},
 },{taiga_manager_token:'manager-token'});
 await manager.window.HvostMiniAppWork.chooseRole('manager');
 assert.doesNotMatch(manager.root.innerHTML,/data-work-action="admin-reg-/);
 await manager.click('admin-reg-manager');
 await manager.click('admin-reg-groomer');
 assert.equal(manager.calls.some(c=>c.url==='/api/miniapp/admin/registration-options'),false);

 const guest=createHarness({}, {taiga_admin_token:'old-admin-token'}, {
   getStatus(){return {verified:false,loaded:true,accounts:[],ambiguousRoles:[]};},
   onChange(){},
 });
 await guest.window.HvostMiniAppWork.chooseRole('admin');
 await guest.click('admin-reg-point');
 assert.equal(guest.calls.length,0);
});
test('admin registration form survives duplicate API response without re-sending password',async()=>{
 const fixture={
  '/api/admin/me':{admin:{id:5,active:1,role:'admin'}},
  '/api/points':{points:[]},'/api/orders?limit=100':{orders:[]},
  '/api/operations-center':{summary:{total:0},issues:[]},
  '/api/miniapp/admin/registration-options':{
    cities:[{id:'krsk',name:'Красноярск'}],managers:[],
    points:[{id:'salon-a',name:'БаркЛай'}],
    owner_points:[{id:'salon-a',name:'БаркЛай'}],groomers:[],
  },
  '/api/miniapp/admin/register-groomer':{status:409,body:{error:'Грумер с этим номером уже зарегистрирован'}},
 };
 const h=createHarness(fixture,{taiga_admin_token:'admin-token'});
 const get=id=>h.document.getElementById(id);
 await h.window.HvostMiniAppWork.chooseRole('admin');
 await h.click('admin-reg-groomer');
 get('workAdminPersonPoint').value='salon-a';
 get('workAdminPersonName').value='Грумер Новый';
 get('workAdminPersonPhone').value='79131112233';
 get('workAdminPersonLogin').value='groomer-new';
 get('workAdminPersonPassword').value='secret123';
 get('workAdminPersonPayout').value='card';
 get('workAdminConsent').checked=true;
 await h.submit('workAdminRegistrationForm');
 assert.match(get('workAdminRegStatus').innerHTML,/уже зарегистрирован/);
 assert.equal(get('workAdminRegSubmit').disabled,false);
 assert.match(h.root.innerHTML,/workAdminRegistrationForm/);
 assert.equal(h.calls.filter(c=>c.url==='/api/miniapp/admin/register-groomer').length,1);
});
test('admin requires valid admin session, never grants it from another role token', async () => {
  const h = createHarness({
    '/api/admin/me': { status: 401, body: { error: 'Wrong role' } },
  }, { taiga_admin_token: 'invalid-or-non-admin-token', taiga_manager_token: 'manager-token' });
  await h.window.HvostMiniAppWork.chooseRole('admin');
  assert.match(h.root.innerHTML, /workLoginForm/);
  assert.equal(h.values.taiga_admin_token, undefined);
  assert.equal(h.calls.some((c) => c.url === '/api/orders?limit=100'), false);
});

test('admin metrics are sourced from live admin endpoints (not demo numbers)', async () => {
  const h = createHarness({
    '/api/admin/me': { admin: { id: 1, full_name: 'Главный администратор', active: 1, role: 'super' } },
    '/api/points': { points: [{ id: 3, name: 'БаркЛай' }] },
    '/api/orders?limit=100': { orders: [
      { status: 'paid', total: 250, pickup_point: 'БаркЛай', created_at: '2026-10-30 12:00:00' },
      { status: 'pending', total: 999, pickup_point: 'БаркЛай', created_at: '2026-10-30 13:00:00' },
    ] },
    '/api/operations-center': { summary: { total: 1 }, issues: [{ title: 'Нужно пополнение', count: 1 }] },
  }, { taiga_admin_token: 'admin-token' });
  await h.window.HvostMiniAppWork.chooseRole('admin');
  assert.match(h.root.innerHTML, /250 ₽/);
  assert.doesNotMatch(h.root.innerHTML, /Нужно пополнение/);
  assert.match(h.root.innerHTML, /data-work-action="admin-ops-check"/);
  assert.equal(h.calls.some(c => c.url === '/api/operations-center'), false);
  await h.click('admin-ops-check', 'admin');
  assert.match(h.elements.workAdminOpsResults.innerHTML, /Нужно пополнение/);
  assert.equal(h.elements.workAdminOpsCount.textContent, '1');
  assert.equal(h.calls.filter(c => c.url === '/api/operations-center').length, 1);
  assert.match(h.root.innerHTML, /среди 100 последних/);
  assert.ok(h.calls.every((c) => c.opts.headers.Authorization === 'Bearer admin-token'));
  h.click('full', 'admin');
  assert.equal(h.navigation[0], '/taiga-admin.html?from=miniapp');
});


test('admin monitoring is loaded only after explicit request in Mini App', async () => {
  const h = createHarness({
    '/api/admin/me': { admin: { id: 1, active: 1, role: 'admin', full_name: 'Администратор' } },
    '/api/points': { points: [] },
    '/api/orders?limit=100': { orders: [] },
    '/api/miniapp/diagnostics-summary': {
      summary: { successful_launches: 12, reported_errors: 3 },
      rows: [{ result: 'failure', stage: 'startup', code: 'network',
        platform: 'ios', day: '2026-11-14', build: '1', occurrences: 2 }],
    },
    '/api/admin/system-health': { body: {
      status: 'ok', uptime_seconds: 3600,
      checks: { database: 'ok', storage: 'ok' },
      memory: { rss_mb: 190, limit_mb: 512 },
      events: [],
    } },
  }, { taiga_admin_token: 'admin-token' });
  await h.window.HvostMiniAppWork.chooseRole('admin');
  assert.match(h.root.innerHTML, /data-work-action="admin-health-check"/);
  assert.equal(h.calls.some(c => c.url === '/api/miniapp/diagnostics-summary'), false);
  assert.equal(h.calls.some(c => c.url === '/api/admin/system-health'), false);
  await h.click('admin-health-check', 'admin');
  assert.equal(h.calls.filter(c => c.url === '/api/miniapp/diagnostics-summary').length, 1);
  assert.equal(h.calls.filter(c => c.url === '/api/admin/system-health').length, 1);
  assert.match(h.elements.workAdminHealthResults.innerHTML, /Успешных запусков/);
  assert.match(h.elements.workAdminHealthResults.innerHTML, /Node.js/);
  assert.match(h.elements.workAdminHealthResults.innerHTML, /190 МБ/);
  assert.ok(h.calls.every(c => c.opts.headers.Authorization === 'Bearer admin-token'));
});

test('admin counts only active non-hub minimarkets and subtracts all refunds', async () => {
  const h=createHarness({
    '/api/admin/me': {admin:{id:10,full_name:'Администратор',active:1,role:'admin'}},
    '/api/points': {points:[
      {id:'live',name:'БаркЛай',active:1,is_hub:0},
      {id:'second',name:'Zveryuga',active:1,is_hub:0},
      {id:'hub',name:'Служебная точка',active:1,is_hub:1},
      {id:'disabled',name:'Груминг Пушок',active:0,is_hub:0},
    ]},
    '/api/orders?limit=100': {orders:[
      {status:'paid',total:300,refund_status:'none',point_id:'live'},
      {status:'paid',total:220,refund_status:'refunded',refunded_amount:220,point_id:'live'},
      {status:'paid',total:160,refund_status:'refunded',refunded_amount:100,point_id:'second'},
      {status:'pending',total:800,point_id:'live'},
    ]},
    '/api/operations-center': {summary:{total:0},issues:[]},
  }, {taiga_admin_token:'admin-token'});
  await h.window.HvostMiniAppWork.chooseRole('admin');
  assert.match(h.root.innerHTML, /<small>Активных точек<\/small><strong>2<\/strong>/);
  assert.match(h.root.innerHTML, /<small>Последние покупки<\/small><strong>2<\/strong>/);
  assert.match(h.root.innerHTML, /<small>Выручка последних заказов<\/small><strong>360 ₽<\/strong>/);
  assert.doesNotMatch(h.root.innerHTML, /<strong>1 480 ₽<\/strong>/);
});

test('manager Mini App excludes fully refunded and pending sales from its paid KPIs', async () => {
 const h=createHarness({
   '/api/managers/me':{manager:{id:50,active:1,full_name:'Перепадова Ангелина',
     current_points:[{point_id:'real',point_name:'БаркЛай'}],
     points:[{point_id:null,point_name:'Груминг Пушок'}],
     commission_unpaid:0,launch_bonus_unpaid:0}},
   '/api/managers/me/orders?days=30&limit=200':{orders:[
     {status:'paid',total:300,refund_status:'none'},
     {status:'paid',total:200,refund_status:'refunded',refunded_amount:200},
     {status:'paid',total:160,refund_status:'refunded',refunded_amount:100},
     {status:'pending',total:800},
   ]},
   '/api/managers/me/stock':{points:[]},
 },{taiga_manager_token:'manager-token'});
 await h.window.HvostMiniAppWork.chooseRole('manager');
 assert.match(h.root.innerHTML, /<small>Мои точки<\/small><strong>1<\/strong>/);
 assert.match(h.root.innerHTML, /<small>Продажи за 30 дней<\/small><strong>360 ₽<\/strong>/);
 assert.doesNotMatch(h.root.innerHTML,/Груминг Пушок/);
});

test('invalid or inactive account does not reveal a dashboard', async () => {
  const h = createHarness({
    '/api/partners/me': { partner: { id: 9, full_name: 'Отключённый грумер', active: 0 } },
  }, { taiga_partner_token: 'deactivated' });
  await h.window.HvostMiniAppWork.chooseRole('partner');
  assert.match(h.root.innerHTML, /workLoginForm/);
  assert.equal(h.values.taiga_partner_token, undefined);
});


test('registered groomer with confirmed Telegram phone opens own cabinet without password', async () => {
  const identity = {
    getStatus() { return {
      loaded: true, verified: true, phoneMasked: '+7 (***) ***-**-01',
      accounts: [{ role: 'partner', name: 'Грумер' }],
      ambiguousRoles: [], error: '', busy: false,
    }; },
    onChange() {},
    async session(role) {
      assert.equal(role, 'partner');
      return { role, token: 'telegram-groomer-session' };
    },
  };
  const h = createHarness({
    '/api/partners/me': { partner: { id: 1, full_name: 'Грумер', active: 1 } },
    '/api/partners/me/orders?days=30': { orders: [] },
    '/api/partners/me/payouts?limit=10': { unpaid_amount: 0 },
    '/api/partners/me/stock': { stock: [] },
  }, {}, identity);
  h.window.HvostMiniAppWork.render();
  assert.match(h.root.innerHTML, /Вход через Telegram доступен/);
  await h.window.HvostMiniAppWork.chooseRole('partner');
  assert.equal(h.values.taiga_partner_token, 'telegram-groomer-session');
  assert.match(h.root.innerHTML, /Грумер/);
  assert.ok(h.calls.every(c => c.opts.headers.Authorization === 'Bearer telegram-groomer-session'));
  assert.equal(h.calls.some(c => c.url === '/api/auth/login'), false);
  await h.window.HvostMiniAppWork.chooseRole('manager');
  assert.doesNotMatch(h.root.innerHTML, /workLoginForm/, 'unmatched role never opens from verified phone');
  assert.doesNotMatch(h.root.innerHTML, /data-work-role="manager"/);
});


test('founder enters independent read-only business dashboard, without admin credentials', async () => {
  const mockFounderUI={
    getPeriod:()=> '30d',
    render:data => '<div class="founder-banner">Собственник: '+data.founder.full_name+
      ' · '+data.founder.share_percent+'% · '+data.sales.revenue+' ₽</div>',
  };
  const h=createHarness({
    '/api/business-founder/me':{founder:{id:3,full_name:'Кучкин Николай',active:true,share_percent:20}},
    '/api/business-founder/dashboard?period=30d':{
      founder:{id:3,full_name:'Кучкин Николай',share_percent:20},
      sales:{revenue:900},
    },
  },{hm_business_founder_token:'founder-token'},null,{HvostBusinessFounder:mockFounderUI});
  await h.window.HvostMiniAppWork.chooseRole('founder');
  assert.match(h.root.innerHTML,/Кучкин Николай/);
  assert.match(h.root.innerHTML,/20%/);
  assert.match(h.root.innerHTML,/900 ₽/);
  assert.doesNotMatch(h.root.innerHTML,/Открыть полный кабинет/);
  assert.equal(h.calls.some(c=>c.url.startsWith('/api/orders?')),false);
  assert.ok(h.calls.every(c=>c.opts.headers.Authorization==='Bearer founder-token'));
});

test('only superadmin sees founder setup form, not regular administrator', async () => {
  const fixture={
    '/api/points':{points:[]},
    '/api/orders?limit=100':{orders:[]},
    '/api/operations-center':{summary:{total:0},issues:[]},
    '/api/business-founders':{founders:[{id:1,full_name:'Лакомых Алексей',share_percent:45}]},
  };
  const adminUI={render:data=>'<form id="businessFounderSetupForm">'+
    data.founders.map(f=>f.full_name).join('')+'</form>',populate(){}};
  const superHarness=createHarness({
    ...fixture,'/api/admin/me':{admin:{id:1,role:'super',full_name:'Super',active:1}},
  },{taiga_admin_token:'super'},null,{HvostBusinessFounderAdmin:adminUI});
  await superHarness.window.HvostMiniAppWork.chooseRole('admin');
  assert.match(superHarness.root.innerHTML,/businessFounderSetupForm/);
  assert.equal(superHarness.calls.some(c=>c.url==='/api/business-founders'),true);

  const regularHarness=createHarness({
    ...fixture,'/api/admin/me':{admin:{id:2,role:'admin',full_name:'Regular',active:1}},
  },{taiga_admin_token:'regular'},null,{HvostBusinessFounderAdmin:adminUI});
  await regularHarness.window.HvostMiniAppWork.chooseRole('admin');
  assert.doesNotMatch(regularHarness.root.innerHTML,/businessFounderSetupForm/);
  assert.equal(regularHarness.calls.some(c=>c.url==='/api/business-founders'),false);
});

test('verified founder sees a secure admin setup path without receiving founder rights', async () => {
  const identity = {
    getStatus() { return {
      loaded: true, verified: true, phoneMasked: '+7 (***) ***-**-06',
      accounts: [{ role: 'customer', name: 'Покупатель' },
                 { role: 'admin', name: 'Администратор' }],
      ambiguousRoles: [], error: '', busy: false,
    }; },
    onChange() {},
  };
  const h = createHarness({
    '/api/admin/me': {admin:{id:1,full_name:'Администратор',role:'super',active:1}},
    '/api/points':{points:[]},
    '/api/orders?limit=100':{orders:[]},
    '/api/operations-center':{summary:{total:0},issues:[]},
    '/api/business-founders':{founders:[]},
  }, { taiga_admin_token: 'valid-admin-token' }, identity);
  h.window.HvostMiniAppWork.render();
  assert.match(h.root.innerHTML, /data-work-role="admin"/);
  assert.doesNotMatch(h.root.innerHTML, /data-work-role="founder"/,
    "unconfigured founder must not appear in confirmed users role choices");
  await h.window.HvostMiniAppWork.chooseRole('founder');
  assert.doesNotMatch(h.root.innerHTML, /workLoginForm/);
  assert.doesNotMatch(h.root.innerHTML, /data-work-action="owner-setup"/);
  assert.equal(h.calls.some(x => x.url === '/api/miniapp/session'), false);
  await h.window.HvostMiniAppWork.chooseRole('admin');
  assert.match(h.root.innerHTML, /Администратор/);
  assert.equal(h.values.hm_business_founder_token, undefined);
});

test('without verified contact founder login does not expose the admin setup shortcut', async () => {
  const identity = {
    getStatus() { return {loaded:true,verified:false,accounts:[],ambiguousRoles:[],error:'',busy:false}; },
    onChange() {},
  };
  const h = createHarness({}, {}, identity);
  await h.window.HvostMiniAppWork.chooseRole('founder');
  assert.doesNotMatch(h.root.innerHTML, /data-work-action="owner-setup"/);
  assert.doesNotMatch(h.root.innerHTML, /workLoginForm/);
  assert.match(h.root.innerHTML, /Ввести телефон/);
});


test('active groomer-owner sees ONE salon cabinet, separately calculated payouts and functional restock', async () => {
  const issued=[];
  const verified={
    getStatus(){return {loaded:true,verified:true,combinedSalon:true,contactVerified:true,
      phoneMasked:'+7 (***) ***-**-66',error:'',busy:false,ambiguousRoles:[],
      accounts:[{role:'partner',name:'Грумер-владелец'},{role:'owner',name:'Владелец салона'}]};},
    onChange(){},
    async session(role){
      issued.push(role);
      assert.ok(role==='partner'||role==='owner','no fabricated combined privilege');
      return {role,token:'real-'+role+'-session'};
    },
  };
  const h=createHarness({
    '/api/partners/me':{partner:{id:18,full_name:'Барсукова Юлия',phone:'+7 913 777-88-66',
      point_id:'salon-a',point_name:'Zveryuga',commission_rate:0.2,active:1}},
    '/api/owner/me':{owner:{id:9,full_name:'Барсукова Юлия',phone:'89137778866',
      point_id:'salon-a',groomer_partner_id:18,commission_rate:0.05,active:1}},
    '/api/partners/me/orders?days=30':{orders:[
      {product:'Сердце говяжье',sum:300,commission:60,date:'2026-10-30 13:00:00',order_code:'QR-01'},
    ]},
    '/api/partners/me/payouts?limit=10':{unpaid_amount:80,payouts:[]},
    '/api/partners/me/stock':{stock:[
      {variant_id:54,product_name:'Лёгкое',weight:'50 г',qty:1},
    ]},
    '/api/owner/dashboard':{
      point:{id:'salon-a',name:'Zveryuga',addr:'Тестовая, 10'},
      totals:{this_month_revenue:1000,this_month_orders:4,avg_order:250,revenue:2900,orders:8},
      owner_earnings:{unpaid:50,this_month:50},
      groomers:[{full_name:'Барсукова Юлия',orders_count:1,tier_percent:20,revenue:300}],
      recent_orders:[{total:300,created_at:'2026-10-30 13:00:00'}],
    },
    '/api/partners/me/restock-signal':{ok:true,request_id:302},
  },{},verified);
  await h.window.HvostMiniAppWork.render();
  assert.equal(issued.length,2);
  assert.deepEqual(issued,['partner','owner']);
  assert.equal(h.calls.some(c=>c.url==='/api/miniapp/session'&&c.opts.role==='salon'),false);
  assert.match(h.root.innerHTML,/Мой салон и продажи/);
  assert.match(h.root.innerHTML,/Барсукова Юлия/);
  assert.match(h.root.innerHTML,/Zveryuga/);
  assert.match(h.root.innerHTML,/130\s*₽/,'80 groomer unpaid + 50 owner unpaid');
  assert.match(h.root.innerHTML,/1[\s\u00a0]*000\s*₽/,'salon revenue excludes double-counting personal sales');
  assert.match(h.root.innerHTML,/300\s*₽/,'personal sales are shown as subset');
  assert.match(h.root.innerHTML,/Личные продажи уже входят в выручку салона/);
  assert.match(h.root.innerHTML,/Запросить пополнение/);

  for (const c of h.calls) {
    if(c.url.includes('/api/owner'))assert.equal(c.opts.headers.Authorization,'Bearer real-owner-session');
    if(c.url.includes('/api/partners'))assert.equal(c.opts.headers.Authorization,'Bearer real-partner-session');
  }
  assert.equal(h.values.taiga_owner_token,'real-owner-session');
  assert.equal(h.values.taiga_partner_token,'real-partner-session');

  h.document.getElementById('workRestockItem').value='54';
  h.document.getElementById('workRestockQty').value='5';
  h.submit('workRestockForm');
  await flush();
  const signal=h.calls.find(c=>c.url==='/api/partners/me/restock-signal');
  assert.ok(signal);
  assert.equal(signal.opts.headers.Authorization,'Bearer real-partner-session');
  assert.deepEqual(JSON.parse(signal.opts.body),{items:[{variant_id:54,qty:5}]});

  h.click('full-partner');
  h.click('full-owner');
  assert.deepEqual(h.navigation,[
    '/taiga-groomer.html?from=miniapp',
    '/taiga-owner.html?from=miniapp',
  ]);

  h.click('all');
  assert.match(h.root.innerHTML,/data-work-role="salon"/);
  assert.doesNotMatch(h.root.innerHTML,/data-work-role="partner"/);
  assert.doesNotMatch(h.root.innerHTML,/data-work-role="owner"/);
});

test('combined salon refuses cross-point or explicitly linked-to-other-groomer profiles', async () => {
  const verified={
    getStatus(){return {loaded:true,verified:true,combinedSalon:true,accounts:[
      {role:'partner'},{role:'owner'}],ambiguousRoles:[],phoneMasked:'',error:''};},
    onChange(){},
    async session(role){return {role,token:'session-'+role};},
  };
  const fixture={
    '/api/partners/me':{partner:{id:18,phone:'79135556677',point_id:'point-a',active:1}},
    '/api/owner/me':{owner:{id:19,phone:'79135556677',point_id:'point-b',active:1}},
  };
  const h=createHarness(fixture,{},verified);
  await h.window.HvostMiniAppWork.chooseRole('salon');
  assert.match(h.root.innerHTML,/одному салону/);
  assert.doesNotMatch(h.root.innerHTML,/Всего к выплате/);
  assert.equal(h.calls.some(c=>c.url==='/api/owner/dashboard'),false);
  assert.equal(h.values.taiga_owner_token,undefined);

  fixture['/api/owner/me'].owner.point_id='point-a';
  fixture['/api/owner/me'].owner.groomer_partner_id=100;
  await h.window.HvostMiniAppWork.chooseRole('salon');
  assert.match(h.root.innerHTML,/одному салону/);
  assert.equal(h.calls.some(c=>c.url==='/api/owner/dashboard'),false);
});

test('unlinked groomer and salon owner retain separate working roles', async () => {
  const status={
    loaded:true,verified:true,combinedSalon:false,phoneMasked:'+7 (***) ***-**-66',
    accounts:[{role:'partner'},{role:'owner'}],ambiguousRoles:[],error:'',
  };
  const h=createHarness({}, {},{getStatus(){return status;},onChange(){}});
  h.window.HvostMiniAppWork.render();
  assert.match(h.root.innerHTML,/data-work-role="partner"/);
  assert.match(h.root.innerHTML,/data-work-role="owner"/);
  assert.doesNotMatch(h.root.innerHTML,/data-work-role="salon"/);
  await h.window.HvostMiniAppWork.chooseRole('salon');
  assert.equal(h.calls.length,0);
  assert.equal(h.values.taiga_owner_token,undefined);
});


test('groomer can write assigned manager from miniapp using only their partner token',async()=>{
  const h=createHarness({
    '/api/partners/me':{partner:{id:10,full_name:'Грумер',active:1,point_id:'zveryuga'}},
    '/api/partners/me/orders?days=30':{orders:[]},
    '/api/partners/me/payouts?limit=10':{unpaid_amount:0},
    '/api/partners/me/stock':{stock:[]},
    '/api/miniapp/manager-messages':{
      kind:'sender',manager:{name:'Ангелина Функ'},point:{name:'Zveryuga'},
      thread_id:null,messages:[],
    },
  },{taiga_partner_token:'groomer-session'});
  await h.window.HvostMiniAppWork.chooseRole('partner');
  assert.match(h.root.innerHTML,/Написать менеджеру/);
  h.click('chat');
  await flush();
  assert.match(h.root.innerHTML,/Ангелина Функ/);
  assert.match(h.root.innerHTML,/workChatForm/);
  assert.ok(h.calls.some(c=>c.url==='/api/miniapp/manager-messages'&&
    c.opts.headers.Authorization==='Bearer groomer-session'));
  h.document.getElementById('workChatText').value='Можно пополнить стойку в четверг?';
  h.submit('workChatForm');
  await flush();
  const post=h.calls.find(c=>c.url==='/api/miniapp/manager-messages'&&c.opts.method==='POST');
  assert.ok(post);
  assert.equal(post.opts.headers.Authorization,'Bearer groomer-session');
  assert.deepEqual(JSON.parse(post.opts.body),{text:'Можно пополнить стойку в четверг?'});
  // Mock only the read endpoint: a failed send must remain visible and editable.
  assert.match(h.root.innerHTML,/Сообщение сохранено/);
});

test('owner writes via owner session and combined groomer-owner writes only once via owner role',async()=>{
  const ownerData={
    '/api/owner/me':{owner:{id:20,full_name:'Владелец',point_id:'salon-a',active:1}},
    '/api/owner/dashboard':{
      point:{id:'salon-a',name:'Zveryuga'},totals:{},owner_earnings:{},
      groomers:[],recent_orders:[],
    },
    '/api/miniapp/manager-messages':{
      kind:'sender',manager:{name:'Ангелина Функ'},point:{name:'Zveryuga'},
      thread_id:null,messages:[],
    },
    '/api/partners/me':{partner:{id:18,full_name:'Владелец',phone:'79135550022',
      point_id:'salon-a',active:1}},
    '/api/partners/me/orders?days=30':{orders:[]},
    '/api/partners/me/payouts?limit=10':{unpaid_amount:0},
    '/api/partners/me/stock':{stock:[]},
  };
  const owner=createHarness(ownerData,{taiga_owner_token:'owner-session'});
  await owner.window.HvostMiniAppWork.chooseRole('owner');
  assert.match(owner.root.innerHTML,/Написать менеджеру/);
  owner.click('chat');
  await flush();
  assert.match(owner.root.innerHTML,/Ангелина Функ/);
  assert.equal(owner.calls.at(-1).opts.headers.Authorization,'Bearer owner-session');

  const verified={
    getStatus(){return {loaded:true,verified:true,combinedSalon:true,contactVerified:true,
      accounts:[{role:'partner'},{role:'owner'}],ambiguousRoles:[],error:''};},
    onChange(){},async session(role){return {role,token:'verified-'+role};},
  };
  ownerData['/api/owner/me'].owner.phone='79135550022';
  const combined=createHarness(ownerData,{},verified);
  await combined.window.HvostMiniAppWork.chooseRole('salon');
  assert.match(combined.root.innerHTML,/Написать менеджеру/);
  combined.click('chat');
  await flush();
  const request=combined.calls.find(x=>x.url==='/api/miniapp/manager-messages');
  assert.equal(request.opts.headers.Authorization,'Bearer verified-owner');
  assert.equal(combined.calls.filter(x=>x.url==='/api/miniapp/manager-messages').length,1);
});

test('manager has inbox, can open partner thread and reply, with user text escaped in HTML',async()=>{
  const h=createHarness({
    '/api/managers/me':{manager:{id:1,full_name:'Ангелина Функ',active:1,points:[]}},
    '/api/managers/me/orders?days=30&limit=200':{orders:[]},
    '/api/managers/me/stock':{points:[]},
    '/api/miniapp/manager-messages':{
      kind:'manager',threads:[{id:55,sender_name:'Барсукова Юлия',point_name:'Zveryuga',
        sender_role:'partner',last_text:'Привет, нужна доставка!',unread:1}],
    },
    '/api/miniapp/manager-messages?thread_id=55':{
      kind:'manager_thread',thread_id:55,
      point:{name:'Zveryuga'},sender:{name:'Барсукова Юлия',role:'partner'},
      messages:[{id:1,author_role:'partner',author_name:'Барсукова Юлия',
        text:'<script>alert("bad")</script>',created_at:'2026-11-02 07:00:00'}],
    },
    '/api/miniapp/manager-messages/INVALID':{status:400,error:'invalid'},
  },{taiga_manager_token:'manager-session'});
  await h.window.HvostMiniAppWork.chooseRole('manager');
  assert.match(h.root.innerHTML,/Сообщения от салонов/);
  h.click('chat');
  await flush();
  assert.match(h.root.innerHTML,/Барсукова Юлия/);
  assert.match(h.root.innerHTML,/1 новых/);
  h.events.click({target:{closest(){return {dataset:{
    workAction:'chat-thread',chatThreadId:'55',
  }};}}});
  await flush();
  assert.match(h.root.innerHTML,/workChatForm/);
  assert.match(h.root.innerHTML,/&lt;script&gt;alert/);
  assert.doesNotMatch(h.root.innerHTML,/<script>alert/);
  h.document.getElementById('workChatText').value='Доставим в пятницу.';
  h.submit('workChatForm');
  await flush();
  const sent=h.calls.find(x=>x.url==='/api/miniapp/manager-messages'&&x.opts.method==='POST');
  assert.ok(sent);
  assert.equal(sent.opts.headers.Authorization,'Bearer manager-session');
  assert.deepEqual(JSON.parse(sent.opts.body),{text:'Доставим в пятницу.',thread_id:55});
});

test('founder and admin have no manager messaging action on their dashboards',async()=>{
  const f=createHarness({
    '/api/business-founder/me':{founder:{id:3,full_name:'Кучкин Николай',active:1}},
    '/api/business-founder/dashboard?period=30d':{
      founder:{full_name:'Кучкин Николай'},sales:{revenue:1},
    },
  },{hm_business_founder_token:'founder-token'},null,{
    HvostBusinessFounder:{getPeriod(){return '30d';},render(){return '<p>Показатели</p>';}},
  });
  await f.window.HvostMiniAppWork.chooseRole('founder');
  assert.doesNotMatch(f.root.innerHTML,/data-work-action="chat"/);
  f.events.click({target:{closest(selector){
    return selector==='[data-work-action]'?{dataset:{workAction:'chat'}}:null;
  }}});
  assert.equal(f.calls.some(c=>c.url.includes('manager-messages')),false);
});


test('groomer Telegram dashboard passes only the signed groomer profile to promo cards',async()=>{
  const values=[];
  const component={
    clear(){},
    section(partner,canAccess){
      values.push({partner,allowed:canAccess()});
      return '<div id="groomer-promos">'+partner.first_purchase_promo_code+'</div>';
    },
  };
  const h=createHarness({
    '/api/partners/me':{partner:{
      id:31,point_id:'bark',active:1,full_name:'Барсукова Юлия',
      partner_code:'GR-031',first_purchase_promo_code:'HV20-G-031',
      current_point:{id:'bark',name:'БаркЛай',first_purchase_promo_code:'HV20-001'},
    }},
    '/api/partners/me/orders?days=30':{orders:[]},
    '/api/partners/me/payouts?limit=10':{unpaid_amount:0},
    '/api/partners/me/stock':{stock:[]},
  },{taiga_partner_token:'partner-access-token'},null,{HvostMiniAppPromos:component});
  await h.window.HvostMiniAppWork.chooseRole('partner');
  assert.match(h.root.innerHTML,/HV20-G-031/);
  assert.equal(values.length,1);
  assert.equal(values[0].partner.current_point.first_purchase_promo_code,'HV20-001');
  assert.equal(values[0].allowed,true);
  assert.equal(h.calls.some(c=>c.url==='/api/points'||c.url==='/api/partners'),false,
    'promo cards must not query the network-wide partner or points directories');
});

test('combined groomer/owner cabinet uses groomer token to render only their own promo codes',async()=>{
  const entries=[];
  const partner={
    id:52,point_id:'salon-52',phone:'79135554444',active:1,
    partner_code:'GR-052',first_purchase_promo_code:'HV20-G-052',
    current_point:{id:'salon-52',name:'Дог Стиль',
      first_purchase_promo_code:'HV20-005'},
  };
  const owner={
    id:72,point_id:'salon-52',phone:'79135554444',active:1,
    full_name:'Грумер-владелец',groomer_partner_id:52,
    owner_code:'OWN-072',
  };
  const identity={
    getStatus(){return {loaded:true,verified:true,combinedSalon:true,
      accounts:[{role:'partner'},{role:'owner'}],ambiguousRoles:[],error:''};},
    onChange(){},
    async session(role){return {role,token:'signed-'+role};},
  };
  const h=createHarness({
    '/api/partners/me':{partner},
    '/api/owner/me':{owner},
    '/api/partners/me/orders?days=30':{orders:[]},
    '/api/partners/me/payouts?limit=10':{unpaid_amount:0},
    '/api/partners/me/stock':{stock:[]},
    '/api/owner/dashboard':{point:{id:'salon-52',name:'Дог Стиль'},
      totals:{revenue:0,this_month_revenue:0,this_month_orders:0},
      owner_earnings:{unpaid:0,this_month:0},groomers:[],recent_orders:[]},
  },{},identity,{
    HvostMiniAppPromos:{
      clear(){},
      section(data,canAccess){
        entries.push({data,authorized:canAccess()});
        return '<p>Персональный промокод '+data.first_purchase_promo_code+'</p>';
      },
    },
  });
  await h.window.HvostMiniAppWork.chooseRole('salon');
  assert.match(h.root.innerHTML,/HV20-G-052/);
  assert.equal(entries.length,1);
  assert.equal(entries[0].data.id,52,'must use actual groomer profile rather than owner');
  assert.equal(entries[0].authorized,true);
  assert.equal(h.calls.find(c=>c.url==='/api/partners/me').opts.headers.Authorization,
    'Bearer signed-partner');
  assert.equal(h.calls.find(c=>c.url==='/api/owner/me').opts.headers.Authorization,
    'Bearer signed-owner');
});

test('manager and owner-only dashboards cannot expose groomer promo cards',async()=>{
  const calls=[];
  const component={clear(){},section(){calls.push('unexpected');return 'PROMO-PRIVATE';}};
  const fixtures={
    '/api/owner/me':{owner:{id:1,point_id:'salon',active:1,full_name:'Владелец'}},
    '/api/owner/dashboard':{point:{id:'salon',name:'Салон'},
      totals:{},owner_earnings:{},groomers:[],recent_orders:[]},
    '/api/managers/me':{manager:{id:2,active:1,current_points:[]}},
    '/api/managers/me/orders?days=30&limit=200':{orders:[]},
    '/api/managers/me/stock':{points:[]},
    '/api/managers/me/compensation?days=30':{commission_unpaid:0},
  };
  const owner=createHarness(fixtures,{taiga_owner_token:'owner-token'},null,
    {HvostMiniAppPromos:component});
  await owner.window.HvostMiniAppWork.chooseRole('owner');
  assert.doesNotMatch(owner.root.innerHTML,/PROMO-PRIVATE/);
  const manager=createHarness(fixtures,{taiga_manager_token:'manager-token'},null,
    {HvostMiniAppPromos:component});
  await manager.window.HvostMiniAppWork.chooseRole('manager');
  assert.doesNotMatch(manager.root.innerHTML,/PROMO-PRIVATE/);
  assert.deepEqual(calls,[]);
});


test('owner Mini App surfaces their own referral invitation and 1000 RUB accounting',async()=>{
  const calls=[];
  const h=createHarness({
    '/api/owner/me':{owner:{id:92,full_name:'Владелец партнёрской точки',active:1,
      point_id:'salon-92',owner_code:'OWN-092',
      referrals:{awaiting:1000,payable:0,paid:0,rows:[]}}},
    '/api/owner/dashboard':{point:{id:'salon-92',name:'Дог Стиль'},
      totals:{revenue:0,orders:0},owner_earnings:{unpaid:0},groomers:[],recent_orders:[]},
  },{taiga_owner_token:'owner-92-token'},null,{
    HvostMiniAppPromos:{
      clear(){},
      ownerSection(owner,authorized,combined){
        calls.push({owner,authorized:authorized(),combined});
        return '<section>🔗 Моя ссылка для привлечения новых грумеров: '+
          'https://хвостмаркет.рф/partner-invite.html?ref='+owner.owner_code+'</section>';
      },
    },
  });
  await h.window.HvostMiniAppWork.chooseRole('owner');
  assert.match(h.root.innerHTML,/partner-invite\.html\?ref=OWN-092/);
  assert.equal(calls.length,1);
  assert.equal(calls[0].owner.id,92);
  assert.equal(calls[0].authorized,true);
  assert.equal(calls[0].combined,false);
  assert.equal(h.calls.some(c=>c.url==='/api/salon-owners'),false);
});


test('admin optional warehouse script loads only on request, and cannot open after role switch',async()=>{
  let h,release,opened=0;
  const loads=[];
  const modules={has:name=>name==='warehouse',load(name){
    loads.push(name);
    return new Promise(resolve=>{release=()=>{
      h.window.HvostAdminWarehouse={open(){opened++;},close(){}};
      resolve(h.window.HvostAdminWarehouse);
    };});
  }};
  h=createHarness({
    '/api/admin/me':{admin:{id:1,full_name:'Администратор',active:1,role:'admin'}},
    '/api/admin/miniapp-summary':{active_points_count:0,paid_orders_count:0,revenue:0,orders:[]},
    '/api/owner/me':{owner:{id:2,full_name:'Владелец',active:1}},
    '/api/owner/dashboard':{},
  },{hm_max_taiga_admin_token:'admin-token',hm_max_taiga_owner_token:'owner-token'},null,
    {HvostMiniAppPlatform:'max',HvostMiniAppModules:modules});
  await h.window.HvostMiniAppWork.chooseRole('admin');
  assert.deepEqual(loads,[]);
  const pending=h.click('admin-wh-open','admin');
  assert.deepEqual(loads,['warehouse']);
  await h.window.HvostMiniAppWork.chooseRole('owner');
  release();await pending;
  assert.equal(opened,0);
  await h.click('admin-wh-open','admin');
  assert.equal(opened,0);
  await h.window.HvostMiniAppWork.chooseRole('admin');
  await h.click('admin-wh-open','admin');
  assert.equal(opened,1);
  assert.deepEqual(loads,['warehouse']);
});


test('full point stock is lazy, role scoped and refreshable in both MAX and Telegram',async()=>{
  const api=require('../public/key-treat-stock');
  const key=api.KEYS[0];
  const catalog=[{variant_id:1,slug:key.slug,name:key.name,weight:key.weight,category:'treats'},
    {variant_id:2,name:'Игрушка',weight:'1 шт.',category:'toys'}];
  for(const platform of ['max','telegram']){
    for(const role of ['manager','admin']){
      const mounts=[],loads=[];
      const fixtures={
        '/api/managers/me':{manager:{id:5,active:1,full_name:'Manager',current_points:[]}},
        '/api/managers/me/orders?days=30&limit=200':{orders:[]},
        '/api/managers/me/compensation?days=30':{commission_unpaid:123},
        '/api/admin/me':{admin:{id:1,active:1,role:'admin',full_name:'Admin'}},
        '/api/admin/miniapp-summary':{active_points_count:2,paid_orders_count:0,revenue:0,orders:[]},
        '/api/points':{points:[]},'/api/orders?limit=100':{orders:[]},
        '/api/staff/point-stock':{stock_catalog:catalog,points:[
          {point_id:'mine',point_name:'Моя точка',active:1,items:[{variant_id:1,qty:2}]},
          ...(role==='admin'?[{point_id:'other',point_name:'Другая точка',active:1,items:[]}]:[])
        ]}
      };
      const token='session-'+platform+'-'+role;
      const keyName=(platform==='max'?'hm_max_':'')+'taiga_'+role+'_token';
      let h;
      const mod={...api,mountCatalog(node,summary,refresh){mounts.push({node,summary,refresh});}};
      h=createHarness(fixtures,{[keyName]:token},null,{
        HvostMiniAppPlatform:platform,
        ...(platform==='max'?{HvostMiniAppModules:{has(){return false;},async load(name){loads.push(name);h.window.HvostKeyStock=mod;return mod;}}}:
          {testAssetLoad(node,win){if(node.tagName==='SCRIPT')win.HvostKeyStock=mod;node.onload();}})
      });
      await h.window.HvostMiniAppWork.chooseRole(role);
      assert.match(h.root.innerHTML,/data-work-action="key-stock-open"/);
      assert.equal(loads.length,0);assert.equal(h.assets.length,0);
      assert.equal(h.calls.some(c=>/\/api\/staff\/(?:point-stock|key-treat-stock)|\/api\/managers\/me\/stock/.test(c.url)),false);
      if(role==='manager')assert.match(h.root.innerHTML,/123 ₽/);
      const before=h.calls.length;
      await h.click('key-stock-open');
      if(platform==='max')assert.deepEqual(loads,['key-stock']);
      else assert.deepEqual(h.assets.map(a=>a.src||a.href),['/key-treat-stock.js?v=20261215-full','/key-treat-stock.css?v=20261215-full']);
      assert.equal(mounts.length,1);
      const requests=h.calls.slice(before);
      assert.deepEqual(requests.map(c=>c.url),['/api/staff/point-stock']);
      for(const call of requests)assert.equal(call.opts.headers.Authorization,'Bearer '+token);
      const summary=mounts[0].summary;
      assert.equal(summary.rows.length,role==='manager'?1:2);
      assert.equal(summary.columns.length,2);
      const mine=summary.rows.find(r=>r.id==='mine');
      assert.equal(mine.cells[0].need,3);assert.equal(mine.cells[1].qty,0);
      assert.equal(mine.cells[1].need,null);
      if(role==='admin')assert.equal(summary.rows[0].id,'other');
      await mounts[0].refresh();
      assert.equal(mounts.length,2);
      await h.click('key-stock-back');
      assert.match(h.root.innerHTML,/data-work-action="key-stock-open"/);
      const backCount=h.calls.length;
      await mounts[0].refresh();
      assert.equal(h.calls.length,backCount,'detached panel cannot make requests after navigating back');
      if(platform==='telegram'){await h.click('key-stock-open');assert.equal(h.assets.length,2,'assets reused');}
    }
  }
});

test('groomer cannot open key stock network panel',async()=>{
  const h=createHarness({
    '/api/partners/me':{partner:{id:1,active:1,full_name:'Groomer'}},
    '/api/partners/me/orders?days=30':{orders:[]},
    '/api/partners/me/payouts?limit=10':{payouts:[]},
    '/api/partners/me/stock':{stock:[]}
  },{taiga_partner_token:'groomer-session'});
  await h.window.HvostMiniAppWork.chooseRole('partner');
  assert.doesNotMatch(h.root.innerHTML,/data-work-action="key-stock-open"/);
  const count=h.calls.length;
  await h.click('key-stock-open');
  assert.equal(h.calls.length,count);
});

test('Telegram stock module retries a failed asset and only fetches data after both assets load',async()=>{
  const api=require('../public/key-treat-stock');
  let failed=false,mounts=0;
  const h=createHarness({
    '/api/managers/me':{manager:{id:5,active:1,full_name:'Manager',current_points:[]}},
    '/api/managers/me/orders?days=30&limit=200':{orders:[]},
    '/api/managers/me/compensation?days=30':{},
    '/api/staff/point-stock':{stock_catalog:[],points:[]}
  },{taiga_manager_token:'session'},null,{testAssetLoad(node,win){
    if(node.tagName==='SCRIPT'&&!failed){failed=true;node.onerror();return;}
    if(node.tagName==='SCRIPT')win.HvostKeyStock={...api,mountCatalog(){mounts++;}};
    node.onload();
  }});
  await h.window.HvostMiniAppWork.chooseRole('manager');
  await h.click('key-stock-open');
  assert.match(h.elements.workKeyStock.innerHTML,/Не удалось загрузить остатки/);
  assert.equal(h.calls.some(c=>c.url==='/api/staff/point-stock'),false);
  await h.click('key-stock-open');
  assert.equal(mounts,1);
  assert.equal(h.assets.length,3,'retry script only; successful stylesheet reused');
});

test('MAX referral-only dashboard uses the verified profile and skips salon-only API reads',async()=>{
  const h=createHarness({
    '/api/partners/me':{partner:{id:99,active:1,full_name:'Рекомендатель',partner_type:'referrer',
      partner_code:'REF-99',referrals:{count:2,payable:1000,rows:[]}}}
  },{hm_max_taiga_partner_token:'referrer-token'},null,{HvostMiniAppPlatform:'max'});
  await h.window.HvostMiniAppWork.chooseRole('partner');
  assert.deepEqual(h.calls.map(c=>c.url),['/api/partners/me']);
  assert.match(h.root.innerHTML,/Ваши рекомендации/);
  assert.match(h.root.innerHTML,/REF-99/);
  assert.doesNotMatch(h.root.innerHTML,/Часть данных временно недоступна/);
});


test('MAX admin renders compact live metrics without downloading the point directory or full orders',async()=>{
  const h=createHarness({
    '/api/admin/me':{admin:{id:1,full_name:'Администратор',active:1,role:'admin'}},
    '/api/admin/miniapp-summary':{active_points_count:10,paid_orders_count:95,revenue:24350,
      orders:[{pickup_point:'БаркЛай',created_at:'2026-12-01 11:00:00',status:'paid',total:250,refund_status:'refunded',refunded_amount:100}]}
  },{hm_max_taiga_admin_token:'admin-summary-token'},null,{HvostMiniAppPlatform:'max'});
  await h.window.HvostMiniAppWork.chooseRole('admin');
  assert.match(h.root.innerHTML,/<small>Активных точек<\/small><strong>10<\/strong>/);
  assert.match(h.root.innerHTML,/<small>Последние покупки<\/small><strong>95<\/strong>/);
  assert.match(h.root.innerHTML,/24\s350 ₽/);
  assert.match(h.root.innerHTML,/150 ₽/);
  assert.match(h.root.innerHTML,/БаркЛай/);
  assert.deepEqual(h.calls.map(c=>c.url),['/api/admin/me','/api/admin/miniapp-summary']);
  assert.ok(h.calls.every(c=>c.opts.headers.Authorization==='Bearer admin-summary-token'));
});


test('direct point receipt panel is on-demand and uses the manager token in MAX and Telegram',async()=>{
 for(const platform of ['max','telegram']){
  const opened=[];
  const h=createHarness({
   '/api/managers/me':{manager:{id:5,active:1,full_name:'Manager',current_points:[{point_id:'salon',point_name:'Salon'}]}},
   '/api/managers/me/orders?days=30&limit=200':{orders:[]},
   '/api/managers/me/compensation?days=30':{}
  },{[platform==='max'?'hm_max_taiga_manager_token':'taiga_manager_token']:'manager-token'},null,{
   HvostMiniAppPlatform:platform,HvostPointReceipts:{open(opts){opened.push(opts);}}
  });
  await h.window.HvostMiniAppWork.chooseRole('manager');
  assert.match(h.root.innerHTML,/data-work-action="manager-receipt-open"/);
  assert.equal(opened.length,0);
  assert.equal(h.calls.some(c=>c.url.includes('point-receipts')),false);
  await h.click('manager-receipt-open');
  assert.equal(opened.length,1);assert.equal(opened[0].token,'manager-token');
  assert.match(h.root.innerHTML,/workPointReceiptPanel/);
  await h.click('all');
  assert.equal(opened[0].isValid(),false);
 }
});
