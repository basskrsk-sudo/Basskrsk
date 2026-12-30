'use strict';
// Browser-engine checks using production QR recovery helpers and pay.html.
// Every request, including the fake provider, is intercepted. No real orders,
// credentials, Amvera, Telegram, bank application or cloud invocation.
const {chromium,webkit,devices}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..','public');
const source=name=>fs.readFileSync(path.join(root,name),'utf8');
const qr=source('p.html');
const helpers=qr.slice(qr.indexOf('var QR_PAYMENT_STORAGE_KEY ='),qr.indexOf('\nfunction state(html)'));
assert.ok(helpers.startsWith('var QR_PAYMENT_STORAGE_KEY ='));
const origin='https://shop.invalid';
const code='TG-1795194600000-abcdef1234567890';
const bank='https://yookassa.ru/synthetic-payment-only';
const orderPath='/pay.html?order='+code;
const body={orderId:code,confirmationMode:'redirect',returnPath:'/p/salon/lung',pointId:'salon',amount:250,
  customerPhone:'+79990000000',cartItems:[{variantId:12,qty:1}]};
function fixture(rescan){
 return '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><meta charset="utf-8"></head>'+
  '<body><main id="app"></main><script src="/android-payment.js"></script><script>'+
  "var CTX={pointId:'salon',productSlug:"+(rescan?"'toy'":"'lung'")+",product:{name:'Synthetic',id:1}};"+
  "function esc(v){return String(v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/\\x22/g,'&quot;');}"+
  "function fmtPrice(v){return v+' ₽';}function state(s){document.getElementById('app').innerHTML=s;}"+
  "function trackGoal(){}function trackGoalOnce(){}function recordQrEvent(){}"+
  "function boot(){throw Error('unexpected boot');}function showSuccess(){throw Error('unexpected success');}"+
  "var QR_PUBLIC_NUMBER='';"+helpers+
  (rescan?"showPendingQrPayment('Продолжите сохранённый заказ.');":
   "var synthetic={orderId:"+JSON.stringify(code)+",pointId:'salon',productSlug:'lung',variantId:12,productName:'Synthetic',amount:250,createdAt:Date.now(),body:"+JSON.stringify(body)+"};"+
   "savePendingQrPayment(synthetic);window.HvostAndroidPayment.go=function(){throw Error('Simulated blocked automatic navigation');};"+
   "state('<button id=\"start\">Оплатить</button>');document.getElementById('start').onclick=function(){runQrPayment(synthetic);};")+
  '</script></body></html>';
}
function payPage(){
 return source('pay.html').replace('<!-- HM_DIRECT_PAGE -->',
   '<a id="directPage" class="btn secondary" href="/api/redirect-payment/'+code+'/direct">Открыть запасную страницу оплаты</a>');
}
async function run(browserType,device,scenario){
 const browser=await browserType.launch({headless:true});
 const context=await browser.newContext({...devices[device],serviceWorkers:'block'});
 let createCalls=[],statusCalls=0,unexpected=[],paid=false,missing=scenario==='rescan';
 const reply=(route,obj,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(obj)});
 const status=()=>({status:paid?'paid':'pending',paid,order_code:code,display_number:'ХМ-00017',
   return_path:'/p/salon/lung?payment_return='+code,amount:250,
   confirmation_url:paid?null:bank,server_now_ms:Date.now(),payment_deadline_ms:Date.now()+900000});
 try{
  await context.route('**/*',async route=>{
   const request=route.request(),u=new URL(request.url());
   if(request.url()===bank&&request.method()==='GET')
     return route.fulfill({status:200,contentType:'text/html',body:'<h1>Synthetic provider only</h1>'});
   if(u.origin!==origin){unexpected.push('external');return route.abort();}
   if(u.pathname==='/p/salon/lung'||u.pathname==='/p/salon/toy')
     return route.fulfill({contentType:'text/html',body:fixture(u.pathname.endsWith('/toy'))});
   if(u.pathname==='/pay.html'&&u.searchParams.get('order')===code)
     return route.fulfill({contentType:'text/html',body:payPage()});
   if(['/android-payment.js','/physical-stock-confirmation.js','/payment-countdown.js','/payment-handoff.js'].includes(u.pathname))
     return route.fulfill({contentType:'application/javascript',body:source(u.pathname.slice(1))});
   if(u.pathname==='/api/create-payment'&&request.method()==='POST'){
     createCalls.push(request.postDataJSON());
     // Separate clean context: first request is lost before reaching the
     // synthetic backend. Only an explicit recovery may repeat its body.
     if(scenario==='rescan'&&createCalls.length===1)return route.abort('failed');
     missing=false;
     return reply(route,{display_number:'ХМ-00017',confirmation_url:bank},201);
   }
   if(u.pathname==='/api/order-payment-status/'+code&&request.method()==='GET'){
     statusCalls++;return missing?reply(route,{error:'missing'},404):reply(route,status());
   }
   if(u.pathname==='/images/mascot/purchase-success-v2.webp')return route.fulfill({contentType:'image/webp',path:path.join(root,'images/mascot/purchase-success-v2.webp')});
   if(u.pathname==='/favicon.ico')return route.fulfill({status:204,body:''});
   unexpected.push(u.pathname);return route.abort();
  });
  const page=await context.newPage();page.setDefaultTimeout(10000);
  await page.goto(origin+'/p/salon/lung');
  await page.locator('#start').click();
  await page.locator('a#retryQrPayment').waitFor({state:'visible'});
  assert.equal(await page.locator('#retryQrPayment').getAttribute('href'),orderPath);
  assert.equal(createCalls.length,1);
  assert.deepEqual(createCalls[0],body);
  if(scenario==='handoff'){
   await page.locator('#retryQrPayment').click();
   await page.waitForURL(origin+orderPath);
   await page.locator('#payLink').waitFor({state:'visible'});
   assert.equal(await page.locator('#payLink').getAttribute('href'),bank);
   assert.equal(await page.locator('#handoffCheckoutSteps').getAttribute('data-hm-current'),'pay');
   assert.equal(await page.locator('.hm-checkout-progress:visible .hm-step-done').count(),1);
   assert.equal(await page.locator('.hm-checkout-progress:visible [aria-current="step"]').count(),1);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
   assert.equal(await page.locator('#hm-paid-mascot').getAttribute('hidden'),'');
   await page.locator('#payLink').click();
   await page.waitForURL(bank);
   assert.equal(await page.locator('h1').innerText(),'Synthetic provider only');
   paid=true;
   await page.goto(origin+orderPath);
   await page.locator('#result').waitFor({state:'visible'});
   assert.equal(await page.locator('#payLink').isVisible(),false);
   assert.equal(await page.locator('#hm-paid-mascot').getAttribute('hidden'),null);
   assert.equal(await page.locator('#handoffCheckoutSteps').getAttribute('data-hm-current'),'paid');
   assert.equal(await page.locator('.hm-checkout-progress:visible .hm-step-done').count(),3);
   assert.equal(createCalls.length,1);
   assert.ok(statusCalls>=2);
  }else{
   // A real rescan starts a fresh tab without the original sessionStorage.
   // Keep the existing shared QR record from the interrupted request.
   await page.close();
   const reopened=await context.newPage();reopened.setDefaultTimeout(10000);
   await reopened.goto(origin+'/p/salon/toy');
   await reopened.locator('a#retryQrPayment').waitFor({state:'visible'});
   assert.equal(createCalls.length,1);
   const snap=await reopened.evaluate(c=>window.HvostAndroidPayment.snapshot(c),code);
   assert.deepEqual(snap,body);
   await reopened.locator('#retryQrPayment').click();
   await reopened.waitForURL(origin+orderPath);
   await reopened.locator('#recover').waitFor({state:'visible'});
   assert.equal(await reopened.locator('#handoffCheckoutSteps').getAttribute('data-hm-current'),'unknown');
   assert.equal(await reopened.locator('.hm-checkout-progress:visible .hm-step-done').count(),0);
   assert.equal(createCalls.length,1,'status lookup must not POST');
   await reopened.locator('#recover').click();
   await reopened.locator('#payLink').waitFor({state:'visible'});
   assert.deepEqual(createCalls,[body,body]);
   assert.equal(await reopened.locator('#payLink').getAttribute('href'),bank);
   assert.ok(statusCalls>=2);
  }
  assert.equal(unexpected.length,0,JSON.stringify(unexpected));
  console.log(device+' / '+browserType.name()+' / '+scenario+': OK');
 }finally{await context.close();await browser.close();}
}
// Check the actual seasonal snippets and page markup without executing checkout
// code or contacting any external service, at both Krasnoyarsk time boundaries.
async function checkSeason(browserType,device){
 const browser=await browserType.launch({headless:true});
 const context=await browser.newContext({...devices[device],serviceWorkers:'block'});
 try{
  await context.route('**/*',route=>route.abort());
  const page=await context.newPage();
  const dates=[
   ['2026-12-26T16:59:59Z',false],
   ['2026-12-26T17:00:00Z',true],
   ['2027-01-08T16:59:59Z',true],
   ['2027-01-08T17:00:00Z',false]
  ];
  for(const name of ['index.html','p.html','pay.html']){
   const html=source(name).replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi,
     tag=>tag.startsWith('<script id="hm-new-year-season">')?tag:'');
   for(const [date,active] of dates){
    await page.clock.setFixedTime(new Date(date));
    await page.setContent(html,{waitUntil:'domcontentloaded'});
    assert.equal(await page.locator('html').evaluate(el=>el.classList.contains('hm-new-year')),active,name+' '+date);
    const notes=await page.locator('.hm-new-year-note').evaluateAll(els=>els.map(el=>({
     shown:getComputedStyle(el).display!=='none',
     nonInteractive:getComputedStyle(el).pointerEvents==='none',
     text:el.textContent
    })));
    assert.equal(notes.length,name==='index.html'?2:1);
    for(const n of notes){
     assert.equal(n.shown,active,name+' '+date);
     assert.ok(n.text.includes('С Новым годом!'));
     if(active)assert.ok(n.nonInteractive);
    }
    if(active)assert.ok(await page.locator('.hm-new-year-note').first().isVisible(),name+' visible greeting');
    // QR buttons are rendered dynamically in production; use one inside
    // the real app container here without running any payment code.
    if(name==='p.html')await page.locator('#app').evaluate(el=>{
     const b=document.createElement('button');b.className='cta';
     b.id='hm-season-test-button';b.textContent='Оплатить';el.appendChild(b);
    });
    const target=name==='index.html'?'.nav-cart:not([data-hm-pending-orders]),#page-home .hero-cta > button,#checkout-next-btn,#pay-btn':
     name==='p.html'?'#hm-season-test-button':'#payLink,#retry,#recover,#bankTab';
    const decorations=await page.locator(target).evaluateAll(els=>els.map(el=>{
     const p=getComputedStyle(el,'::after');
     return {id:el.id,paint:p.backgroundImage,content:p.content,position:p.position,
      pointer:p.pointerEvents,height:p.height,top:p.top,animation:p.animationName,
      repeat:p.backgroundRepeat,size:p.backgroundSize};
    }));
    assert.ok(decorations.length>=1,name+' buttons found');
    for(const d of decorations){
     if(active){
      assert.ok(d.paint.includes('data:image/svg+xml'),name+' '+d.id+' lights');
      assert.equal(d.content,'""');
      assert.equal(d.position,'absolute');
      assert.equal(d.pointer,'none');
      assert.equal(d.height,'16px');
      assert.equal(d.top,'-3px');
      assert.equal(d.repeat,'round no-repeat');
      assert.equal(d.size,'100px 16px');
      const svg=decodeURIComponent(d.paint);
      assert.ok(svg.includes('preserveAspectRatio="none"'),name+' no tile letterboxing');
      assert.ok(svg.includes('M-2 4 H0')&&svg.includes('100 4 H102'),name+' wire meets at tile edges');
      assert.ok(svg.includes('rx="3.3" ry="4.1"'),name+' enlarged bulbs');
      assert.equal(d.animation,'none');
     }else{
      assert.equal(d.paint,'none',name+' '+d.id+' lights off');
      assert.equal(d.content,'none');
     }
    }
    const button=name==='index.html'?page.locator('#page-home .hero-cta > button').first():
     name==='p.html'?page.locator('#hm-season-test-button'):page.locator('#payLink');
    if(name==='pay.html')await button.evaluate(el=>el.hidden=false);
    await button.scrollIntoViewIfNeeded();
    assert.ok(await button.evaluate(el=>{
     const r=el.getBoundingClientRect();
     const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
     return hit===el||el.contains(hit);
    }),name+' button center remains clickable');
    if(name==='pay.html'){
     assert.equal(await page.locator('#retry').isVisible(),false);
     assert.equal(await page.locator('#recover').isVisible(),false);
    }
    // Test the seasonal hat on the actual logo and success artwork, including
    // QR-rendered markup and the standalone payment result's hidden state.
    if(name==='index.html'){
     await page.locator('#page-home').evaluate(el=>el.classList.remove('active'));
     await page.locator('#page-success').evaluate(el=>el.classList.add('active'));
    }else if(name==='p.html'){
     const markup=source(name).match(/<span class="hm-success-mascot"><img class="mascot-success"[^>]+><\/span>/);
     assert.ok(markup,'real QR success mascot markup');
     await page.locator('#app').evaluate((el,html)=>{el.innerHTML='<div class="panel success">'+html+'</div>';},markup[0]);
    }else{
     assert.equal(await page.locator('#hm-paid-mascot').isVisible(),false);
     await page.locator('#hm-paid-mascot').evaluate(el=>el.hidden=false);
     assert.equal(await page.locator('#hm-paid-mascot').isVisible(),active);
    }
    const hats=await page.locator(name==='index.html'?'.nav-logo-mark,.hm-success-mascot':'.hm-success-mascot').evaluateAll(els=>els.map(el=>{
     const p=getComputedStyle(el,'::after');
     return {paint:p.backgroundImage,content:p.content,pointer:p.pointerEvents,position:p.position};
    }));
    assert.equal(hats.length,name==='index.html'?2:1);
    for(const hat of hats){
     if(active){
      assert.ok(hat.paint.includes('data:image/svg+xml'),name+' Santa hat');
      assert.ok(decodeURIComponent(hat.paint).includes('#e8383d'),name+' red hat');
      assert.equal(hat.content,'""');
      assert.equal(hat.pointer,'none');
      assert.equal(hat.position,'absolute');
     }else{
      assert.equal(hat.paint,'none',name+' no hat outside season');
      assert.equal(hat.content,'none');
     }
    }
   }
  }
  console.log(device+' / '+browserType.name()+' / seasonal UI boundaries: OK');
 }finally{await context.close();await browser.close();}
}
// Real browser rendering of the exact production switch markup and controller.
// The quote functions are isolated stubs: no payment or external request.
async function checkBenefitButtons(browserType,device){
 const browser=await browserType.launch({headless:true});
 const context=await browser.newContext({...devices[device],serviceWorkers:'block'});
 try{
  await context.route('**/*',route=>route.abort());
  const page=await context.newPage();page.setDefaultTimeout(10000);
  for(const [file,prefix,fn] of [['index.html','o','chooseCatalogBenefit'],['p.html','qr','chooseQrBenefit'],['miniapp.html','mini','chooseMiniBenefit']]){
   const html=source(file),id=prefix+'PartnerBenefit';
   const markup=html.match(new RegExp('<div id="'+id+'Wrap" class="hm-benefit-wrap"[\\s\\S]*?<p class="hm-benefit-note">[^<]*</p></div>'))?.[0];
   const css=html.slice(html.indexOf('/* hm-partner-benefit-switch */'),html.indexOf('/* end hm-partner-benefit-switch */'));
   const script=html.slice(html.indexOf('// hm-benefit-switch-controller'),html.indexOf('// end hm-benefit-switch-controller'));
   assert.ok(markup&&css&&script,file);
   await page.setContent('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>'+css+'</style><div id="oPartnerBenefitHome">'+markup+'</div><div id="oPartnerBenefitPay"></div><div id="modal-step-1"></div><div id="modal-step-2" style="display:none"></div><div id="checkoutModal" class="open"></div><button id="pay-btn" type="button">Оплатить</button><input id="oFirstPurchasePromo" value="HV15"><input id="qrPromo" value="HV15"><input id="promoInput" value="HV15"><p id="quote"></p>');
   await page.addScriptTag({content:"var el=id=>document.getElementById(id),checkoutStepRun=null,checkoutLaunchRunning=false,checkoutFormEpoch=1,catalogConfirmedCheckout=null,QR_PAYMENT_BUSY=false,QR_PAYMENT_PREPARING=false,miniPayRunning=false,state={view:'checkout',paymentUncertain:false};var quoteCount=0;function readPendingQrPayment(){return null}function quote(){quoteCount++;document.getElementById('quote').textContent=document.getElementById("+JSON.stringify(id)+").value==='reward'?'1000':'850';return Promise.resolve(true)}function validateFirstPurchasePromo(){return quote()}function validateQrPromo(){return quote()}function applyPromo(){return quote()}function catalogConfirmationCurrent(v){return !!v}function backToStep1(){document.getElementById('modal-step-2').style.display='none'}async function goToPayment(){await quote();catalogConfirmedCheckout={};setCatalogBenefitLocked(false)}"+script+"\nif("+JSON.stringify(prefix)+"==='mini')document.addEventListener('click',e=>{var t=e.target.closest('[data-hm-benefit]');if(t)void chooseMiniBenefit(t.dataset.hmBenefit==='reward'?1:0)});"});
   const wrap=page.locator('#'+id+'Wrap'),discount=page.locator('#'+id+'Discount'),reward=page.locator('#'+id+'Reward');
   assert.equal(await wrap.isVisible(),false,file+' hidden until server quote');
   // The default is visually selected while eligibility is checked. The
   // separate quote-controller tests exercise the real two-step API flow.
   assert.equal(await discount.getAttribute('aria-pressed'),'false');
   assert.equal(await reward.getAttribute('aria-pressed'),'true');
   await page.evaluate(p=>{
     if(p==='o')setCatalogBenefitValue('reward');else if(p==='qr')setQrBenefitValue('reward');else setMiniBenefitValue('reward');
   },prefix);
   await page.locator('#'+({o:'oFirstPurchasePromo',qr:'qrPromo',mini:'promoInput'}[prefix])).fill('');
   await wrap.evaluate(e=>e.hidden=false);
   await page.evaluate(()=>quote());
   assert.equal(await page.locator('#'+id).inputValue(),'reward');
   assert.equal(await wrap.locator('select').count(),0);
   const widths=await wrap.evaluate(e=>Array.from(e.querySelectorAll('button'),b=>({width:b.getBoundingClientRect().width,height:b.getBoundingClientRect().height,overflow:b.scrollWidth>b.clientWidth+1})));
   assert.ok(widths.every(b=>b.height>=44&&b.width>90&&!b.overflow),JSON.stringify(widths));
   assert.equal(await page.locator('#quote').textContent(),'1000');
   await discount.click();await page.waitForFunction(()=>document.getElementById('quote').textContent==='850');
   assert.equal(await page.locator('#'+id).inputValue(),'discount');
   await reward.click();await page.waitForFunction(()=>document.getElementById('quote').textContent==='1000');
   assert.equal(await reward.getAttribute('aria-pressed'),'true');
   assert.equal(await discount.getAttribute('aria-pressed'),'false');
   assert.equal(await page.locator('#'+id).inputValue(),'reward');
   assert.equal(await page.locator('#'+({o:'oFirstPurchasePromo',qr:'qrPromo',mini:'promoInput'}[prefix])).inputValue(),'');
   await discount.click();await page.waitForFunction(()=>document.getElementById('quote').textContent==='850');
   assert.equal(await discount.getAttribute('aria-pressed'),'true');
   assert.equal(await reward.getAttribute('aria-pressed'),'false');
   if(prefix==='o'){
    await page.evaluate(()=>{moveCatalogBenefit(true);catalogConfirmedCheckout={};document.getElementById('modal-step-2').style.display='block'});
    await reward.click();await page.waitForFunction(()=>document.getElementById('quote').textContent==='1000');
    assert.equal(await page.locator('#oPartnerBenefitPay #oPartnerBenefitWrap').count(),1);
    assert.equal(await reward.getAttribute('aria-pressed'),'true');
    await page.evaluate(()=>{setCatalogBenefitLocked(true)});
    assert.equal(await discount.isDisabled(),true);
   }else{
    await page.evaluate(p=>{if(p==='qr')QR_PAYMENT_PREPARING=true;else miniPayRunning=true;},prefix);
    await reward.click();
    assert.equal(await discount.getAttribute('aria-pressed'),'true',file+' cannot change while payment starts');
   }
  }
  console.log(device+' / '+browserType.name()+' / partner benefit mutually exclusive buttons: OK');
 }finally{await context.close();await browser.close();}
}
(async()=>{
 await checkBenefitButtons(chromium,'Pixel 7');
 await checkBenefitButtons(webkit,'iPhone 13');
 await checkSeason(chromium,'Pixel 7');
 await checkSeason(webkit,'iPhone 13');
 for(const scenario of ['handoff','rescan']){
  await run(chromium,'Pixel 7',scenario);
  await run(webkit,'iPhone 13',scenario);
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
