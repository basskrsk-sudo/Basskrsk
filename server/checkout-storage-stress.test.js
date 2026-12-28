'use strict';
// Integration stress suite: real HTTP routing, real SQLite and real YooKassa
// request construction. Only external network and storage latency are faked.
// No production database, credentials, email, Telegram or actual charges.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {Worker}=require('node:worker_threads');
const {once}=require('node:events');
const {performance}=require('node:perf_hooks');
const {setTimeout:sleep}=require('node:timers/promises');
const {createHash}=require('node:crypto');

const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hm-checkout-stress-'));
process.env.DATA_DIR=directory;
process.env.TOKEN_SECRET='checkout-stress-isolated';
process.env.PUBLIC_URL='https://checkout-stress.invalid';
process.env.YOOKASSA_SHOP_ID='isolated-fake-shop';
process.env.YOOKASSA_SECRET_KEY='isolated-fake-secret';
delete process.env.TG_TOKEN;
delete process.env.MAX_BOT_TOKEN;
const originalFetch=global.fetch;
const payments=new Map(),byKey=new Map(),faults=new Map(),postCalls=[];
const providerErrors=[];
let unexpectedNetwork=0;
function response(data,status=200){return new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});}
function gatewayPayment(code){const row=payments.get(code);assert.ok(row,'payment missing '+code);return row;}
function providerStatus(code,status){
  const row=gatewayPayment(code);
  row.payment.status=status;row.payment.paid=status==='succeeded';
}
global.fetch=async(url,options={})=>{
  const u=new URL(String(url));
  if(u.origin!=='https://api.yookassa.ru'){
    unexpectedNetwork++;throw Error('Unexpected external request in checkout stress suite');
  }
  if(u.pathname==='/v3/payments'&&options.method==='POST'){
    const key=options.headers['Idempotence-Key'];
    const body=JSON.parse(options.body);
    const code=body.metadata.order_code;
    postCalls.push({code,key});
    const expected=createHash('sha256').update(code).digest('hex');
    if(key!==expected){providerErrors.push('unstable key');return response({description:'bad key'},400);}
    let row=byKey.get(key);
    if(row){
      try{assert.deepEqual(body,row.body);}
      catch(error){providerErrors.push(error.message);return response({description:'idempotent body mismatch'},409);}
    }else{
      const id='fake-payment-'+(byKey.size+1);
      row={body,payment:{id,status:'pending',paid:false,amount:body.amount,metadata:body.metadata,
        confirmation:{type:'redirect',confirmation_url:'https://bank.example.invalid/'+id}}};
      byKey.set(key,row);payments.set(code,row);
      const fault=faults.get(code);
      if(fault==='lost')throw new TypeError('Simulated connection loss after provider accepted payment');
      if(fault==='rate_limit')return response({description:'Simulated provider rate limit'},429);
      if(fault==='timeout'){
        // The real YooKassa client's eight-second AbortController must fire.
        await new Promise((resolve,reject)=>{
          const aborted=()=>reject(Object.assign(new Error('Simulated provider timeout'),{name:'AbortError'}));
          if(options.signal.aborted)aborted();
          else options.signal.addEventListener('abort',aborted,{once:true});
        });
      }
    }
    return response(row.payment);
  }
  const match=/^\/v3\/payments\/([^/]+)$/.exec(u.pathname);
  if(match){
    const row=[...byKey.values()].find(r=>r.payment.id===match[1]);
    return row?response(row.payment):response({description:'not found'},404);
  }
  unexpectedNetwork++;throw Error('Unexpected provider route '+u.pathname);
};
const db=require('./db');
// Prevent external notification side effects without replacing any order,
// reservation, promo, pricing or customer-account calculation.
const noSend=async()=>({ok:true});
const telegram=require('./telegram');
telegram.sendTelegram=noSend;telegram.sendToChat=noSend;
require('./email').sendEmail=noSend;
require('./order-notifications').sendPaidOrderNotifications=noSend;
require('./superadmin-sale-profit').sendSuperadminSaleProfit=noSend;
const {registerPaymentRoutes}=require('./routes-payment');
const {Router,parseJsonBody,sendJson}=require('./http-utils');
const {writeNotificationMarker}=require('./deployment-notification');
const {validateFirstPurchasePromo}=require('./first-purchase-promo');
const club=require('./routes-partner-club');

