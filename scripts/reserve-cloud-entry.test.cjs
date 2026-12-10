'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {handler,testPurchase,notificationCheck,journalAudit,reconcileReserve}=require('./reserve-cloud-entry.cjs');
const {paymentCredentials,sendReserveNotification,sendReserveMaxNotification,maxNotificationConfig}=require('./build-emergency-payment.cjs');
const names=['EMERGENCY_MAX_BOT_TOKEN','EMERGENCY_MAX_CHAT_ID','RESERVE_RECONCILE_ONLY','RESERVE_RECONCILE_SHOP','RESERVE_RECONCILE_SECRET','RESERVE_RECONCILE_EXPIRES','RESERVE_JOURNAL_AUDIT','EMERGENCY_SIGNING_KEY','RESERVE_NOTIFY_CHECK','RESERVE_NOTIFY_EXPIRES','EMERGENCY_TELEGRAM_CHAT_ID','RESERVE_TEST_PURCHASE','RESERVE_TEST_SESSION','RESERVE_TEST_EXPIRES','RESERVE_STAGE_ONLY','RESERVE_YOOKASSA_CHECK','EMERGENCY_ENABLED','EMERGENCY_EXPECT_TEST','YOOKASSA_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SHOP_ID','YUKASSA_SECRET_KEY','EMERGENCY_SHOP_ID','EMERGENCY_SECRET_KEY','EMERGENCY_TELEGRAM_BOT_TOKEN'];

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

