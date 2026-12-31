'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const http=require('node:http');
const {fork}=require('node:child_process');
const {createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const childPath=path.join(__dirname,'test-fixtures','payment-restart-child.cjs');
function deferred(){
  let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});
  return {promise,resolve,reject};
}
function deadline(p,ms,label){
  let timer;
  return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label)),ms);})]).finally(()=>clearTimeout(timer));
}
function harness(t,{deposit=false,benefit=null}={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-payment-restart-'));
  const all=[],calls=[],providerReads=[],errors=[],ledger=new Map();
  let hold=null,seed=true;
  const code='TG-'+Date.now()+'-1234567890abcdef';
  const expectedTotal=benefit==='reward'?800:680;
  const body={orderId:code,amount:expectedTotal,customerPhone:'+79990001234',customerName:'Test customer',
    pickupPoint:'restart-salon',pointId:'restart-salon',partnerId:1,method:'yookassa',
    fulfillmentType:'pickup',confirmationMode:'redirect',returnPath:'/p/restart-salon/restart-lung',
    promoCode:'HV15',...(benefit?{personalBenefit:benefit}:{}),bonesUsed:0,cartItems:[{variantId:1,qty:2},{variantId:2,qty:1}]};
  const key=createHash('sha256').update(code).digest('hex');
  function handle(child,m){
    const reply=(data,status=200)=>{if(child.connected)child.send({type:'gateway-result',id:m.id,body:data,status},()=>{});};
    try{
      if(m.method==='POST'&&m.path==='/v3/payments'){
        calls.push({key:m.key,body:m.body});
        assert.equal(m.key,key);assert.equal(m.body.metadata.order_code,code);
        assert.deepEqual(m.body.amount,{value:expectedTotal.toFixed(2),currency:'RUB'});
        let row=ledger.get(key);
        if(row)assert.deepEqual(m.body,row.body,'same idempotency key and exact provider body after restart');
        else{
          row={body:m.body,payment:{id:'restart-payment-1',status:'pending',paid:false,amount:m.body.amount,
            metadata:m.body.metadata,confirmation:{type:'redirect',confirmation_url:'https://yoomoney.ru/restart-fixture'}}};
          ledger.set(key,row);
        }
        if(hold){const paused=hold;hold=null;paused.resolve(()=>reply(row.payment));}
        else reply(row.payment);
      }else if(m.method==='GET'&&m.path==='/v3/payments/restart-payment-1'&&ledger.has(key)){
        providerReads.push({status:ledger.get(key).payment.status});reply(ledger.get(key).payment);
      }
      else throw Error('Unexpected gateway operation '+m.method+' '+m.path);
    }catch(error){errors.push(error);reply({description:'test gateway mismatch'},409);}
  }
  async function launch({holdPaidAck=false,recoverDeposit=false}={}){
    const ready=deferred(),ended=deferred(),draining=deferred(),paidBeforeAck=deferred();
    const child=fork(childPath,[],{execArgv:[],stdio:['ignore','ignore','pipe','ipc'],
      env:{PATH:process.env.PATH||'',HOME:dir,TZ:'UTC',DATA_DIR:dir,NODE_ENV:'test',
        TOKEN_SECRET:'restart-fixture-only',PUBLIC_URL:'https://restart.invalid',YOOKASSA_SHOP_ID:'restart-fixture',
        YOOKASSA_SECRET_KEY:'synthetic-only',HM_RESTART_FIXTURE:'1',HM_RESTART_SEED:seed?'1':'0',
        HM_RESTART_HOLD_PAID_ACK:holdPaidAck?'1':'0',HM_RESTART_BENEFIT:benefit||'',HM_RESTART_DEPOSIT:deposit?'1':'0',HM_RESTART_DEPOSIT_RECOVER:recoverDeposit?'1':'0'}});
    seed=false;let stderr='',accountingReply=null;
    child.stderr.on('data',data=>{stderr=(stderr+data).slice(-6000);});
    child.once('error',error=>ready.reject(error));
    child.once('exit',(code,signal)=>{ended.resolve({code,signal,stderr});ready.reject(Error('Fixture exited before ready: '+code+' '+signal+' '+stderr));});
    child.on('message',m=>{if(m?.type==='ready')ready.resolve(m.port);else if(m?.type==='gateway')handle(child,m);else if(m?.type==='draining')draining.resolve();else if(m?.type==='paid-before-ack')paidBeforeAck.resolve();else if(m?.type==='accounting-observation'&&accountingReply){accountingReply.resolve(m.state);accountingReply=null;}});
    const p={child,ended:ended.promise,draining:draining.promise,paidBeforeAck:paidBeforeAck.promise};
    // Test-only IPC read of the already committed DB state. No browser
    // request, webhook, provider read or accounting action can be triggered.
    p.observeAccounting=async()=>{
      assert.equal(accountingReply,null);
      accountingReply=deferred();
      const pending=accountingReply.promise;
      child.send({type:'observe-accounting',code});
      try{return await deadline(pending,3000,'Accounting observation unavailable');}
      finally{accountingReply=null;}
    };
    all.push(p);
    p.port=await deadline(ready.promise,15000,'Fixture startup timed out');
    return p;
  }
  async function request(p,method,route,data){
    return new Promise((resolve,reject)=>{
      const payload=data===undefined?null:JSON.stringify(data);
      const req=http.request({host:'127.0.0.1',port:p.port,path:route,method,agent:false,
        headers:payload?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)}:{}},res=>{
        let raw='';res.on('data',c=>{raw+=c;});res.on('error',reject);res.on('end',()=>{
          try{resolve({status:res.statusCode,body:JSON.parse(raw)});}catch(error){reject(error);}
        });
      });
      req.on('error',reject);req.setTimeout(15000,()=>req.destroy(Error('Fixture HTTP timed out')));req.end(payload||undefined);
    });
  }
  const post=(p,patch={})=>request(p,'POST','/api/create-payment',{...body,...patch});
  const poll=p=>request(p,'GET','/api/order-payment-status/'+code);
  const hook=p=>request(p,'POST','/api/yookassa-webhook',{object:{id:'restart-payment-1'}});
  const resume=p=>request(p,'POST','/api/redirect-payment/'+code+'/resume',{});
  function pause(){assert.equal(hold,null);hold=deferred();return deadline(hold.promise,10000,'Provider request not observed');}
  async function stop(p,signal){
    assert.equal(p.child.kill(signal),true);
    return deadline(p.ended,18000,'Fixture shutdown timed out');
  }
  function inspect({paid=false,linked=false,depositState=null}={}){
    // Inspect only after the child exited: no second active writer.
    const db=new DatabaseSync(path.join(dir,'taiga.db'),{readOnly:true});
    try{
      const rows=db.prepare('SELECT id,status,total,discount,reservation_status,yookassa_payment_id,partner_benefit,promo_code,commission_rate FROM orders WHERE order_code=?').all(code);
      assert.equal(rows.length,1);const row=rows[0];
      assert.equal(row.status,paid?'paid':'pending');assert.equal(row.total,expectedTotal);assert.equal(row.discount,800-expectedTotal);
      assert.equal(row.partner_benefit,benefit==='discount'?'discount_partner':benefit);
      if(benefit){assert.equal(row.promo_code,benefit==='discount'?'SVOI15':null);assert.equal(row.commission_rate,benefit==='discount'?0:0.15);}
      assert.equal(row.reservation_status,paid?'consumed':'active');
      assert.equal(row.yookassa_payment_id,linked?'restart-payment-1':null);
      assert.deepEqual(db.prepare('SELECT qty FROM stock WHERE point_id=? ORDER BY variant_id').all('restart-salon').map(r=>r.qty),[18,19]);
      assert.equal(db.prepare('SELECT count(*) n FROM order_items WHERE order_id=?').get(row.id).n,2);
      assert.equal(db.prepare('SELECT count(*) n FROM first_purchase_point_promo_claims WHERE order_id=?').get(row.id).n,benefit?0:1);
      const customer=db.prepare('SELECT orders_count,total_spent FROM customers WHERE phone=?').get('79990001234');
      if(paid){assert.equal(customer.orders_count,1);assert.equal(customer.total_spent,expectedTotal);}
      else assert.ok(!customer||customer.orders_count===0);
      if(depositState){
        const job=db.prepare('SELECT state FROM partner_deposit_auto_jobs WHERE order_id=?').get(row.id);
        const auto=db.prepare('SELECT amount FROM partner_deposit_auto_orders WHERE order_id=?').get(row.id);
        const balance=db.prepare('SELECT SUM(amount_kopecks) balance FROM partner_deposit_entries WHERE point_id=?').get('restart-salon').balance;
        if(depositState==='pending'){assert.equal(job.state,'pending');assert.equal(auto,undefined);assert.equal(balance,300000);}
        else{assert.equal(job,undefined);assert.equal(auto.amount,136);assert.equal(balance,286400);
         assert.equal(db.prepare('SELECT count(*) n FROM partner_payout_items WHERE order_id=?').get(row.id).n,1);
         assert.equal(db.prepare('SELECT count(*) n FROM owner_payout_items WHERE order_id=?').get(row.id).n,1);}
      }
    }finally{db.close();}
    assert.equal(ledger.size,1);assert.deepEqual(errors,[]);
  }
  function markPaid(){const p=ledger.get(key).payment;p.status='succeeded';p.paid=true;}
  function elapseReservation(){
    // Advance only the disposable fixture's reservation deadline while all
    // server processes are stopped. No real-time 15-minute wait or live DB.
    assert.ok(all.every(p=>p.child.exitCode!==null||p.child.signalCode!==null));
    const db=new DatabaseSync(path.join(dir,'taiga.db'));
    try{
      assert.equal(Number(db.prepare("UPDATE orders SET reservation_expires_at=datetime('now','-1 minute') WHERE order_code=? AND status='pending' AND reservation_status='active' AND yookassa_payment_id IS NOT NULL").run(code).changes),1);
    }finally{db.close();}
  }
  async function waitBackgroundPaid(p){
    const until=Date.now()+20000;
    let last=null;
    do{
      last=await p.observeAccounting();
      if(last?.status==='paid'){
        assert.equal(last.reservation_status,'consumed');
        return;
      }
      await new Promise(resolve=>setTimeout(resolve,250));
    }while(Date.now()<until);
    assert.fail('Background reconciliation did not commit: '+JSON.stringify(last));
  }
  t.after(async()=>{
    for(const p of all)if(p.child.exitCode===null&&p.child.signalCode===null){p.child.kill('SIGKILL');await deadline(p.ended,5000,'Fixture cleanup timed out');}
    fs.rmSync(dir,{recursive:true,force:true});
  });
  return {launch,post,poll,hook,resume,pause,stop,inspect,markPaid,calls,providerReads,elapseReservation,waitBackgroundPaid};
}
for(const via of ['same checkout','late webhook']){
  test('SIGKILL after provider accepts but before local ID commit: '+via,{timeout:60000},async t=>{
    const h=harness(t),first=await h.launch(),paused=h.pause(),lost=h.post(first).catch(()=>null);
    await paused; // the original order and stock transaction already committed
    const killed=await h.stop(first,'SIGKILL');assert.equal(killed.signal,'SIGKILL');
    await lost;h.inspect();assert.equal(h.calls.length,1);
    const next=await h.launch();
    if(via==='same checkout'){
      const recovered=await h.post(next);
      assert.equal(recovered.status,200,JSON.stringify(recovered.body));assert.equal(recovered.body.payment_id,'restart-payment-1');
      assert.equal(h.calls.length,2);
      assert.deepEqual(h.calls[0],h.calls[1]);
    }
    h.markPaid();
    assert.equal((await h.hook(next)).status,200);
    assert.equal((await h.hook(next)).status,200);
    assert.equal((await h.poll(next)).body.paid,true);
    assert.equal((await h.post(next)).body.paid,true);
    assert.equal((await h.stop(next,'SIGTERM')).code,0);
    h.inspect({linked:true,paid:true});assert.equal(h.calls.length,via==='same checkout'?2:1);
    // Duplicate callbacks also remain harmless across another process start,
    // not just while the original in-memory request state is available.
    const third=await h.launch();
    assert.equal((await h.hook(third)).status,200);
    assert.equal((await h.poll(third)).body.paid,true);
    assert.equal((await h.post(third)).body.paid,true);
    assert.equal((await h.stop(third,'SIGTERM')).code,0);
    h.inspect({linked:true,paid:true});assert.equal(h.calls.length,via==='same checkout'?2:1);
  });
}
test('SIGTERM drains an active payment and the next process uses the committed payment ID',{timeout:60000},async t=>{
  const h=harness(t),first=await h.launch(),paused=h.pause(),request=h.post(first).catch(()=>null);
  const release=await paused;
  assert.equal(first.child.kill('SIGTERM'),true);
  await deadline(first.draining,5000,'No shutdown notification');
  release();
  const exited=await deadline(first.ended,18000,'Graceful drain timed out');
  assert.equal(exited.code,0,exited.stderr);await request;
  h.inspect({linked:true});assert.equal(h.calls.length,1);
  const next=await h.launch();
  const pending=await h.poll(next);assert.equal(pending.body.status,'pending');assert.ok(pending.body.confirmation_url);
  h.markPaid();assert.equal((await h.hook(next)).status,200);
  assert.equal((await h.poll(next)).body.paid,true);
  assert.equal((await h.stop(next,'SIGTERM')).code,0);
  h.inspect({linked:true,paid:true});assert.equal(h.calls.length,1);
});

