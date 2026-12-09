'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function source(file, start, end) {
  const text = fs.readFileSync(path.join(__dirname, '../public', file), 'utf8');
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, 'Test source boundaries must exist: ' + start + ' — ' + end);
  return text.slice(from, to);
}

function catalogContext(status) {
  const elements = new Map();
  const pages = [];
  const context = {
    URL, console, AbortController,
    window: { location: { href: 'https://example.test/?payment_return=TG-test' } },
    document: { getElementById(id) {
      if (!elements.has(id)) elements.set(id, { style: {}, textContent: '', innerHTML: '' });
      return elements.get(id);
    } },
    closeModal() {}, showPage(id) { pages.push(id); },
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(status) }),
    readPendingSuccess: () => ({ fulfillmentType: 'pickup', items: [], phone: '+79990000000', pickup: 'Точка', total: 100 }),
    configureSuccessFulfillment() {}, renderSuccessProducts() {},
    getKnownPhone: () => '', escapeHtml: String,
    trackGoalOnce() {}, showCheckoutMessagingOffers() {}, clearPendingSuccess() {},
    checkoutPaymentMethod: 'yookassa',
    setTimeout(resolve, ms) { if (ms < 8000) resolve(); return 1; },
    clearTimeout() {},
  };
  vm.createContext(context);
  vm.runInContext(source('index.html', 'async function fetchWithTimeout(', '\nasync function sendTelegram('), context);
  vm.runInContext(source('index.html', 'async function checkConfirmedPayment(', '\nfunction successItemsFromCart('), context);
  vm.runInContext(source('index.html', 'async function handleRedirectPaymentReturn()', '\nfunction onPaymentSuccess('), context);
  return { context, elements, pages };
}

test('встроенный виджет распознаёт paid через настоящий сетевой helper', async () => {
  const { context } = catalogContext({ paid: true, status: 'paid', is_partner_self_order: false });
  const result = await context.checkConfirmedPayment('payment-test');
  assert.equal(result.paid, true);
  assert.equal(result.status, 'paid');
});

test('невалидный ответ сервера не считается подтверждённой оплатой', async () => {
  const { context } = catalogContext({});
  context.fetch = async () => ({ ok: true, status: 200, text: async () => '<html>temporary error</html>' });
  assert.equal((await context.checkConfirmedPayment('payment-test')).paid, false);
});

test('возврат из банка открывает подтверждение только после paid от сервера', async () => {
  const { context, elements, pages } = catalogContext({ paid: true, order_code: 'TG-test' });
  await context.handleRedirectPaymentReturn();
  assert.deepEqual(pages, ['payment-result', 'success']);
  assert.match(elements.get('success-details').innerHTML, /оплата подтверждена/);
  assert.equal(new URL(context.window.location.href).searchParams.get('payment_return'), 'TG-test');
});

test('оплаченный заказ показывает короткий номер без изменения URL и платёжного кода', async () => {
  const { context, elements, pages } = catalogContext({
    paid: true, status: 'paid', order_code: 'TG-test', display_number: 'ХМ-00127',
  });
  await context.handleRedirectPaymentReturn();
  assert.deepEqual(pages,['payment-result','success']);
  const html=elements.get('success-details').innerHTML;
  assert.match(html,/Заказ:<\/strong> ХМ-00127/);
  assert.match(html,/Технический код для привязки заказа: TG-test/);
  assert.equal(new URL(context.window.location.href).searchParams.get('payment_return'),'TG-test');
  const data=await context.checkConfirmedPayment('test-payment');
  assert.equal(data.display_number,'ХМ-00127');
});

test('задержка подтверждения оставляет экран проверки и кнопку повтора', async () => {
  const { context, elements, pages } = catalogContext({ paid: false, status: 'pending' });
  await context.handleRedirectPaymentReturn();
  assert.deepEqual(pages, ['payment-result']);
  assert.equal(elements.get('payment-result-retry').style.display, 'inline-flex');
  assert.equal(elements.get('payment-result-title').textContent, 'Платёж ещё обрабатывается');
});

test('отменённый платёж не показывает экран успешной оплаты', async () => {
  const { context, elements, pages } = catalogContext({ paid: false, status: 'failed' });
  await context.handleRedirectPaymentReturn();
  assert.deepEqual(pages, ['payment-result']);
  assert.equal(elements.get('payment-result-title').textContent, 'Оплата не завершена');
});

