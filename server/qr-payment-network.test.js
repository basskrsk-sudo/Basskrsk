'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const page = fs.readFileSync(path.join(__dirname, '../public/p.html'), 'utf8');
const start = page.indexOf('var QR_PAYMENT_STORAGE_KEY =');
const end = page.indexOf('\nfunction state(html)', start);
assert.ok(start >= 0 && end > start, 'QR checkout recovery helpers exist');
const recoverySource = page.slice(start, end);

function harness(fetchImpl) {
  const storage = new Map();
  const redirects = [];
  const screens = [];
  const successes = [];
  const requests = [];
  const ctx = {
    console, Date, JSON, URL, AbortController, clearTimeout, setTimeout,
    location: { pathname: '/p/salon-1/lung', assign: url => redirects.push(url) },
    CTX: { pointId: 'salon-1', productSlug: 'lung', product: { id: 1, name: 'Лёгкое' } },
    sessionStorage: {
      getItem: key => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    state: value => screens.push(value),
    showPhoneStep() { screens.push('phone-step'); },
    esc: String, fmtPrice: value => value + ' ₽',
    trackGoal() {}, trackGoalOnce() {}, recordQrEvent() {},
    showSuccess: (...args) => successes.push(args),
    QR_PUBLIC_NUMBER: '', 
    fetch: (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return fetchImpl(url, options);
    },
  };
  vm.createContext(ctx);
  vm.runInContext(recoverySource, ctx);
  return { ctx, storage, redirects, screens, successes, requests };
}
function attempt() {
  return {
    orderId: 'TG-original-opaque', pointId: 'salon-1', productSlug: 'lung',
    variantId: 2, weight: '50 г', amount: 250, phone: '+79130000001',
    createdAt: Date.now(),
    body: { orderId: 'TG-original-opaque', pointId: 'salon-1',
      cartItems: [{ variantId: 2, qty: 1 }], confirmationMode: 'redirect',
      amount: 250, customerPhone: '+79130000001', returnPath: '/p/salon-1/lung' },
  };
}
test('QR checkout retries the same order and redirects to YooKassa once', async () => {
  const h = harness(async () => ({
    ok: true, status: 200,
    json: async () => ({ confirmation_url: 'https://yoomoney.ru/pay/one', display_number: 'ХМ-0042' }),
  }));
  h.ctx.savePendingQrPayment(attempt());
  await h.ctx.resumePendingQrPayment();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].body.orderId, 'TG-original-opaque');
  assert.equal(h.redirects[0], 'https://yoomoney.ru/pay/one');
  assert.ok(h.ctx.readPendingQrPayment(), 'retry keeps attempt until confirmed success');
});
test('a network switch keeps checkout context and offers safe recovery', async () => {
  const h = harness(async () => { throw new TypeError('Network switch'); });
  h.ctx.savePendingQrPayment(attempt());
  await h.ctx.resumePendingQrPayment();
  assert.ok(h.ctx.readPendingQrPayment());
  assert.match(h.screens.at(-1), /Соединение прервалось/);
  assert.match(h.screens.at(-1), /Проверить и продолжить оплату/);
});
test('a paid retry clears the pending attempt without creating a new payment', async () => {
  const h = harness(async () => ({
    ok: true, status: 200, json: async () => ({ paid: true, display_number: 'ХМ-0042' }),
  }));
  h.ctx.savePendingQrPayment(attempt());
  await h.ctx.resumePendingQrPayment();
  assert.equal(h.ctx.readPendingQrPayment(), null);
  assert.equal(h.successes.length, 1);
  assert.equal(h.redirects.length, 0);
});
test('concurrent taps do not create parallel checkout requests', async () => {
  let complete;
  const h = harness(() => new Promise(resolve => { complete = resolve; }));
  const saved = attempt();
  h.ctx.savePendingQrPayment(saved);
  const first = h.ctx.runQrPayment(saved);
  const second = h.ctx.runQrPayment(saved);
  assert.equal(h.requests.length, 1);
  complete({ ok: true, status: 202, json: async () => ({ status: 'initializing' }) });
  await Promise.all([first, second]);
  assert.equal(h.redirects.length, 0);
});
test('QR checkout uses direct redirect without an embedded widget and bounds network wait', () => {
  const checkout = page.slice(page.indexOf('async function startPayment()'), page.indexOf('/* ── Экран 4: успех ── */'));
  assert.match(checkout, /confirmationMode: 'redirect'/);
  assert.doesNotMatch(page, /YooMoneyCheckoutWidget|prepareWidget\(/);
  assert.match(recoverySource, /controller\.abort\(\); \}, 12000/);
});