test('SIGKILL after durable paid accounting but before webhook HTTP acknowledgement',{timeout:60000},async t=>{
  const h=harness(t),first=await h.launch({holdPaidAck:true});
  const created=await h.post(first);
  assert.equal(created.status,201,JSON.stringify(created.body));
  assert.equal(h.calls.length,1);
  h.markPaid();
  // The fixture holds only the acknowledgement after the actual route has
  // committed the sale. Kill the real process before the provider sees 200.
  const unacknowledged=h.hook(first).then(()=>false,()=>true);
  await deadline(first.paidBeforeAck,10000,'Paid commit before webhook acknowledgement was not observed');
  assert.equal((await h.stop(first,'SIGKILL')).signal,'SIGKILL');
  assert.equal(await unacknowledged,true,'webhook connection must close without an acknowledgement');
  h.inspect({linked:true,paid:true});
  const next=await h.launch();
  assert.equal((await h.hook(next)).status,200);
  assert.equal((await h.hook(next)).status,200);
  assert.equal((await h.poll(next)).body.paid,true);
  assert.equal((await h.post(next)).body.paid,true);
  assert.equal((await h.stop(next,'SIGTERM')).code,0);
  h.inspect({linked:true,paid:true});assert.equal(h.calls.length,1);
});

test('paid commit retains automatic deposit work across SIGKILL before the worker runs',{timeout:60000},async t=>{
 const h=harness(t,{deposit:true}),first=await h.launch({holdPaidAck:true});
 assert.equal((await h.post(first)).status,201);
 h.markPaid();
 const lost=h.hook(first).then(()=>false,()=>true);
 await deadline(first.paidBeforeAck,10000,'Paid commit not observed');
 assert.equal((await h.stop(first,'SIGKILL')).signal,'SIGKILL');
 assert.equal(await lost,true);
 h.inspect({linked:true,paid:true,depositState:'pending'});
 const next=await h.launch({recoverDeposit:true});
 assert.equal((await h.hook(next)).status,200);
 assert.equal((await h.hook(next)).status,200);
 assert.equal((await h.poll(next)).body.paid,true);
 assert.equal((await h.stop(next,'SIGTERM')).code,0);
 h.inspect({linked:true,paid:true,depositState:'settled'});
 const again=await h.launch({recoverDeposit:true});
 assert.equal((await h.hook(again)).status,200);
 assert.equal((await h.stop(again,'SIGTERM')).code,0);
 h.inspect({linked:true,paid:true,depositState:'settled'});assert.equal(h.calls.length,1);
});

