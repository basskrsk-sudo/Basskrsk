'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHandler}=require('./reserve-notify-inspect.cjs');
const env={RESERVE_NOTIFY_INSPECT_ONLY:'1',RESERVE_NOTIFY_CHECK:'1',EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1'};
test('private inspection accepts only the two exact diagnostic actions',async()=>{
 const calls=[];
 const handler=createHandler({env,inspect:async input=>{calls.push(input.action);return {statusCode:200};}});
 for(const action of ['reserve-notify-check','reserve-notify-max-check']){
  assert.equal((await handler(JSON.stringify({action}))).statusCode,200);
 }
 for(const input of [{action:'reserve-notify-paid',confirmChatId:'-1'},{action:'reserve-notify-max-attempt'},{action:'reserve-notify-resolve-chat',username:'@example'},{action:'reserve-notify-check',body:'{}'},{action:'reserve-test-create'},{action:'reserve-notify-check',confirmChatId:'-1'},null,[], '{', ' '.repeat(257)]){
  assert.equal((await handler(input)).statusCode,400);
 }
 assert.deepEqual(calls,['reserve-notify-check','reserve-notify-max-check']);
});
test('inspection rejects enabled payments, missing guards and payment or database settings',async()=>{
 for(const delta of [{RESERVE_NOTIFY_INSPECT_ONLY:'0'},{RESERVE_NOTIFY_CHECK:''},{EMERGENCY_ENABLED:'1'},{EMERGENCY_EXPECT_TEST:'0'},{YOOKASSA_SECRET_KEY:'synthetic'},{RESERVE_RECONCILE_SECRET:'synthetic'},{EMERGENCY_SIGNING_KEY:'synthetic'},{RESERVE_YDB_ENDPOINT:'synthetic'}]){
  const handler=createHandler({env:{...env,...delta},inspect:()=>{throw Error('must not inspect');}});
  assert.equal((await handler({action:'reserve-notify-check'})).statusCode,503);
 }
});