test('QR handoff leaves a real same-tab link if an in-app browser blocks navigation',async()=>{
  for(const ua of ['iPhone Safari','Android Chrome','iPhone Telegram','Android WebView']){
    for(const result of [{status:201,confirmation_url:'https://yoomoney.ru/pay/one'},
      {status:202,statusName:'initializing'}]){
      const h=harness(async()=>({ok:true,status:result.status,json:async()=>({
        status:result.statusName,confirmation_url:result.confirmation_url,display_number:'ХМ-0042'})}));
      const saved=attempt();saved.orderId='TG-1795194600000-abcdef1234567890';saved.body.orderId=saved.orderId;
      const snapshots=[],attempts=[];
      h.ctx.window={navigator:{userAgent:ua},HvostAndroidPayment:{
        hosted:()=>true,url:code=>'/pay.html?order='+code,
        remember:(code,flow,body)=>snapshots.push({code,flow,body}),
        go:code=>{attempts.push(code);throw Error('navigation blocked');}
      }};
      h.ctx.savePendingQrPayment(saved);
      await h.ctx.runQrPayment(saved);
      assert.equal(h.requests.length,1,ua);
      assert.deepEqual(attempts,[saved.orderId],ua);
      assert.match(h.screens.at(-1),/<a class="cta" id="retryQrPayment" href="\/pay\.html\?order=TG-1795194600000-abcdef1234567890"/);
      assert.equal(snapshots.at(-1).body.orderId,saved.orderId);
      assert.equal(h.ctx.readPendingQrPayment().orderId,saved.orderId);
    }
  }
});
test('a fresh QR tab rehydrates the exact shared request before showing the native recovery link',()=>{
  const h=harness(()=>assert.fail('rescan must not POST'));
  const saved=attempt();saved.orderId='TG-1795194600000-abcdef1234567890';saved.body.orderId=saved.orderId;
  const shared=new Map();
  h.ctx.localStorage={getItem:k=>shared.get(k)||null,setItem:(k,v)=>shared.set(k,v),removeItem:k=>shared.delete(k)};
  h.ctx.savePendingQrPayment(saved);
  h.ctx.CTX.productSlug='another-product';
  let snapshot;
  h.ctx.window={HvostAndroidPayment:{hosted:()=>true,url:c=>'/pay.html?order='+c,
    remember:(code,flow,body)=>{snapshot={code,flow,body};}}};
  h.ctx.showPendingQrPayment();
  assert.equal(snapshot.code,saved.orderId);
  assert.equal(snapshot.flow,'qr');
  assert.equal(snapshot.body.returnPath,saved.body.returnPath);
  assert.equal(snapshot.body.amount,saved.body.amount);
  assert.equal(h.requests.length,0);
  assert.match(h.screens.at(-1),/<a class="cta" id="retryQrPayment"/);
});
test('YooKassa deadline covers response body and timeout leaves original idempotency key recoverable',async()=>{
  const src=fs.readFileSync(path.join(__dirname,'yookassa.js'),'utf8');
  const timers=new Set(),keys=[];
  let stall=true;
  const context={module:{exports:{}},require,Buffer,Date,JSON,AbortController,console:{log(){},warn(){},error(){}},
    process:{env:{YOOKASSA_SHOP_ID:'test',YOOKASSA_SECRET_KEY:'synthetic'}},
    setTimeout(fn){timers.add(fn);return fn;},clearTimeout(fn){timers.delete(fn);},
    fetch:async(url,opt)=>{
      keys.push(opt.headers['Idempotence-Key']);
      return {ok:true,status:200,text:async()=>{
        assert.equal(timers.size,1,'deadline must remain active during body read');
        if(stall){
          return await new Promise((resolve,reject)=>{
            opt.signal.addEventListener('abort',()=>reject(Object.assign(Error('aborted body'),{name:'AbortError'})),{once:true});
            Array.from(timers)[0]();
          });
        }
        return JSON.stringify({id:'synthetic-payment',status:'pending'});
      }};
    }};
  vm.createContext(context);vm.runInContext(src,context);
  const args={amount:250,orderCode:'TG-test-same',confirmationMode:'redirect',returnUrl:'https://shop.invalid/'};
  await assert.rejects(context.module.exports.createPayment(args),
    e=>e.statusCode===504&&e.providerDefinitive!==true);
  assert.equal(timers.size,0);
  assert.equal(keys.length,1,'no automatic retry');
  stall=false;
  assert.equal((await context.module.exports.createPayment(args)).id,'synthetic-payment');
  assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);assert.equal(timers.size,0);
});
