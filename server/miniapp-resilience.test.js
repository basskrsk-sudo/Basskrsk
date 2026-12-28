'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../public/miniapp-reliability.js'),'utf8');
const sw=fs.readFileSync(path.join(__dirname,'../public/sw.js'),'utf8');
const html=fs.readFileSync(path.join(__dirname,'../public/miniapp.html'),'utf8');
function setup(handler,overrides={}){
 const calls=[],events={}, navigator={onLine:true,userAgent:'iPhone',...overrides.navigator};
 const window={Telegram:{WebApp:{platform:'ios',version:'8.1'}},
   addEventListener(name,fn){events[name]=fn;}};
 const document={currentScript:{src:'https://test.local/miniapp-reliability.js?v=12345678901234567890'},
   body:null,hidden:false,addEventListener(name,fn){events[name]=fn;}};
 const fetch=(url,opts)=>{
   calls.push({url,opts});
   if(url==='/api/miniapp/diagnostics')return Promise.resolve({ok:true,status:200});
   return handler(url,opts);
 };
 vm.runInNewContext(source,{window,document,navigator,fetch,
   URL,Promise,Date,console,AbortController,
   setTimeout:overrides.setTimeout||setTimeout,clearTimeout:overrides.clearTimeout||clearTimeout});
 return {calls,events,document,navigator,reliable:window.HvostMiniAppReliability};
}
test('GET may retry after a failed connection, POST is never replayed',async()=>{
 let getCount=0,postCount=0;
 const h=setup(url=>{
   if(url==='/api/products')return ++getCount===1?Promise.reject(Error('offline')):
     Promise.resolve({ok:true,status:200});
   if(url==='/api/create-payment'){postCount++;return Promise.reject(Error('offline'));}
   throw Error('unexpected '+url);
 });
 const ok=await h.reliable.request('/api/products');
 assert.equal(ok.status,200);
 assert.equal(getCount,2);
 await assert.rejects(h.reliable.request('/api/create-payment',{method:'POST'}),e=>e.code==='network');
 assert.equal(postCount,1);
 h.events.pagehide();
 const events=h.calls.filter(x=>x.url==='/api/miniapp/diagnostics');
 assert.ok(events.some(x=>JSON.parse(x.opts.body).stage==='payment'));
});
test('unresponsive POST times out and does not retry',async()=>{
 const h=setup(()=>new Promise(()=>{}),{
   setTimeout(fn){Promise.resolve().then(fn);return 1;},clearTimeout(){}});
 await assert.rejects(h.reliable.request('/api/miniapp/accounts',{method:'POST'}),e=>e.code==='timeout');
 assert.equal(h.calls.filter(x=>x.url==='/api/miniapp/accounts').length,1);
});
test('network recovery is bound to online event and does not submit a payment',async()=>{
 const h=setup(()=>Promise.resolve({ok:true}));
 let count=0;
 h.reliable.registerRecovery(async()=>{count++;});
 h.navigator.onLine=false;h.events.offline();
 h.navigator.onLine=true;h.events.online();
 await new Promise(r=>setImmediate(r));
 assert.equal(count,1);
 await h.reliable.retry();
 assert.equal(count,2);
});
test('no PII or raw error messages in runtime diagnostics',()=>{
 const h=setup(()=>Promise.resolve({ok:true}));
 h.events.error({message:'79131234567 Authorization Bearer secret'});
 h.events.pagehide();
 const payload=JSON.parse(h.calls.find(x=>x.url==='/api/miniapp/diagnostics').opts.body);
 assert.equal(payload.stage,'runtime');
 assert.doesNotMatch(JSON.stringify(payload),/79131234567|Authorization|secret|initData|user_id/);
});
test('Mini App loads reliability before auth and prevents blind payment retries',()=>{
 assert.ok(html.indexOf('src="/miniapp-reliability.js"')<html.indexOf('src="/miniapp-identity.js"'));
 assert.match(html,/registerRecovery\(refreshReadOnlyAfterReconnect\)/);
 assert.match(html,/paymentUncertain/);
 const payment=html.slice(html.indexOf('async function payImpl()'),html.indexOf('function showCheckoutError('));
 assert.match(payment,/state\.pendingCode=orderCode;state\.pendingPublicNumber=null;paymentRequestStarted=true;var data;for\(var round=0;round<4;round\+\+\)\{try\{data=await api/);
 assert.match(payment,/if\(error\.code!=='STOCK_CONFIRMATION_REQUIRED'\|\|round===3\)throw error/);
 assert.match(payment,/var next=await window\.HvostPhysicalStock\.resolve\(\{code:error\.code,details:error\.details\},paymentBody\)/);
 assert.match(payment,/if\(!next\)\{[^}]*state\.pendingCode='';state\.paymentUncertain=false;setView\('cart'\);return;/);
 assert.match(payment,/paymentBody=next;if\(androidHosted\)window\.HvostAndroidPayment\.remember\(orderCode,'miniapp',paymentBody\)/);
 assert.match(html,/if\(paymentRequestStarted&&e&&\['timeout','network','offline','server'\]/);
});
test('Mini App only resubmits the same payment after explicit physical-stock confirmation',async()=>{
 const payment=html.slice(html.indexOf('async function payImpl()'),html.indexOf('function showCheckoutError('));
 for(const hasNote of [false,true])for(const scenario of ['yes','no','network']){
  const calls=[],views=[],results=[],remembered=[],cleared=[],noted=[];
  const fields={buyerName:{value:'Test'},buyerPhone:{value:'+79990001122'},advisorSelect:{value:'self'},promoInput:{value:''},payButton:{}};
  const state={verified:true,view:'checkout',pointId:'salon',cart:[{variantId:1,qty:2}],email:'',pendingCode:'',paymentUncertain:false};
  const code='TMA-1795670000000-abcdef1234567890';
  const error=Object.assign(Error('Stock mismatch'),{code:'STOCK_CONFIRMATION_REQUIRED',details:{pointId:'salon',items:[{variantId:1,requestedQty:2,name:'Test'}]}});
  const context={state,window:{HvostAndroidPayment:{hosted:()=>true,newCode:()=>code,remember:(id,flow,body)=>remembered.push({id,flow,body}),clear:id=>cleared.push(id),...(hasNote?{note:(id,data)=>noted.push({id,data})}:{})},HvostPhysicalStock:{resolve:async(data,body)=>{
   assert.equal(data.code,'STOCK_CONFIRMATION_REQUIRED');
   return scenario==='yes'?{...body,physicalStockConfirmation:{pointId:'salon',items:[{variantId:1,qty:2}]}}:null;
  }}},currentPoint:()=>({id:'salon',name:'Salon'}),el:id=>fields[id],
  cleanPhone:x=>x,applyPromo:async(showError)=>{assert.equal(showError,false);state.promoValid=false;return true;},reloadStock:async()=>true,checkoutTotal:()=>500,money:String,
  api:async(url,opts)=>{assert.equal(url,'/api/create-payment');const body=JSON.parse(opts.body);calls.push(body);
   if(calls.length===1)throw scenario==='network'?Object.assign(Error('Connection lost'),{code:'network'}):error;
   return {display_number:'HM-1',confirmation_url:'https://bank.example'};
  },
  setView:v=>views.push(v),showResult:(...args)=>results.push(args),showCheckoutError:msg=>{throw Error(msg)},toast(){},Date,Math};
  vm.createContext(context);vm.runInContext(payment,context);await context.payImpl();
  assert.equal(calls.length,scenario==='yes'?2:1);
  assert.equal(calls[0].orderId,code);
  assert.equal(noted.length,hasNote&&scenario==='yes'?1:0);
  if(noted.length){assert.equal(noted[0].id,code);assert.equal(noted[0].data.display_number,'HM-1');}
  if(scenario==='yes'){
   assert.equal(calls[1].orderId,code);
   assert.equal(calls[1].amount,calls[0].amount);
   assert.deepEqual(calls[1].cartItems,calls[0].cartItems);
   assert.deepEqual(calls[1].physicalStockConfirmation,{pointId:'salon',items:[{variantId:1,qty:2}]});
   assert.equal(remembered.length,2);
   assert.equal(state.paymentUncertain,true);
   assert.equal(results[0][0],'pending');
  }else if(scenario==='no'){
   assert.deepEqual(views,['cart']);
   assert.equal(state.pendingCode,'');
   assert.deepEqual(cleared,[code]);
   assert.equal(state.cart.length,1);
  }else{
   assert.equal(state.paymentUncertain,true);
   assert.equal(results[0][0],'pending');
   assert.equal(remembered.length,1);
   assert.equal(cleared.length,0);
  }
 }
});
test('SW never intercepts HTML, APIs, config or unversioned JS',()=>{
 const events={},self={location:{origin:'https://test.local'},
   addEventListener(k,fn){events[k]=fn;},clients:{claim(){}},skipWaiting(){}};
 const caches={keys:async()=>[],open:async()=>({put(){}}),delete:async()=>true,match:async()=>null};
 vm.runInNewContext(sw,{self,caches,fetch:async()=>({ok:true}),URL,Promise});
 const intercept=(path,mode='cors')=>{
   let caught=false;
   events.fetch({request:{method:'GET',url:'https://test.local'+path,mode},
     respondWith(){caught=true;}});
   return caught;
 };
 for(const p of ['/miniapp.html','/api/products','/api/miniapp/accounts',
   '/taiga-groomer.html','/config.js','/sw.js','/miniapp-work.js'])
   assert.equal(intercept(p),false,p);
 assert.equal(intercept('/miniapp-work.js?v=0123456789abcdef0123'),true);
});

test('nearby diagnostic events share a single HTTP request and keep their original counts',()=>{
 const timers=new Map();let id=0;
 const h=setup(()=>Promise.resolve({ok:true}),{
  setTimeout(fn,ms){const key=++id;timers.set(key,{fn,ms});return key;},
  clearTimeout(key){timers.delete(key);}
 });
 h.reliable.report('authorization','success','ok',200);
 h.reliable.report('catalog','success','ok',500);
 h.reliable.markReady();
 h.reliable.report('catalog','success','ok',510); // previous dedupe is unchanged
 assert.equal(h.calls.length,0);
 assert.equal(timers.size,1);
 const timer=[...timers.values()][0];
 assert.equal(timer.ms,1500);
 timer.fn();
 assert.equal(h.calls.length,1);
 const sent=JSON.parse(h.calls[0].opts.body);
 assert.deepEqual(sent.events.map(x=>x.stage),['authorization','catalog','startup']);
 assert.equal(sent.events[1].duration_ms,500);
 assert.equal(h.calls[0].opts.keepalive,true);
 assert.equal(timers.size,0);
 h.events.pagehide();
 assert.equal(h.calls.length,1,'no duplicate delivery on page close');
 h.reliable.report('runtime','failure','runtime',800);
 h.document.hidden=true;
 h.events.visibilitychange();
 assert.equal(h.calls.length,2);
 assert.equal(JSON.parse(h.calls[1].opts.body).stage,'runtime');
 assert.equal(timers.size,0);
});
test('diagnostic batch has a hard eight-event bound and never retries on page hide',()=>{
 const timers=new Map();let id=0;
 const h=setup(()=>Promise.resolve({ok:true}),{
  setTimeout(fn,ms){const key=++id;timers.set(key,{fn,ms});return key;},
  clearTimeout(key){timers.delete(key);}
 });
 for(const stage of ['startup','authorization','catalog','cabinet','network','recovery','runtime','payment'])
   h.reliable.report(stage,'success','ok',100);
 assert.equal(h.calls.length,1);
 assert.equal(JSON.parse(h.calls[0].opts.body).events.length,8);
 assert.equal(timers.size,0);
 h.events.pagehide();
 assert.equal(h.calls.length,1);
});

test('Mini App phone quote applies discount without replacing payment inputs and ignores stale responses',async()=>{
  const source=html.slice(html.indexOf('var miniPromoSequence=0;'),html.indexOf('async function reloadStock()'));
  const fields={buyerName:{value:'Buyer'},buyerPhone:{value:'+79990001122'},advisorSelect:{value:'self'},promoInput:{value:''},promoMessage:{}};
  const calls=[],updates=[],state={view:'checkout',pointId:'salon'};
  const ctx={state,el:id=>fields[id],cleanPhone:x=>x,promoKey:()=>state.phone,updateMiniDiscount:()=>updates.push(state.promoInfo),toast(){},
    api:(url,opts)=>new Promise((resolve,reject)=>calls.push({url,opts,resolve,reject}))};
  vm.createContext(ctx);vm.runInContext(source,ctx);
  const old=ctx.applyPromo(false);fields.buyerPhone.value='+79990001123';const next=ctx.applyPromo(false);
  assert.equal(calls.length,2);assert.equal(calls[1].url,'/api/personal-promo/validate');
  assert.deepEqual(JSON.parse(calls[1].opts.body),{code:'',phone:'+79990001123',point_id:'salon'});
  calls[1].resolve({valid:true,personal:true,discount_percent:15});assert.equal(await next,true);
  calls[0].reject(Error('Late error'));assert.equal(await old,false);
  assert.equal(state.promoValid,true);assert.equal(state.promoInfo.personal,true);
  assert.equal(updates.length,1);
});

test('Mini App does not submit if partner benefit changes during stock refresh',async()=>{
 const payment=html.slice(html.indexOf('async function payImpl()'),html.indexOf('function showCheckoutError('));
 const fields={buyerName:{value:'Test'},buyerPhone:{value:'+79990001122'},advisorSelect:{value:'23'},promoInput:{value:''},payButton:{},miniPartnerBenefit:{value:'reward'},miniPartnerBenefitWrap:{hidden:false}};
 const state={verified:true,view:'checkout',pointId:'salon',cart:[{variantId:1,qty:2}],email:'',pendingCode:'',paymentUncertain:false};
 const errors=[];
 const ctx={state,window:{HvostAndroidPayment:{hosted:()=>true}},currentPoint:()=>({id:'salon',name:'Salon'}),el:id=>fields[id],
  cleanPhone:x=>x,applyPromo:async()=>true,reloadStock:async()=>{fields.miniPartnerBenefit.value='';return true;},checkoutTotal:()=>500,money:String,
  api:async()=>assert.fail('never submit changed choice'),showCheckoutError:msg=>errors.push(msg),toast(){},Date,Math};
 vm.createContext(ctx);vm.runInContext(payment,ctx);await ctx.payImpl();
 assert.match(errors[0],/Данные заказа изменились/);assert.equal(fields.payButton.disabled,false);assert.equal(state.pendingCode,'');
});