test('private test purchase uses fixed catalog cart, test-only source, durable attempt, and repeat confirmation',async()=>{
 const previous=Object.fromEntries(names.map(k=>[k,process.env[k]]));
 const rows=new Map(),created=[];
 const catalog={createdAt:new Date().toISOString(),points:[{id:'p1',name:'Salon',partners:[{id:'7',name:'Groomer'}],defaultPartner:'7'}],variants:[{id:'10',name:'Treat',price:25000}]};
 let payment,confirmed=false;
 const deps={catalog:()=>catalog,store:{async insertIfAbsent(k,v){if(rows.has(k))return false;rows.set(k,v);return true;}},provider:async(c,path,payload,key)=>{
   assert.equal(c.shop,'1555370');
   if(path==='/payments'){
     assert.equal(rows.size,1);
     assert.equal(payload.metadata.source,'hvostmarket_emergency_staging_v1');
     assert.equal(payload.metadata.partner_id,'7');
     assert.equal(payload.amount.value,'250.00');
     assert.equal(payload.receipt.customer.email,'reserve-test@example.com');
     created.push({payload,key});
     payment={id:'payment-test-12345',test:true,recipient:{account_id:'1555370'},metadata:payload.metadata,amount:payload.amount,status:'pending',paid:false,confirmation:{confirmation_url:'https://yookassa.ru/checkout/example'}};
     return payment;
   }
   assert.equal(path,'/payments/payment-test-12345');
   return {...payment,status:confirmed?'succeeded':'pending',paid:confirmed};
 }};
 try{
   for(const k of names)delete process.env[k];
   Object.assign(process.env,{RESERVE_TEST_PURCHASE:'1',RESERVE_TEST_SESSION:'a'.repeat(32),RESERVE_TEST_EXPIRES:String(Date.now()+60000),EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',YUKASSA_SHOP_ID:'1555370',YUKASSA_SECRET_KEY:'test_synthetic'});
   const create={action:'reserve-test-create'},confirm={action:'reserve-test-confirm',paymentId:'payment-test-12345'};
   assert.equal((await testPurchase({...create,amount:'1.00'},deps)).statusCode,400);
   assert.equal((await handler({httpMethod:'POST',path:'/pay'})).statusCode,400);
   process.env.YUKASSA_SECRET_KEY='live_synthetic';
   assert.equal(JSON.parse((await testPurchase(create,deps)).body).stage,'test_credentials');
   process.env.YUKASSA_SECRET_KEY='test_synthetic';
   const expiry=process.env.RESERVE_TEST_EXPIRES;
   process.env.RESERVE_TEST_EXPIRES='1';
   assert.equal(JSON.parse((await testPurchase(create,deps)).body).stage,'test_session');
   process.env.RESERVE_TEST_EXPIRES=expiry;
   assert.equal(created.length,0);
   let result=await testPurchase(create,deps);
   assert.equal(result.statusCode,200);
   assert.equal(JSON.parse(result.body).confirmationUrl,'https://yookassa.ru/checkout/example');
   assert.equal((await testPurchase(create,deps)).statusCode,200);
   assert.deepEqual(created[0],created[1]);
   assert.equal((await testPurchase(confirm,deps)).statusCode,409);
   confirmed=true;
   result=await testPurchase(confirm,deps);
   assert.equal(result.statusCode,200);
   assert.equal(JSON.parse(result.body).duplicate,true);
   assert.equal(rows.size,2);
   assert.equal((await testPurchase(confirm,deps)).statusCode,200);
   assert.equal(rows.size,2);
 }finally{for(const k of names){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}}
});

test('notification diagnostic is read-only until the configured recipient is explicitly confirmed',async()=>{
 const previous=Object.fromEntries(names.map(k=>[k,process.env[k]]));
 const calls=[];
 const transport=async(url,options)=>{
   assert.equal(options.method,'POST');
   assert.equal(options.redirect,'error');
   const method=url.split('/').pop(),body=JSON.parse(options.body);
   calls.push(method);
   if(method==='getMe')return {ok:true,json:async()=>({ok:true,result:{is_bot:true,username:'test_bot'}})};
   if(method==='getChat'){
     assert.equal(body.chat_id,'-100123');
     return {ok:true,json:async()=>({ok:true,result:{id:-100123,type:'supergroup',title:'Test operators'}})};
   }
   assert.equal(method,'sendMessage');
   assert.equal(body.chat_id,'-100123');
   assert.match(body.text,/^ТЕСТ — /);
   assert.match(body.text,/Не является реальной продажей/);
   assert.match(body.text,/90.00/);
   return {ok:true,json:async()=>({ok:true,result:{message_id:1}})};
 };
 try{
   for(const k of names)delete process.env[k];
   Object.assign(process.env,{RESERVE_NOTIFY_CHECK:'1',RESERVE_NOTIFY_EXPIRES:String(Date.now()+60000),EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',EMERGENCY_TELEGRAM_BOT_TOKEN:'123456:synthetic',EMERGENCY_TELEGRAM_CHAT_ID:'-100123'});
   assert.equal((await handler({httpMethod:'POST',path:'/pay'})).statusCode,400);
   const inspect={action:'reserve-notify-check'};
   const result=await notificationCheck(inspect,transport);
   assert.equal(result.statusCode,200);
   assert.deepEqual(JSON.parse(result.body),{ok:true,bot:'test_bot',chatId:'-100123',chatType:'supergroup',chatTitle:'Test operators',paymentsEnabled:false});
   assert.deepEqual(calls,['getMe','getChat']);
   assert.equal((await notificationCheck({action:'reserve-notify-paid'},transport)).statusCode,400);
   assert.equal((await notificationCheck({action:'reserve-notify-paid',confirmChatId:'-100999'},transport)).statusCode,400);
   assert.equal(calls.length,2);
   for(const kind of ['attempt','paid']){
     const response=await notificationCheck({action:'reserve-notify-'+kind,confirmChatId:'-100123'},transport);
     assert.deepEqual(JSON.parse(response.body),{ok:true,kind,delivered:true,test:true,paymentsEnabled:false});
   }
   assert.equal(calls.filter(x=>x==='sendMessage').length,2);
   process.env.YOOKASSA_SECRET_KEY='synthetic';
   assert.equal(JSON.parse((await notificationCheck(inspect,transport)).body).stage,'disabled_guard');
   delete process.env.YOOKASSA_SECRET_KEY;
   process.env.RESERVE_NOTIFY_EXPIRES='1';
   assert.equal(JSON.parse((await notificationCheck(inspect,transport)).body).stage,'test_session');
   assert.equal(calls.length,8);
 }finally{
   for(const k of names){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}
 }
});


test('public chat lookup never sends a message or changes the configured recipient',async()=>{
 const previous=Object.fromEntries(names.map(k=>[k,process.env[k]]));
 const calls=[];
 const lookup={action:'reserve-notify-resolve-chat',username:'@hvostomarket'};
 const transport=async(url,options)=>{
   const method=url.split('/').pop(),body=JSON.parse(options.body);
   calls.push(method);
   if(method==='getMe')return {ok:true,json:async()=>({ok:true,result:{is_bot:true,username:'test_bot'}})};
   assert.equal(method,'getChat');
   assert.equal(body.chat_id,'@hvostomarket');
   return {ok:true,json:async()=>({ok:true,result:{id:-1009876543210,type:'channel',title:'Test channel',username:'hvostomarket'}})};
 };
 try{
   for(const k of names)delete process.env[k];
   Object.assign(process.env,{RESERVE_NOTIFY_CHECK:'1',RESERVE_NOTIFY_EXPIRES:String(Date.now()+60000),EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',EMERGENCY_TELEGRAM_BOT_TOKEN:'123456:synthetic',EMERGENCY_TELEGRAM_CHAT_ID:'-100123'});
   assert.equal((await notificationCheck({...lookup,username:'https://t.me/hvostomarket'},transport)).statusCode,400);
   assert.equal((await notificationCheck({...lookup,confirmChatId:'-100123'},transport)).statusCode,400);
   const result=await notificationCheck(lookup,transport);
   assert.equal(result.statusCode,200);
   assert.deepEqual(JSON.parse(result.body),{ok:true,bot:'test_bot',chatId:'-1009876543210',chatType:'channel',chatTitle:'Test channel',matchesConfigured:false,paymentsEnabled:false});
   assert.deepEqual(calls,['getMe','getChat']);
   assert.equal(process.env.EMERGENCY_TELEGRAM_CHAT_ID,'-100123');
   assert.equal((await notificationCheck({action:'reserve-notify-paid',confirmChatId:'-1009876543210'},transport)).statusCode,400);
   assert.deepEqual(calls,['getMe','getChat']);
 }finally{
   for(const k of names){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}
 }
});


test('notification diagnosis retries transient read errors and returns only safe failure codes',async()=>{
 const previous=Object.fromEntries(names.map(k=>[k,process.env[k]]));
 const input={action:'reserve-notify-check'};
 const bot={ok:true,json:async()=>({ok:true,result:{is_bot:true,username:'test_bot'}})};
 const chat={ok:true,json:async()=>({ok:true,result:{id:-100123,type:'supergroup',title:'Test operators'}})};
 try{
   for(const k of names)delete process.env[k];
   Object.assign(process.env,{RESERVE_NOTIFY_CHECK:'1',RESERVE_NOTIFY_EXPIRES:String(Date.now()+60000),EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',EMERGENCY_TELEGRAM_BOT_TOKEN:'123456:synthetic',EMERGENCY_TELEGRAM_CHAT_ID:'-100123'});
   let calls=[];
   const retried=await notificationCheck(input,async(url)=>{
     const method=url.split('/').pop();calls.push(method);
     if(calls.length===1)throw Object.assign(Error('sensitive URL and token'),{name:'TimeoutError'});
     return method==='getMe'?bot:chat;
   });
   assert.equal(retried.statusCode,200);
   assert.deepEqual(calls,['getMe','getMe','getChat']);
   calls=[];
   const timeout=await notificationCheck(input,async()=>{calls.push('getMe');throw Object.assign(Error('123456:synthetic'),{name:'TimeoutError'});});
   assert.equal(timeout.statusCode,503);
   assert.deepEqual(JSON.parse(timeout.body),{ok:false,stage:'bot',reason:'timeout',attempts:2,paymentsEnabled:false});
   assert.equal(calls.length,2);
   assert.ok(!timeout.body.includes('synthetic'));
   calls=[];
   const unauthorized=await notificationCheck(input,async()=>{calls.push('getMe');return {ok:false,status:401};});
   assert.deepEqual(JSON.parse(unauthorized.body),{ok:false,stage:'bot',reason:'unauthorized',httpStatus:401,attempts:1,paymentsEnabled:false});
   assert.equal(calls.length,1);
   calls=[];
   const invalidChat=await notificationCheck(input,async(url)=>{
     const method=url.split('/').pop();calls.push(method);
     return method==='getMe'?bot:{ok:false,status:400};
   });
   assert.deepEqual(JSON.parse(invalidChat.body),{ok:false,stage:'chat',reason:'bad_request',httpStatus:400,attempts:1,paymentsEnabled:false});
   assert.deepEqual(calls,['getMe','getChat']);
   calls=[];
   const serverError=await notificationCheck(input,async(url)=>{
     const method=url.split('/').pop();calls.push(method);
     return method==='getMe'?bot:{ok:false,status:503};
   });
   assert.deepEqual(JSON.parse(serverError.body),{ok:false,stage:'chat',reason:'upstream_unavailable',httpStatus:503,attempts:2,paymentsEnabled:false});
   assert.deepEqual(calls,['getMe','getChat','getChat']);
   calls=[];
   const delivery=await notificationCheck({action:'reserve-notify-paid',confirmChatId:'-100123'},async(url)=>{
     const method=url.split('/').pop();calls.push(method);
     if(method==='getMe')return bot;
     if(method==='getChat')return chat;
     throw Error('unconfirmed send');
   });
   assert.deepEqual(JSON.parse(delivery.body),{ok:false,stage:'delivery',reason:'delivery_not_confirmed',paymentsEnabled:false});
   assert.deepEqual(calls,['getMe','getChat','sendMessage']);
 }finally{
   for(const k of names){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}
 }
});


test('journal audit is disabled checkout only, rejects secrets and unsafe requests',async()=>{
 const previous=Object.fromEntries(names.map(k=>[k,process.env[k]]));
 const action={action:'reserve-journal-audit'};
 const order='EM-'+'a'.repeat(32),paymentId='payment-123456';
 const summary={livePaid:{count:1,more:false},paymentRecorded:true};
 let calls=0;
 const deps={audit:async input=>{calls++;assert.deepEqual(input,{order,paymentId});return summary;}};
 try{
   for(const k of names)delete process.env[k];
   Object.assign(process.env,{RESERVE_JOURNAL_AUDIT:'1',RESERVE_STAGE_ONLY:'1',EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1'});
   assert.equal((await handler({httpMethod:'POST',path:'/pay'})).statusCode,400);
   assert.equal((await journalAudit({...action,amount:9000},deps)).statusCode,400);
   assert.equal((await journalAudit({...action,order:'EM-invalid'},deps)).statusCode,400);
   assert.equal((await journalAudit({...action,paymentId:'a;DROP TABLE'},deps)).statusCode,400);
   process.env.EMERGENCY_ENABLED='1';
   assert.equal(JSON.parse((await journalAudit(action,deps)).body).stage,'disabled_guard');
   process.env.EMERGENCY_ENABLED='0';
   process.env.RESERVE_NOTIFY_CHECK='1';
   assert.equal(JSON.parse((await journalAudit(action,deps)).body).stage,'disabled_guard');
   delete process.env.RESERVE_NOTIFY_CHECK;
   process.env.EMERGENCY_SECRET_KEY='synthetic';
   assert.equal(JSON.parse((await journalAudit(action,deps)).body).stage,'credentials_guard');
   delete process.env.EMERGENCY_SECRET_KEY;
   assert.equal(calls,0);
   const result=await journalAudit(JSON.stringify({...action,order,paymentId}),deps);
   assert.equal(result.statusCode,200);
   assert.deepEqual(JSON.parse(result.body),{ok:true,...summary,paymentsEnabled:false,readOnly:true});
   assert.equal(calls,1);
   const fail=await journalAudit(action,{audit:async()=>{throw Error('sensitive data');}});
   assert.equal(fail.statusCode,503);
   assert.deepEqual(JSON.parse(fail.body),{ok:false,stage:'journal_audit',paymentsEnabled:false});
 }finally{
   for(const k of names){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}
 }
});


test('live reconciliation previews, confirms exactly one matching payment and deduplicates without payment creation',async()=>{
 const previous=Object.fromEntries(names.map(k=>[k,process.env[k]]));
 const order='EM-'+'a'.repeat(32),id='synthetic-payment-123456';
 const input={action:'reserve-reconcile-preview',order,from:'2025-01-01T00:00:00Z',to:'2025-01-02T00:00:00Z'};
 const p={id,test:false,paid:true,status:'succeeded',recipient:{account_id:'1409606'},amount:{currency:'RUB',value:'90.00'},created_at:'2025-01-01T12:00:00.000Z',receipt_registration:'succeeded',metadata:{source:'hvostmarket_emergency_v2',emergency_order:order,point_id:'OWN-123',partner_id:'11',advisor_source:'selected',items:'[["10",2,4500]]',catalog_version:'a'.repeat(24)}};
 const calls=[],rows=new Map();
 let current=p;
 const deps={provider:async(c,path,...rest)=>{
   assert.equal(c.shop,'1409606');assert.equal(rest.length,0);
   calls.push(path);
   if(path.startsWith('/payments?')){
     const q=new URLSearchParams(path.split('?')[1]);
     assert.equal(q.get('status'),'succeeded');assert.equal(q.get('created_at.gte'),input.from);assert.equal(q.get('created_at.lt'),input.to);
     return {type:'list',items:[p,{...p,id:'main-store-123456',metadata:{source:'main'}},{...p,id:'test-payment-123456',test:true}]};
   }
   assert.equal(path,'/payments/'+id);
   return current;
 },store:{async insertIfAbsent(key,record){assert.equal(key,'paid:'+id);if(rows.has(key))return false;rows.set(key,record);return true;}}};
 try{
   for(const k of names)delete process.env[k];
   Object.assign(process.env,{RESERVE_RECONCILE_ONLY:'1',RESERVE_STAGE_ONLY:'1',EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',RESERVE_RECONCILE_SHOP:'1409606',RESERVE_RECONCILE_SECRET:'live_synthetic',RESERVE_RECONCILE_EXPIRES:String(Date.now()+60000)});
   assert.equal((await handler({httpMethod:'POST',path:'/pay'})).statusCode,400);
   assert.equal((await reconcileReserve({...input,amount:'1.00'},deps)).statusCode,400);
   assert.equal((await reconcileReserve({...input,order:'EM-invalid'},deps)).statusCode,400);
   process.env.EMERGENCY_ENABLED='1';
   assert.equal(JSON.parse((await reconcileReserve(input,deps)).body).stage,'disabled_guard');
   process.env.EMERGENCY_ENABLED='0';
   process.env.YOOKASSA_SECRET_KEY='synthetic';
   assert.equal(JSON.parse((await reconcileReserve(input,deps)).body).stage,'credentials_guard');
   delete process.env.YOOKASSA_SECRET_KEY;
   assert.equal(calls.length,0);
   const preview=await reconcileReserve(input,deps);
   assert.equal(preview.statusCode,200);
   const body=JSON.parse(preview.body);
   assert.equal(body.paymentId,id);assert.equal(body.amount,'90.00');assert.equal(body.readOnly,true);assert.match(body.fingerprint,/^[a-f0-9]{64}$/);
   assert.equal(rows.size,0);assert.ok(!preview.body.includes('live_synthetic'));
   const restore={...input,action:'reserve-reconcile-restore',paymentId:id,fingerprint:body.fingerprint};
   assert.equal((await reconcileReserve({...restore,fingerprint:'0'.repeat(64)},deps)).statusCode,409);
   current={...p,refunded_amount:{currency:'RUB',value:'10.00'}};
   assert.equal((await reconcileReserve(restore,deps)).statusCode,409);
   assert.equal(rows.size,0);
   current=p;
   const first=await reconcileReserve(restore,deps);
   assert.deepEqual(JSON.parse(first.body),{ok:true,order,paymentId:id,recorded:true,alreadyExists:false,paymentsEnabled:false,mainStoreChanged:false});
   const duplicate=await reconcileReserve(restore,deps);
   assert.deepEqual(JSON.parse(duplicate.body),{ok:true,order,paymentId:id,recorded:false,alreadyExists:true,paymentsEnabled:false,mainStoreChanged:false});
   assert.equal(rows.size,1);assert.equal(rows.get('paid:'+id).recovered,true);
   process.env.RESERVE_RECONCILE_EXPIRES='1';
   const before=calls.length;
   assert.equal(JSON.parse((await reconcileReserve(input,deps)).body).stage,'session_expired');
   assert.equal(calls.length,before);
 }finally{for(const k of names){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}}
});

test('reconciliation rejects multiple matches, truncated result sets and invalid amounts or recipients',async()=>{
 const {findReservePayment,reconcilePayment}=require('./reserve-event-journal.cjs');
 const order='EM-'+'b'.repeat(32);
 const params={order,from:'2025-01-01T00:00:00Z',to:'2025-01-02T00:00:00Z'};
 const p={id:'synthetic-payment-654321',test:false,paid:true,status:'succeeded',recipient:{account_id:'1409606'},amount:{currency:'RUB',value:'90.00'},created_at:'2025-01-01T12:00:00Z',metadata:{source:'hvostmarket_emergency_v2',emergency_order:order,point_id:'OWN-123',partner_id:'11',advisor_source:'selected',items:'[["10",1,9000]]',catalog_version:'a'.repeat(24)}};
 const identity={shop:'1409606',order,paymentId:p.id};
 await assert.rejects(findReservePayment(async()=>({type:'list',items:[p,{...p,id:'synthetic-payment-999999'}]}),params),/multiple_payments/);
 let page=0;
 await assert.rejects(findReservePayment(async()=>({type:'list',items:[p],next_cursor:'cursor'+(++page)}),params),/range_too_large/);
 assert.equal(page,2);
 await assert.rejects(findReservePayment(async()=>({type:'list',items:[]}),params),/not_found/);
 assert.throws(()=>reconcilePayment({...p,amount:{currency:'RUB',value:'89.00'}},identity),/amount_mismatch/);
 assert.throws(()=>reconcilePayment({...p,recipient:{account_id:'1555370'}},identity),/payment_identity/);
 assert.throws(()=>reconcilePayment({...p,test:true},identity),/not_eligible/);
 assert.throws(()=>reconcilePayment({...p,status:'pending'},identity),/not_eligible/);
 assert.throws(()=>reconcilePayment({...p,metadata:{...p.metadata,items:'[["10",1,4500],["10",1,4500]]'}},identity),/invalid_items/);
 assert.equal(reconcilePayment(p,identity).event.amount,'90.00');
});


test('MAX is an opt-in single-send fallback and cannot turn a wrong recipient into success',async()=>{
 const order={point:'Salon',advisor:'Groomer',items:'Treat × 1',amount:'90.00',code:'EM-notify'};
 const env={EMERGENCY_TELEGRAM_BOT_TOKEN:'123:synthetic',EMERGENCY_TELEGRAM_CHAT_ID:'-100123',
   EMERGENCY_MAX_BOT_TOKEN:'synthetic-max-token',EMERGENCY_MAX_CHAT_ID:'-456'};
 const calls=[];
 const maxReply=(id=-456)=>({ok:true,json:async()=>({message:{body:{mid:'message-1'},recipient:{chat_id:id}}})});
 const send=async(url,opts)=>{
   calls.push(url.includes('telegram.org')?'tg':'max');
   assert.equal(opts.redirect,'error');assert.equal(opts.method,'POST');
   if(calls.at(-1)==='tg')throw Object.assign(Error('offline'),{name:'TimeoutError'});
   assert.equal(url,'https://platform-api2.max.ru/messages?chat_id=-456');
   assert.equal(opts.headers.Authorization,env.EMERGENCY_MAX_BOT_TOKEN);
   assert.match(JSON.parse(opts.body).text,/Успешная продажа/);
   assert.ok(!url.includes(env.EMERGENCY_MAX_BOT_TOKEN));
   return maxReply();
 };
 assert.equal(await sendReserveNotification('paid',order,env,send),true);
 assert.deepEqual(calls,['tg','max']);
 calls.length=0;
 assert.equal(await sendReserveNotification('paid',order,env,async()=>{calls.push('tg');return {ok:true,json:async()=>({ok:true})};}),true);
 assert.deepEqual(calls,['tg']);
 calls.length=0;
 assert.equal(await sendReserveNotification('paid',order,{...env,EMERGENCY_MAX_CHAT_ID:''},async()=>{calls.push('tg');throw Error('offline');}),false);
 assert.deepEqual(calls,['tg']);
 assert.equal(await sendReserveMaxNotification('paid',order,env,async()=>maxReply(-789)),false);
 assert.equal(await sendReserveMaxNotification('paid',order,env,async()=>({ok:true,json:async()=>({success:false,message:{body:{mid:'fake'},recipient:{chat_id:-456}}})})),false);
 assert.equal(await sendReserveMaxNotification('paid',order,env,async()=>({ok:true,json:async()=>({})})),false);
 assert.equal(maxNotificationConfig({...env,EMERGENCY_MAX_CHAT_ID:'9007199254740992'}),null);
 assert.equal(maxNotificationConfig({...env,EMERGENCY_MAX_BOT_TOKEN:'***'}),null);
});

test('private MAX diagnostics work without Telegram or YDB and test only the confirmed chat',async()=>{
 const previous=Object.fromEntries(names.map(k=>[k,process.env[k]]));
 const calls=[];
 const input={action:'reserve-notify-max-check'};
 const transport=async(url,opts)=>{
   const pathname=new URL(url).pathname;
   calls.push(pathname);
   assert.equal(opts.redirect,'error');
   assert.equal(opts.headers.Authorization,'synthetic-max-token');
   if(pathname==='/me'){assert.equal(opts.method,'GET');return {ok:true,json:async()=>({is_bot:true,username:'test_max'})};}
   if(pathname==='/chats/-456'){assert.equal(opts.method,'GET');return {ok:true,json:async()=>({chat_id:-456,type:'chat'})};}
   assert.equal(pathname,'/messages');assert.equal(opts.method,'POST');
   assert.equal(new URL(url).searchParams.get('chat_id'),'-456');
   assert.match(JSON.parse(opts.body).text,/^ТЕСТ — /);
   assert.match(JSON.parse(opts.body).text,/Не является реальной продажей/);
   return {ok:true,json:async()=>({message:{body:{mid:'synthetic'},recipient:{chat_id:-456}}})};
 };
 try{
   for(const k of names)delete process.env[k];
   Object.assign(process.env,{RESERVE_NOTIFY_CHECK:'1',RESERVE_NOTIFY_EXPIRES:String(Date.now()+60000),
    EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',EMERGENCY_MAX_BOT_TOKEN:'synthetic-max-token',EMERGENCY_MAX_CHAT_ID:'-456'});
   const result=await notificationCheck(input,transport);
   assert.equal(result.statusCode,200);assert.equal(JSON.parse(result.body).channel,'max');
   assert.deepEqual(calls,['/me','/chats/-456']);
   assert.equal((await notificationCheck({action:'reserve-notify-max-paid',confirmChatId:'-999'},transport)).statusCode,400);
   assert.equal((await notificationCheck({action:'reserve-notify-max-paid',confirmChatId:-456},transport)).statusCode,400);
   assert.equal(calls.length,2);
   for(const kind of ['attempt','paid']){
     const response=await notificationCheck({action:'reserve-notify-max-'+kind,confirmChatId:'-456'},transport);
     assert.deepEqual(JSON.parse(response.body),{ok:true,channel:'max',kind,delivered:true,test:true,paymentsEnabled:false});
   }
   assert.equal(calls.filter(x=>x==='/messages').length,2);
   process.env.EMERGENCY_TELEGRAM_BOT_TOKEN='123:synthetic';
   process.env.EMERGENCY_TELEGRAM_CHAT_ID='-100123';
   const tgCalls=[];
   const tgFailed=await notificationCheck({action:'reserve-notify-paid',confirmChatId:'-100123'},async(url)=>{
     tgCalls.push(url.split('/').pop());assert.match(url,/api\.telegram\.org/);
     if(url.endsWith('/getMe'))return {ok:true,json:async()=>({ok:true,result:{is_bot:true,username:'tg'}})};
     if(url.endsWith('/getChat'))return {ok:true,json:async()=>({ok:true,result:{id:-100123,type:'group'}})};
     throw Error('TG delivery unavailable');
   });
   assert.equal(tgFailed.statusCode,503);
   assert.deepEqual(tgCalls,['getMe','getChat','sendMessage'],'Telegram diagnostic cannot silently fall back');
   const tls=await notificationCheck(input,async()=>{throw Object.assign(Error('private secret'),{cause:{code:'UNABLE_TO_VERIFY_LEAF_SIGNATURE'}});});
   assert.equal(JSON.parse(tls.body).reason,'tls_certificate');assert.ok(!tls.body.includes('private secret'));
   process.env.YOOKASSA_SECRET_KEY='synthetic';
   assert.equal(JSON.parse((await notificationCheck(input,transport)).body).reason,'disabled_guard');
   delete process.env.YOOKASSA_SECRET_KEY;
   process.env.RESERVE_NOTIFY_EXPIRES='1';
   assert.equal(JSON.parse((await notificationCheck(input,transport)).body).reason,'test_session');
 }finally{for(const k of names){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}}
});

test('private period reconciliation is read-only, reports missing journal records and rejects incomplete responses',async()=>{
 const previous=Object.fromEntries(names.map(k=>[k,process.env[k]]));
 const input={action:'reserve-reconcile-list',from:'2025-01-01T00:00:00Z',to:'2025-01-02T00:00:00Z'};
 const order='EM-'+'a'.repeat(32),id='synthetic-payment-123456';
 const p={id,test:false,paid:true,status:'succeeded',recipient:{account_id:'1409606'},amount:{currency:'RUB',value:'90.00'},created_at:'2025-01-01T12:00:00Z',
   metadata:{source:'hvostmarket_emergency_v2',emergency_order:order,point_id:'OWN-123',partner_id:'11',advisor_source:'selected',items:'[["10",2,4500]]',catalog_version:'a'.repeat(24)}};
 let providerCalls=0,journalCalls=0;
 const deps={provider:async(c,path,...rest)=>{
   providerCalls++;assert.equal(c.shop,'1409606');assert.equal(rest.length,0);assert.ok(path.startsWith('/payments?'));
   return {type:'list',items:[p,{...p,id:'test-payment-123456',test:true},{...p,metadata:{source:'main'}}]};
 },lookupJournal:async keys=>{
   journalCalls++;assert.deepEqual(keys,['paid:'+id,'attempt:'+order]);
   return new Map([['paid:'+id,false],['attempt:'+order,true]]);
 },store:{insertIfAbsent(){throw Error('writes forbidden');}}};
 try{
   for(const k of names)delete process.env[k];
   Object.assign(process.env,{RESERVE_RECONCILE_ONLY:'1',RESERVE_STAGE_ONLY:'1',EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',RESERVE_RECONCILE_SHOP:'1409606',RESERVE_RECONCILE_SECRET:'live_synthetic',RESERVE_RECONCILE_EXPIRES:String(Date.now()+60000)});
   assert.equal((await reconcileReserve({...input,order},deps)).statusCode,400);
   assert.equal((await reconcileReserve({...input,httpMethod:'POST'},deps)).statusCode,400);
   assert.equal(providerCalls,0);
   const response=await reconcileReserve(input,deps),body=JSON.parse(response.body);
   assert.equal(response.statusCode,200);assert.equal(body.readOnly,true);assert.equal(body.complete,true);
   assert.equal(body.basis,'payment_created_at');assert.equal(body.mainStoreChanged,false);
   assert.equal(body.missingPaid,1);assert.equal(body.reviewRequired,0);
   assert.equal(body.payments.length,1);assert.equal(body.payments[0].paymentRecorded,false);
   assert.equal(body.payments[0].attemptRecorded,true);assert.equal(body.payments[0].paymentId,id);
   assert.equal(providerCalls,1);assert.equal(journalCalls,1);
   const broken=await reconcileReserve(input,{...deps,lookupJournal:async()=>new Map()});
   assert.equal(broken.statusCode,503);assert.equal(JSON.parse(broken.body).stage,'journal');
   const empty=await reconcileReserve(input,{...deps,provider:async()=>({type:'list',items:[]}),lookupJournal(){throw Error('unexpected');}});
   assert.equal(empty.statusCode,200);assert.equal(JSON.parse(empty.body).missingPaid,0);
   const truncated=await reconcileReserve(input,{...deps,provider:async()=>({type:'list',items:Array.from({length:21},(_,i)=>({...p,id:'payment-list-'+i}))})});
   assert.equal(truncated.statusCode,409);assert.equal(JSON.parse(truncated.body).stage,'range_too_large');
   process.env.RESERVE_RECONCILE_EXPIRES='1';
   const before=providerCalls;
   assert.equal(JSON.parse((await reconcileReserve(input,deps)).body).stage,'session_expired');
   assert.equal(providerCalls,before);
 }finally{for(const k of names){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}}
});

test('private MAX technical fallback verifies bound human and bot before sending and checks the receipt',async()=>{
 const order={point:'Synthetic',advisor:'Test',items:'Test',amount:'1.00',code:'TEST',test:true};
 const env={EMERGENCY_MAX_BOT_TOKEN:'test-token',EMERGENCY_MAX_CHAT_ID:'-701',EMERGENCY_MAX_PRIVATE_USER_ID:'702',EMERGENCY_MAX_PRIVATE_BOT_ID:'703'};
 for(const delta of [{EMERGENCY_MAX_PRIVATE_USER_ID:'wrong'},{EMERGENCY_MAX_PRIVATE_BOT_ID:undefined},{EMERGENCY_MAX_PRIVATE_BOT_ID:'702'},{EMERGENCY_MAX_PRIVATE_USER_ID:'9007199254740992'}]){
  assert.equal(maxNotificationConfig({...env,...delta}),null);
  assert.equal(await sendReserveMaxNotification('paid',order,{...env,...delta},()=>{throw Error('must not fetch')}),false);
 }
 for(const variant of ['valid','wrong-user','group','wrong-bot','inactive','wrong-receipt']){
  const calls=[];
  const transport=async(url,opt)=>{
   calls.push({url,opt});
   assert.equal(opt.redirect,'error');assert.equal(opt.headers.Authorization,'test-token');
   let value;
   if(url.endsWith('/me'))value={user_id:variant==='wrong-bot'?704:703,is_bot:true};
   else if(url.endsWith('/chats/-701'))value={chat_id:-701,type:variant==='group'?'chat':'dialog',status:variant==='inactive'?'closed':'active',dialog_with_user:{user_id:variant==='wrong-user'?999:702,is_bot:false}};
   else if(url.endsWith('/messages?chat_id=-701')){
    assert.equal(opt.method,'POST');assert.match(JSON.parse(opt.body).text,/ТЕСТ/);
    value={message:{body:{mid:'test-id'},recipient:{chat_id:-701,chat_type:'dialog',user_id:variant==='wrong-receipt'?999:702}}};
   }else throw Error('unexpected path');
   return {ok:true,json:async()=>value};
  };
  assert.equal(await sendReserveMaxNotification('paid',order,env,transport),variant==='valid');
  assert.equal(calls.filter(c=>c.opt.method==='POST').length,['valid','wrong-receipt'].includes(variant)?1:0);
 }
});
