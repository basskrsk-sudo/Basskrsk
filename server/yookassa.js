// yookassa.js — минимальный клиент к API ЮKassa. Секретный ключ используется
// только здесь, на сервере — в браузер он никогда не попадает.
'use strict';

const { createHash } = require('node:crypto');
const YOOKASSA_SHOP_ID = process.env.YOOKASSA_SHOP_ID || '';
const YOOKASSA_SECRET_KEY = process.env.YOOKASSA_SECRET_KEY || '';
const API_BASE = 'https://api.yookassa.ru/v3';

function authHeader() {
  const token = Buffer.from(`${YOOKASSA_SHOP_ID}:${YOOKASSA_SECRET_KEY}`).toString('base64');
  return `Basic ${token}`;
}

function isConfigured() {
  return Boolean(YOOKASSA_SHOP_ID && YOOKASSA_SECRET_KEY);
}

// Оборачивает fetch таймаутом — без этого при проблемах с сетью до ЮKassa
// (или зависшем ответе) запрос мог бы висеть до тех пор, пока сама платформа
// хостинга не оборвёт его по своему таймауту и не покажет СВОЮ HTML-страницу
// с ошибкой вместо нормального JSON-ответа от нашего сервера.
// 8 секунд, а не больше — сокращено специально: если у прокси/шлюза Amvera
// таймаут короче наших прежних 15 секунд, он сдаётся первым и подменяет
// наш ответ своей HTML-страницей "502 Bad Gateway" — тогда клиент получает
// именно её вместо валидного JSON-ответа от этого кода, каким бы он ни был.
async function fetchWithTimeout(url, options, context, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  console.log(`[ЮKassa] → запрос: ${options.method || 'GET'} ${url}`);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    console.log(`[ЮKassa] ← ответ за ${Date.now() - startedAt} мс, статус ${res.status}`);
    // fetch resolves on headers. Keep the deadline active until the JSON
    // body is received too, otherwise a stalled provider body can hang forever.
    const data = await parseJsonSafe(res, context);
    return { res, data };
  } catch (e) {
    console.error(`[ЮKassa] ✕ сбой за ${Date.now() - startedAt} мс: ${e.name} ${e.message}` + (e.cause ? ` | причина: ${JSON.stringify({ code: e.cause.code, errno: e.cause.errno, syscall: e.cause.syscall, address: e.cause.address })}` : ' (без деталей причины)'));
    if (e.name === 'AbortError') {
      const err = new Error('ЮKassa не ответила за ' + (timeoutMs / 1000) + ' секунд — похоже на проблему с сетью до api.yookassa.ru');
      err.statusCode = 504;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ЮKassa в норме всегда отвечает JSON, даже при ошибках — но если ответ всё же
// оказался не JSON (например, страница от прокси/файрвола на пути к api.yookassa.ru),
// даём понятную ошибку вместо невнятного "Unexpected token '<'".
async function parseJsonSafe(res, context) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    const err = new Error('ЮKassa вернула не JSON-ответ при ' + context + ' (похоже на сетевую проблему или блокировку до api.yookassa.ru), HTTP ' + res.status);
    err.statusCode = 502;
    throw err;
  }
}

// Создаёт платёж для встроенного JS-виджета или для резервного перехода на
// защищённую страницу ЮKassa, если виджет не загрузился в браузере клиента.
// receiptItems — уже готовый по формату ЮKassa состав чека (собирается на фронтенде
// с учётом пропорционального распределения скидок по позициям).
async function createPayment({ amount, description, orderCode, receiptItems, customerPhone, customerEmail, method, confirmationMode, returnUrl }) {
  // Stable across retries: a network timeout must never create another charge.
  const idempotenceKey = createHash('sha256').update(String(orderCode)).digest('hex');
  const useRedirect = confirmationMode === 'redirect';
  const body = {
    amount: { value: amount.toFixed(2), currency: 'RUB' },
    capture: true,
    description: description || ('Заказ ' + orderCode),
    confirmation: useRedirect
      ? { type: 'redirect', return_url: returnUrl, enforce: true }
      : { type: 'embedded' },
    metadata: { order_code: orderCode },
  };
  // Новые клиенты передают "yookassa": тогда сам виджет/страница ЮKassa
  // показывает все доступные покупателю способы. Явные значения оставлены
  // для обратной совместимости со старыми открытыми версиями сайта.
  if (method === 'sbp' || method === 'bank_card') {
    body.payment_method_data = { type: method === 'sbp' ? 'sbp' : 'bank_card' };
  }
  if (receiptItems && receiptItems.length) {
    // Важно: "Чеки от ЮKassa" доставляют чек только на email — доставка по SMS
    // недоступна в принципе (подтверждено документацией ЮKassa). Email теперь
    // необязателен для клиента (меньше трения на чекауте) — если его нет,
    // чек всё равно фискализируется и уходит в налоговую, просто не долетает
    // до конкретного покупателя напрямую через этот канал.
    const customer = {};
    if (customerEmail) customer.email = customerEmail;
    if (customerPhone) customer.phone = customerPhone.replace(/\D/g, '');
    body.receipt = {
      customer: Object.keys(customer).length ? customer : undefined,
      items: receiptItems,
    };
  }

  const { res, data } = await fetchWithTimeout(`${API_BASE}/payments`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': authHeader(),
      'Idempotence-Key': idempotenceKey,
    },
    body: JSON.stringify(body),
  }, 'создании платежа');
  if (!res.ok) {
    // ЮKassa при 400 обычно возвращает {type, id, code, description, parameter} —
    // выводим всё целиком в лог, иначе причина отказа остаётся невидимой.
    console.error(`[ЮKassa] Полный ответ на ошибку ${res.status}:`, JSON.stringify(data));
    const details = [data.code, data.parameter].filter(Boolean).join(', ');
    const err = new Error((data.description || 'Ошибка создания платежа в ЮKassa') + (details ? ` (${details})` : ''));
    err.statusCode = 502;
    err.details = data;
    // Timeout, idempotency conflict, too-early and rate-limit responses
    // do not prove that a previous submission of the same payment failed.
    // Keep the stock/promo reservation until the original key is reconciled.
    err.providerDefinitive = res.status >= 400 && res.status < 500 &&
      ![408,409,425,429].includes(res.status);
    throw err;
  }
  return data; // { id, status, confirmation: { confirmation_token }, ... }
}