// Match server.js startup: register routes and initialize their schema before
// any HTTP request, reader lock, writer lock or backup worker is started.
// In particular, routes-business-founders imports expense-documents, whose
// top-level CREATE TABLE/INDEX must not run for the first time under load.
const {registerProductRoutes}=require('./routes-products');
const {registerBusinessFounderRoutes}=require('./routes-business-founders');
const router=new Router();registerPaymentRoutes(router);
registerProductRoutes(router);
registerBusinessFounderRoutes(router);
const server=http.createServer(async(req,res)=>{
  try{
    const u=new URL(req.url,'http://localhost');
    const match=router.match(req.method,u.pathname);
    if(!match)return sendJson(res,404,{error:'not found'});
    const body=req.method==='POST'?await parseJsonBody(req):{};
    await match.handler(req,res,{params:match.params,query:Object.fromEntries(u.searchParams),body});
  }catch(error){if(!res.headersSent)sendJson(res,error.statusCode||500,{error:error.message});else res.destroy();}
});
let port;
test.before(async()=>{
  server.listen(0,'127.0.0.1');await once(server,'listening');port=server.address().port;
  await fixtureWrite(()=>{
    db.prepare('INSERT INTO products(id,slug,name,category,icon,desc,comp,active) VALUES(1,?,?,?,?,?,?,1)')
      .run('stress-lung','Лёгкое','treats','🐾','Тест','[]');
    db.prepare('INSERT INTO products(id,slug,name,category,icon,desc,comp,active) VALUES(2,?,?,?,?,?,?,1)')
      .run('stress-toy','Игрушка','toys','🐾','Тест','[]');
    db.prepare('INSERT INTO product_variants(id,product_id,weight,price) VALUES(1,1,?,250)').run('50 г');
    db.prepare('INSERT INTO product_variants(id,product_id,weight,price) VALUES(2,2,?,300)').run('1 шт.');
  });
});
test.after(async()=>{
  try{await new Promise(resolve=>setImmediate(resolve));}
  finally{
    server.closeAllConnections?.();
    await new Promise(resolve=>server.close(resolve));
    global.fetch=originalFetch;
    try{db.close();}finally{fs.rmSync(directory,{recursive:true,force:true});}
  }
});
function request(method,route,body,extraHeaders={}){
  return new Promise((resolve,reject)=>{
    const start=performance.now();
    const encoded=body===undefined?null:JSON.stringify(body);
    const req=http.request({host:'127.0.0.1',port,path:route,method,
      headers:{...(encoded?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(encoded)}:{}),...extraHeaders}},
    res=>{
      const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('error',reject);
      res.on('end',()=>{
        try{resolve({status:res.statusCode,headers:res.headers,body:JSON.parse(Buffer.concat(chunks)),ms:Math.round(performance.now()-start)});}
        catch(error){reject(error);}
      });
    });
    req.on('error',reject);
    req.setTimeout(30000,()=>req.destroy(new Error('Local checkout HTTP timeout')));
    req.end(encoded||undefined);
  });
}
let sequence=0;
function insertPoint(id){
  db.prepare('INSERT INTO points(id,name,addr,icon,active) VALUES(?,?,?,?,1)')
    .run(id,'Тестовый салон '+id,'Тестовый адрес','🐾');
  db.prepare('INSERT INTO stock(variant_id,point_id,qty) VALUES(1,?,20),(2,?,20)').run(id,id);
  const partner=Number(db.prepare(
    'INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_id,point_name,commission_rate,active) VALUES(?,?,?,?,?,?,?,?,1)'
  ).run('STRESS-'+id,'stress-'+id,'test-only','Тестовый грумер','+79880000000',id,id,0.15).lastInsertRowid);
  return {id,partner};
}
function point(id){
  return fixtureWrite(()=>insertPoint(id));
}
function orderBody(p,phone){
  const n=++sequence;
  return {orderId:'TG-'+Date.now()+'-'+n.toString(16).padStart(16,'0'),
    amount:680,customerPhone:phone||('+7999000'+String(n).padStart(4,'0')),
    customerName:'Тестовый клиент',pickupPoint:p.id,pointId:p.id,partnerId:p.partner,
    method:'yookassa',fulfillmentType:'pickup',confirmationMode:'redirect',
    returnPath:'/p/'+p.id+'/stress-lung',promoCode:'HV15',bonesUsed:0,
    cartItems:[{variantId:1,qty:2},{variantId:2,qty:1}]};
}
const post=body=>request('POST','/api/create-payment',body);
const poll=body=>request('GET','/api/order-payment-status/'+encodeURIComponent(body.orderId));
const hook=body=>request('POST','/api/yookassa-webhook',{object:{id:gatewayPayment(body.orderId).payment.id}});
const order=body=>db.prepare('SELECT * FROM orders WHERE order_code=?').get(body.orderId);
const orderCount=body=>db.prepare('SELECT COUNT(*) n FROM orders WHERE order_code=?').get(body.orderId).n;
const quantities=p=>db.prepare('SELECT qty FROM stock WHERE point_id=? ORDER BY variant_id').all(p.id).map(x=>x.qty);
const promoCount=body=>db.prepare('SELECT COUNT(*) n FROM first_purchase_point_promo_claims WHERE order_id=?').get(order(body).id).n;
function checkReserved(p,body){
  const row=order(body);assert.equal(row.status,'pending');assert.equal(row.reservation_status,'active');
  assert.equal(orderCount(body),1);assert.equal(row.total,680);assert.equal(row.discount,120);
  assert.equal(row.commission_rate,0.15);assert.deepEqual(quantities(p),[18,19]);assert.equal(promoCount(body),1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM order_items WHERE order_id=?').get(row.id).n,2);
}
function checkPaid(p,body){
  const row=order(body);assert.equal(row.status,'paid');assert.equal(row.reservation_status,'consumed');
  assert.equal(orderCount(body),1);assert.equal(row.total,680);assert.equal(row.commission_rate,0.15);
  assert.deepEqual(quantities(p),[18,19]);assert.equal(promoCount(body),1);
  const customer=db.prepare('SELECT orders_count,total_spent FROM customers WHERE phone=?').get(body.customerPhone.replace(/\D/g,''));
  assert.ok(customer,'customer profile recorded');
  assert.equal(customer.orders_count,1);assert.equal(customer.total_spent,680);
  assert.equal(validateFirstPurchasePromo('HV15',body.customerPhone,p.id).valid,false);
  assert.equal([...byKey.values()].filter(r=>r.body.metadata.order_code===body.orderId).length,1);
}
// A concurrent read-only maintenance connection can briefly hold a DELETE
// journal read lock. The client and webhook must tolerate a retryable response,
// but the test requires eventual confirmation and exact-once accounting.
function retryable(r){
  return r.status===202&&r.body.status==='initializing'||
    r.status===503&&['CHECKOUT_STORAGE_BUSY','PAYMENT_STATUS_TEMPORARY'].includes(r.body.code)||
    r.status===500&&/database is locked|database table is locked/i.test(r.body.error||'');
}
async function untilResponse(operation,accept){
  let last;
  for(let attempt=0;attempt<20;attempt++){
    last=await operation();
    if(accept(last))return last;
    assert.ok(retryable(last)||last.status===200&&last.body.status==='pending',JSON.stringify(last));
    await sleep(50);
  }
  assert.fail('Original request did not recover: '+JSON.stringify(last));
}
async function settlePaid(body){
  providerStatus(body.orderId,'succeeded');
  const results=await Promise.all([hook(body),poll(body),hook(body)]);
  assert.ok(results.every(r=>r.status===200||retryable(r)),JSON.stringify(results));
  const verified=await untilResponse(()=>poll(body),r=>r.status===200&&r.body.paid===true);
  assert.equal(verified.body.items.length,2);
  assert.equal((await untilResponse(()=>post(body),r=>r.status===200&&r.body.paid===true)).body.paid,true);
}

test('checkout and retry expose one server-clock deadline without extending the same payment',async()=>{
  const p=await point('countdown-deadline'),body=orderBody(p);
  const created=await post(body);
  assert.equal(created.status,201,JSON.stringify(created.body));
  assert.ok(Number.isFinite(created.body.server_now_ms));
  const deadline=created.body.payment_deadline_ms;
  assert.ok(deadline-created.body.server_now_ms>895000&&deadline-created.body.server_now_ms<=900000);
  const status=await poll(body);
  assert.equal(status.status,200);
  assert.equal(status.body.payment_deadline_ms,deadline);
  assert.ok(status.body.server_now_ms>=created.body.server_now_ms);
  const retry=await post(body);
  assert.equal(retry.status,200);
  assert.equal(retry.body.payment_deadline_ms,deadline);
  assert.equal(retry.body.reservation_expires_at,created.body.reservation_expires_at);
  assert.equal(orderCount(body),1);
});

test('expired active payment resumes the same provider ID, never a new charge',async()=>{
  const p=await point('resume-expired'),body=orderBody(p);
  const created=await post(body);assert.equal(created.status,201);
  const oldId=created.body.payment_id;
  await fixtureWrite(()=>db.prepare("UPDATE orders SET reservation_expires_at='2000-01-01 00:00:00' WHERE order_code=?").run(body.orderId));
  const expired=await poll(body);assert.equal(expired.body.reservation_expired,true);assert.equal(expired.body.confirmation_url,null);
  const calls=postCalls.length;
  const path='/api/redirect-payment/'+body.orderId;
  assert.equal((await request('POST',path+'/retry')).status,409);
  const resumed=await request('POST',path+'/resume');assert.equal(resumed.status,200,JSON.stringify(resumed.body));
  const status=await poll(body);assert.equal(status.body.reservation_expired,false);
  assert.equal(status.body.confirmation_url,gatewayPayment(body.orderId).payment.confirmation.confirmation_url);
  assert.ok(status.body.payment_deadline_ms-status.body.server_now_ms>895000);
  assert.equal(order(body).yookassa_payment_id,oldId);assert.equal(postCalls.length,calls);
  checkReserved(p,body);
  await settlePaid(body);checkPaid(p,body);
  assert.equal((await request('POST',path+'/retry')).status,409);
});
test('confirmed cancellation creates one successor across concurrent requests and preserves promo and stock',async()=>{
  const p=await point('retry-canceled'),body=orderBody(p);
  assert.equal((await post(body)).status,201);
  providerStatus(body.orderId,'canceled');await hook(body);
  const canceled=await poll(body);assert.equal(canceled.body.status,'failed');
  assert.equal(order(body).reservation_status,'released');assert.deepEqual(quantities(p),[20,20]);
  assert.equal(promoCount(body),0);assert.equal(canceled.body.retry_created,false);
  const target=canceled.body.retry_order_code;
  assert.match(target,/^TG-\d{13}-[a-f0-9]{16}$/);assert.notEqual(target,body.orderId);
  const route='/api/redirect-payment/'+body.orderId+'/retry';
  // A local failed flag is insufficient if the provider cannot confirm
  // the exact canceled payment. No new order may be reserved in this case.
  const old=gatewayPayment(body.orderId).payment,amount=old.amount;
  old.amount={...amount,value:'1.00'};
  try{assert.equal((await request('POST',route)).status,409);assert.equal(orderCount({orderId:target}),0);}
  finally{old.amount=amount;}
  const responses=await Promise.all([request('POST',route,{amount:1,customerPhone:'untrusted'}),request('POST',route)]);
  assert.ok(responses.every(r=>[200,201,202].includes(r.status)),JSON.stringify(responses));
  const next={...body,orderId:target};
  assert.equal(order(next).customer_phone,order(body).customer_phone);
  assert.equal(order(next).partner_id,p.partner);
  assert.equal(order(next).promo_code,order(body).promo_code);
  checkReserved(p,next);
  const oldStatus=await poll(body);assert.equal(oldStatus.body.retry_created,true);
  assert.equal((await request('POST',route)).body.order_code,target);
  await settlePaid(next);checkPaid(p,next);
  assert.equal(order(body).status,'failed');
  assert.equal((await request('POST',route)).body.order_code,target);
  assert.equal([...byKey.values()].filter(r=>r.body.metadata.order_code===target).length,1);
});
test('retry revalidates availability before creating a successor',async()=>{
  // The promo policy checks active points before the general checkout
  // availability check. Both exact rejection paths must be fail-closed.
  for(const withPromo of [true,false]){
    const p=await point('retry-inactive-'+withPromo),body=orderBody(p);
    if(!withPromo){body.promoCode=null;body.amount=800;}
    const created=await post(body);assert.equal(created.status,201,JSON.stringify(created.body));
    providerStatus(body.orderId,'canceled');await hook(body);
    const canceled=await poll(body);
    assert.equal(canceled.body.status,'failed');
    assert.match(canceled.body.retry_order_code,/^TG-\d{13}-[a-f0-9]{16}$/);
    await fixtureWrite(()=>db.prepare('UPDATE points SET active=0 WHERE id=?').run(p.id));
    const calls=postCalls.length;
    const retry=await request('POST','/api/redirect-payment/'+body.orderId+'/retry');
    assert.equal(retry.status,withPromo?409:400,JSON.stringify(retry.body));
    assert.equal(retry.body.code,withPromo?'FIRST_PURCHASE_PROMO_INVALID':'POINT_UNAVAILABLE');
    assert.equal(orderCount({orderId:canceled.body.retry_order_code}),0);assert.equal(postCalls.length,calls);
    assert.deepEqual(quantities(p),[20,20]);
  }
});
test('a legacy demo flag cannot turn a missing YooKassa configuration into a paid order',async()=>{
  const gateway=require('./yookassa');
  const original=gateway.isConfigured;
  const previous=process.env.DEMO_MODE;
  const p=await point('no-gateway-demo-flag'),body=orderBody(p);
  const before=quantities(p),calls=postCalls.length;
  try {
    process.env.DEMO_MODE='true';
    gateway.isConfigured=()=>false;
    const result=await post(body);
    assert.equal(result.status,503);
    assert.equal(result.body.code,'PAYMENT_NOT_CONFIGURED');
    assert.equal(orderCount(body),0);
    assert.deepEqual(quantities(p),before);
    assert.equal(postCalls.length,calls);
    assert.equal(validateFirstPurchasePromo('HV15',body.customerPhone,p.id).valid,true);
  } finally {
    gateway.isConfigured=original;
    if(previous===undefined)delete process.env.DEMO_MODE;
    else process.env.DEMO_MODE=previous;
  }
});

test('checkout completes while unrelated persistent file operations take 5s, 10s and 20s',{timeout:70000},async()=>{
  const scenarios=await fixtureWrite(()=>[
    {ms:5000,fault:'lost',kind:'paid'},
    {ms:10000,fault:'rate_limit',kind:'canceled'},
    {ms:20000,fault:'timeout',kind:'late-webhook'},
  ].map(spec=>({...spec,p:insertPoint('stress-'+spec.ms),marker:path.join(directory,'slow-marker-'+spec.ms+'.json')})));
  const originalRename=fs.promises.rename;
  const markers=new Map(scenarios.map(s=>[s.marker,s]));
  const markerJobs=[],cases=[];
  fs.promises.rename=async function(from,to){
    const s=markers.get(String(to));
    if(s){s.started=performance.now();s.enter();await sleep(s.ms);}
    return originalRename.call(this,from,to);
  };
  try{
    for(const s of scenarios){
      const entered=new Promise(resolve=>s.enter=resolve);
      s.markerDone=false;
      const job=writeNotificationMarker(s.marker,{build_id:'stress-'+s.ms}).then(()=>{
        s.markerDone=true;s.actualMs=Math.round(performance.now()-s.started);
      });
      markerJobs.push(job);job.catch(()=>{});
      const run=(async()=>{
        await entered;
        const body=orderBody(s.p);faults.set(body.orderId,s.fault);
        // A real brief DELETE-journal reader lock can coincide with the
        // synthetic file delay. Retry only the explicit pre-reservation
        // busy response; prove no order or provider operation was created.
        const first=await untilResponse(async()=>{
          const result=await post(body);
          if(result.status===503&&result.body.code==='CHECKOUT_STORAGE_BUSY'){
            assert.equal(orderCount(body),0);
            assert.equal(postCalls.filter(call=>call.code===body.orderId).length,0);
            assert.deepEqual(quantities(s.p),[20,20]);
          }else assert.equal(result.status,202,JSON.stringify(result));
          return result;
        },r=>r.status===202&&r.body.status==='initializing');
        assert.equal(first.status,202,JSON.stringify(first));
        checkReserved(s.p,body);
        assert.equal(validateFirstPurchasePromo('HV15',body.customerPhone,s.p.id).valid,false,'unsettled claim held');
        if(s.kind==='late-webhook'){
          // The provider already accepted the payment, but the original
          // response was lost for >8s. A webhook can arrive before attachment.
          providerStatus(body.orderId,'succeeded');
          const race=await Promise.all([hook(body),post(body),poll(body),hook(body)]);
          assert.ok(race.every(r=>r.status===200||retryable(r)),JSON.stringify(race));
          await untilResponse(()=>poll(body),r=>r.status===200&&r.body.paid===true);
          checkPaid(s.p,body);
        }else{
          const retry=await Promise.all([post(body),post(body)]);
          assert.ok(retry.every(r=>r.status===200||retryable(r)),JSON.stringify(retry));
          const expectedId=gatewayPayment(body.orderId).payment.id;
          assert.ok(retry.filter(r=>r.status===200).every(r=>r.body.payment_id===expectedId));
          const resumed=await untilResponse(()=>post(body),r=>r.status===200&&r.body.payment_id===expectedId);
          assert.equal(resumed.body.payment_id,expectedId);
          checkReserved(s.p,body);
          assert.equal((await post({...body,amount:681})).status,409);
          if(s.kind==='canceled'){
            providerStatus(body.orderId,'canceled');
            const cancelled=await Promise.all([hook(body),poll(body),hook(body)]);
            assert.ok(cancelled.every(r=>r.status===200||retryable(r)),JSON.stringify(cancelled));
            await untilResponse(()=>poll(body),r=>r.status===200&&r.body.status==='failed');
            assert.equal(order(body).status,'failed');assert.equal(order(body).reservation_status,'released');
            assert.deepEqual(quantities(s.p),[20,20]);assert.equal(promoCount(body),0);
            assert.equal(validateFirstPurchasePromo('HV15',body.customerPhone,s.p.id).valid,true);
            assert.equal((await post(body)).status,409);
            const fresh=orderBody(s.p,body.customerPhone);
            const created=await untilResponse(()=>post(fresh),r=>[200,201].includes(r.status)&&!!r.body.payment_id);
            assert.equal(created.body.payment_id,gatewayPayment(fresh.orderId).payment.id);
            await settlePaid(fresh);checkPaid(s.p,fresh);
          }else{await settlePaid(body);checkPaid(s.p,body);}
        }
        assert.equal(s.markerDone,false,'checkout must finish before background storage operation');
        s.checkoutMs=Math.round(performance.now()-s.started);
        console.log('[checkout-stress] simulated file delay='+s.ms+'ms; checkout='+s.checkoutMs+'ms; case='+s.kind);
      })();
      cases.push(run);run.catch(()=>{});
    }
    const results=await Promise.allSettled(cases);
    const writes=await Promise.allSettled(markerJobs);
    for(const r of [...results,...writes])if(r.status==='rejected')throw r.reason;
    for(const s of scenarios){
      assert.ok(s.actualMs>=s.ms-50,'actual delay was not simulated');
      assert.ok(s.checkoutMs<s.actualMs);
      console.log('[checkout-stress] marker completed in '+s.actualMs+'ms');
    }
    assert.deepEqual(providerErrors,[]);assert.equal(unexpectedNetwork,0);
  }finally{
    await Promise.allSettled([...cases,...markerJobs]);fs.promises.rename=originalRename;
  }
});

async function holdSqliteWriter(ms){
  const worker=new Worker(
    "const {parentPort,workerData}=require('node:worker_threads');"+
    "const {DatabaseSync}=require('node:sqlite');"+
    "const db=new DatabaseSync(workerData.source);"+
    "db.exec('BEGIN IMMEDIATE');parentPort.postMessage('locked');"+
    "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,workerData.ms);"+
    "db.exec('ROLLBACK');db.close();",
    {eval:true,workerData:{source:db.DB_PATH,ms}});
  const done=once(worker,'exit').then(([code])=>{assert.equal(code,0);});
  done.catch(()=>{});
  const [message]=await once(worker,'message');assert.equal(message,'locked');
  return {worker,done};
}
test('real SQLite writer lock for 20s: no partial order, no duplicate charge, verified payment recovers',{timeout:50000},async()=>{
  const [paidPoint,newPoint]=await fixtureWrite(()=>[insertPoint('stress-lock-paid'),insertPoint('stress-lock-new')]);
  const existing=orderBody(paidPoint),fresh=orderBody(newPoint);
  assert.equal((await post(existing)).status,201);
  checkReserved(paidPoint,existing);
  const lock=await holdSqliteWriter(20000),started=performance.now();
  let released=false;lock.done.then(()=>{released=true;},()=>{});
  try{
    providerStatus(existing.orderId,'succeeded');
    for(const offset of [0,5000,10000]){
      await sleep(Math.max(0,offset-(performance.now()-started)));
      const result=await post(fresh);
      assert.equal(result.status,503,JSON.stringify(result));
      assert.equal(result.body.code,'CHECKOUT_STORAGE_BUSY');
      assert.equal(result.headers['retry-after'],'2');
      assert.equal(orderCount(fresh),0);assert.deepEqual(quantities(newPoint),[20,20]);
      assert.equal(validateFirstPurchasePromo('HV15',fresh.customerPhone,newPoint.id).valid,true);
      assert.equal(payments.has(fresh.orderId),false,'no payment before reservation commits');
      const observed=await poll(existing);
      assert.equal(observed.body.paid,false);assert.equal(observed.body.status,'pending');
      assert.equal(order(existing).reservation_status,'active');
      assert.deepEqual(quantities(paidPoint),[18,19]);
      assert.equal(released,false,'writer lock was not held for expected interval');
      console.log('[checkout-stress] real SQLite lock at '+offset+'ms: new checkout HTTP '+result.status+' in '+result.ms+'ms, existing payment remains pending');
    }
    await lock.done;
    assert.ok(performance.now()-started>=19900,'writer lock must actually last 20 seconds');
    await settlePaid(existing);checkPaid(paidPoint,existing);
    const recovered=await post(fresh);assert.equal(recovered.status,201,JSON.stringify(recovered));
    await settlePaid(fresh);checkPaid(newPoint,fresh);
    assert.deepEqual(providerErrors,[]);assert.equal(unexpectedNetwork,0);
    console.log('[checkout-stress] after real 20s lock: both original orders paid exactly once');
  }finally{
    if(!released)await lock.worker.terminate().catch(()=>{});
    await lock.done.catch(()=>{});
  }
});

test('customer accounting failure rolls back paid transition and retry records it exactly once',async()=>{
  const p=await point('stress-customer-atomic'),body=orderBody(p);
  await untilResponse(()=>post(body),r=>[200,201].includes(r.status)&&!!r.body.payment_id);
  const phone=body.customerPhone.replace(/\D/g,'');
  providerStatus(body.orderId,'succeeded');
  // Simulate failure at the customer write after reservation consumption.
  // No timing or race is required to exercise the former loss window.
  db.exec("CREATE TEMP TRIGGER fail_customer_accounting BEFORE INSERT ON customers WHEN NEW.phone='"+phone+"' BEGIN SELECT RAISE(ABORT,'test customer accounting failure'); END;");
  try{
    const status=await poll(body);
    assert.equal(status.status,200);
    assert.equal(status.body.paid,false);
    checkReserved(p,body);
    assert.equal(db.prepare('SELECT id FROM customers WHERE phone=?').get(phone),undefined);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM partner_club_sale_jobs WHERE order_id=?').get(order(body).id).n,0);
  }finally{db.exec('DROP TRIGGER fail_customer_accounting');}
  await settlePaid(body);
  checkPaid(p,body);
  await settlePaid(body);
  checkPaid(p,body);
});

test('paid checkout survives stopped Club worker and produces one moderated draft after storage recovers',{timeout:12000},async()=>{
  const p=await fixtureWrite(()=>{
    const fixture=insertPoint('stress-club-outbox');
    db.prepare('INSERT INTO partner_club_settings(id,config_json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET config_json=excluded.config_json')
      .run(JSON.stringify({enabled:true,chat_id:'-100123',club_started_at:'2026-01-01 00:00:00',
        sales:true,first_sale:true,record_check:false,record_day:false}));
    return fixture;
  });
  const body=orderBody(p);
  try{
    const created=await untilResponse(()=>post(body),r=>[200,201].includes(r.status)&&!!r.body.payment_id);
    assert.ok(created.body.payment_id);
    await settlePaid(body);checkPaid(p,body);
    const row=order(body);
    const jobs=()=>db.prepare('SELECT COUNT(*) n FROM partner_club_sale_jobs WHERE order_id=?').get(row.id).n;
    const drafts=()=>db.prepare('SELECT COUNT(*) n FROM partner_club_events WHERE event_key=? OR event_key=?').get('first-sale:point:'+p.id,'paid:'+row.id).n;
    assert.equal(jobs(),1);assert.equal(drafts(),0,'checkout does not format drafts');
    const lock=await holdSqliteWriter(300);
    try{
      assert.throws(()=>club.drainPaidClubSales(),/database is locked/i);
      assert.equal(jobs(),1);assert.equal(drafts(),0);
      assert.equal((await poll(body)).body.paid,true);
    }finally{await lock.done;}
    club.drainPaidClubSales();
    assert.equal(jobs(),0);assert.equal(drafts(),1);
    await settlePaid(body);club.drainPaidClubSales();
    assert.equal(jobs(),0);assert.equal(drafts(),1);checkPaid(p,body);
    console.log('[checkout-stress] paid Club outbox survived writer lock and duplicate webhook');
  }finally{
    await fixtureWrite(()=>db.prepare('DELETE FROM partner_club_settings WHERE id=1').run());
  }
});

// A prior payment's cleanup reader can briefly hold a shared lock in
// DELETE journal mode. Fixture setup must be atomic and retry the lock,
// just as the real checkout requests do; never retry assertion failures.
async function fixtureWrite(write){
  const {withImmediateTransaction}=require('./reservations');
  for(let attempt=0;attempt<40;attempt++){
    try{
      return withImmediateTransaction(write);
    }catch(error){
      if(attempt===39||!/database (?:table )?is locked|database is busy/i.test(error.message))throw error;
      await sleep(50);
    }
  }
}
async function physicalStockFixture(id){
  return fixtureWrite(()=>{
    const p=insertPoint(id);
    db.prepare('UPDATE stock SET qty=1 WHERE point_id=? AND variant_id=1').run(p.id);
    db.prepare('DELETE FROM stock WHERE point_id=? AND variant_id=2').run(p.id);
    return p;
  });
}
test('physical shelf confirmation permits zero and partial stock without creating fake available inventory',{timeout:15000},async()=>{
  const p=await physicalStockFixture('stress-physical-stock');
  const body=orderBody(p);
  const initial=await untilResponse(()=>post(body),r=>r.status===409&&r.body.code==='STOCK_CONFIRMATION_REQUIRED');
  assert.equal(initial.status,409,JSON.stringify(initial));
  assert.equal(initial.body.code,'STOCK_CONFIRMATION_REQUIRED');
  assert.equal(initial.body.details.pointId,p.id);
  assert.deepEqual(initial.body.details.items.map(i=>[i.variantId,i.requestedQty,i.availableQty]),[[1,2,1],[2,1,0]]);
  assert.equal(orderCount(body),0);assert.equal(payments.has(body.orderId),false);
  assert.deepEqual(quantities(p),[1]);
  assert.equal(validateFirstPurchasePromo('HV15',body.customerPhone,p.id).valid,true);
  const wrong={...body,physicalStockConfirmation:{pointId:'other',items:[{variantId:1,qty:2},{variantId:2,qty:1}]}};
  assert.equal((await untilResponse(()=>post(wrong),r=>r.status===409&&r.body.code==='STOCK_CONFIRMATION_REQUIRED')).body.code,'STOCK_CONFIRMATION_REQUIRED');
  const approved={...body,physicalStockConfirmation:{pointId:p.id,items:[{variantId:1,qty:2},{variantId:2,qty:1}]}};
  const created=await untilResponse(()=>post(approved),r=>[200,201].includes(r.status)&&!!r.body.payment_id);
  assert.equal(created.body.payment_id,gatewayPayment(body.orderId).payment.id);
  const row=order(body);
  const adjusted=()=>db.prepare('SELECT variant_id,qty,physical_stock_added_qty FROM order_items WHERE order_id=? ORDER BY variant_id').all(row.id).map(i=>[i.variant_id,i.qty,i.physical_stock_added_qty]);
  assert.deepEqual(adjusted(),[[1,2,1],[2,1,1]]);
  assert.deepEqual(quantities(p),[0],'pending correction is not available');
  const other=orderBody(p);
  other.physicalStockConfirmation=approved.physicalStockConfirmation;
  assert.equal((await untilResponse(()=>post(other),r=>r.status===409&&r.body.code==='STOCK_UNAVAILABLE')).body.code,'STOCK_UNAVAILABLE','never steal another active reservation');
  assert.equal(orderCount(other),0);assert.equal(payments.has(other.orderId),false);
  await settlePaid(approved);
  assert.equal(order(body).status,'paid');
  assert.deepEqual(quantities(p),[0,0],'shortfall received then immediately consumed');
  assert.deepEqual(adjusted(),[[1,2,1],[2,1,1]]);
  await settlePaid(approved);
  assert.equal(orderCount(body),1);
  assert.deepEqual(quantities(p),[0,0]);
  const customer=db.prepare('SELECT orders_count,total_spent FROM customers WHERE phone=?').get(body.customerPhone.replace(/\D/g,''));
  assert.equal(customer.orders_count,1);assert.equal(customer.total_spent,680);
  assert.equal(promoCount(body),1);
  const message=require('./telegram').buildOrderMessage(order(body),db.prepare('SELECT * FROM order_items WHERE order_id=?').all(row.id));
  assert.match(message,/Расхождение остатков/);
  assert.match(message,/\+1 шт\., сразу списано/);
});
test('cancellation restores only originally recorded units and leaves first-order promo usable',{timeout:15000},async()=>{
  const p=await physicalStockFixture('stress-physical-cancel');
  const body=orderBody(p);
  body.physicalStockConfirmation={pointId:p.id,items:[{variantId:1,qty:2},{variantId:2,qty:1}]};
  await untilResponse(()=>post(body),r=>[200,201].includes(r.status)&&!!r.body.payment_id);
  providerStatus(body.orderId,'canceled');
  await Promise.all([hook(body),hook(body),poll(body)]);
  await untilResponse(()=>poll(body),r=>r.status===200&&r.body.status==='failed');
  assert.deepEqual(quantities(p),[1]);assert.equal(promoCount(body),0);
  assert.equal(validateFirstPurchasePromo('HV15',body.customerPhone,p.id).valid,true);
  assert.equal((await untilResponse(()=>post(body),r=>r.status===409)).status,409);
  assert.deepEqual(quantities(p),[1]);
});
test('physical confirmation never overrides warehouse delivery shortages',()=>{
  const {reserveForOrder,withImmediateTransaction}=require('./reservations');
  assert.throws(()=>withImmediateTransaction(()=>reserveForOrder(999999,{type:'warehouse',id:'krsk'},
    [{variantId:1,name:'Лёгкое',weight:'50 г',qty:99}],null,0,
    {pointId:'krsk',items:[{variantId:1,qty:99}]})),e=>e.code==='STOCK_UNAVAILABLE');
});


// Deterministic reproduction of the reader-vs-attachment commit race.
test('checkout cannot expose a bank link before the payment ID commits under a real SQLite reader lock',{timeout:15000},async()=>{
  const {DatabaseSync}=require('node:sqlite');
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
  const p=await point('stress-attach-reader'),body=orderBody(p);
  const oldFetch=global.fetch;
  let reader=null,originalExpiry;
  global.fetch=async(url,options)=>{
    const result=await oldFetch(url,options);
    if(!reader&&options?.method==='POST'&&JSON.parse(options.body).metadata?.order_code===body.orderId){
      // The order reservation has committed, the provider has accepted its
      // idempotent creation, but the main handler has not attached it yet.
      originalExpiry=order(body).reservation_expires_at;
      reader=new DatabaseSync(db.DB_PATH,{readOnly:true});
      reader.exec('BEGIN');
      assert.equal(reader.prepare('SELECT yookassa_payment_id FROM orders WHERE order_code=?').get(body.orderId).yookassa_payment_id,null);
    }
    return result;
  };
  try{
    const first=await untilResponse(()=>post(body),r=>r.status===202&&r.body.status==='initializing');
    assert.ok(reader,'a real read transaction was held during attachment');
    assert.equal(first.body.payment_id,undefined);
    assert.equal(first.body.confirmation_url,undefined);
    assert.equal(order(body).yookassa_payment_id,null);
    assert.equal(order(body).reservation_expires_at,originalExpiry);
    checkReserved(p,body);
  }finally{
    global.fetch=oldFetch;
    if(reader){try{reader.exec('ROLLBACK');}finally{reader.close();}}
  }
  const created=await untilResponse(()=>post(body),r=>r.status===200&&!!r.body.payment_id);
  const id=gatewayPayment(body.orderId).payment.id;
  assert.equal(created.body.payment_id,id);
  assert.equal(order(body).yookassa_payment_id,id);
  assert.equal(order(body).reservation_expires_at,created.body.reservation_expires_at);
  assert.ok(created.body.payment_deadline_ms>created.body.server_now_ms);
  const repeated=await untilResponse(()=>post(body),r=>r.status===200&&r.body.payment_id===id);
  assert.equal(repeated.body.payment_deadline_ms,created.body.payment_deadline_ms);
  assert.equal(new Set(postCalls.filter(c=>c.code===body.orderId).map(c=>c.key)).size,1);
  assert.equal([...byKey.values()].filter(r=>r.body.metadata.order_code===body.orderId).length,1);
  await settlePaid(body);checkPaid(p,body);
});

// Closing performance gate: real local HTTP handlers, a disposable SQLite
// database, fake YooKassa, live financial reads and the real snapshot worker.
// Do not use the production server, credentials or provider network.
test('10, 50 and 100 concurrent buyers with catalog, founder dashboard and snapshot',{timeout:150000},async()=>{
  const {signToken}=require('./auth');
  const {configureFounder}=require('./business-founders');
  const {createDatabaseSnapshot}=require('./database-snapshot');
  const {DatabaseSync}=require('node:sqlite');
  await fixtureWrite(()=>{
    const founder=configureFounder(1,{login:'scale-test-founder',phone:'79139999999',
      password:'isolated-test-password-only',active:true});
    assert.equal(founder.ok,true);
  });
  const auth={authorization:'Bearer '+signToken({role:'founder',id:1,login:'scale-test-founder'})};
  function distribution(values){
    const sorted=values.slice().sort((a,b)=>a-b);
    const quantile=q=>sorted[Math.max(0,Math.ceil(q*sorted.length)-1)]??null;
    return {count:sorted.length,p50_ms:quantile(.5),p95_ms:quantile(.95),max_ms:sorted.at(-1)??null};
  }
  for(const size of [10,50,100]){
    const cases=await fixtureWrite(()=>Array.from({length:size},(_,i)=>{
      const p=insertPoint('concurrent-'+size+'-'+i);
      return {p,body:orderBody(p)};
    }));
    const timings={create:[],settle:[],catalog:[],report:[]};
    let retries=0,backupMs=null,backupPaid=0,backupReserved=0;
    const began=performance.now(),target=path.join(directory,'concurrent-'+size+'.db');
    async function create(item){
      const start=performance.now();
      const result=await untilResponse(async()=>{
        const r=await post(item.body);
        if(retryable(r))retries++;
        return r;
      },r=>[200,201].includes(r.status)&&!!r.body.payment_id);
      assert.equal(result.body.payment_id,gatewayPayment(item.body.orderId).payment.id);
      assert.equal(order(item.body).yookassa_payment_id,result.body.payment_id,'HTTP success requires durable payment attachment');
      timings.create.push(Math.round(performance.now()-start));
      return item;
    }
    async function settle(item){
      const start=performance.now();
      await settlePaid(item.body);
      timings.settle.push(Math.round(performance.now()-start));
    }
    async function reads(){
      for(let i=0;i<3;i++){
        const [catalog,report]=await Promise.all([
          untilResponse(()=>request('GET','/api/products?view=storefront'),r=>r.status===200),
          untilResponse(()=>request('GET','/api/business-founder/dashboard?period=30d',undefined,auth),r=>r.status===200)
        ]);
        assert.ok(Array.isArray(catalog.body.products));
        assert.ok(catalog.body.products.some(p=>Number(p.id)===1));
        assert.ok(Number.isFinite(report.body.sales.revenue));
        assert.ok(Array.isArray(report.body.point_economics.points));
        timings.catalog.push(catalog.ms);timings.report.push(report.ms);
        await sleep(10);
      }
    }
    const creates=cases.map(create);
    // Launch all buyers together; start the backup and financial reads as
    // soon as the first real reservation reaches the fake provider.
    const finishes=creates.map(p=>p.then(settle));
    const backup=Promise.race(creates).then(async()=>{
      const start=performance.now();
      await createDatabaseSnapshot(db.DB_PATH,target);
      backupMs=Math.round(performance.now()-start);
    });
    const reporting=Promise.race(creates).then(reads);
    // Drain every operation on failure so teardown never races native workers.
    const results=await Promise.allSettled([...finishes,backup,reporting]);
    const failures=results.filter(r=>r.status==='rejected');
    assert.equal(failures.length,0,failures.map(r=>String(r.reason?.stack||r.reason)).join('\n'));
    for(const item of cases)checkPaid(item.p,item.body);
    assert.deepEqual(providerErrors,[]);
    assert.equal(unexpectedNetwork,0);

    // A snapshot taken during checkout may contain any committed prefix.
    // Every visible order must have consistent stock and promo reservation;
    // a paid row must already include its exactly-once customer accounting.
    const snapshot=new DatabaseSync(target,{readOnly:true});
    try{
      assert.equal(snapshot.prepare('PRAGMA quick_check').get().quick_check,'ok');
      const findOrder=snapshot.prepare('SELECT id,status,reservation_status,total FROM orders WHERE order_code=?');
      const findStock=snapshot.prepare('SELECT qty FROM stock WHERE point_id=? ORDER BY variant_id');
      const findCustomer=snapshot.prepare('SELECT orders_count,total_spent FROM customers WHERE phone=?');
      const findClaim=snapshot.prepare('SELECT COUNT(*) AS n FROM first_purchase_point_promo_claims WHERE order_id=?');
      for(const {p,body} of cases){
        const row=findOrder.get(body.orderId);
        const stock=findStock.all(p.id).map(r=>r.qty);
        if(!row){assert.deepEqual(stock,[20,20]);continue;}
        assert.equal(row.total,680);
        assert.deepEqual(stock,[18,19]);
        assert.equal(findClaim.get(row.id).n,1);
        if(row.status==='paid'){
          backupPaid++;
          assert.equal(row.reservation_status,'consumed');
          const customer=findCustomer.get(body.customerPhone.replace(/\D/g,''));
          assert.equal(customer?.orders_count,1);
          assert.equal(customer?.total_spent,680);
        }else{
          backupReserved++;
          assert.equal(row.status,'pending');
          assert.equal(row.reservation_status,'active');
        }
      }
    }finally{snapshot.close();fs.rmSync(target,{force:true});}
    console.log('CHECKOUT_CONCURRENT '+JSON.stringify({
      buyers:size,elapsed_ms:Math.round(performance.now()-began),create:distribution(timings.create),
      settle:distribution(timings.settle),catalog:distribution(timings.catalog),report:distribution(timings.report),
      creation_retries:retries,backup_ms:backupMs,snapshot_paid:backupPaid,snapshot_pending:backupReserved,
      paid_exactly_once:size,duplicate_provider_payments:0,
      rss_mib:Math.round(process.memoryUsage().rss/1048576*100)/100
    }));
  }
});

test('concurrent idempotent provider replies reuse a durable payment even while another writer holds the lock',{timeout:15000},async()=>{
  const {DatabaseSync}=require('node:sqlite');
  const p=await point('stress-duplicate-attachment'),body=orderBody(p);
  const oldFetch=global.fetch;
  let entered,release,first,lock=null;
  const started=new Promise(resolve=>{entered=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  let intercepted=false;
  global.fetch=async(url,options)=>{
    const response=await oldFetch(url,options);
    if(!intercepted&&options?.method==='POST'&&JSON.parse(options.body).metadata?.order_code===body.orderId){
      intercepted=true;entered();await gate;
    }
    return response;
  };
  try{
    first=post(body);await started;
    assert.equal(order(body).yookassa_payment_id,null);
    const recovered=await untilResponse(()=>post(body),r=>r.status===200&&!!r.body.payment_id);
    assert.equal(order(body).yookassa_payment_id,recovered.body.payment_id);
    // A different connection can now hold RESERVED (not EXCLUSIVE).
    // The delayed first reply must use an authoritative read, not a second
    // BEGIN IMMEDIATE or redundant UPDATE of the already committed ID.
    lock=new DatabaseSync(db.DB_PATH);
    lock.exec('BEGIN IMMEDIATE');
    release();
    const delayed=await first;
    assert.equal(delayed.status,201,JSON.stringify(delayed.body));
    assert.equal(delayed.body.payment_id,recovered.body.payment_id);
    assert.equal(delayed.body.reservation_expires_at,recovered.body.reservation_expires_at);
    assert.equal(delayed.body.payment_deadline_ms,recovered.body.payment_deadline_ms);
    lock.exec('ROLLBACK');lock.close();lock=null;
    checkReserved(p,body);
    assert.equal(new Set(postCalls.filter(x=>x.code===body.orderId).map(x=>x.key)).size,1);
    await settlePaid(body);checkPaid(p,body);
  }finally{
    release();
    if(lock){try{lock.exec('ROLLBACK');}finally{lock.close();}}
    if(first)await first.catch(()=>{});
    global.fetch=oldFetch;
  }
});


test('registered partner phone receives automatic personal discount with ordinary advisor selection',async()=>{
  const p=await point('stress-partner-personal-discount');
  const selected={...orderBody(p,'+79880000000'),promoCode:null};
  const independent={...orderBody(p,'+79880000000'),promoCode:null,partnerId:null,advisorSelection:'self'};
  for(const body of [selected,independent]){
    const created=await post(body);
    assert.equal(created.status,201,JSON.stringify(created.body));
    const row=order(body);
    assert.equal(row.total,680);
    assert.equal(row.discount,120);
    assert.equal(row.promo_code,'SVOI15');
    assert.equal(row.commission_rate,0);
    assert.equal(row.is_partner_self_order,0);
    assert.equal(row.partner_id,body.partnerId);
    assert.equal(promoCount(body),0);
    providerStatus(body.orderId,'succeeded');
    await hook(body);
    await untilResponse(()=>poll(body),r=>r.status===200&&r.body.paid===true);
    assert.equal(order(body).status,'paid');
  }
});
test('explicit self-selection uses the same YooKassa flow and survives confirmed cancellation/retry',async()=>{
  const p=await point('stress-explicit-self-selection');
  const selected={...orderBody(p),amount:250,promoCode:null,cartItems:[{variantId:1,qty:1}]};
  const self={...orderBody(p),amount:250,promoCode:null,cartItems:[{variantId:1,qty:1}],partnerId:null,advisorSelection:'self'};
  for(const body of [selected,self]){
    const created=await post(body);
    assert.equal(created.status,201,JSON.stringify(created.body));
    assert.ok(created.body.confirmation_url);
    assert.equal(order(body).yookassa_payment_id,created.body.payment_id);
    assert.equal(order(body).is_partner_self_order,0);
    assert.equal(orderCount(body),1);
  }
  assert.equal(order(selected).partner_id,p.partner);assert.equal(order(selected).commission_rate,0.15);
  assert.equal(order(self).partner_id,null);assert.equal(order(self).commission_rate,0);
  const a=gatewayPayment(selected.orderId).body,b=gatewayPayment(self.orderId).body;
  // Same amount, currency, capture, confirmation mode, item/receipt and
  // merchant method selection; only the buyer/order-specific fields differ.
  function normalized(x){
    const c=structuredClone(x);
    delete c.description;delete c.metadata;delete c.confirmation.return_url;
    if(c.receipt)delete c.receipt.customer;
    return c;
  }
  assert.deepEqual(normalized(a),normalized(b));
  assert.equal(Object.hasOwn(b,'partnerId'),false);
  assert.deepEqual(quantities(p),[18,20]);
  providerStatus(self.orderId,'canceled');
  gatewayPayment(self.orderId).payment.cancellation_details={party:'yoo_money',reason:'expired_on_confirmation'};
  await hook(self);
  const failed=await untilResponse(()=>poll(self),r=>r.status===200&&r.body.status==='failed');
  assert.equal(order(self).reservation_status,'released');assert.deepEqual(quantities(p),[19,20]);
  assert.ok(failed.body.retry_order_code);
  const retry=await request('POST','/api/redirect-payment/'+self.orderId+'/retry');
  assert.ok([200,201,202].includes(retry.status),JSON.stringify(retry.body));
  const next={...self,orderId:failed.body.retry_order_code};
  await untilResponse(()=>poll(next),r=>r.status===200&&!!r.body.confirmation_url);
  assert.equal(order(next).partner_id,null);assert.equal(order(next).commission_rate,0);
  assert.deepEqual(quantities(p),[18,20]);
  for(const body of [selected,next]){
    providerStatus(body.orderId,'succeeded');
    await hook(body);
    await untilResponse(()=>poll(body),r=>r.status===200&&r.body.paid===true);
    assert.equal(order(body).status,'paid');assert.equal(order(body).reservation_status,'consumed');
    assert.equal(orderCount(body),1);
  }
  assert.equal(order(self).status,'failed');
  assert.deepEqual(quantities(p),[18,20]);
  assert.deepEqual(providerErrors,[]);assert.equal(unexpectedNetwork,0);
});

test('automatic personal 15% checkout: repeat paid phone, no groomer reward, owner reward, verified retry',async()=>{
  const promo=require('./personal-promo');
  const phone='+79997009911';
  const p=await point('stress-personal-promo');
  const issued=await fixtureWrite(()=>{
    db.prepare("INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id,commission_rate,active) VALUES(?,?,?,?,?,?,1)")
      .run('stress-personal-owner','test','Владелец','79997009912',p.id,0.2);
    return promo.activatePersonalPhone(db,phone,1);
  });
  assert.equal(issued.active,1);
  const first={...orderBody(p,phone),promoCode:null};
  const forged={...orderBody(p,'+79997009913'),promoCode:promo.MARKER};
  assert.equal((await post(forged)).status,409);
  assert.equal(order(forged),undefined);
  const wrongPhone={...orderBody(p,'+79997009913'),promoCode:null};
  assert.equal((await post(wrongPhone)).body.code,'ORDER_TOTAL_CHANGED');
  assert.equal((await post(first)).status,201);
  assert.equal(order(first).commission_rate,0);
  assert.equal(order(first).promo_code,promo.MARKER);
  assert.equal(order(first).discount,120);
  assert.equal(promoCount(first),0);
  await settlePaid(first);
  assert.equal(require('./partner-club-sale-reward').salePartnerReward(db,order(first)),136);
  const repeat={...orderBody(p,phone),promoCode:null};
  assert.equal((await post(repeat)).status,201);
  assert.equal(order(repeat).commission_rate,0);
  providerStatus(repeat.orderId,'canceled');
  gatewayPayment(repeat.orderId).payment.cancellation_details={party:'yoo_money',reason:'expired_on_confirmation'};
  await hook(repeat);
  const failed=await untilResponse(()=>poll(repeat),r=>r.status===200&&r.body.status==='failed');
  assert.ok(failed.body.retry_order_code);
  const retry=await request('POST','/api/redirect-payment/'+repeat.orderId+'/retry');
  assert.ok([200,201,202].includes(retry.status),JSON.stringify(retry.body));
  const next={...repeat,orderId:failed.body.retry_order_code};
  await untilResponse(()=>poll(next),r=>r.status===200&&!!r.body.confirmation_url);
  assert.equal(order(next).commission_rate,0);assert.equal(order(next).promo_code,promo.MARKER);
  await settlePaid(next);
  await fixtureWrite(()=>promo.revokePersonalPromo(db,phone,1));
  assert.equal((await post({...orderBody(p,phone),promoCode:null})).body.code,'ORDER_TOTAL_CHANGED');
});

test('provider identity mismatch after ambiguous creation never attaches, releases or pays another hosted order',{timeout:15000},async()=>{
  const p=await point('stress-recovery-identity'),body=orderBody(p);
  faults.set(body.orderId,'lost');
  const first=await post(body);
  assert.equal(first.status,202);
  checkReserved(p,body);
  assert.equal(order(body).yookassa_payment_id,null);
  const gateway=gatewayPayment(body.orderId);
  const exact=structuredClone(gateway.payment);
  try{
    for(const wrong of [
      {...exact,status:'canceled',amount:{value:'1.00',currency:'RUB'}},
      {...exact,status:'succeeded',paid:true,metadata:{order_code:'unrelated-order'}}
    ]){
      gateway.payment=wrong;
      const response=await post(body);
      assert.equal(response.status,202);
      assert.equal(order(body).yookassa_payment_id,null);
      checkReserved(p,body);
    }
    gateway.payment={...exact,status:'succeeded',paid:true,amount:{value:'1.00',currency:'RUB'}};
    assert.equal((await hook(body)).status,409);
    assert.equal(order(body).yookassa_payment_id,null);
    checkReserved(p,body);
    gateway.payment=exact;
    const recovered=await untilResponse(()=>post(body),r=>r.status===200&&r.body.payment_id===exact.id);
    assert.equal(recovered.body.payment_id,exact.id);
    const attached=order(body);
    gateway.payment={...exact,status:'canceled',amount:{value:'1.00',currency:'RUB'}};
    const pollById=await request('GET','/api/payment-status/'+exact.id);
    assert.equal(pollById.body.paid,false);
    assert.equal((await hook(body)).status,409);
    checkReserved(p,body);
    assert.equal(order(body).yookassa_payment_id,attached.yookassa_payment_id);
    // A real GET result for a different payment must not finalize by metadata.
    gateway.payment={...exact,id:'different-provider-id',status:'succeeded',paid:true};
    assert.equal((await request('POST','/api/yookassa-webhook',{object:{id:gateway.payment.id}})).status,409);
    checkReserved(p,body);
  }finally{gateway.payment=exact;}
  await settlePaid(body);checkPaid(p,body);
});

test('late successful webhook for a released reservation is not acknowledged as accounted',{timeout:15000},async()=>{
  const p=await point('stress-late-paid-reconciliation'),body=orderBody(p);
  assert.equal((await post(body)).status,201);
  checkReserved(p,body);
  const before=order(body);
  // Simulate a legacy/manual release. Never restore stock or charge again
  // automatically on a contradictory successful provider result.
  const released=await fixtureWrite(()=>require('./reservations').releaseOrderReservationInTransaction(before.id,'failed','test legacy release'));
  assert.equal(released.released,true);
  assert.equal(order(body).reservation_status,'released');
  assert.deepEqual(quantities(p),[20,20]);
  providerStatus(body.orderId,'succeeded');
  for(let i=0;i<2;i++){
    const response=await hook(body);
    assert.equal(response.status,409);
    assert.match(response.body.error,/требует сверки/);
  }
  assert.equal(order(body).status,'failed');
  assert.equal(order(body).yookassa_payment_id,before.yookassa_payment_id);
  assert.equal(orderCount(body),1);
  assert.deepEqual(quantities(p),[20,20]);
  assert.equal(promoCount(body),0);
  assert.equal(db.prepare('SELECT orders_count FROM customers WHERE phone=?').get(body.customerPhone.replace(/\D/g,''))?.orders_count||0,0);
});
