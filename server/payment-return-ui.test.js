'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {assertPaymentIdentity}=require('./redirect-payment-capability');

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
      if (!elements.has(id)) elements.set(id, { style: {}, textContent: '', innerHTML: '', setAttribute(name,value){this[name]=value;} });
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
  assert.equal(elements.get('catalogCheckoutSteps')['data-hm-current'],'check');
});

test('отменённый платёж не показывает экран успешной оплаты', async () => {
  const { context, elements, pages } = catalogContext({ paid: false, status: 'failed' });
  await context.handleRedirectPaymentReturn();
  assert.deepEqual(pages, ['payment-result']);
  assert.equal(elements.get('payment-result-title').textContent, 'Оплата не завершена');
  assert.equal(elements.get('catalogCheckoutSteps')['data-hm-current'],'failed');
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
    redirectPaymentPath:()=>null,redirectContinuation:()=>({}),paymentTiming:()=>({}),assertPaymentIdentity,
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
  release({id:'payment-a',status:'pending'});
  await Promise.all([first,second]);
  assert.equal(widget.body.paid,false);
  assert.equal(qr.body.paid,false);
  assert.equal(widget.body.status,'pending');
  assert.equal(qr.body.status,'pending');
  const third=handlers.get('/api/payment-status/:id')({},widget,{params:{id:'payment-a'}});
  await Promise.resolve();
  assert.equal(providerCalls,2);
  release({id:'payment-a',status:'pending'});
  await third;
});

