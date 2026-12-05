'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {handler}=require('./reserve-cloud-entry.cjs');

test('staging cannot accept payment routes or credentials',async()=>{
 const names=['RESERVE_STAGE_ONLY','EMERGENCY_ENABLED','EMERGENCY_EXPECT_TEST','YOOKASSA_SHOP_ID','YOOKASSA_SECRET_KEY','EMERGENCY_TELEGRAM_BOT_TOKEN'];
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
