'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {sendMaxRewardText}=require('./max-reward-report-text');
const args={userId:'12345678',token:'test-token',caption:'Справка: 75 ₽',authorize:()=>{}};
test('MAX sends one text message only to the authorized user, with no files',async()=>{
  let authorized=false,calls=0;
  const result=await sendMaxRewardText({...args,chatId:'other',authorize:()=>{authorized=true;}},{request:async(url,options)=>{
    calls++;assert.equal(authorized,true);
    assert.equal(url,'https://platform-api2.max.ru/messages?user_id=12345678');
    assert.deepEqual(JSON.parse(options.body),{text:args.caption});
    assert.equal(options.redirect,'error');
    return {ok:true,json:async()=>({message:{body:{mid:'test-mid'}}})};
  }});
  assert.equal(calls,1);assert.equal(result.messageId,'test-mid');
});
test('MAX refuses invalid identities or revoked authorization and never retries ambiguous delivery',async()=>{
  let calls=0;
  const request=async()=>{calls++;return {ok:true,json:async()=>({})};};
  await assert.rejects(sendMaxRewardText({...args,userId:'-12'},{request}),{statusCode:403});
  await assert.rejects(sendMaxRewardText({...args,authorize:()=>{throw Error('denied');}},{request}),/denied/);
  assert.equal(calls,0);
  await assert.rejects(sendMaxRewardText(args,{request}),{statusCode:502});
  assert.equal(calls,1);
});
