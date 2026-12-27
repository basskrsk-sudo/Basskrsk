'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
function harness(code,result){
  const html=fs.readFileSync(path.join(__dirname,'..','public','p.html'),'utf8');
  const start=html.indexOf('async function validateQrPromo(showEmptyError) {');
  const end=html.indexOf('\n}\n\nasync function checkQrSelfOrder()',start);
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
