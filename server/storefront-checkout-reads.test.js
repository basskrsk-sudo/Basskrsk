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
    renderBonesBlock(){},
    fetch:(url,opts)=>new Promise((resolve,reject)=>calls.push({url,opts,reply:(data,ok=true)=>resolve({ok,json:async()=>data}),reject})),
  });
  vm.runInContext(
    slice('function createCheckoutReadSlot(', 'let loyaltyPercent')+
    "let loyaltyPercent=0,lastKnownOrdersCount=0,isPetBirthdayCheckout=false,petNameCheckout='',referralCodeValid=false,referralBonesAwarded=0,referralReferrerName='',isCurrentOrderSelfOrder=false;\n"+
    slice('async function checkLoyaltyByPhone()', '// СБП снова доступна')+
    slice('async function checkSelfOrderWarning(', 'function syncPickupHiddenField()')+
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
  const stale=ctx.checkSelfOrderWarning();await flush();
  ctx.clearCheckoutReadSlots();
  const fresh=ctx.checkSelfOrderWarning();await flush();
  calls[5].reply({isSelfOrder:false});await fresh;
  calls[4].reply({isSelfOrder:true});await stale;
  assert.equal(ctx.state().isCurrentOrderSelfOrder,false);
});
test('self-order preview reuses same context briefly, refreshes before payment and after expiry; errors retry',async()=>{
  const {ctx,calls,nodes,flush,advance}=browser();
  const a=ctx.checkSelfOrderWarning(),b=ctx.checkSelfOrderWarning();await flush();
  assert.equal(calls.length,1);calls[0].reply({isSelfOrder:true});await Promise.all([a,b]);
  await ctx.checkSelfOrderWarning();assert.equal(calls.length,1);
  const fresh=ctx.checkSelfOrderWarning(true);await flush();
  assert.equal(calls.length,2);calls[1].reply({isSelfOrder:false});await fresh;
  assert.equal(ctx.state().isCurrentOrderSelfOrder,false);
  advance(5001);
  const expired=ctx.checkSelfOrderWarning();await flush();assert.equal(calls.length,3);
  calls[2].reject(Error('offline'));await expired;
  const retry=ctx.checkSelfOrderWarning();await flush();assert.equal(calls.length,4);
  nodes.oPickupSelect.value='other';await ctx.checkSelfOrderWarning();
  calls[3].reply({isSelfOrder:true});await retry;
  assert.equal(ctx.state().isCurrentOrderSelfOrder,false);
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
test('all storefront inline scripts compile and payment retains fresh self-order validation',()=>{
  for(const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi))if(m[1].trim())new vm.Script(m[1]);
  assert.match(slice('async function launchYooKassaPaymentImpl()', 'const percentBeforeValidation'),/await checkSelfOrderWarning\(true\)/);
  assert.match(html,/function resetCheckoutForm\(\) \{\s*clearCheckoutReadSlots\(\)/);
  assert.match(html,/function closeModal\(\) \{\s*stopCatalogPaymentCountdown\(\);\s*clearCheckoutReadSlots\(\)/);
});
