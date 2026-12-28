'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const html=fs.readFileSync(path.join(__dirname,'../public/index.html'),'utf8');
function slice(start,end){
  const i=html.indexOf(start),j=html.indexOf(end,i+start.length);
  assert.ok(i>=0&&j>i);
  return html.slice(i,j);
}
function browser(){
  const nodes=Object.fromEntries(['oPhone','oReferralCode','oPickupSelect','loyalty-msg','referral-msg','oName','oLname','oSelfOrderBanner'].map(id=>[id,{value:'',textContent:'',style:{}}]));
  nodes.oPhone.value='79130000001';nodes.oPickupSelect.value='salon';nodes.oReferralCode.value='FRIEND';
  const calls=[];let now=1000;
  const ctx=vm.createContext({
    document:{getElementById:id=>nodes[id]},
    Date:{now:()=>now},
    AbortController,setTimeout,clearTimeout,
    renderBonesBlock(){},
    fetch:(url,opts)=>new Promise((resolve,reject)=>calls.push({url,opts,reply:(data,ok=true)=>resolve({ok,json:async()=>data}),reject})),
  });
  vm.runInContext(
    slice('function createCheckoutReadSlot(', 'let loyaltyPercent')+
    "let loyaltyPercent=0,lastKnownOrdersCount=0,isPetBirthdayCheckout=false,petNameCheckout='',referralCodeValid=false,referralBonesAwarded=0,referralReferrerName='',isCurrentOrderSelfOrder=false;\n"+
    slice('async function checkLoyaltyByPhone()', '// СБП снова доступна')+
    "globalThis.state=()=>({loyaltyPercent,lastKnownOrdersCount,isPetBirthdayCheckout,petNameCheckout,referralCodeValid,referralBonesAwarded,referralReferrerName,isCurrentOrderSelfOrder});",
    ctx);
  return {nodes,calls,ctx,advance:ms=>{now+=ms;},flush:()=>new Promise(resolve=>setImmediate(resolve))};
}
test('concurrent loyalty callers share both reads and await referral before summary; cached referral remains valid',async()=>{
  const {ctx,calls,flush}=browser();
  let finished=false;
  const a=ctx.checkLoyaltyByPhone(),b=ctx.checkLoyaltyByPhone().then(()=>{finished=true;});
  await flush();assert.equal(calls.length,2);
  assert.ok(calls.every(c=>c.opts.cache==='no-store'));
  calls.find(c=>c.url.includes('/customers/check')).reply({loyalty_percent:5,orders_count:3,name:'Buyer'});
  await flush();assert.equal(finished,false);
  calls.find(c=>c.url.includes('/referral/validate')).reply({valid:true,bones_awarded:20,referrer_name:'Friend'});
  await Promise.all([a,b]);
  assert.equal(ctx.state().loyaltyPercent,5);
  assert.equal(ctx.state().referralCodeValid,true);
  await ctx.checkLoyaltyByPhone();
  assert.equal(calls.length,2);
  assert.equal(ctx.state().referralBonesAwarded,20);
});
test('late results from a different phone or cleared checkout do not overwrite the current form',async()=>{
  const {ctx,calls,nodes,flush}=browser();
  const a=ctx.checkLoyaltyByPhone();await flush();
  nodes.oPhone.value='79130000002';
  const b=ctx.checkLoyaltyByPhone();await flush();assert.equal(calls.length,4);
  calls[2].reply({valid:true,bones_awarded:7,referrer_name:'New'});
  calls[3].reply({loyalty_percent:10,orders_count:6,name:'New buyer'});
  await b;
  calls[0].reply({valid:false});calls[1].reply({loyalty_percent:99,name:'Old buyer'});
  await a;
  assert.equal(ctx.state().loyaltyPercent,10);
  assert.equal(ctx.state().referralBonesAwarded,7);
  assert.equal(nodes.oName.value,'New buyer');
});
test('checkout no longer queries partner self-order status',()=>{
  assert.doesNotMatch(html,/is-self-order|checkSelfOrderWarning|oSelfOrderBanner/);
});
test('failed loyalty and referral previews can retry; invalid input clears them',async()=>{
  const {ctx,calls,nodes,flush}=browser();
  const a=ctx.checkLoyaltyByPhone();await flush();
  calls[0].reply({},false);calls[1].reject(Error('offline'));await a;
  const b=ctx.checkLoyaltyByPhone();await flush();assert.equal(calls.length,4);
  calls[2].reply({valid:true,bones_awarded:5});calls[3].reply({loyalty_percent:3});await b;
  nodes.oPhone.value='';await ctx.checkLoyaltyByPhone();
  assert.equal(ctx.state().loyaltyPercent,0);
  assert.equal(ctx.state().referralCodeValid,false);
});
test('all storefront inline scripts compile and payment retains fresh discount validation',()=>{
  for(const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi))if(m[1].trim())new vm.Script(m[1]);
  assert.match(slice('async function launchYooKassaPaymentImpl()', '  // A checkout left open'),/await validateFirstPurchasePromo\(\)/);
  assert.match(html,/function resetCheckoutForm\(\) \{\s*clearCheckoutReadSlots\(\)/);
  assert.match(html,/function closeModal\(\) \{\s*stopCatalogPaymentCountdown\(\);\s*clearCheckoutReadSlots\(\)/);
});

function catalogForm(){
  const nodes=Object.fromEntries(['oPhone','oEmail','oName','oPickupSelect','oPickupOther','oPickup','oGroomerSelect','oGroomerWrap','oGroomerLinkHint','oConsentPD','oDeliveryAddress','oFirstPurchasePromo','checkout-step-error','checkout-next-btn'].map(id=>[id,{value:'',textContent:'',style:{},hidden:false,checked:false,disabled:false,options:[],appendChild(v){this.options.push(v);},set innerHTML(v){this.options=[];this.value='';},setAttribute(){}}]));
  nodes.oPhone.value='79130000001';nodes.oPickupSelect.value='salon-a';
  const calls=[],fieldErrors=[];
  const ctx=vm.createContext({
    document:{getElementById:id=>nodes[id],createElement:()=>({})},
    Date,AbortController,setTimeout,clearTimeout,
    window:{},cart:[{variantId:1,qty:1}],fulfillmentType:'pickup',
    setFieldError:(id,msg)=>fieldErrors.push([id,msg]),
    clearFieldErrors(){},renderBonesBlock(){},
    validatePhone:p=>p.length>=10,validateEmail:()=>true,
    fetch:(url,opts)=>new Promise((resolve,reject)=>{
      calls.push({url,opts,reply:data=>resolve({ok:true,json:async()=>data}),fail:()=>reject(Error('offline'))});
    })
  });
  vm.runInContext(
    slice('function createCheckoutReadSlot(', 'let loyaltyPercent')+
    slice('let firstPurchasePromoValid = false;', 'function onWantReceiptChange()')+
    slice('async function checkPointGroomers(', '// Возвращает id выбранного грумера.')+
    slice('function setCheckoutStepError(', '  // Сохраняем корректный номер')+
    "\n globalThis.reachedSummary=true; }",
    ctx);
  return {nodes,ctx,calls,fieldErrors,flush:()=>new Promise(resolve=>setImmediate(resolve))};
}
const advisors=(id,name)=>({partners:[{id,full_name:name}],default_partner_id:id,default_source:'auto_single'});
test('catalog checkout removes old groomer instantly, ignores A-B-A stale results, shares pending request',async()=>{
  const {ctx,nodes,calls,flush}=catalogForm();
  const a=ctx.checkPointGroomers('salon-a'),same=ctx.checkPointGroomers('salon-a');
  await flush();assert.equal(calls.length,1);
  nodes.oPickupSelect.value='salon-b';const b=ctx.checkPointGroomers('salon-b');await flush();
  assert.equal(nodes.oGroomerSelect.value,'');assert.equal(nodes.oGroomerSelect.disabled,true);
  assert.equal(calls[0].opts.signal.aborted,true);
  nodes.oPickupSelect.value='salon-a';const fresh=ctx.checkPointGroomers('salon-a');await flush();
  assert.equal(calls.length,3);
  calls[2].reply(advisors(33,'Fresh A'));assert.equal(await fresh,true);
  assert.equal(nodes.oGroomerSelect.value,'33');
  calls[0].reply(advisors(11,'Old A'));calls[1].reply(advisors(22,'Old B'));
  await Promise.all([a,same,b]);assert.equal(nodes.oGroomerSelect.value,'33');
  await ctx.checkPointGroomers('salon-a');assert.equal(calls.length,3);
});
test('checkout button explains missing consent without network calls and retries failed advisor list only explicitly',async()=>{
  const {ctx,nodes,calls,flush}=catalogForm();
  await ctx.goToPayment();
  assert.match(nodes['checkout-step-error'].textContent,/галочку согласия/);
  assert.equal(nodes['checkout-step-error'].hidden,false);
  assert.equal(nodes['checkout-next-btn'].disabled,false);
  assert.equal(calls.length,0);
  nodes.oConsentPD.checked=true;
  const initial=ctx.checkPointGroomers('salon-a');await flush();
  calls[0].fail();assert.equal(await initial,false);
  assert.equal(nodes.oGroomerWrap.style.display,'block');
  assert.match(nodes.oGroomerLinkHint.textContent,/Не удалось/);
  const retry=ctx.goToPayment();await flush();
  assert.equal(nodes['checkout-next-btn'].disabled,true);
  await ctx.goToPayment();assert.equal(calls.length,2);
  calls[1].reply(advisors(5,'Current'));await retry;
  assert.equal(nodes['checkout-next-btn'].disabled,false);
  assert.match(nodes['checkout-step-error'].textContent,/Список грумеров обновлён/);
  assert.equal(nodes.oGroomerSelect.value,'5');
  assert.notEqual(ctx.reachedSummary,true);
  const checkout=ctx.goToPayment();await flush();const quote=calls.at(-1);
  assert.equal(quote.url,'/api/personal-promo/validate');assert.equal(quote.opts.method,'POST');
  assert.equal(JSON.parse(quote.opts.body).code,'');quote.reply({valid:false,discount_percent:0});
  await checkout;assert.equal(ctx.reachedSummary,true);
});
test('failed explicit advisor retry shows one short error without duplicating the VPN notice',async()=>{
  const {ctx,nodes,calls,flush}=catalogForm();
  nodes.oConsentPD.checked=true;
  const initial=ctx.checkPointGroomers('salon-a');await flush();
  calls[0].fail();assert.equal(await initial,false);
  assert.match(nodes.oGroomerLinkHint.textContent,/Не удалось загрузить грумеров/);
  const retry=ctx.goToPayment();await flush();calls[1].fail();await retry;
  assert.equal(nodes.oGroomerLinkHint.style.display,'none');
  assert.equal(nodes['checkout-step-error'].textContent,'Не удалось загрузить список грумеров.');
  assert.equal(nodes['checkout-step-error'].hidden,false);
  assert.equal(nodes['checkout-next-btn'].disabled,false);
  assert.equal(calls.length,2);
});
test('empty advisor list is accepted only from a valid response; close invalidates pending state',async()=>{
  const {ctx,nodes,calls,flush}=catalogForm();
  nodes.oConsentPD.checked=true;
  const old=ctx.checkPointGroomers('salon-a');await flush();
  ctx.clearCheckoutReadSlots();assert.equal(calls[0].opts.signal.aborted,true);
  const next=ctx.checkPointGroomers('salon-a');await flush();
  calls[1].reply({partners:[],default_partner_id:null,default_source:null});assert.equal(await next,true);
  calls[0].reply(advisors(12,'Stale'));assert.equal(await old,false);
  assert.equal(nodes.oGroomerWrap.style.display,'none');
  const checkout=ctx.goToPayment();await flush();const quote=calls.at(-1);
  assert.equal(quote.url,'/api/personal-promo/validate');assert.equal(quote.opts.method,'POST');
  assert.equal(JSON.parse(quote.opts.body).code,'');quote.reply({valid:false,discount_percent:0});
  await checkout;assert.equal(ctx.reachedSummary,true);
});

function paymentConfirmationForm(){
  const nodes=Object.fromEntries(['oPhone','oEmail','oName','oLname','oPickupSelect','oPickupOther','oPickup','oGroomerSelect','oDeliveryAddress','oFirstPurchasePromo','oComment','oReferralCode','oConsentPD','checkoutModal','modal-step-2','checkout-step-error'].map(id=>[id,{value:'',checked:false,style:{},hidden:false,textContent:''}]));
  nodes.oPhone.value='79130000001';nodes.oPickupSelect.value='salon-a';nodes.oGroomerSelect.value='11';nodes.oConsentPD.checked=true;
  let open=true,backs=0;
  nodes.checkoutModal.classList={contains:()=>open};
  const ctx=vm.createContext({
    document:{getElementById:id=>nodes[id]},cart:[{variantId:1,qty:1,price:250}],fulfillmentType:'pickup',
    getCurrentCity:()=> 'krsk',checkoutFormEpoch:1,
    firstPurchasePromoValid:false,firstPurchasePromoPersonal:false,firstPurchasePromoPercent:0,referralCodeValid:false,
    isCurrentOrderSelfOrder:false,useBones:false,bonesToUse:0,
    backToStep1(){backs++;nodes['modal-step-2'].style.display='none';vm.runInContext('catalogConfirmedCheckout=null',ctx);}
  });
  vm.runInContext("let catalogConfirmedCheckout=null;\n"+
    slice('function setCheckoutStepError(', 'async function goToPayment()')+
    "\nglobalThis.confirmCheckout=()=>catalogConfirmedCheckout={key:catalogPaymentContextKey(),total:250};",ctx);
  return {nodes,ctx,close:()=>{open=false;},backs:()=>backs};
}
test('confirmed checkout cannot submit different salon, groomer, price, or withdrawn consent',()=>{
  for(const change of [
    ({nodes})=>{nodes.oPickupSelect.value='salon-b';},
    ({nodes})=>{nodes.oGroomerSelect.value='23';},
    ({ctx})=>{ctx.cart[0].price=360;},
    ({nodes})=>{nodes.oConsentPD.checked=false;},
    ({ctx})=>{ctx.bonesToUse=15;},
    ({ctx})=>{ctx.firstPurchasePromoPersonal=true;},
  ]){
    const f=paymentConfirmationForm(),confirmed=f.ctx.confirmCheckout();
    assert.equal(f.ctx.requireCatalogConfirmation(confirmed),true);
    change(f);
    assert.equal(f.ctx.requireCatalogConfirmation(confirmed),false);
    assert.equal(f.backs(),1);
    assert.match(f.nodes['checkout-step-error'].textContent,/Данные заказа изменились/);
  }
});
test('late payment preparation cannot change a newly confirmed or closed form',()=>{
  const f=paymentConfirmationForm(),old=f.ctx.confirmCheckout();
  f.nodes.oPickupSelect.value='salon-b';const fresh=f.ctx.confirmCheckout();
  assert.equal(f.ctx.requireCatalogConfirmation(old),false);
  assert.equal(f.backs(),0);
  assert.equal(f.ctx.requireCatalogConfirmation(fresh),true);
  f.close();
  assert.equal(f.ctx.requireCatalogConfirmation(fresh),false);
  assert.equal(f.backs(),0);
});
test('cart salon has priority over original QR and provider preparation precedes order creation',()=>{
  const body=slice('function resetCheckoutForm()', '// Публичные формы отправляют');
  assert.match(body,/currentCatalogPointFilter \|\| window\._qrPointId/);
  const launch=slice('async function launchYooKassaPaymentImpl()', '    let res,data;');
  const widget=launch.indexOf('await prepareYooKassaWidget()');
  const guard=launch.indexOf('if (!requireCatalogConfirmation(confirmation)) return;',widget);
  const order=launch.indexOf('const orderId');
  assert.ok(widget>=0&&guard>widget&&order>guard);
  assert.match(launch,/total !== confirmation.total/);
  assert.match(html,/Советник: ' \+ escapeHtml\(advisorText\)/);
});

test('catalog automatic quote ignores delayed previous number, recognizes listed phones and keeps ordinary checkout available',async()=>{
  const {ctx,nodes,calls,flush}=catalogForm();
  const old=ctx.validateFirstPurchasePromo();await flush();
  nodes.oPhone.value='79130000002';ctx.onFirstPurchasePromoContextChange();
  const fresh=ctx.validateFirstPurchasePromo();await flush();
  assert.equal(calls.length,2);
  assert.deepEqual(JSON.parse(calls[1].opts.body),{code:'',phone:'79130000002',point_id:'salon-a'});
  calls[1].reply({valid:false,discount_percent:0});assert.equal(await fresh,true);
  calls[0].reply({valid:true,personal:true,discount_percent:15});assert.equal(await old,false);
  assert.equal(ctx.getFirstPurchasePromoDiscount(1000),0);
  const a=ctx.validateFirstPurchasePromo();await flush();calls[2].reply({valid:true,personal:true,discount_percent:15});
  assert.equal(await a,true);assert.equal(ctx.getFirstPurchasePromoDiscount(1000),150);
  const stale=ctx.validateFirstPurchasePromo();await flush();ctx.clearCheckoutReadSlots();
  const b=ctx.validateFirstPurchasePromo();await flush();calls[4].reply({valid:true,personal:true,discount_percent:15});await b;
  calls[3].fail();assert.equal(await stale,false);assert.equal(ctx.getFirstPurchasePromoDiscount(1000),150);
});


function browsingFixture(search=''){
  const calls=[],visits=[],renders=[];
  let location={search};
  const ctx=vm.createContext({
    window:{location},URLSearchParams,console,
    loadProducts:async()=>calls.push('products'),
    loadSitePoints:async()=>calls.push('points'),
    loadSiteCities:async()=>calls.push('cities'),
    loadDiscountSettings:async()=>calls.push('discounts'),
    renderHeroProductExamples:()=>renders.push('hero'),
    renderFeatured:()=>renders.push('featured'),
    renderCatalog:()=>renders.push('catalog'),
    initFromQR:()=>visits.push('qr'),
    showPage:id=>visits.push(id),
    showSalonPage:async code=>visits.push('salon:'+code),
    handleRedirectPaymentReturn:async()=>visits.push('payment-return')
  });
  vm.runInContext(slice('function startBrowsingData()', 'function setupDeferredNews()')+
    slice('async function initializeStorefront()', 'setupDeferredNews();'),ctx);
  return {ctx,calls,visits,renders,location};
}

test('direct account, password reset and salon links do not bootstrap unrelated shop data',async()=>{
  for(const [search,expected] of [
    ['?page=account&open_orders=1','account'],
    ['?page=register','account'],
    ['?page=register&customer_reset_token=example','account'],
    ['?customer_reset_token=example','account'],
    ['?page=salon&salon=point-a','salon:point-a'],
    ['?salon=point-a','salon:point-a']
  ]){
    const f=browsingFixture(search);
    await f.ctx.initializeStorefront();
    assert.deepEqual(f.visits,[expected]);
    assert.deepEqual(f.calls,[]);
    assert.deepEqual(f.renders,[]);
    assert.equal(f.ctx.window._browsingDataPromise,undefined);
    assert.equal(!!f.ctx.window._openOrdersAfterAccountLogin,search.includes('open_orders=1'));
    assert.equal(!!f.ctx.window._openPetProfileAfterLogin,search==='?page=register');
    f.location.search='?page=catalog';
    await Promise.all([f.ctx.startBrowsingData(),f.ctx.startBrowsingData()]);
    assert.deepEqual(f.calls,['products','points','cities','discounts']);
    assert.equal(f.visits.filter(v=>v.startsWith('salon:')).length,expected.startsWith('salon:')?1:0);
  }
  const go=slice('function showPage(id) {','function toggleMenu()');
  assert.match(go,/\['payment-result', 'success', 'account', 'salon'\]\.includes\(id\)/);
});

test('ordinary catalogue and payment-return paths retain their existing initialization',async()=>{
  const catalog=browsingFixture('?page=catalog&ref=point-a');
  await catalog.ctx.initializeStorefront();
  assert.deepEqual(catalog.calls,['products','points','cities','discounts']);
  assert.deepEqual(catalog.visits,['qr','catalog']);
  const payment=browsingFixture('?payment_return=order-code');
  await payment.ctx.initializeStorefront();
  await payment.ctx.window._browsingDataPromise;
  assert.deepEqual(payment.visits,['payment-return']);
  assert.deepEqual(payment.calls,['products','points','cities','discounts']);
});

test('a catalogue already loading does not reopen a newly selected salon',async()=>{
  const f=browsingFixture('');
  const pending=f.ctx.startBrowsingData();
  f.location.search='?page=salon&salon=point-a';
  await pending;
  assert.deepEqual(f.visits,[]);
  assert.deepEqual(f.calls,['products','points','cities','discounts']);
});

test('catalogue reads share in-flight work, not old stock; failed responses can retry',async()=>{
  const calls=[];
  const ctx=vm.createContext({console:{error(){}},Math,products:[],
    fetch:url=>new Promise(resolve=>calls.push({url,resolve}))});
  vm.runInContext(slice('let productsInFlight = null;','// На первом экране показываем'),ctx);
  const a=ctx.loadProducts(),b=ctx.loadProducts();
  assert.equal(calls.length,1);
  calls[0].resolve({ok:true,json:async()=>({products:[{id:1,name:'Товар',variants:[{id:2,price:250,stock:{point:2}}]}]})});
  await Promise.all([a,b]);
  assert.equal(ctx.products[0].variants[0].stock.point,2);
  const fresh=ctx.loadProducts();
  assert.equal(calls.length,2);
  calls[1].resolve({ok:true,json:async()=>({products:[{id:1,variants:[{id:2,price:250,stock:{point:1}}]}]})});
  await fresh;
  assert.equal(ctx.products[0].variants[0].stock.point,1);
  const failed=ctx.loadProducts();
  calls[2].resolve({ok:false,json:async()=>({products:[{id:3,variants:[]}]})});await failed;
  assert.equal(ctx.products.length,0);
  const retry=ctx.loadProducts();
  assert.equal(calls.length,4);
  calls[3].resolve({ok:true,json:async()=>({products:[]})});await retry;
});

test('repeat order from a direct account visit waits for storefront data and ignores a replaced session',async()=>{
  const order={order_code:'old-order',items:[{name:'Товар',weight:'50 г',qty:2}]};
  const variant={id:2,weight:'50 г',price:250},added=[],pages=[];
  let token='first',loads=0,resolve;
  const ctx=vm.createContext({
    accountOrdersCache:[order],products:[],window:{},checkoutOrigin:'',
    getAccountToken:()=>token,
    startBrowsingData:()=>{loads++;return new Promise(r=>resolve=r);},
    loadProducts:()=>{throw Error('must not fetch twice');},
    addToCartQty:(p,qty,v)=>added.push({qty,price:v.price}),
    productVariants:p=>p.variants,trackGoal(){},showToast(){},pluralRu:()=> 'товар',showPage:id=>pages.push(id)
  });
  vm.runInContext(slice('async function reorderFromHistory(orderCode)', 'function updateCartCount()'),ctx);
  const first=ctx.reorderFromHistory('old-order');
  assert.equal(loads,1);assert.equal(added.length,0);
  token='second';resolve();await first;assert.equal(added.length,0);
  const second=ctx.reorderFromHistory('old-order');
  ctx.products=[{name:'Товар',variants:[variant]}];resolve();await second;
  assert.equal(loads,2);assert.equal(added.length,1);assert.equal(added[0].qty,2);assert.equal(added[0].price,250);
  assert.deepEqual(pages,['cart']);
});


test('legacy registration and bonus buttons open only the authenticated profile, with no shop bootstrap',()=>{
  const selected=[],tabs=[],pages=[],requests=[];
  const details={open:false};
  let token=null;
  const node={classList:{add(){},remove(){},toggle(){}}};
  const ctx=vm.createContext({
    window:{location:{href:'https://example.test/'},history:{replaceState(){}},scrollTo(){}},
    URL,getAccountToken:()=>token,
    document:{querySelectorAll:()=>[],getElementById:id=>{
      if(id==='account-pet-profile')return details;
      if(id==='page-account'||id==='page-catalog')pages.push(id);
      return node;
    }},
    closeMenu(){},startBrowsingData(){requests.push('shop');},renderAccountPage(){selected.push('account');},
    showAccountTab:id=>tabs.push(id),updateCatalogPointGate(){},renderCatalog(){},
    currentCatalogPointFilter:'existing',currentSalonPointId:null,
  });
  vm.runInContext(slice('function showPage(id) {','function toggleMenu()')+
    slice('function revealPendingPetProfile(){','function showAccountTab(id) {'),ctx);
  ctx.showPage('register');
  assert.deepEqual(selected,['account']);assert.deepEqual(pages,['page-account']);
  assert.deepEqual(requests,[]);assert.equal(ctx.window._openPetProfileAfterLogin,true);
  assert.equal(ctx.revealPendingPetProfile(),false);assert.equal(details.open,false);
  token='authorized';assert.equal(ctx.revealPendingPetProfile(),true);
  assert.deepEqual(tabs,['profile']);assert.equal(details.open,true);
  assert.equal(ctx.window._openPetProfileAfterLogin,false);
  assert.equal(ctx.revealPendingPetProfile(),false);
  ctx.showPage('register');ctx.showPage('catalog');
  assert.equal(ctx.window._openPetProfileAfterLogin,false);
  assert.equal(ctx.revealPendingPetProfile(),false);
  ctx.window._openOrdersAfterAccountLogin=true;ctx.showPage('register');
  assert.equal(ctx.revealPendingPetProfile(),false);
  assert.deepEqual(tabs,['profile']);
});
test('pet questionnaire is a single optional form and still submits all stored data and honors the bonus',()=>{
  assert.doesNotMatch(html,/resetRegisterPage|goToAccountFromRegister|submitRegisterPet|finishRegistration|_returnToRegisterAfterLogin|id="page-register"|id="reg-step-/);
  assert.match(html,/<details id="account-pet-profile"[^>]*>[\s\S]*?Данные питомца \(необязательно\)/);
  for(const name of ['name','birthday','breed','size','notes']){
    assert.equal((html.match(new RegExp('id="acc-profile-pet-'+name+'"','g'))||[]).length,1);
    assert.match(html,new RegExp("getElementById\\('acc-profile-pet-"+name+"'\\)\\.value = c\\.pet_"+name));
  }
  const save=slice('async function saveAccountProfile() {','async function saveAccountPassword() {');
  assert.match(save,/pet_name: petName, pet_birthday: petBirthday,\s*pet_breed: petBreed, pet_size: petSize, pet_notes: petNotes/);
  assert.match(save,/data\.bonesAwarded > 0/);
  assert.match(html,/150 косточек/);
  assert.match(html,/15% кэшбэком косточками/);
});
