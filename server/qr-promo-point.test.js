'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
function harness(code,result){
  const html=fs.readFileSync(path.join(__dirname,'..','public','p.html'),'utf8');
  const start=html.indexOf('async function validateQrPromo(showEmptyError) {');
  const end=html.indexOf('\n}\n\nfunction showErr(',start);
  assert.ok(start>=0&&end>start);
  const fields={qrPromo:{value:code},phone:{value:'9001234567'},qrPromoMsg:{textContent:'',style:{}}};
  let request;
  const context={CTX:{pointId:'dog-style'},document:{getElementById:id=>fields[id]},
    normPhone:value=>'+7'+value,encodeURIComponent,QR_PROMO_SEQUENCE:0,QR_PROMO_VALID:false,QR_PROMO_PERCENT:0,QR_PROMO_CODE:'',
    updateQrPayButton(){},invalidateQrPromo(){},fetchQrPrecheck:async(url,options)=>{
      request={url,options};return {ok:true,json:async()=>result};
    }};
  vm.runInNewContext(html.slice(start,end+2)+'\nthis.validatePromo=validateQrPromo;',context);
  return {context,fields,getRequest:()=>request};
}
test('QR regular promo quote includes the actual pickup point',async()=>{
  const h=harness('hv20-007',{valid:true,discount_percent:20,promo_code:'HV20-007'});
  assert.equal(await h.context.validatePromo(true),true);
  const request=h.getRequest();assert.equal(request.url,'/api/personal-promo/validate');
  assert.equal(request.options.method,'POST');
  assert.deepEqual(JSON.parse(request.options.body),{code:'HV20-007',phone:'+79001234567',point_id:'dog-style'});
  assert.equal(h.context.QR_PROMO_CODE,'HV20-007');assert.equal(h.context.QR_PROMO_PERCENT,20);
});
test('QR phone alone activates personal discount without submitting a promo code',async()=>{
  const h=harness('',{valid:true,personal:true,discount_percent:15,promo_code:null});
  assert.equal(await h.context.validatePromo(false),true);
  assert.equal(JSON.parse(h.getRequest().options.body).code,'');
  assert.equal(h.context.QR_PROMO_CODE,'');assert.equal(h.context.QR_PROMO_PERCENT,15);
  assert.equal(h.context.QR_PROMO_VALID,true);
  assert.match(h.fields.qrPromoMsg.textContent,/Для своих.*15%/);
});
test('QR unlisted phone without a promo keeps checkout available',async()=>{
  const h=harness('',{valid:false,discount_percent:0});
  assert.equal(await h.context.validatePromo(false),true);
  assert.equal(h.context.QR_PROMO_VALID,false);
  assert.equal(h.fields.qrPromoMsg.textContent,'');
});

test('QR personal reward quote includes exact advisor and choice without a discount',async()=>{
 const h=harness('',{valid:true,reward:true,reward_available:true,discount_percent:0});
 h.fields.advisor={value:'23'};h.fields.qrPartnerBenefit={value:'reward'};h.fields.qrPartnerBenefitWrap={hidden:false};
 assert.equal(await h.context.validatePromo(false),true);
 assert.deepEqual(JSON.parse(h.getRequest().options.body),{code:'',phone:'+79001234567',point_id:'dog-style',partner_id:23,benefit:'reward'});
 assert.equal(h.context.QR_PROMO_VALID,false);assert.equal(h.context.QR_PROMO_PERCENT,0);
 assert.match(h.fields.qrPromoMsg.textContent,/вознаграждение/);
});
test('reward quote cannot silently fall back to discount after an eligibility change',async()=>{
 const h=harness('',{valid:true,personal:true,discount_percent:15});
 h.fields.advisor={value:'23'};h.fields.qrPartnerBenefit={value:'reward'};h.fields.qrPartnerBenefitWrap={hidden:false};
 assert.equal(await h.context.validatePromo(false),false);assert.equal(h.context.QR_PROMO_VALID,false);
});