async function getPayment(paymentId) {
  const { res, data } = await fetchWithTimeout(`${API_BASE}/payments/${paymentId}`, {
    headers: { 'Authorization': authHeader() },
  }, 'получении статуса платежа');
  if (!res.ok) {
    const err = new Error(data.description || 'Ошибка получения статуса платежа');
    err.statusCode = 502;
    throw err;
  }
  return data;
}

// Для интернет-платежей cancel вызывается только из waiting_for_capture.
// pending ожидает подтверждения/истечения у провайдера; до подтверждённого
// canceled товар не возвращаем в остаток, чтобы не допустить перепродажу.
async function cancelPayment(paymentId) {
  const { res, data } = await fetchWithTimeout(`${API_BASE}/payments/${paymentId}/cancel`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': authHeader(),
      'Idempotence-Key': `cancel-${paymentId}`,
    },
    body: '{}',
  }, 'отмене платежа');
  if (!res.ok) {
    const err = new Error(data.description || 'Ошибка отмены платежа в ЮKassa');
    err.statusCode = 502;
    err.details = data;
    throw err;
  }
  return data;
}

// Создаёт возврат (полный или частичный) уже проведённого платежа. ЮKassa
// сама формирует чек возврата на основе данных исходного платежа — заново
// передавать receipt не нужно.
async function createRefund({ paymentId, amount, description, orderCode }) {
  const idempotenceKey = 'refund-' + orderCode + '-' + Date.now();
  const { res, data } = await fetchWithTimeout(`${API_BASE}/refunds`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': authHeader(),
      'Idempotence-Key': idempotenceKey,
    },
    body: JSON.stringify({
      amount: { value: amount.toFixed(2), currency: 'RUB' },
      payment_id: paymentId,
      description: description || ('Возврат по заказу ' + orderCode),
    }),
  }, 'создании возврата');
  if (!res.ok) {
    const err = new Error(data.description || 'Ошибка создания возврата в ЮKassa');
    err.statusCode = 502;
    err.details = data;
    throw err;
  }
  return data; // { id, status, amount, payment_id, ... }
}

// Fixed read-only listing, capped by the reserve journal helper.
// Use a total request/body timeout and avoid logging provider payloads/cursors.
async function listReservePaymentCandidates({from,to}) {
  if(!isConfigured())throw Error('payment_not_configured');
  const {listReservePayments}=require('../scripts/reserve-event-journal.cjs');
  return listReservePayments(async path=>{
    const response=await fetch(API_BASE+path,{
      method:'GET',headers:{Authorization:authHeader(),Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(4000)
    });
    if(!response.ok||!response.body)throw Error('provider_response');
    const reader=response.body.getReader(),chunks=[];let size=0;
    try{
      for(;;){
        const {done,value}=await reader.read();
        if(done)break;
        size+=value.byteLength;
        if(size>4*1024*1024)throw Error('provider_response');
        chunks.push(Buffer.from(value));
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }finally{try{await reader.cancel();}catch{}}
  },{shop:YOOKASSA_SHOP_ID,from,to});
}
// Separate diagnostic GET: no change to the actual payment/reconciliation
// client. Fixed provider, validated ID, no retries, logging or raw errors.
function diagnosticShopId(){
  return /^[0-9]{1,32}$/.test(YOOKASSA_SHOP_ID)?YOOKASSA_SHOP_ID:null;
}
async function getPaymentForDiagnostics(paymentId){
  if(typeof paymentId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(paymentId))
    throw Error('invalid_payment_id');
  const response=await fetch(API_BASE+'/payments/'+paymentId,{
    method:'GET',headers:{Authorization:authHeader(),Accept:'application/json'},
    redirect:'error',credentials:'omit',signal:AbortSignal.timeout(5000)
  });
  const reader=response.body?.getReader();
  if(!reader)return {http_status:response.status,payment:null};
  let complete=false,total=0;
  const chunks=[];
  try{
    if(!response.ok||response.status!==200)return {http_status:response.status,payment:null};
    const declared=response.headers.get('content-length');
    if(declared!==null&&(!/^\d+$/.test(declared)||Number(declared)>131072))throw Error('response_limit');
    for(;;){
      const {done,value}=await reader.read();
      if(done){complete=true;break;}
      if(!value||total+value.byteLength>131072)throw Error('response_limit');
      total+=value.byteLength;chunks.push(Buffer.from(value));
    }
    return {http_status:200,payment:JSON.parse(Buffer.concat(chunks,total).toString('utf8'))};
  }finally{
    if(!complete)try{await reader.cancel();}catch{}
    reader.releaseLock();
  }
}
module.exports = { createPayment, getPayment, cancelPayment, createRefund, isConfigured, listReservePaymentCandidates, diagnosticShopId, getPaymentForDiagnostics };
