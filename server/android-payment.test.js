'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {webcrypto}=require('node:crypto');
const {redirectPaymentPath,redirectContinuation,paymentMatchesOrder,pendingRedirectUrl,paymentTiming,hostedContinuationIssue,retryPaymentCode,retryCheckoutBody}=require('./redirect-payment-capability');
const {createHostedPaymentDiagnostics,COOLDOWN_MS}=require('./hosted-payment-diagnostics');
const code='TG-1795194600000-abcdef1234567890';
const now=Date.parse('2026-11-24T12:00:00Z');
const order={order_code:code,total:850,status:'pending',reservation_status:'active',
 reservation_expires_at:'2026-11-24 12:05:00',payment_method:'yookassa',yookassa_payment_id:'pay-one',
 payment_return_url:'https://example.test/p/salon/lung?payment_return='+code};
const payment={id:'pay-one',status:'pending',metadata:{order_code:code},amount:{value:'850.00',currency:'RUB'},confirmation:{type:'redirect',confirmation_url:'https://yookassa.ru/pay/one'}};
test('same pending payment may be continued in another Android browser, not guessed by the short public number',()=>{
 assert.equal(redirectPaymentPath(order),'/p/salon/lung');
 const result=redirectContinuation(order,payment,now);
 assert.equal(result.confirmation_url,payment.confirmation.confirmation_url);
 assert.equal(result.return_path,'/p/salon/lung?payment_return='+code);
 assert.equal(result.can_recover,false);
 for(const o of [{...order,order_code:'TG-1795194600000'},{...order,order_code:'ХМ-00001'},{...order,payment_return_url:'https://example.test/?payment_return=wrong'},{...order,payment_method:'sbp'}])assert.deepEqual(redirectContinuation(o,payment,now),{});
});
test('never show payment link after expiration, payment, cancellation or mismatch',()=>{
 for(const o of [{...order,status:'paid'},{...order,status:'failed'},{...order,reservation_status:'released'},{...order,reservation_expires_at:'2026-11-24 11:59:59'}])assert.equal(redirectContinuation(o,payment,now).confirmation_url,null);
 for(const p of [{...payment,status:'succeeded'},{...payment,id:'pay-other'},{...payment,amount:{value:'849.00',currency:'RUB'}},{...payment,metadata:{order_code:'other'}},{...payment,confirmation:{type:'redirect',confirmation_url:'javascript:alert(1)'}}])assert.equal(redirectContinuation(order,p,now).confirmation_url,null);
 assert.equal(paymentMatchesOrder(order,payment),true);
 assert.equal(redirectContinuation({...order,yookassa_payment_id:null},null,now).can_recover,true);
 assert.equal(redirectContinuation({...order,yookassa_payment_id:null},null,now+6*60000).can_recover,false);
});
test('hosted catalog and Mini App use capability only on the intended return path',()=>{
 const root={...order,payment_return_url:'https://example.test/?payment_return='+code};
 const miniCode=code.replace(/^TG-/,'TMA-');
 const mini={...order,order_code:miniCode,payment_return_url:'https://example.test/miniapp.html?payment_return='+miniCode};
 assert.equal(redirectPaymentPath(root),'/');
 assert.equal(redirectPaymentPath(mini),'/miniapp.html');
 assert.equal(redirectPaymentPath({...mini,payment_return_url:'https://example.test/?payment_return='+miniCode}),null);
});
function store(){const m=new Map();return{get length(){return m.size;},key:i=>Array.from(m.keys())[i]??null,getItem:k=>m.get(k)||null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k),values:()=>Array.from(m.values())};}
const source=name=>fs.readFileSync(path.join(__dirname,'../public',name),'utf8');
function helper(ua='Android Chrome',extra={},shared={}){
 const localStorage=shared.localStorage||store(),sessionStorage=store(),navigations=[];
 const window={navigator:{userAgent:ua,...extra},crypto:webcrypto,localStorage,sessionStorage,document:shared.document,addEventListener:shared.addEventListener,confirm:shared.confirm,location:{origin:'https://example.test',assign:x=>navigations.push(x)}};
 vm.runInNewContext(source('android-payment.js'),{window,Date,URL,Uint8Array});
 return{api:window.HvostAndroidPayment,window,localStorage,sessionStorage,navigations};
}
test('Android detection, opaque IDs, tab-local request, matching cleanup and Telegram external link',()=>{
 const h=helper(),a=h.api,c=a.newCode('TMA'),b={orderId:c,confirmationMode:'redirect',customerPhone:'+79990000000',cartItems:[{variantId:1,qty:2}]};
 assert.equal(a.android(),true);assert.equal(helper('iPhone').api.android(),false);
 assert.match(c,/^TMA-\d{13}-[a-f0-9]{16}$/);
 a.remember(c,'miniapp',b);
 assert.equal(a.pending().code,c);assert.equal(a.snapshot(c).cartItems[0].qty,2);
 assert.ok(!h.localStorage.values().join('').includes('79990000000'));
 a.clear(code);assert.equal(a.pending().code,c);
 let external='';a.external(c,{openLink:u=>external=u});
 assert.equal(external,'https://example.test/pay.html?order='+c);
 assert.equal(h.navigations.length,0);
 a.clear(c);assert.equal(a.pending(),null);assert.equal(a.snapshot(c),null);
});
function harness(responses,withSnapshot=false,ua='Android Chrome',extra={}){
 const h=helper(ua,{}, {confirm:extra.confirm}),els={},events={},requests=[];
 const document={hidden:false,getElementById(id){return els[id]||(els[id]={hidden:true,disabled:false,textContent:'',href:'',focus(){},select(){},setAttribute(name,value){this[name]=value;}});},addEventListener:(name,fn)=>events[name]=fn};
 h.window.addEventListener=(name,fn)=>events[name]=fn;
 const body={orderId:code,confirmationMode:'redirect',bonesUsed:0,cartItems:[{variantId:1,qty:2}],...extra.body};
 h.api.remember(code,'qr',withSnapshot?body:null);
 if(extra.seed)extra.seed(h,body);
 const fetch=async(url,opts)=>{requests.push({url,method:opts.method,body:opts.body});const r=responses.shift();if(!r)throw Error('unexpected request');if(r.wait)await r.wait;if(r.error)throw Error(r.error);return {status:r.status||200,ok:(r.status||200)<300,json:async()=>r.data||{}}};
 if(extra.serverSeed)document.getElementById('paymentSeed').textContent=JSON.stringify(extra.serverSeed);
 const context={window:h.window,document,location:{origin:'https://example.test',search:'?order='+code},URL,URLSearchParams,AbortController,Date,fetch,setTimeout,clearTimeout,navigator:{},localStorage:h.localStorage};
 vm.runInNewContext(source('payment-countdown.js'),context);
 if(extra.clock){const create=h.window.HvostPaymentCountdown.create;h.window.HvostPaymentCountdown.create=()=>create(extra.clock);}
 vm.runInNewContext(source('payment-handoff.js'),context);
 return{...h,els,events,requests};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('bank return checks status without creating payment; terminal state hides bank link',async()=>{
 const h=harness([{data:{status:'pending',confirmation_url:payment.confirmation.confirmation_url,amount:850,return_path:'/p/salon/lung?payment_return='+code}},{data:{status:'paid',paid:true,return_path:'/p/salon/lung?payment_return='+code}}]);
 await flush();
 assert.equal(h.els.payLink.hidden,false);assert.equal(h.requests.length,1);
 h.events.pageshow({persisted:true});await flush();
 assert.equal(h.requests.length,2);assert.ok(h.requests.every(r=>r.method==='GET'));
 assert.equal(h.els.payLink.hidden,true);assert.equal(h.els.result.hidden,false);assert.equal(h.api.pending(),null);
});
test('no POST on automatic retry; explicit recovery uses original existing order',async()=>{
 const h=harness([{data:{status:'pending',can_recover:true}},{data:{status:'checked'}},{data:{status:'pending',confirmation_url:payment.confirmation.confirmation_url}}]);
 await flush();assert.equal(h.requests.length,1);assert.equal(h.els.recover.hidden,false);
 await h.els.recover.onclick();assert.equal(h.requests[1].url,'/api/redirect-payment/'+code+'/resume');assert.equal(h.requests[1].method,'POST');assert.equal(h.requests[2].method,'GET');
});
test('request not received: explicit retry uses exact saved orderId, never creates a fresh code',async()=>{
 const h=harness([{status:404},{status:201,data:{}},{data:{status:'pending',confirmation_url:payment.confirmation.confirmation_url}}],true);
 await flush();assert.equal(h.requests.length,1);assert.equal(h.els.recover.hidden,false);
 await h.els.recover.onclick();assert.equal(h.requests[1].url,'/api/create-payment');assert.equal(JSON.parse(h.requests[1].body).orderId,code);assert.equal(h.requests[2].method,'GET');
});
test('modern mobile and desktop browsers use one hosted payment',()=>{
 for(const ua of ['iPhone Safari','iPhone CriOS','iPhone Telegram','iPad Safari','iPod Safari','Android Chrome']){
  assert.equal(helper(ua).api.hosted(),true,ua);
 }
 assert.equal(helper('Macintosh Safari',{platform:'MacIntel',maxTouchPoints:5}).api.hosted(),true);
 assert.equal(helper('Macintosh Safari',{platform:'MacIntel',maxTouchPoints:0}).api.hosted(),true);
 assert.equal(helper('Windows Chrome').api.hosted(),true);
 for(const file of ['index.html','p.html','miniapp.html'])assert.match(source(file),/HvostAndroidPayment\??\.hosted\(\)/);
});
test('iOS storage restrictions keep order pointer and exact snapshot in the original tab',()=>{
 const h=helper('iPhone Safari'),a=h.api,c=a.newCode('TG');
 h.window.localStorage.setItem=()=>{throw Error('storage restricted');};
 const body={orderId:c,confirmationMode:'redirect',customerPhone:'+79990000000',promoCode:'HV20',cartItems:[{variantId:1,qty:2}]};
 a.remember(c,'catalog',body);
 assert.equal(a.pending('catalog').code,c);
 assert.equal(a.snapshot(c).promoCode,'HV20');
 assert.equal(a.snapshot(c).cartItems[0].qty,2);
 a.external(c,{openLink(){throw Error('Telegram unavailable');}});
 assert.equal(h.navigations[0],'/pay.html?order='+c);
 a.clear(c);assert.equal(a.pending(),null);assert.equal(a.snapshot(c),null);
});
test('iOS fast return from bank checks only the same order, hides link after payment',async()=>{
 const h=harness([{data:{status:'pending',confirmation_url:payment.confirmation.confirmation_url}},{data:{status:'paid',paid:true,return_path:'/p/salon/lung?payment_return='+code}}],false,'iPhone Safari');
 await flush();assert.equal(h.els.payLink.hidden,false);
 h.els.payLink.onclick();h.events.focus();await flush();
 assert.equal(h.requests.length,2);
 assert.ok(h.requests.every(r=>r.method==='GET'&&r.url.endsWith(code)));
 assert.equal(h.els.payLink.hidden,true);assert.equal(h.els.result.hidden,false);
});
test('checkout scripts compile and the shared mobile hosted path has no iframe dependency',()=>{
 for(const file of ['index.html','miniapp.html','p.html','pay.html'])for(const match of source(file).matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi))if(match[1].trim())new vm.Script(match[1]);
 assert.match(source('index.html'),/!androidHosted && await prepareYooKassaWidget/);
 assert.match(source('miniapp.html'),/HvostAndroidPayment\?\.external/);
 assert.match(source('p.html'),/HvostAndroidPayment\.remember\(saved\.orderId,'qr',saved\.body\)/);
 assert.match(source('pay.html'),/name="referrer" content="no-referrer"/);
});