for(const benefit of ['discount','reward']){
 test('groomer '+benefit+' persists through real checkout transaction and process restart',{timeout:60000},async t=>{
  const h=harness(t,{benefit}),first=await h.launch();
  if(benefit==='reward'){
   const rejected=await h.post(first,{customerPhone:'+79990009999'});
   assert.equal(rejected.status,409);assert.equal(rejected.body.code,'PERSONAL_PROMO_CHANGED');assert.equal(h.calls.length,0);
  }
  const created=await h.post(first);
  assert.equal(created.status,201,JSON.stringify(created.body));assert.equal(h.calls.length,1);
  assert.equal((await h.stop(first,'SIGTERM')).code,0);
  h.inspect({linked:true});
  const next=await h.launch();
  const changed=await h.post(next,{personalBenefit:benefit==='reward'?'discount':'reward'});
  assert.equal(changed.status,409);assert.equal(changed.body.code,'PAYMENT_RETRY_MISMATCH');
  const recovered=await h.post(next);assert.equal(recovered.status,200,JSON.stringify(recovered.body));
  assert.equal(recovered.body.payment_id,'restart-payment-1');assert.equal(h.calls.length,1);
  h.markPaid();assert.equal((await h.hook(next)).status,200);assert.equal((await h.hook(next)).status,200);
  assert.equal((await h.poll(next)).body.paid,true);
  assert.equal((await h.stop(next,'SIGTERM')).code,0);
  h.inspect({linked:true,paid:true});assert.equal(h.calls.length,1);
 });
}