test('payment status polls use narrow order projections and re-read after provider wait',async()=>{
  const text=fs.readFileSync(path.join(__dirname,'routes-payment.js'),'utf8');
  const start=text.indexOf("  router.get('/api/payment-status/:id'");
  const end=text.indexOf("  // Explicit user action after a lost provider response",start);
  assert.ok(start>=0&&end>start);
  const {DatabaseSync}=require('node:sqlite');
  const {redirectPaymentPath,paymentMatchesOrder,redirectContinuation,paymentTiming,hostedContinuationIssue}=require('./redirect-payment-capability');
  const database=new DatabaseSync(':memory:');
  try{
    const code='TG-1796800000000-0000000000000001';
    database.exec("CREATE TABLE orders(id INTEGER PRIMARY KEY,order_code TEXT,display_number TEXT,status TEXT,is_partner_self_order INTEGER,reservation_status TEXT,reservation_expires_at TEXT,yookassa_payment_id TEXT,payment_method TEXT,payment_return_url TEXT,total INTEGER,fulfillment_type TEXT,customer_phone TEXT,customer_name TEXT,delivery_address TEXT,comment TEXT);"+
      "CREATE TABLE order_items(id INTEGER PRIMARY KEY,order_id INTEGER,name TEXT,weight TEXT,qty INTEGER);");
    database.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(1,code,'HM-42','pending',0,'active','2999-01-01 00:00:00','p-1','yookassa','https://shop.invalid/p/salon/lung?payment_return='+code,250,'pickup','private-phone','private-name','private-address','private-comment');
    database.exec("INSERT INTO order_items VALUES(1,1,'Lung','50 g',1)");
    const sql=[],handlers=new Map(),hostedIssues=[];
    let release,rejectRead,finalizations=0;
    const provider=()=>new Promise((resolve,reject)=>{release=resolve;rejectRead=reject;});
    const context=vm.createContext({
      router:{get:(url,fn)=>handlers.set(url,fn)},
      db:{prepare(q){sql.push(q);return database.prepare(q);}},
      yookassa:{isConfigured:()=>true},
      readPolledPaymentStatus:provider,
      redirectPaymentPath,paymentMatchesOrder,redirectContinuation,paymentTiming,hostedContinuationIssue,assertPaymentIdentity,
      hostedPaymentDiagnostics:{record:code=>hostedIssues.push(code)},
      hostedDirectPayment:require('./hosted-direct-payment').createHostedDirectCache(),
      sendJson:(res,status,body)=>{res.status=status;res.body=body;},
      console,
      finalizePaidOrder:()=>{finalizations++;},
      releaseFailedOrderAndAlert:()=>{throw Error('unexpected release');}
    });
    vm.runInContext(text.slice(start,end),context);
    const widget={};
    const first=handlers.get('/api/payment-status/:id')({},widget,{params:{id:'p-1'}});
    database.exec("UPDATE orders SET status='paid',reservation_status='consumed' WHERE id=1");
    release({id:'p-1',status:'pending',metadata:{order_code:code},amount:{currency:'RUB',value:'250.00'}});
    await first;
    assert.equal(widget.body.paid,true);
    assert.equal(widget.body.payment_deadline_ms,null);
    assert.equal(sql.length,2,'initial read and fresh post-network read');
    assert.ok(sql.every(q=>!/\bSELECT\s+\*|customer_phone|customer_name|delivery_address|comment/i.test(q)));
    database.exec("UPDATE orders SET status='pending',reservation_status='active' WHERE id=1");
    sql.length=0;
    const qr={setHeader(){}};
    const second=handlers.get('/api/order-payment-status/:orderCode')({},qr,{params:{orderCode:code}});
    release({id:'p-1',status:'pending',metadata:{order_code:code},amount:{currency:'RUB',value:'250.00'},confirmation:{type:'redirect',confirmation_url:'https://bank.invalid/payment'}});
    await second;
    assert.equal(qr.body.amount,250);
    assert.equal(qr.body.confirmation_url,'https://bank.invalid/payment');
    assert.equal(qr.body.fulfillment_type,'pickup');
    assert.equal(qr.body.return_path,'/p/salon/lung?payment_return='+code);
    assert.equal(sql.length,2);
    assert.ok(sql.every(q=>!/\bSELECT\s+\*|customer_phone|customer_name|delivery_address|comment/i.test(q)));
    assert.equal(finalizations,0);
    assert.deepEqual(hostedIssues,[]);
    const mismatch={setHeader(){}};
    const mismatchRequest=handlers.get('/api/order-payment-status/:orderCode')({},mismatch,{params:{orderCode:code}});
    release({id:'other',status:'pending',metadata:{order_code:code},amount:{currency:'RUB',value:'250.00'}});
    await mismatchRequest;
    assert.equal(mismatch.body.confirmation_url,null);
    assert.equal(mismatch.body.continuation_error,'payment_mismatch');
    assert.deepEqual(hostedIssues,['payment_mismatch']);
    // Both endpoints must observe a committed webhook even when their own
    // provider read fails or returns an invalid payment. No stale bank URL.
    for(const [route,params] of [
      ['/api/payment-status/:id',{id:'p-1'}],
      ['/api/order-payment-status/:orderCode',{orderCode:code}]
    ]){
      for(const outcome of ['offline','mismatch']){
        database.exec("UPDATE orders SET status='pending',reservation_status='active' WHERE id=1");
        sql.length=0;
        const response={setHeader(){}};
        const pending=handlers.get(route)({},response,{params});
        database.exec("UPDATE orders SET status='paid',reservation_status='consumed' WHERE id=1");
        if(outcome==='offline')rejectRead(Error('provider offline'));
        else release({id:'unrelated',status:'canceled',metadata:{order_code:code},amount:{currency:'RUB',value:'250.00'}});
        await pending;
        assert.equal(response.body.paid,true,route+' '+outcome);
        assert.equal(response.body.status,'paid');
        assert.equal(response.body.payment_deadline_ms,null);
        assert.ok(!response.body.confirmation_url);
        assert.ok(sql.every(q=>!/\bSELECT\s+\*|customer_phone|customer_name|delivery_address|comment/i.test(q)));
        assert.equal(sql.filter(q=>q.includes('FROM orders WHERE')).length,2);
      }
    }
    assert.equal(finalizations,0);
    database.exec("UPDATE orders SET status='paid',reservation_status='consumed' WHERE id=1");
    sql.length=0;
    await handlers.get('/api/order-payment-status/:orderCode')({},qr,{params:{orderCode:code}});
    assert.equal(qr.body.paid,true);
    assert.equal(qr.body.items[0].name,'Lung');
    assert.equal(sql.length,2,'paid receipt reads only status and item summary');
    assert.doesNotMatch(JSON.stringify(qr.body),/private-/);
    assert.match(text.slice(text.indexOf("router.post('/api/yookassa-webhook'")),/const fields='id,order_code,total,payment_method,payment_return_url,yookassa_payment_id,status,reservation_status'/);
    const finalize=text.slice(text.indexOf('async function finalizePaidOrder('),text.indexOf('const PAYMENT_ACTIVE_RESERVATION_MINUTES'));
    assert.match(finalize,/SELECT id,order_code,status,reservation_status FROM orders/);
    assert.match(finalize,/UPDATE orders SET status = 'paid' WHERE id = \? RETURNING \*/);
  }finally{database.close();}
});