test('QR возврат проверяет оплату даже после продажи последней единицы', async () => {
  const returned = [];
  const context = {
    URLSearchParams, location: { search: '?payment_return=TG-last' },
    CTX: {}, parseParams: () => ({ point: 'p1', product: 'toy' }),
    readPendingQrPayment: () => null,
    fetch: async (url) => ({ ok: true, json: async () =>
      url === '/api/products' ? { products: [{ id: 1, slug: 'toy', active: true, variants: [{ id: 2, active: true, stock: { p1: 0 } }] }] }
        : url === '/api/points' ? { points: [{ id: 'p1', name: 'Точка' }] } : { partners: [] }
    }),
    document: { getElementById: () => ({ style: {} }) },
    rememberQrPoint() {}, trackGoalOnce() {}, recordQrEvent() {},
    handlePaymentReturn: async (code) => returned.push(code),
    failState() { throw Error('Нельзя блокировать результат остатками'); },
    renderCard() { throw Error('Ожидалось подтверждение оплаты'); },
  };
  vm.createContext(context);
  vm.runInContext(source('p.html', 'async function boot()', '\nfunction renderCard('), context);
  await context.boot();
  assert.deepEqual(returned, ['TG-last']);
});


test('automatic widget polling slows after thirty seconds and skips hidden tabs, without throttling explicit checks',()=>{
  const context=vm.createContext({});
  vm.runInContext(source('index.html','function shouldAutomaticallyCheckPayment(','\nfunction successItemsFromCart('),context);
  const allow=context.shouldAutomaticallyCheckPayment;
  assert.equal(allow(2500,0,0,false),true);
  assert.equal(allow(29999,0,27500,false),true);
  assert.equal(allow(30000,0,27500,false),false);
  assert.equal(allow(32500,0,27500,false),true);
  assert.equal(allow(90000,0,0,true),false);
  const block=source('index.html','    let paymentUiFinished = false;','    }\n  } catch (e) {\n    stopCatalogPaymentCountdown();');
  assert.match(block,/if\(shouldAutomaticallyCheckPayment\(Date\.now\(\),pollingStartedAt,lastPaymentStatusCheckAt,/);
  assert.match(block,/const resumeWidgetPayment = function\(\)[\s\S]*?refreshPaymentStatus\(\);/);
  assert.match(block,/checkout\.on\('success',[\s\S]*?await refreshPaymentStatus\(\);/);
  assert.match(block,/recheck\.onclick=refreshPaymentStatus/);
  assert.match(block,/setTimeout\(stopPaymentStatusPolling, pollingLifetime\)/);
});

test('both status routes coalesce simultaneous provider reads, but never cache completed results or change webhook verification',async()=>{
  const text=fs.readFileSync(path.join(__dirname,'routes-payment.js'),'utf8');
  const start=text.indexOf("  router.get('/api/payment-status/:id'");
  const end=text.indexOf("  // Explicit user action after a lost provider response",start);
  assert.ok(start>=0&&end>start);
  assert.match(text,/const readPolledPaymentStatus=createKeyedSingleFlight\(id=>yookassa\.getPayment\(id\)\)/);
  assert.match(text.slice(text.indexOf("router.post('/api/yookassa-webhook'")),/verified = await yookassa\.getPayment\(object\.id\)/);
  const {createKeyedSingleFlight}=require('./single-flight-job');
  const order={id:1,yookassa_payment_id:'payment-a',order_code:'TG-test',status:'pending',reservation_status:'active'};
  const handlers=new Map();
  let providerCalls=0,release;
  const read=createKeyedSingleFlight(id=>{
    assert.equal(id,'payment-a');
    providerCalls++;
    return new Promise(resolve=>{release=resolve;});
  });
  const context=vm.createContext({
    router:{get:(url,fn)=>handlers.set(url,fn)},
    db:{prepare:()=>({get:()=>({...order}),all:()=>[]})},
    yookassa:{isConfigured:()=>true},
    readPolledPaymentStatus:read,
    redirectPaymentPath:()=>null,redirectContinuation:()=>({}),paymentTiming:()=>({}),
    sendJson:(res,status,body)=>{res.status=status;res.body=body;},
    console,
    finalizePaidOrder:()=>{throw Error('pending must not finalize');},
    releaseFailedOrderAndAlert:()=>{throw Error('pending must not release stock');}
  });
  vm.runInContext(text.slice(start,end),context);
  const widget={},qr={};
  const first=handlers.get('/api/payment-status/:id')({},widget,{params:{id:'payment-a'}});
  const second=handlers.get('/api/order-payment-status/:orderCode')({},Object.assign(qr,{setHeader(){}}),{params:{orderCode:'TG-test'}});
  await Promise.resolve();
  assert.equal(providerCalls,1);
  release({status:'pending'});
  await Promise.all([first,second]);
  assert.equal(widget.body.paid,false);
  assert.equal(qr.body.paid,false);
  assert.equal(widget.body.status,'pending');
  assert.equal(qr.body.status,'pending');
  const third=handlers.get('/api/payment-status/:id')({},widget,{params:{id:'payment-a'}});
  await Promise.resolve();
  assert.equal(providerCalls,2);
  release({status:'pending'});
  await third;
});