// The provider succeeds while the customer-facing server is absent. Neither
// a late webhook nor a buyer polling the status may be used for recovery.
test('no webhook and no buyer return: overdue paid order reconciles at startup exactly once',{timeout:60000},async t=>{
  const h=harness(t,{deposit:true});
  const first=await h.launch();
  assert.equal((await h.post(first)).status,201);
  assert.equal((await h.stop(first,'SIGKILL')).signal,'SIGKILL');
  h.inspect({linked:true});
  assert.equal(h.calls.length,1);
  h.markPaid();
  h.elapseReservation();
  const beforeReads=h.providerReads.length;
  const next=await h.launch();
  // Only the real registered reservation cleanup scheduler can observe
  // provider success and account for the order. The IPC reads local state.
  await h.waitBackgroundPaid(next);
  assert.ok(h.providerReads.slice(beforeReads).some(r=>r.status==='succeeded'));
  assert.equal(h.calls.length,1,'no additional provider create request');
  assert.equal((await h.stop(next,'SIGTERM')).code,0);
  h.inspect({linked:true,paid:true,depositState:'pending'});
  const again=await h.launch({recoverDeposit:true});
  // The missing callback may eventually be delivered more than once.
  assert.equal((await h.hook(again)).status,200);
  assert.equal((await h.hook(again)).status,200);
  assert.equal((await h.poll(again)).body.paid,true);
  assert.equal((await h.post(again)).body.paid,true);
  assert.equal((await h.stop(again,'SIGTERM')).code,0);
  h.inspect({linked:true,paid:true,depositState:'settled'});
  assert.equal(h.calls.length,1);
});
