'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {TTL,createAutoPilot}=require('./sandbox-auto-payout');
const pending={id:199,display_number:'ХМ-00199',order_code:'private-technical-code',status:'pending',yookassa_payment_id:'payment'};
const paid={...pending,status:'paid'};
const ctx={chatId:'123',senderId:'123',chatType:'private'};
function fixture(options={}){
  let now=1000,allowed=true;
  const calls={find:[],auth:[],execute:[],notify:[]};
  const c=createAutoPilot({
    now:()=>now,
    authorize:(a,b)=>{calls.auth.push([a,b]);return allowed&&a===b&&['123','456'].includes(a);},
    findPending:s=>{calls.find.push(s);return s==='ХМ-00199'?{...pending,...options.order}:null;},
    execute:async(...a)=>{calls.execute.push(a);return options.execute?options.execute(...a):{status:'ok',message:'succeeded'};},
    notify:async(...a)=>{calls.notify.push(a);return {ok:true};}
  });
  const cmd=(action,selector,extra={})=>c.command({...ctx,...extra,action,selector});
  return {c,cmd,calls,advance:n=>{now+=n;},revoke:()=>{allowed=false;}};
}
test('idle and unrelated sales never read DB or call provider or authorization',async()=>{
  const f=fixture();
  for(let i=0;i<100;i++)assert.equal((await f.c.onPaid(paid)).status,'ignored');
  assert.deepEqual(f.calls,{find:[],auth:[],execute:[],notify:[]});
  assert.equal(f.cmd('arm','ХМ-00199').status,'armed');
  const auth=f.calls.auth.length;
  for(const order of [{...paid,id:200},{...paid,order_code:'changed'},{...paid,status:'pending'},{...paid,yookassa_payment_id:null}])
    assert.equal((await f.c.onPaid(order)).status,'ignored');
  assert.equal(f.calls.auth.length,auth);
  assert.equal(f.calls.execute.length,0);
});
test('one exact paid order consumes permission before await; repeats never execute',async()=>{
  let finish;
  const f=fixture({execute:()=>new Promise(resolve=>{finish=resolve;})});
  assert.equal(f.cmd('arm','ХМ-00199').status,'armed');
  const first=f.c.onPaid(paid);
  assert.equal(f.cmd('status').status,'running');
  assert.equal((await f.c.onPaid(paid)).status,'ignored');
  finish({status:'ok',message:'14 RUB + 5 RUB succeeded'});
  assert.deepEqual(await first,{status:'ok',notified:true});
  assert.deepEqual(f.calls.execute,[[199,'123']]);
  assert.equal(f.calls.notify.length,1);assert.equal(f.calls.notify[0][0],'123');
  assert.match(f.calls.notify[0][1],/14 RUB/);assert.doesNotMatch(f.calls.notify[0][1],/private-technical-code/);
  assert.equal(f.cmd('status').status,'off');
  assert.equal((await f.c.onPaid(paid)).status,'ignored');
});
test('only linked private superadmin can arm; reject already paid, failed, missing payment and invalid order',()=>{
  const f=fixture();
  for(const extra of [{chatType:'group'},{senderId:'456'},{chatId:'-100',senderId:'-100'},{chatId:'999',senderId:'999'}])
    assert.equal(f.cmd('arm','ХМ-00199',extra).status,'forbidden');
  assert.equal(f.calls.find.length,0);
  assert.equal(f.cmd('arm').status,'help');
  assert.equal(f.cmd('arm','other').status,'not_pending');
  for(const order of [{status:'paid'},{status:'failed'},{yookassa_payment_id:null},{order_code:''}]){
    const x=fixture({order});assert.equal(x.cmd('arm','ХМ-00199').status,'not_pending');
  }
});
test('expires, can cancel, is not persisted across restart, and cannot be overwritten by another admin',async()=>{
  const f=fixture();
  f.cmd('arm','ХМ-00199');
  assert.equal(f.cmd('off',undefined,{chatId:'456',senderId:'456'}).status,'busy');
  f.advance(TTL);assert.equal((await f.c.onPaid(paid)).status,'ignored');
  assert.equal(f.cmd('status').status,'off');
  f.cmd('arm','ХМ-00199');
  assert.equal(f.cmd('off').status,'off');assert.equal((await f.c.onPaid(paid)).status,'ignored');
  f.cmd('arm','ХМ-00199');
  const restarted=fixture();assert.equal((await restarted.c.onPaid(paid)).status,'ignored');
  assert.equal(restarted.calls.find.length,0);
});
test('revoked administrator never executes; provider error does not rearm or leak errors',async()=>{
  const f=fixture();f.cmd('arm','ХМ-00199');f.revoke();
  assert.equal((await f.c.onPaid(paid)).status,'forbidden');assert.equal(f.calls.execute.length,0);
  const x=fixture({execute:async()=>{throw Error('secret');}});
  x.cmd('arm','ХМ-00199');
  assert.deepEqual(await x.c.onPaid(paid),{status:'error',notified:true});
  assert.doesNotMatch(x.calls.notify[0][1],/secret/);
  assert.equal((await x.c.onPaid(paid)).status,'ignored');
});
test('checkout invokes only after commit in existing setImmediate; bot uses private authorization; no startup job',()=>{
  const read=f=>fs.readFileSync(path.join(__dirname,f),'utf8');
  const checkout=read('routes-payment.js');
  const finalize=checkout.slice(checkout.indexOf('async function finalizePaidOrder'),checkout.indexOf('const PAYMENT_ACTIVE_RESERVATION_MINUTES'));
  assert.match(finalize,/if\(finalized.afterPaid\)signalPaidClubSaleQueued\(\);[\s\S]*?setImmediate\(\(\) => \{[\s\S]*?sandboxAutoPayout\.onPaid\(finalized\.order\)/);
  assert.match(read('telegram-login-poller.js'),/payoutauto\|payoutautostatus\|payoutautooff/);
  assert.doesNotMatch(read('sandbox-auto-payout.js'),/setInterval|setTimeout/);
});