test('reservation expiry is calculated by the server and does not imply payment cancellation',()=>{
 const expired=redirectContinuation(order,payment,now+6*60000);
 assert.equal(expired.reservation_expired,true);
 assert.equal(expired.confirmation_url,null);
 assert.equal(expired.can_recover,false);
 assert.equal(expired.can_resume_existing,true);
 assert.equal(expired.retry_order_code,null);
 assert.equal(redirectContinuation(order,payment,now).reservation_expired,false);
 assert.equal(redirectContinuation({...order,status:'paid'},payment,now+6*60000).reservation_expired,false);
});
test('expired reservation remains unresolved until confirmed canceled or paid',async()=>{
 const h=harness([{data:{status:'pending',reservation_expired:true,can_recover:false}},{data:{status:'failed',return_path:'/p/salon/lung?payment_return='+code}}]);
 await flush();
 assert.equal(h.els.title.textContent,'Время резерва истекло');
 assert.equal(h.els.payLink.hidden,true);assert.equal(h.els.recover.hidden,true);
 assert.equal(h.els.result.hidden,true);assert.equal(h.api.pending().code,code);
 h.els.check.onclick();await flush();
 assert.equal(h.els.title.textContent,'Платёж отменён');
 assert.equal(h.els.result.hidden,false);assert.equal(h.api.pending(),null);
 assert.ok(h.requests.every(r=>r.method==='GET'));
});
for(const errorCode of ['ADVISOR_SELECTION_REQUIRED','PARTNER_POINT_MISMATCH','FIRST_PURCHASE_PROMO_INVALID','ORDER_TOTAL_CHANGED','AMBIGUOUS_VARIANT','SELF_ORDER_BONES_FORBIDDEN']){
 test('definitive '+errorCode+' and missing order allow editing without clearing basket',async()=>{
  const basket='basket-stays';
  const h=harness([{status:404},{status:409,data:{code:errorCode,error:'Проверьте данные заказа'}},{status:404}],true,'iPhone Safari',{
   body:{pointId:'salon',returnPath:'/p/salon/lung',promoCode:'HV20'},
   seed(h,body){
    h.localStorage.setItem('hm_qr_pending_v1:salon',JSON.stringify({orderId:code,body}));
    h.sessionStorage.setItem('hvost_qr_payment:/p/salon/lung',JSON.stringify({orderId:code,body}));
    h.localStorage.setItem('hm_qr_pending_v1:other',JSON.stringify({orderId:'another'}));
    h.localStorage.setItem('basket',basket);
   }});
  await flush();await h.els.recover.onclick();
  assert.deepEqual(h.requests.map(r=>r.method),['GET','POST','GET']);
  assert.equal(JSON.parse(h.requests[1].body).promoCode,'HV20');
  assert.equal(h.api.pending(),null);assert.equal(h.api.snapshot(code),null);
  assert.equal(h.localStorage.getItem('hm_qr_pending_v1:salon'),null);
  assert.equal(h.sessionStorage.getItem('hvost_qr_payment:/p/salon/lung'),null);
  assert.equal(h.localStorage.getItem('basket'),basket);
  assert.ok(h.localStorage.getItem('hm_qr_pending_v1:other'));
  assert.equal(h.els.result.href,'/p/salon/lung');assert.equal(h.els.result.hidden,false);
  assert.equal(h.els.recover.hidden,true);assert.equal(h.els.check.hidden,true);
 });
}
test('validation failure never removes another attempt or basket',async()=>{
 const h=harness([{status:404},{status:409,data:{code:'PARTNER_POINT_MISMATCH'}},{status:404}],true,'Android Chrome',{
  body:{pointId:'salon',returnPath:'/p/salon/lung'},seed(h){h.localStorage.setItem('hm_qr_pending_v1:salon',JSON.stringify({orderId:'newer'}));}
 });
 await flush();await h.els.recover.onclick();
 assert.equal(JSON.parse(h.localStorage.getItem('hm_qr_pending_v1:salon')).orderId,'newer');
});
test('a validation error cannot discard an existing or paid order',async()=>{
 const h=harness([{status:404},{status:409,data:{code:'PARTNER_POINT_MISMATCH'}},{data:{status:'pending',confirmation_url:payment.confirmation.confirmation_url}}],true);
 await flush();await h.els.recover.onclick();
 assert.equal(h.requests.length,3);
 assert.equal(h.api.pending().code,code);assert.equal(h.els.payLink.hidden,false);
});
test('temporary or ambiguous failures preserve the original checkout',async()=>{
 for(const response of [{status:503,data:{code:'PAYMENT_NOT_CONFIGURED'}},{status:409,data:{code:'PAYMENT_RETRY_MISMATCH'}},{error:'lost response'}]){
  const h=harness([{status:404},response,{status:404}],true);
  await flush();await h.els.recover.onclick();
  assert.equal(h.api.pending().code,code);assert.ok(h.api.snapshot(code));
  assert.equal(h.els.result.hidden,true);assert.equal(h.els.recover.hidden,false);
  assert.deepEqual(h.requests.map(r=>r.method),['GET','POST','GET']);
 }
});
test('missing order in another browser advises returning to original tab without a POST',async()=>{
 const h=harness([{status:404},{status:404}],false,'iPhone Safari');
 await flush();
 assert.match(h.els.message.textContent,/Вернитесь туда/);
 assert.equal(h.els.recover.hidden,true);
 h.els.check.onclick();await flush();
 assert.ok(h.requests.every(r=>r.method==='GET'));
 assert.equal(h.api.pending().code,code);
});
test('bank return and reconnect during in-flight status check queue exactly one read-only check',async()=>{
 let release;
 const gate=new Promise(resolve=>{release=resolve;});
 const h=harness([{wait:gate,data:{status:'pending',confirmation_url:payment.confirmation.confirmation_url}},{data:{status:'paid',paid:true,return_path:'/p/salon/lung?payment_return='+code}}],false,'iPhone Safari');
 assert.equal(h.requests.length,1);
 h.events.pageshow({persisted:true});h.events.online();h.events.online();
 assert.equal(h.requests.length,1);
 release();await flush();await flush();
 assert.equal(h.requests.length,2);
 assert.ok(h.requests.every(r=>r.method==='GET'));
 assert.equal(h.els.payLink.hidden,true);assert.equal(h.els.result.hidden,false);
});
test('unconfirmed Telegram checkout prefers original tab instead of losing retry snapshot',()=>{
 const mini=source('miniapp.html');
 assert.match(mini,/originalNeeded=!!window\.HvostAndroidPayment\?\.snapshot\(code\)&&publicNumber===code/);
 assert.match(mini,/originalNeeded\?'<a class="btn btn-gold" href="/);
 assert.match(mini,/Открыть оплату в браузере/);
});


test('server supplies the actual UTC deadline only for attached pending payments',()=>{
 const timing=paymentTiming(order,now);
 assert.equal(timing.server_now_ms,now);
 assert.equal(timing.payment_deadline_ms,now+5*60000);
 const resumed=redirectContinuation(order,payment,now+3*60000);
 assert.equal(resumed.payment_deadline_ms,timing.payment_deadline_ms);
 assert.equal(resumed.server_now_ms,now+3*60000);
 for(const o of [{...order,status:'paid'},{...order,status:'failed'},{...order,reservation_status:'released'},{...order,yookassa_payment_id:null},{...order,reservation_expires_at:null}]){
  assert.equal(paymentTiming(o,now).payment_deadline_ms,null);
 }
});
function fakeClock(){
 let current=1234567890,next=0,jobs=new Map();
 return {now:()=>current,monotonic:()=>current,
  schedule(fn){const id=++next;jobs.set(id,fn);return id;},cancel(id){jobs.delete(id);},
  advance(ms){current+=ms;const ready=[...jobs.values()];jobs.clear();for(const run of ready)run();},
  pending:()=>jobs.size};
}
test('countdown uses server offset, resumes after sleeping, never resets on ticks and stops at zero',()=>{
 const clock=fakeClock(),window={};
 vm.runInNewContext(source('payment-countdown.js'),{window});
 const timer=window.HvostPaymentCountdown.create(clock),seen=[];let expired=0;
 assert.equal(timer.start({server_now_ms:now,payment_deadline_ms:null},()=>{}),false);
 assert.equal(clock.pending(),0);
 assert.equal(timer.start({server_now_ms:now,payment_deadline_ms:now+300000},(s,label)=>seen.push(label),()=>expired++),true);
 assert.deepEqual(seen,['05:00']);
 clock.advance(241000);
 assert.equal(seen.at(-1),'00:59');
 clock.advance(59000);
 assert.equal(seen.at(-1),'00:00');assert.equal(expired,1);assert.equal(clock.pending(),0);
 timer.refresh();assert.equal(expired,1);
 timer.start({server_now_ms:now+240000,payment_deadline_ms:now+300000},(s,label)=>seen.push(label),()=>expired++);
 assert.equal(seen.at(-1),'01:00');
 timer.stop();assert.equal(clock.pending(),0);
});
test('visible handoff countdown hides expired bank link and checks same order exactly once',async()=>{
 const clock=fakeClock();
 const pending={status:'pending',confirmation_url:payment.confirmation.confirmation_url,server_now_ms:now,payment_deadline_ms:now+5000,return_path:'/p/salon/lung?payment_return='+code};
 const h=harness([{data:pending},{data:{...pending,server_now_ms:now+5000,reservation_expired:true,confirmation_url:null}},{data:{status:'paid',paid:true,return_path:pending.return_path}}],false,'iPhone Safari',{clock});
 await flush();assert.equal(h.els.paymentCountdown.hidden,false);assert.equal(h.els.paymentCountdownValue.textContent,'00:05');
 assert.equal(h.els.paymentExpiredHint.hidden,true);
 clock.advance(1000);assert.equal(h.els.paymentCountdownValue.textContent,'00:04');assert.equal(h.requests.length,1);
 clock.advance(4000);await flush();assert.equal(h.els.paymentCountdownValue.textContent,'00:00');
 assert.equal(h.els.paymentExpiredHint.hidden,false);assert.equal(h.els.retry.hidden,false);
 assert.equal(h.els.payLink.hidden,true);assert.equal(h.els.recover.hidden,true);assert.equal(h.els.result.hidden,true);
 assert.equal(h.api.pending().code,code);assert.equal(h.requests.length,2);assert.equal(clock.pending(),0);
 h.els.check.onclick();await flush();assert.equal(h.requests.length,3);
 assert.ok(h.requests.every(r=>r.method==='GET'&&r.url.endsWith(code)));
 assert.equal(h.els.paymentCountdown.hidden,true);assert.equal(h.els.result.hidden,false);assert.equal(h.api.pending(),null);
 assert.equal(h.els.paymentExpiredHint.hidden,true);
});
test('reopened payment gets remaining time, missing or terminal deadline never starts timer',async()=>{
 const clock=fakeClock();
 const h=harness([{data:{status:'pending',confirmation_url:payment.confirmation.confirmation_url,server_now_ms:now+240000,payment_deadline_ms:now+300000}},{data:{status:'failed',return_path:'/p/salon/lung?payment_return='+code}}],false,'Android Chrome',{clock});
 await flush();assert.equal(h.els.paymentCountdownValue.textContent,'01:00');
 h.events.pagehide();assert.equal(clock.pending(),0);
 h.events.pageshow({persisted:true});await flush();assert.equal(h.els.paymentCountdown.hidden,true);
 assert.equal(clock.pending(),0);
 const missing=harness([{data:{status:'pending',can_recover:true}}],false,'Android Chrome',{clock});
 await flush();assert.equal(missing.els.paymentCountdown.hidden,true);assert.equal(clock.pending(),0);
 assert.equal(missing.els.paymentExpiredHint.hidden,true);
});
test('desktop embedded widget and hosted screen share the same server-based timer',()=>{
 assert.match(source('pay.html'),/id="paymentCountdown"[^>]*role="timer"/);
 assert.match(source('index.html'),/id="catalog-payment-countdown"[^>]*role="timer"/);
 assert.match(source('index.html'),/catalogPaymentCountdown\.start\(data/);
 assert.match(source('index.html'),/id="payment-status-recheck"/);
 assert.match(source('index.html'),/function closeModal\(\) \{\s*stopCatalogPaymentCountdown\(\)/);
 for(const file of ['index.html','pay.html'])assert.match(source(file),/\/payment-countdown\.js/);
});

test('valid existing bank link remains usable during a status check and temporary network failure',async()=>{
 const clock=fakeClock();let release;
 const gate=new Promise(resolve=>{release=resolve;});
 const pending={status:'pending',confirmation_url:payment.confirmation.confirmation_url,server_now_ms:now,payment_deadline_ms:now+300000,return_path:'/p/salon/lung?payment_return='+code};
 const h=harness([{data:pending},{wait:gate,error:'offline'},{data:{status:'paid',paid:true,return_path:pending.return_path}}],false,'iPhone Safari',{clock});
 await flush();
 assert.equal(h.els.payLink.hidden,false);assert.equal(h.els.bankTab.href,pending.confirmation_url);
 h.els.check.onclick();await flush();
 assert.equal(h.els.payLink.hidden,false);assert.equal(h.els.check.disabled,true);
 const count=h.requests.length;h.els.payLink.onclick({preventDefault(){assert.fail('valid navigation blocked');}});
 assert.equal(h.requests.length,count);
 release();await flush();await flush();
 assert.equal(h.els.payLink.hidden,false);assert.equal(h.els.copyBank.hidden,false);
 assert.equal(h.els.check.disabled,false);assert.match(h.els.message.textContent,/ранее полученную ссылку/);
 await h.els.copyBank.onclick();
 assert.equal(h.els.bankCopyValue.value,pending.confirmation_url);
 h.els.check.onclick();await flush();
 for(const id of ['payLink','bankTab','copyBank','bankCopyValue'])assert.equal(h.els[id].hidden,true);
 assert.equal(h.els.payLink.href,'');assert.equal(h.els.bankCopyValue.value,'');
 assert.ok(h.requests.every(r=>r.method==='GET'));
});
test('provider read outage preserves only the same active deadline; mismatch revokes all navigation',async()=>{
 const clock=fakeClock();
 const pending={status:'pending',confirmation_url:payment.confirmation.confirmation_url,server_now_ms:now,payment_deadline_ms:now+300000};
 const h=harness([{data:pending},{data:{...pending,confirmation_url:null,continuation_error:'provider_unavailable'}},{data:{...pending,confirmation_url:null,continuation_error:'payment_mismatch'}}],false,'Android Chrome',{clock});
 await flush();h.els.check.onclick();await flush();
 assert.equal(h.els.payLink.hidden,false);
 h.els.check.onclick();await flush();
 assert.equal(h.els.payLink.hidden,true);assert.equal(h.els.bankTab.hidden,true);assert.equal(h.els.copyBank.hidden,true);
 let prevented=false;h.els.payLink.onclick({preventDefault(){prevented=true;}});
 assert.equal(prevented,true);assert.ok(h.requests.every(r=>r.method==='GET'));
});
test('expired or missing order clears every bank link and copied value',async()=>{
 const clock=fakeClock();
 const pending={status:'pending',confirmation_url:payment.confirmation.confirmation_url,server_now_ms:now,payment_deadline_ms:now+5000};
 const h=harness([{data:pending},{status:404}],false,'iPhone Safari',{clock});
 await flush();await h.els.copyBank.onclick();assert.equal(h.els.bankCopyValue.hidden,false);
 clock.advance(5000);await flush();
 for(const id of ['payLink','bankTab','copyBank','bankCopyValue'])assert.equal(h.els[id].hidden,true);
 assert.equal(h.els.bankCopyValue.value,'');assert.equal(h.els.bankTab.href,'');
 assert.ok(h.requests.every(r=>r.method==='GET'));
});
test('server reports only actual active pending link failures, not ordinary cancellation or missing order',()=>{
 const good=redirectContinuation(order,payment,now);
 assert.equal(hostedContinuationIssue(order,payment,good,null,now),null);
 assert.equal(hostedContinuationIssue(order,null,{},'provider_unavailable',now),'provider_unavailable');
 assert.equal(hostedContinuationIssue(order,null,{},'payment_mismatch',now),'payment_mismatch');
 assert.equal(hostedContinuationIssue(order,{...payment,confirmation:null},{},null,now),'confirmation_missing');
 for(const o of [{...order,status:'paid'},{...order,reservation_status:'released'},{...order,yookassa_payment_id:null},{...order,order_code:'TG-1795194600000'}])
   assert.equal(hostedContinuationIssue(o,null,{},'provider_unavailable',now),null);
 assert.equal(hostedContinuationIssue(order,{...payment,status:'canceled'},{},null,now),null);
});
test('hosted payment diagnostics are bounded, fixed labels, and single-flight Telegram notifications',async()=>{
 let time=now;let release;
 const notices=[],logs=[];
 const d=createHostedPaymentDiagnostics({now:()=>time,notify:msg=>{notices.push(msg);return new Promise(resolve=>{release=resolve;});},log:msg=>logs.push(msg)});
 assert.equal(d.record('customer phone or bank URL'),false);
 d.record('provider_unavailable');
 for(let i=0;i<1000;i++)d.record('confirmation_missing');
 await flush();assert.equal(notices.length,1);assert.equal(logs.length,1);
 time+=COOLDOWN_MS+1;d.record('payment_mismatch');assert.equal(notices.length,1);
 release({ok:true});await flush();
 d.record('payment_mismatch');await flush();assert.equal(notices.length,2);
 release({ok:false});await flush();
 const s=d.snapshot();assert.equal(s.counts.confirmation_missing,1000);assert.equal(s.alerts_delivered,1);
 assert.equal(s.alert_attempts,2);assert.equal(Object.keys(s.counts).length,4);
 assert.doesNotMatch(JSON.stringify(s),/customer phone|bank URL|https:/);
});

test('Checkout uses one prominent concise VPN notice per visible screen and keeps payment safety guidance',()=>{
 const notice=/⚠️ Если оплата не проходит, отключите VPN и попробуйте ещё раз\./;
 for(const file of ['index.html','p.html','miniapp.html']){
   const html=source(file);
   assert.match(html,notice,file);
   const banners=html.match(/<p(?: id="[^"]+")? class="checkout-vpn-notice"[^>]*>⚠️ Если оплата не проходит, отключите VPN и попробуйте ещё раз\.<\/p>/g)||[];
   assert.equal(banners.length,{'index.html':3,'p.html':4,'miniapp.html':2}[file],file);
   for(const banner of banners)assert.match(banner,/font-size:18px;font-weight:750/,file);
   assert.doesNotMatch(html,/Если включён VPN, попробуйте временно отключить его/,file);
 }
 const site=source('index.html');
 for(const id of ['checkout-next-btn','pay-btn','payment-result-retry']){
   assert.match(site,new RegExp('попробуйте ещё раз\\.</p>\\s*<button[^>]*id="'+id+'"'));
 }
 const pay=source('pay.html');
 assert.equal((pay.match(/id="vpnNotice"/g)||[]).length,1);
 assert.ok(pay.includes("<p id=\"vpnNotice\" class=\"checkout-vpn-notice\"><span>⚠️ Если оплата не проходит,</span> <span>отключите VPN и попробуйте ещё раз.</span></p>"));
 assert.match(pay,/\.checkout-vpn-notice\{[^}]*font-size:clamp\([^;]+;font-weight:750;/);
 assert.match(pay,/\.checkout-vpn-notice span\{display:block\}/);
 assert.doesNotMatch(pay,/Если включён VPN, попробуйте временно отключить его/);
 assert.doesNotMatch(source('payment-handoff.js'),/Если включён VPN, попробуйте временно отключить его/);
 for(const file of ['miniapp-reliability.js','max-miniapp.js','purchase-guide.html']){
   assert.match(source(file),/Если включён VPN, попробуйте временно отключить его, если это безопасно, или сменить сеть\./,file);
 }
 for(const file of ['index.html','p.html','pay.html','miniapp.html','purchase-guide.html']){
   assert.match(source(file),/Если оплата уже начата, сначала проверьте статус этого же заказа\./,file);
 }
 for(const file of ['../scripts/build-emergency-payment.cjs','../deploya/qr-gateway/router.js']){
   assert.match(fs.readFileSync(path.join(__dirname,file),'utf8'),/Если включён VPN, попробуйте временно отключить его/);
 }
 assert.match(source('max-miniapp.html'),/max-miniapp\.js\?v=20261212-vpn/);
 assert.match(source('miniapp.html'),/miniapp-reliability\.js\?v=20261212-vpn/);
 assert.match(source('pay.html'),/payment-handoff\.js\?v=20261228-benefit-choice/);
});


test('server-rendered seed uses same bank link without mandatory additional status read',async()=>{
 const seed={status:'pending',paid:false,order_code:code,confirmation_url:payment.confirmation.confirmation_url,
   amount:850,server_now_ms:now,payment_deadline_ms:now+300000,return_path:'/p/salon/lung?payment_return='+code};
 const clock=fakeClock();
 const h=harness([],false,'iPhone Safari',{serverSeed:seed,clock});
 await flush();assert.equal(h.requests.length,0);assert.equal(h.els.payLink.hidden,false);
 assert.equal(h.els.bankTab.href,seed.confirmation_url);
 assert.equal(h.els.emergencyLink.hidden,true);
 assert.equal(h.els.paymentCountdownValue.textContent,'05:00');
 h.events.pagehide();assert.equal(clock.pending(),0);
});
test('native direct cache requires same attached payment and original deadline',()=>{
 const {createHostedDirectCache,renderHandoff,renderDirectPage,directUrl}=require('./hosted-direct-payment');
 let t=now;const c=createHostedDirectCache({now:()=>t,limit:2});
 const seed=c.remember(order,payment);assert.ok(seed);
 assert.equal(c.get(order).confirmation_url,payment.confirmation.confirmation_url);
 assert.equal(c.get({...order,yookassa_payment_id:'pay-other'}),null);
 assert.ok(c.remember(order,payment));
 assert.equal(c.get({...order,reservation_expires_at:'2026-11-24 12:06:00'}),null);
 for(const p of [{...payment,paid:true},{...payment,status:'succeeded'},{...payment,confirmation:{type:'redirect',confirmation_url:'https://yookassa.ru.evil.invalid/x'}}])assert.equal(c.remember(order,p),null);
 assert.equal(directUrl('https://user@yookassa.ru/pay'),null);
 assert.equal(directUrl('http://yookassa.ru/pay'),null);
 assert.ok(c.remember(order,payment));
 const html=renderHandoff(source('pay.html'),code,seed);
 assert.match(html,/id="payLink" class="btn primary" href="https:\/\/yookassa\.ru\/pay\/one"/);
 assert.match(html,/id="bankTab" class="btn secondary" href="https:\/\/yookassa\.ru\/pay\/one"/);
 assert.match(html,/id="emergencyLink" class="btn tertiary" hidden/);
 assert.match(renderDirectPage(code,seed),/href="https:\/\/yookassa\.ru\/pay\/one"/);
 assert.doesNotMatch(renderDirectPage(code,null),/href="https:\/\/yookassa\.ru\/pay\/one"/);
 t+=300001;assert.equal(c.get(order),null);assert.equal(c.snapshot().active,0);
 assert.doesNotMatch(JSON.stringify(c.snapshot()),/https:|pay-one|abcdef/);
});
test('emergency action from an active checkout preserves the original order',()=>{
 const h=helper('iPhone Safari');let blocked=false;
 h.api.remember(code,'qr',{orderId:code,confirmationMode:'redirect'});
 assert.equal(h.api.allowEmergency({preventDefault(){blocked=true;}},false),false);
 assert.equal(blocked,true);assert.equal(h.navigations[0],'/pay.html?order='+code);
 h.api.clear(code);assert.equal(h.api.allowEmergency({preventDefault(){assert.fail('unexpected block');}},false),true);
 assert.equal(h.api.allowEmergency({preventDefault(){}},true),false);
});

test('fallback payment labels explain when to use the smaller button',()=>{
 const html=source('pay.html');
 assert.match(html,/id="bankTab"[^>]*><small>Если основная кнопка не сработала<\/small>Открыть оплату в новой вкладке/);
 assert.match(html,/Экстренная оплата при сбое сайта/);
 assert.doesNotMatch(html,/ЮKassa напрямую/);
 const {renderHandoff}=require('./hosted-direct-payment');
 assert.match(renderHandoff(html,code,null),/Если оплата не открывается<\/small>Открыть запасную страницу оплаты/);
});


test('retry checkout preserves server-owned purchase and uses one successor per canceled order',()=>{
 const failed={...order,status:'failed',reservation_status:'released',customer_phone:'+79990000000',
   pickup_point:'Salon',point_id:'salon',partner_id:9,promo_code:'HV15',bones_used:0,fulfillment_type:'pickup'};
 const next=retryPaymentCode(failed);
 assert.match(next,/^TG-\d{13}-[a-f0-9]{16}$/);assert.notEqual(next,code);assert.equal(retryPaymentCode(failed),next);
 assert.equal(retryPaymentCode(order),null);assert.equal(retryPaymentCode({...failed,status:'paid'}),null);
 assert.equal(retryPaymentCode({...failed,yookassa_payment_id:null}),null);
 const body=retryCheckoutBody(failed,[{variant_id:8,qty:1,is_custom:0}]);
 assert.equal(body.orderId,next);assert.equal(body.amount,850);assert.equal(body.partnerId,9);assert.equal(body.promoCode,'HV15');
 assert.deepEqual(body.cartItems,[{variantId:8,qty:1}]);assert.equal(body.returnPath,'/p/salon/lung');
 assert.equal(retryCheckoutBody(failed,[{variant_id:8,qty:1,is_custom:1}]),null);
 const miniCode=code.replace(/^TG-/,'TMA-');
 assert.match(retryPaymentCode({...failed,order_code:miniCode,payment_return_url:'https://example.test/miniapp.html?payment_return='+miniCode}),/^TMA-\d{13}-[a-f0-9]{16}$/);
});
test('expired payment has a user-triggered resume without creating another order',async()=>{
 const clock=fakeClock();
 const h=harness([{data:{status:'pending',reservation_expired:true}},{data:{status:'checked'}},{data:{status:'pending',confirmation_url:payment.confirmation.confirmation_url,server_now_ms:now,payment_deadline_ms:now+900000}}],false,'iPhone Safari',{clock});
 await flush();assert.equal(h.els.retry.hidden,false);assert.equal(h.requests.length,1);
 assert.equal(h.els.paymentExpiredHint.hidden,false);
 await h.els.retry.onclick();assert.deepEqual(h.requests.map(r=>r.method),['GET','POST','GET']);
 assert.equal(h.requests[1].url,'/api/redirect-payment/'+code+'/resume');assert.equal(h.els.payLink.hidden,false);
 assert.equal(h.els.paymentCountdownValue.textContent,'15:00');
 assert.equal(h.els.paymentExpiredHint.hidden,true);assert.equal(h.els.retry.hidden,true);
 h.events.pagehide();assert.equal(clock.pending(),0);
});
test('confirmed cancellation retries once and transfers the pointer to a deterministic successor',async()=>{
 const target=retryPaymentCode({...order,status:'failed',reservation_status:'released'});
 const h=harness([{data:{status:'failed',retry_order_code:target,return_path:'/p/salon/lung?payment_return='+code}},{status:201,data:{}}],true,'iPhone Safari',{
   body:{pointId:'salon',returnPath:'/p/salon/lung',promoCode:'HV15'},seed(h,body){
     h.localStorage.setItem('hm_qr_pending_v1:salon',JSON.stringify({orderId:code,body}));
   }
 });
 await flush();assert.equal(h.requests.length,1);assert.equal(h.els.retry.hidden,false);
 await Promise.all([h.els.retry.onclick(),h.els.retry.onclick()]);
 assert.deepEqual(h.requests.map(r=>r.method),['GET','POST']);assert.equal(h.requests[1].url,'/api/redirect-payment/'+code+'/retry');
 assert.deepEqual(h.navigations,['/pay.html?order='+target]);assert.equal(h.api.pending().code,target);
 assert.equal(h.api.snapshot(target).promoCode,'HV15');assert.equal(JSON.parse(h.localStorage.getItem('hm_qr_pending_v1:salon')).orderId,target);
});
test('already created successor opens without a second creation request',async()=>{
 const target=retryPaymentCode({...order,status:'failed',reservation_status:'released'});
 const h=harness([{data:{status:'failed',retry_order_code:target,retry_created:true,return_path:'/p/salon/lung?payment_return='+code}}]);
 await flush();assert.equal(h.els.result.hidden,true);
 await h.els.retry.onclick();assert.deepEqual(h.requests.map(r=>r.method),['GET']);assert.deepEqual(h.navigations,['/pay.html?order='+target]);
});
test('ambiguous retry does not expose a new manual checkout or discard the old pointer',async()=>{
 const target=retryPaymentCode({...order,status:'failed',reservation_status:'released'});
 const h=harness([{data:{status:'failed',retry_order_code:target,return_path:'/p/salon/lung?payment_return='+code}},{error:'lost response'}],true);
 await flush();await h.els.retry.onclick();assert.equal(h.els.result.hidden,true);assert.equal(h.api.pending().code,code);
 assert.deepEqual(h.navigations,[]);assert.equal(h.els.retry.hidden,false);
});
test('active payment window is fifteen minutes; initial reservation policy stays separate',()=>{
 const src=fs.readFileSync(path.join(__dirname,'routes-payment.js'),'utf8');
 assert.match(src,/const PAYMENT_ACTIVE_RESERVATION_MINUTES = 15;/);
 assert.match(src,/payment.status!=='canceled'\|\|payment.paid===true/);
 assert.match(src,/reservation_status='active' AND yookassa_payment_id=\? AND reservation_expires_at<=datetime\('now'\)/);
});

test('definitive retry validation error returns to the editable purchase, not the old result loop',async()=>{
 const target=retryPaymentCode({...order,status:'failed',reservation_status:'released'});
 const h=harness([{data:{status:'failed',retry_order_code:target,return_path:'/p/salon/lung?payment_return='+code}},{status:409,data:{code:'ORDER_TOTAL_CHANGED'}},{status:404}],true,'iPhone Safari',{
   body:{pointId:'salon',returnPath:'/p/salon/lung'},seed(h,body){h.localStorage.setItem('hm_qr_pending_v1:salon',JSON.stringify({orderId:code,body}));}
 });
 await flush();await h.els.retry.onclick();
 assert.equal(h.els.result.hidden,false);assert.equal(h.els.result.href,'/p/salon/lung');
 assert.equal(h.els.retry.hidden,true);assert.equal(h.api.pending(),null);
 assert.equal(h.localStorage.getItem('hm_qr_pending_v1:salon'),null);
});

test('VPN notice is hidden after confirmed payment and shown for pending and canceled orders',async()=>{
 const h=harness([{data:{status:'pending',confirmation_url:payment.confirmation.confirmation_url}},{data:{status:'paid',paid:true,return_path:'/p/salon/lung?payment_return='+code}}]);
 await flush();assert.equal(h.els.vpnNotice.hidden,false);
 h.els.check.onclick();await flush();assert.equal(h.els.vpnNotice.hidden,true);
});

test('saved order list survives closing all tabs, keeps distinct orders, and excludes personal data and payment URLs',()=>{
 const first=helper('iPhone Safari'),a=first.api,c=a.newCode('TG'),d=a.newCode('TMA');
 a.remember(c,'catalog',{orderId:c,confirmationMode:'redirect',amount:90,customerPhone:'+79990000000',customerName:'Private',deliveryAddress:'Private street'});
 a.note(c,{display_number:'ХМ-00197',amount:90,confirmation_url:'https://bank.invalid/secret'});
 a.remember(d,'miniapp',{orderId:d,confirmationMode:'redirect',amount:360});
 const reopened=helper('iPhone Safari',{}, {localStorage:first.localStorage});
 assert.equal(reopened.api.snapshot(c),null);
 assert.deepEqual(Array.from(reopened.api.orders(),v=>v.code).sort(),[c,d].sort());
 const receipt=reopened.api.orders().find(v=>v.code===c);
 assert.equal(receipt.display_number,'ХМ-00197');assert.equal(receipt.amount,90);
 assert.equal(reopened.api.pending('catalog').code,c);
 assert.equal(reopened.api.pending('miniapp').code,d);
 const raw=first.localStorage.values().join('');
 assert.doesNotMatch(raw,/79990000000|Private|bank\.invalid|confirmation_url|cartItems/);
 reopened.api.note(c,{status:'paid',paid:true});
 assert.equal(first.api.orders().length,1);assert.equal(first.api.pending().code,d);
 reopened.api.clear(d);assert.equal(first.api.pending(),null);
});
test('legacy saved order remains visible and expired or malformed records never appear',()=>{
 const h=helper(),key='hm_android_payment_v1',c=h.api.newCode('TG');
 h.localStorage.setItem(key,JSON.stringify({code:c,flow:'catalog',at:Date.now()}));
 assert.equal(h.api.orders()[0].code,c);
 const old=h.api.newCode('TMA');
 h.localStorage.setItem(key+':saved:'+old,JSON.stringify({code:old,flow:'miniapp',at:Date.now()-25*60*60*1000}));
 h.localStorage.setItem(key+':saved:bad',JSON.stringify({code:'javascript:bad',flow:'qr',at:Date.now()}));
 assert.equal(h.api.orders().length,1);
 assert.equal(h.localStorage.getItem(key+':saved:'+old),null);
 assert.equal(h.localStorage.getItem(key+':saved:bad'),null);
});
test('verified hosted status remembers the existing order in a different browser and retry preserves other saved orders',()=>{
 const h=helper(),a=h.api,other=a.newCode('TMA'),next=retryPaymentCode({...order,status:'failed',reservation_status:'released'});
 a.note(code,{status:'pending',return_path:'/p/salon/lung?payment_return='+code,display_number:'ХМ-00017',amount:850});
 assert.equal(a.pending('qr').code,code);
 a.remember(other,'miniapp');
 a.note(code,{status:'failed',retry_order_code:next,return_path:'/p/salon/lung?payment_return='+code});
 assert.equal(a.orders().find(v=>v.code===code).retryable,true);
 a.followRetry(code,next,'/p/salon/lung?payment_return='+code);
 assert.deepEqual(Array.from(a.orders(),v=>v.code).sort(),[next,other].sort());
 assert.equal(a.orders().find(v=>v.code===next).amount,850);
 assert.equal(a.orders().find(v=>v.code===next).display_number,undefined);
 assert.deepEqual(h.navigations,['/pay.html?order='+next]);
});
test('order button is local-only, survives navigation, and opens an exact saved capability',()=>{
 const events={},windowEvents={},elements=[];
 function element(tag){
   return {tagName:tag,children:[],style:{},hidden:false,textContent:'',open:false,
     appendChild(node){this.children.push(node);elements.push(node);},setAttribute(k,v){this[k]=v;},
     querySelector(selector){return selector==='[data-hm-pending-count]'?this.badge:null;},
     addEventListener(name,fn){this[name]=fn;},showModal(){this.open=true;},remove(){this.open=false;}};
 }
 const button=element('button');button.badge=element('span');
 const document={body:element('body'),querySelectorAll:()=>[button],addEventListener:(name,fn)=>events[name]=fn,
   createElement:element,getElementById:id=>elements.find(x=>x.id===id)||null};
 const h=helper('iPhone Safari',{}, {document,addEventListener:(name,fn)=>windowEvents[name]=fn});
 assert.equal(button.hidden,true);
 const c=h.api.newCode('TG');h.api.remember(c,'catalog',{orderId:c,amount:90});
 assert.equal(button.hidden,false);assert.equal(button.badge.textContent,'1');
 events.click({target:{closest:()=>button},preventDefault(){}});
 const dialog=elements.find(x=>x.id==='hmPendingOrdersDialog');
 assert.ok(dialog&&dialog.open);assert.ok(elements.find(x=>x.tagName==='a'&&x.href==='/pay.html?order='+c));
 assert.deepEqual(h.navigations,[]);
 h.api.clear(c);windowEvents.pageshow();assert.equal(button.hidden,true);
});
test('storefront, QR and miniapp expose the same saved-order control and updated assets',()=>{
 for(const file of ['index.html','p.html','miniapp.html']){
   assert.match(source(file),/data-hm-pending-orders[^>]*aria-haspopup="dialog"/,file);
   assert.match(source(file),/android-payment\.js\?v=20261224-delete-orders/,file);
 }
 assert.match(source('index.html'),/Продолжить неоплаченный заказ/);
});

test('expired payment hint follows the timer and precedes the VPN warning',()=>{
 const html=source('pay.html');
 assert.ok(html.includes("<p id=\"paymentExpiredHint\" class=\"payment-expired-hint\" hidden>Время на оплату истекло — нажмите «Продолжить этот платёж».</p>"));
 assert.match(html,/id="paymentCountdown"[^>]*>[^\n]*<\/div>\s*<p id="paymentExpiredHint"[^>]*hidden>[^<]+<\/p>\s*<p id="vpnNotice"/);
});
test('failed status check hides expired hint when retry is no longer available',async()=>{
 const h=harness([{data:{status:'pending',reservation_expired:true}},{status:503,data:{}}]);
 await flush();assert.equal(h.els.paymentExpiredHint.hidden,false);
 h.els.check.onclick();await flush();
 assert.equal(h.els.paymentExpiredHint.hidden,true);assert.equal(h.els.retry.hidden,true);
 assert.deepEqual(h.requests.map(r=>r.method),['GET','GET']);
});


test('missing saved order changes retry label; explicit local dismissal clears only this order and matching QR snapshots',()=>{
 const h=helper('iPhone Safari'),a=h.api,c=a.newCode('TG'),d=a.newCode('TMA');
 const body={orderId:c,confirmationMode:'redirect',cartItems:[{variantId:1,qty:1}]};
 a.remember(c,'qr',body);a.note(c,{status:'failed',retry_order_code:d,display_number:'ХМ-00200',amount:250});
 a.remember(d,'miniapp');
 h.localStorage.setItem('hm_qr_pending_v1:old',JSON.stringify({orderId:c,body}));
 h.localStorage.setItem('hm_qr_pending_v1:other',JSON.stringify({orderId:d}));
 h.sessionStorage.setItem('hvost_qr_payment:/p/old/item',JSON.stringify({orderId:c}));
 h.localStorage.setItem('basket','keep');
 assert.equal(a.canDiscard(c),false); // legacy retry hint is not proof of no successor
 a.markMissing(c);
 let saved=a.orders().find(v=>v.code===c);
 assert.equal(saved.missing,true);assert.equal(saved.retryable,undefined);
 assert.ok(a.snapshot(c));assert.equal(a.discard(c,false),false);
 assert.equal(a.discard(c,true),true);
 assert.deepEqual(Array.from(a.orders(),v=>v.code),[d]);
 assert.equal(h.localStorage.getItem('hm_qr_pending_v1:old'),null);
 assert.ok(h.localStorage.getItem('hm_qr_pending_v1:other'));
 assert.equal(h.sessionStorage.getItem('hvost_qr_payment:/p/old/item'),null);
 assert.equal(h.localStorage.getItem('basket'),'keep');assert.equal(a.snapshot(c),null);
 assert.equal(a.wasDismissed(c),true);
 a.remember(c,'qr',body);a.note(c,{status:'pending',return_path:'/p/old/item?payment_return='+c});
 assert.deepEqual(Array.from(a.orders(),v=>v.code),[d]);
 assert.equal(a.discard(d,true),false);
});
test('404 without a tab snapshot offers dismissal, preserves order without confirmation, never sends a POST',async()=>{
 let confirm=false,calls=0;
 const h=harness([{status:404}],false,'iPhone Safari',{confirm:()=>{calls++;return confirm;},seed(h){
   h.api.note(code,{status:'failed',retry_order_code:retryPaymentCode({...order,status:'failed',reservation_status:'released'}),display_number:'ХМ-00200',amount:250});
 }});
 await flush();
 assert.equal(h.els.dismissOrder.hidden,false);assert.equal(h.els.retry.hidden,true);
 assert.equal(h.api.pending().missing,true);assert.equal(h.els.emergencyHelp.hidden,true);
 h.els.dismissOrder.onclick();assert.equal(h.api.pending().code,code);
 confirm=true;h.els.dismissOrder.onclick();
 assert.equal(calls,2);assert.equal(h.api.pending(),null);
 assert.equal(h.els.title.textContent,'Заказ убран из списка');
 assert.equal(h.els.result.hidden,false);assert.equal(h.els.result.href,'/');
 assert.deepEqual(h.requests.map(r=>r.method),['GET']);
});
test('network failure and active payment do not permit dismissal; canceled retry can be dismissed only with no known successor',async()=>{
 const h=harness([{status:503},{data:{status:'pending',confirmation_url:payment.confirmation.confirmation_url}},{data:{status:'failed',retry_order_code:retryPaymentCode({...order,status:'failed',reservation_status:'released'}),retry_created:false}}],false,'iPhone Safari',{confirm:()=>true});
 await flush();assert.equal(h.els.dismissOrder.hidden,true);assert.equal(h.api.discard(code,true),false);
 h.els.check.onclick();await flush();assert.equal(h.els.dismissOrder.hidden,true);assert.equal(h.api.discard(code,true),false);
 h.els.check.onclick();await flush();assert.equal(h.els.dismissOrder.hidden,false);
 h.els.dismissOrder.onclick();assert.equal(h.api.pending(),null);
 assert.deepEqual(h.requests.map(r=>r.method),['GET','GET','GET']);
 const x=harness([{data:{status:'failed',retry_order_code:retryPaymentCode({...order,status:'failed',reservation_status:'released'}),retry_created:true}}],false,'iPhone Safari',{confirm:()=>true});
 await flush();assert.equal(x.els.dismissOrder.hidden,true);assert.equal(x.api.discard(code,true),false);
});
test('dismissed local pointer stays gone across tabs and reloads but other orders survive',()=>{
 const h=helper(),other=helper('iPhone Safari',{}, {localStorage:h.localStorage}),a=h.api;
 const c=a.newCode('TG'),d=a.newCode('TMA');
 a.remember(c,'qr');other.sessionStorage.setItem('hm_android_payment_v1',JSON.stringify({code:c,flow:'qr',at:Date.now()}));
 a.remember(d,'miniapp');a.markMissing(c);
 assert.equal(a.discard(c,true),true);assert.equal(other.api.wasDismissed(c),true);
 assert.deepEqual(Array.from(other.api.orders(),v=>v.code),[d]);assert.equal(other.api.snapshot(c),null);
 assert.match(source('p.html'),/wasDismissed\?\.\(data\.orderId\)/);
});


test('catalog retains a native continuation link before attempting navigation',()=>{
 const html=source('index.html');
 const start=html.indexOf('function openCatalogHostedHandoff('),end=html.indexOf('function allowCatalogEmergency(',start);
 assert.ok(start>=0&&end>start);
 const link={style:{},href:''},button={style:{}},navigations=[];
 const discount={disabled:false},reward={disabled:false};
 const fields={'hosted-payment-continue':link,'pay-btn':button,oPartnerBenefitDiscount:discount,oPartnerBenefitReward:reward};
 const context={window:{HvostAndroidPayment:{url:c=>'/pay.html?order='+c,go:c=>{
   navigations.push(c);
   assert.equal(link.href,'/pay.html?order='+c);
   assert.equal(link.style.display,'block');
   assert.equal(discount.disabled,true);
   assert.equal(reward.disabled,true);
   throw Error('WebView navigation unavailable');
 }}},document:{getElementById:id=>fields[id]}};
 const controllerStart=html.indexOf('// hm-benefit-switch-controller');
 const controllerEnd=html.indexOf('// end hm-benefit-switch-controller',controllerStart);
 assert.ok(controllerStart>=0&&controllerEnd>controllerStart);
 vm.createContext(context);vm.runInContext(html.slice(controllerStart,controllerEnd)+'\n'+html.slice(start,end),context);
 assert.equal(context.openCatalogHostedHandoff(code),true);
 assert.equal(discount.disabled,true);
 assert.equal(reward.disabled,true);
 assert.equal(button.style.display,'none');
 assert.equal(link.href,'/pay.html?order='+code);
 assert.deepEqual(navigations,[code]);
 assert.match(html,/<a id="hosted-payment-continue"[^>]+rel="noreferrer"/);
});

test('explicit list dismissal removes a saved order without changing strict payment-page guard',()=>{
 const h=helper(),a=h.api,c=a.newCode('TG'),d=a.newCode('TMA');
 a.remember(c,'catalog');a.remember(d,'miniapp');
 assert.equal(a.discard(c,true),false);
 assert.equal(a.discard(c,false,true),false);
 assert.equal(a.discard(c,true,true),true);
 assert.equal(a.wasDismissed(c),true);
 assert.deepEqual(Array.from(a.orders(),v=>v.code),[d]);
 assert.deepEqual(h.navigations,[]);
 assert.match(source('android-payment.js'),/🗑 Удалить/);
});


test('after 15, 43 and 61 minutes a verified pending attached payment can resume but exposes no expired bank URL',()=>{
 const original={...order,reservation_expires_at:new Date(now+15*60000).toISOString().slice(0,19).replace('T',' ')};
 for(const minutes of [15,43,61]){
  const t=now+minutes*60000,reply=redirectContinuation(original,payment,t);
  assert.equal(reply.reservation_expired,true);
  assert.equal(reply.confirmation_url,null);
  assert.equal(reply.can_resume_existing,true);
  assert.equal(reply.retry_order_code,null);
  assert.equal(hostedContinuationIssue(original,payment,reply,null,t),null);
  for(const [wrong,failure,expected] of [
    [null,'provider_unavailable','provider_unavailable'],
    [{...payment,id:'wrong'},'payment_mismatch','payment_mismatch'],
    [{...payment,confirmation:null},null,'confirmation_missing'],
    [{...payment,status:'canceled'},null,null],
    [{...payment,status:'succeeded'},null,null],
    [{...payment,paid:true},null,null]
  ]){
   const r=redirectContinuation(original,wrong,t);
   assert.equal(r.can_resume_existing,false);
   assert.equal(r.confirmation_url,null);
   assert.equal(r.retry_order_code,null);
   assert.equal(hostedContinuationIssue(original,wrong,r,failure,t),expected);
  }
 }
 assert.equal(pendingRedirectUrl({...original,yookassa_payment_id:null},payment),null);
 assert.equal(pendingRedirectUrl({...original,reservation_status:'released'},payment),null);
 assert.equal(pendingRedirectUrl({...original,order_code:'TG-1795194600000'},payment),null);
 assert.equal(pendingRedirectUrl(original,{...payment,amount:{value:'849.00',currency:'RUB'}}),null);
 assert.equal(pendingRedirectUrl(original,{...payment,confirmation:{type:'redirect',confirmation_url:'javascript:alert(1)'}}),null);
 assert.equal(pendingRedirectUrl(original,payment),payment.confirmation.confirmation_url);
});
test('expired handoff only resumes the existing order; failed verification offers status check instead',async()=>{
 const expired={status:'pending',reservation_expired:true,can_resume_existing:true,confirmation_url:null,server_now_ms:now,payment_deadline_ms:now-60000};
 const renewed={status:'pending',confirmation_url:payment.confirmation.confirmation_url,server_now_ms:now,payment_deadline_ms:now+900000};
 const h=harness([{data:expired},{data:{status:'checked'}},{data:renewed}],false,'iPhone Safari',{clock:fakeClock()});
 await flush();assert.equal(h.els.retry.hidden,false);
 assert.equal(h.els.retry.textContent,'Продолжить этот платёж');
 assert.equal(h.els.payLink.hidden,true);
 await h.els.retry.onclick();
 assert.deepEqual(h.requests.map(r=>r.method),['GET','POST','GET']);
 assert.equal(h.requests[1].url,'/api/redirect-payment/'+code+'/resume');
 assert.equal(h.els.payLink.href,payment.confirmation.confirmation_url);
 assert.equal(h.els.paymentCountdownValue.textContent,'15:00');
 h.events.pagehide();
 for(const reason of ['provider_unavailable','payment_mismatch','confirmation_missing']){
  const g=harness([{data:{...expired,can_resume_existing:false,continuation_error:reason}},{data:expired}],false,'iPhone Safari',{clock:fakeClock()});
  await flush();assert.equal(g.els.retry.hidden,true);
  assert.equal(g.els.payLink.hidden,true);assert.equal(g.els.check.hidden,false);
  assert.match(g.els.message.textContent,/Проверить оплату/);
  await g.els.retry.onclick();assert.equal(g.requests.length,1);
  g.els.check.onclick();await flush();
  assert.equal(g.els.retry.hidden,false);
  assert.ok(g.requests.every(r=>r.method==='GET'));
  g.events.pagehide();
 }
});
test('explicit resume verifies attached payment again and cannot create another charge',async()=>{
 const text=fs.readFileSync(path.join(__dirname,'routes-payment.js'),'utf8');
 const start=text.indexOf('  const redirectRecoveries=new Map();'),end=text.indexOf("  router.post('/api/redirect-payment/:orderCode/retry'",start);
 assert.ok(start>=0&&end>start);
 const {DatabaseSync}=require('node:sqlite');
 const db=new DatabaseSync(':memory:');
 try{
  db.exec('CREATE TABLE orders(id INTEGER PRIMARY KEY,order_code TEXT,status TEXT,reservation_status TEXT,reservation_expires_at TEXT,yookassa_payment_id TEXT,total INTEGER,payment_method TEXT,payment_return_url TEXT)');
  const oldExpiry='2000-01-01 00:00:00';
  const reset=()=>{db.exec('DELETE FROM orders');db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?,?)').run(1,code,'pending','active',oldExpiry,payment.id,850,'yookassa',order.payment_return_url);};
  const get=()=>db.prepare('SELECT * FROM orders WHERE id=1').get();
  const handlers=new Map(),reads=[],wake=[],finalized=[],released=[];
  let response=payment,invalidations=0,providerError=false,changeDuringRead=false;
  const ctx=vm.createContext({
   router:{post:(url,fn)=>handlers.set(url,fn)},db,
   redirectPaymentPath,paymentTiming,paymentMatchesOrder,pendingRedirectUrl,
   yookassa:{getPayment:async id=>{reads.push(id);if(providerError)throw Error('offline');if(changeDuringRead)db.exec("UPDATE orders SET status='paid',reservation_status='consumed' WHERE id=1");return response;},createPayment:()=>assert.fail('never create another payment for attached order')},
   finalizePaidOrder:async id=>finalized.push(id),releaseFailedOrderAndAlert:id=>released.push(id),cancellationReason:()=>null,
   PAYMENT_ACTIVE_RESERVATION_MINUTES:15,withImmediateTransaction:fn=>fn(),
   reservationPaymentBackoff:{clear(){}},invalidatePendingOrderSnapshot:()=>invalidations++,
   reservationCleanupScheduler:{wakeForExpiry:value=>wake.push(value)},hostedDirectPayment:{remember(){}},
   sendJson:(res,status,body)=>{res.status=status;res.body=body;},console
  });
  vm.runInContext(text.slice(start,end),ctx);
  const invoke=async()=>{const res={setHeader(){}};await handlers.get('/api/redirect-payment/:orderCode/resume')({},res,{params:{orderCode:code}});return res;};
  reset();const result=await invoke();assert.equal(result.status,200);
  assert.equal(get().yookassa_payment_id,payment.id);assert.equal(get().total,850);assert.equal(get().status,'pending');
  assert.ok(get().reservation_expires_at>oldExpiry);assert.equal(wake.length,1);assert.equal(invalidations,1);
  const expiry=get().reservation_expires_at;await invoke();assert.equal(get().reservation_expires_at,expiry);assert.equal(reads.length,1);
  reset();response={...payment,id:'wrong'};assert.equal((await invoke()).status,202);assert.equal(get().reservation_expires_at,oldExpiry);
  response=payment;providerError=true;assert.equal((await invoke()).status,202);assert.equal(get().reservation_expires_at,oldExpiry);providerError=false;
  response={...payment,confirmation:null};await invoke();assert.equal(get().reservation_expires_at,oldExpiry);
  response={...payment,status:'succeeded',paid:true};await invoke();assert.deepEqual(finalized,[1]);assert.equal(get().reservation_expires_at,oldExpiry);
  response={...payment,status:'canceled'};await invoke();assert.deepEqual(released,[1]);assert.equal(get().reservation_expires_at,oldExpiry);
  response=payment;changeDuringRead=true;await invoke();assert.equal(get().status,'paid');assert.equal(get().reservation_expires_at,oldExpiry);assert.equal(wake.length,1);
 }finally{db.close();}
});

test('three checkout steps follow verified state, never infer success from expiry',async()=>{
 const h=harness([{data:{status:'pending',confirmation_url:payment.confirmation.confirmation_url}},{data:{status:'pending',reservation_expired:true,can_recover:false}},{data:{status:'paid',paid:true,return_path:'/p/salon/lung?payment_return='+code}}]);
 await flush();assert.equal(h.els.handoffCheckoutSteps['data-hm-current'],'pay');
 h.els.check.onclick();await flush();
 assert.equal(h.els.handoffCheckoutSteps['data-hm-current'],'check');
 h.els.check.onclick();await flush();
 assert.equal(h.els.handoffCheckoutSteps['data-hm-current'],'paid');
 assert.ok(h.requests.every(r=>r.method==='GET'));
});
test('cancellation and unknown status never mark checkout complete',async()=>{
 const h=harness([{status:404},{data:{status:'failed',return_path:'/p/salon/lung?payment_return='+code}}],true);
 await flush();assert.equal(h.els.handoffCheckoutSteps['data-hm-current'],'unknown');
 h.els.check.onclick();await flush();assert.equal(h.els.handoffCheckoutSteps['data-hm-current'],'failed');
});