// The real three storefront controllers, with only the quote transport and DOM
// isolated. Server/payment snapshots keep the existing wire protocol.
const benefitFlows=[
 {file:'index.html',prefix:'o',quote:'validateFirstPurchasePromo',start:'async function validateFirstPurchasePromo(showEmptyError = false)',end:'\nfunction getFirstPurchasePromoDiscount(',set:'setCatalogBenefitValue',choose:'chooseCatalogBenefit',phone:'oPhone',promo:'oFirstPurchasePromo',advisor:'oGroomerSelect'},
 {file:'p.html',prefix:'qr',quote:'validateQrPromo',start:'async function validateQrPromo(showEmptyError)',end:'\nfunction showErr(',set:'setQrBenefitValue',choose:'chooseQrBenefit',phone:'phone',promo:'qrPromo',advisor:'advisor'},
 {file:'miniapp.html',prefix:'mini',quote:'applyPromo',start:'async function applyPromo(showEmptyError=true)',end:'\nasync function reloadStock(',set:'setMiniBenefitValue',choose:'chooseMiniBenefit',phone:'buyerPhone',promo:'promoInput',advisor:'advisorSelect'}
];
function benefitHarness(flow){
 const html=fs.readFileSync(path.join(__dirname,'..','public',flow.file),'utf8');
 const start=html.indexOf('// hm-benefit-switch-controller'),end=html.indexOf('// end hm-benefit-switch-controller',start);
 const qStart=html.indexOf(flow.start),qEnd=html.indexOf(flow.end,qStart);
 assert.ok(start>=0&&end>start&&qStart>=0&&qEnd>qStart,flow.file);
 const id=flow.prefix+'PartnerBenefit';
 function field(value=''){return {value,hidden:false,textContent:'',style:{},attrs:{},setAttribute(k,v){this.attrs[k]=v}}}
 const fields={
   [id]:field(),[id+'Wrap']:Object.assign(field(),{hidden:true}),
   [id+'Discount']:field(),[id+'Reward']:field(),
   [flow.phone]:field('+79001234567'),[flow.promo]:field('HV15'),[flow.advisor]:field('23'),
   oPickupSelect:field('dog-style'),buyerName:field('Test'),
   qrPromoMsg:field(),'first-purchase-promo-msg':field(),'first-purchase-promo-policy-notice':field(),
   promoMessage:field(),'modal-step-2':{style:{display:'none'}}
 };
 const calls=[];
 let eligibility='both',failReward=false,intercept=null;
 async function quote(url,options){
  assert.equal(url,'/api/personal-promo/validate');assert.equal(options.method,'POST');
  const body=JSON.parse(options.body);calls.push(body);
  if(intercept){const wait=intercept;intercept=null;await wait;}
  if(body.benefit==='reward'){
   if(failReward)throw Error('network');
   if(eligibility!=='both')return {valid:false,error:'Unavailable'};
   return {valid:true,personal:false,reward:true,reward_available:true,discount_percent:0,promo_code:null,notice:'Reward'};
  }
  if(eligibility==='both'||eligibility==='discount')return {valid:true,personal:true,reward_available:eligibility==='both',discount_percent:15,promo_code:null};
  return body.code?{valid:true,personal:false,discount_percent:10,promo_code:body.code}:{valid:false,discount_percent:0};
 }
 const context={document:{getElementById:id=>fields[id]},el:id=>fields[id],window:{HvostAndroidPayment:{pending:()=>null}},
  setTimeout,clearTimeout,readPendingQrPayment:()=>null,CTX:{pointId:'dog-style'},
  normPhone:v=>v,cleanPhone:v=>v,QR_PAYMENT_BUSY:false,QR_PAYMENT_PREPARING:false,
  QR_PROMO_SEQUENCE:0,QR_PROMO_VALID:false,QR_PROMO_PERCENT:0,QR_PROMO_CODE:'',
  updateQrPayButton(){},invalidateQrPromo(){},fetchQrPrecheck:async(url,options)=>({ok:true,json:()=>quote(url,options)}),
  checkoutStepRun:null,checkoutLaunchRunning:false,checkoutFormEpoch:1,discountQuoteSequence:0,
  firstPurchasePromoValid:false,firstPurchasePromoPersonal:false,firstPurchasePromoPercent:0,
  firstPurchasePromoPartnerName:'',lastCheckedFirstPurchasePromoKey:'',
  firstPurchasePromoOffer:()=>({percent:()=>15}),updateFirstPurchasePromoNotice(){},renderBonesBlock(){},
  readCheckoutJson:(url,{requestOptions})=>quote(url,requestOptions),
  miniPayRunning:false,miniPromoSequence:0,state:{view:'checkout',pointId:'dog-style',paymentUncertain:false},
  api:quote,promoKey:()=>'',updateMiniDiscount(){},toast(){}};
 vm.runInNewContext(html.slice(start,end)+'\n'+html.slice(qStart,qEnd),context);
 context[flow.set]('');
 const validate=()=>context[flow.quote](false);
 const selected=()=>fields[id].value;
 const percent=()=>flow.prefix==='o'?context.firstPurchasePromoPercent:flow.prefix==='qr'?context.QR_PROMO_PERCENT:context.state.promoInfo?.discount_percent||0;
 return {fields,id,context,calls,validate,selected,percent,choose:n=>context[flow.choose](n),reset:()=>context[flow.set](''),
   setEligibility:v=>{eligibility=v},failReward:()=>{failReward=true},delay:p=>{intercept=p}};
}
for(const flow of benefitFlows){
 test(flow.file+' defaults to server-confirmed reward, discount remains explicit and stable',async()=>{
  const h=benefitHarness(flow);
  assert.equal(h.fields[h.id+'Wrap'].hidden,true);
  assert.equal(h.fields[h.id+'Reward'].attrs['aria-pressed'],'true');
  assert.equal(await h.validate(),true);
  assert.deepEqual(h.calls.map(x=>x.benefit||null),[null,'reward']);
  assert.equal(h.calls[1].code,'');
  assert.equal(h.selected(),'reward');assert.equal(h.percent(),0);
  assert.equal(h.fields[h.id+'Wrap'].hidden,false);
  await h.choose(0);
  assert.equal(h.selected(),'discount');assert.equal(h.percent(),15);
  assert.equal(h.fields[h.id+'Discount'].attrs['aria-pressed'],'true');
  assert.equal(h.fields[h.id+'Reward'].attrs['aria-pressed'],'false');
  assert.equal(await h.validate(),true);
  assert.equal(h.selected(),'discount');assert.equal(h.percent(),15);
  assert.deepEqual(h.calls.map(x=>x.benefit||null),[null,'reward',null,null]);
  await h.choose(1);
  assert.equal(h.selected(),'reward');assert.equal(h.percent(),0);
  h.reset();h.fields[h.id+'Wrap'].hidden=true;
  assert.equal(await h.validate(),true);assert.equal(h.selected(),'reward');
 });
 test(flow.file+' keeps ordinary and discount-only buyers unchanged',async()=>{
  for(const kind of ['ordinary','discount']){
   const h=benefitHarness(flow);h.setEligibility(kind);
   h.fields[flow.promo].value='';
   assert.equal(await h.validate(),true);
   assert.equal(h.selected(),'');assert.equal(h.fields[h.id+'Wrap'].hidden,true);
   assert.equal(h.calls.length,1);assert.equal(h.calls[0].benefit,undefined);
   assert.equal(h.percent(),kind==='discount'?15:0);
  }
 });
 test(flow.file+' blocks payment when default reward quote fails or eligibility changes',async()=>{
  const h=benefitHarness(flow);h.failReward();
  assert.equal(await h.validate(),false);
  assert.equal(h.selected(),'reward');assert.equal(h.percent(),0);
  const x=benefitHarness(flow);assert.equal(await x.validate(),true);
  x.setEligibility('discount');
  assert.equal(await x.validate(),false);assert.equal(x.selected(),'reward');assert.equal(x.percent(),0);
 });
 test(flow.file+' stale eligibility response cannot choose reward after phone changes',async()=>{
  const h=benefitHarness(flow);let release;
  h.delay(new Promise(resolve=>{release=resolve}));
  const pending=h.validate();h.fields[flow.phone].value='+79007654321';h.setEligibility('ordinary');
  release();
  assert.equal(await pending,false);
  assert.equal(h.selected(),'');assert.equal(h.calls.length,1);
  assert.equal(h.fields[h.id+'Wrap'].hidden,true);
 });
}
