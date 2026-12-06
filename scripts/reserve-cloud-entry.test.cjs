'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {handler}=require('./reserve-cloud-entry.cjs');
const {paymentCredentials}=require('./build-emergency-payment.cjs');
const names=['RESERVE_STAGE_ONLY','RESERVE_YOOKASSA_CHECK','EMERGENCY_ENABLED','EMERGENCY_EXPECT_TEST','YOOKASSA_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SHOP_ID','YUKASSA_SECRET_KEY','EMERGENCY_SHOP_ID','EMERGENCY_SECRET_KEY','EMERGENCY_TELEGRAM_BOT_TOKEN'];

test('staging cannot accept payment routes or credentials',async()=>{
 const previous=Object.fromEntries(names.map(k=>[k,process.env[k]]));
 try{
  for(const k of names)delete process.env[k];
  process.env.RESERVE_STAGE_ONLY='1';
  process.env.EMERGENCY_ENABLED='0';
  process.env.EMERGENCY_EXPECT_TEST='1';
  const disabled=await handler({httpMethod:'POST',path:'/pay'});
  assert.equal(disabled.statusCode,503);
  assert.equal(JSON.parse(disabled.body).stage,'staging_disabled');
  assert.equal((await handler('{bad')).statusCode,400);
  const extra=await handler({action:'reserve-readiness',amount:100});
  assert.equal(extra.statusCode,503);
  process.env.EMERGENCY_ENABLED='1';
  assert.equal(JSON.parse((await handler({action:'reserve-readiness'})).body).stage,'disabled_guard');
  process.env.EMERGENCY_ENABLED='0';
  process.env.YOOKASSA_SECRET_KEY='synthetic';
  assert.equal(JSON.parse((await handler({action:'reserve-readiness'})).body).stage,'credentials_guard');
 }finally{
  for(const k of names){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}
 }
});

test('payment credentials accept existing aliases and reject conflicts',()=>{
 const expected={shop:'1555370',secret:'test_synthetic'};
 assert.deepEqual(paymentCredentials({YUKASSA_SHOP_ID:expected.shop,YUKASSA_SECRET_KEY:expected.secret}),expected);
 assert.deepEqual(paymentCredentials({EMERGENCY_SHOP_ID:expected.shop,EMERGENCY_SECRET_KEY:expected.secret}),expected);
 assert.deepEqual(paymentCredentials({YOOKASSA_SHOP_ID:expected.shop,YOOKASSA_SECRET_KEY:expected.secret,YUKASSA_SECRET_KEY:expected.secret}),expected);
 assert.throws(()=>paymentCredentials({YUKASSA_SHOP_ID:expected.shop,YOOKASSA_SHOP_ID:'1409606',YUKASSA_SECRET_KEY:expected.secret}));
 assert.throws(()=>paymentCredentials({YUKASSA_SHOP_ID:expected.shop,YUKASSA_SECRET_KEY:expected.secret,YOOKASSA_SECRET_KEY:'test_different'}));
 assert.throws(()=>paymentCredentials({YUKASSA_SHOP_ID:expected.shop}));
});
test('read-only provider check cannot create payments or use live credentials',async()=>{
 const previous=Object.fromEntries(names.map(k=>[k,process.env[k]]));
 const originalFetch=global.fetch;
 let calls=0;
 let response={type:'list',items:[{test:true,recipient:{account_id:'1555370'},id:'synthetic-do-not-return'}]};
 const action={action:'reserve-yookassa-check'};
 try{
  for(const k of names)delete process.env[k];
  Object.assign(process.env,{RESERVE_YOOKASSA_CHECK:'1',EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',YUKASSA_SHOP_ID:'1555370',YUKASSA_SECRET_KEY:'test_synthetic'});
  global.fetch=async (url,options)=>{
   calls++;
   assert.equal(url,'https://api.yookassa.ru/v3/payments?limit=1');
   assert.equal(options.method,'GET');
   assert.equal(options.body,undefined);
   assert.equal(options.redirect,'error');
   return {ok:true,json:async()=>response};
  };
  assert.equal((await handler({httpMethod:'POST',path:'/pay'})).statusCode,503);
  assert.equal((await handler({...action,amount:250})).statusCode,503);
  assert.equal(calls,0);
  process.env.EMERGENCY_ENABLED='1';
  assert.equal(JSON.parse((await handler(action)).body).stage,'disabled_guard');
  process.env.EMERGENCY_ENABLED='0';
  process.env.YUKASSA_SHOP_ID='1409606';
  assert.equal(JSON.parse((await handler(action)).body).stage,'test_credentials');
  process.env.YUKASSA_SHOP_ID='1555370';
  process.env.YUKASSA_SECRET_KEY='live_synthetic';
  assert.equal(JSON.parse((await handler(action)).body).stage,'test_credentials');
  assert.equal(calls,0);
  process.env.YUKASSA_SECRET_KEY='test_synthetic';
  let result=await handler(JSON.stringify(action));
  assert.equal(result.statusCode,200);
  assert.deepEqual(JSON.parse(result.body),{ok:true,shopId:'1555370',authenticated:true,testPaymentObserved:true,paymentsEnabled:false});
  assert.equal(calls,1);
  response={type:'list',items:[{test:false,recipient:{account_id:'1555370'}}]};
  assert.equal(JSON.parse((await handler(action)).body).stage,'provider_response');
  response={type:'list',items:[{test:true,recipient:{account_id:'1409606'}}]};
  assert.equal(JSON.parse((await handler(action)).body).stage,'provider_response');
  response={type:'list',items:[]};
  result=await handler(action);
  assert.equal(result.statusCode,200);
  assert.equal(JSON.parse(result.body).testPaymentObserved,false);
 }finally{
  global.fetch=originalFetch;
  for(const k of names){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}
 }
});
