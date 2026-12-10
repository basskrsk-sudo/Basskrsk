'use strict';
const {createHandler,currentCatalog,catalogVersion,confirmationUrl,paymentCredentials,provider,priceCart,paymentPayload,notificationOrder,sendReserveNotification,sendReserveTelegramNotification,sendReserveMaxNotification,maxNotificationConfig,maxChatMatches,MAX_RESERVE_API}=require('./build-emergency-payment.cjs');
const {createHash}=require('node:crypto');
const {createReserveFlow}=require('./reserve-flow.cjs');
const {createNotificationRepository,createNotificationOutbox}=require('./reserve-notification-outbox.cjs');
const {createStore,auditJournal,lookupJournalPresence}=require('./reserve-ydb-store.cjs');
const {reconcilePayment,findReservePayment,listReservePayments}=require('./reserve-event-journal.cjs');
let driverPromise;
async function getDriver(){
 if(!driverPromise)driverPromise=(async()=>{
   const {Driver,TokenAuthService}=require('ydb-sdk');
   const response=await fetch('http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',{headers:{'Metadata-Flavor':'Google'},signal:AbortSignal.timeout(2000),redirect:'error'});
   if(!response.ok)throw Error('Metadata authentication unavailable');
   const token=await response.json();
   if(typeof token.access_token!=='string'||!Number.isFinite(token.expires_in))throw Error('Invalid metadata token');
   if(!process.env.RESERVE_YDB_ENDPOINT||!process.env.RESERVE_YDB_DATABASE)throw Error('Missing YDB configuration');
   const driver=new Driver({endpoint:process.env.RESERVE_YDB_ENDPOINT,database:process.env.RESERVE_YDB_DATABASE,authService:new TokenAuthService(token.access_token)});
   if(!await driver.ready(3000)){await driver.destroy();throw Error('YDB unavailable');}
   return {driver,expiresAt:Date.now()+Math.max(0,token.expires_in-120)*1000};
 })().catch(e=>{driverPromise=undefined;throw e;});
 const current=await driverPromise;
 if(current.expiresAt<=Date.now()){driverPromise=undefined;await current.driver.destroy();return getDriver();}
 return current.driver;
}
function createCheckoutFlow({pool,typed,decode,c,outboxEnabled=false,callProvider=provider,notify=sendReserveNotification,now=Date.now,reportError=code=>console.warn(code)}){
 const outbox=outboxEnabled?
   createNotificationOutbox({repository:createNotificationRepository(pool,typed,decode,{testNamespace:c.test}),notify,now,reportError}):undefined;
 return createReserveFlow({store:createStore(pool,typed,{testNamespace:c.test}),outbox,expectedTest:c.test,fetchPayment:id=>callProvider(c,'/payments/'+encodeURIComponent(id)),notify,reportError});
}
const checkoutHandler=createHandler(async c=>{
 const {TypedValues,TypedData}=require('ydb-sdk');
 const driver=await getDriver();
 return createCheckoutFlow({pool:driver.tableClient,typed:TypedValues,decode:set=>TypedData.createNativeObjects(set),c,outboxEnabled:process.env.RESERVE_NOTIFICATION_OUTBOX==='1'});
},{requireDurableAttempt:process.env.RESERVE_NOTIFICATION_OUTBOX==='1'});

function json(statusCode,data){
 return {statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(data)};
}
// Private staging never accepts payment routes. Only the explicit read-only
// provider check may use test credentials. The operator
// console invokes this readiness check using an explicit raw JSON payload.
async function stagingHandler(event){
 if(process.env.EMERGENCY_ENABLED!=='0'||process.env.EMERGENCY_EXPECT_TEST!=='1')return json(503,{ok:false,stage:'disabled_guard'});
 if(process.env.RESERVE_RECONCILE_ONLY==='1')return reconcileReserve(event);
 if(process.env.RESERVE_JOURNAL_AUDIT==='1')return journalAudit(event);
 if(process.env.RESERVE_NOTIFY_CHECK==='1')return notificationCheck(event);
 if(process.env.RESERVE_TEST_PURCHASE==='1')return testPurchase(event);
 if(process.env.RESERVE_YOOKASSA_CHECK==='1')return yookassaCheck(event);
 if(['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY','EMERGENCY_TELEGRAM_BOT_TOKEN'].some(k=>process.env[k]))return json(503,{ok:false,stage:'credentials_guard'});
 const raw=typeof event==='string'?event:event?.body;
 let input=event;
 if(typeof raw==='string'){try{input=JSON.parse(raw);}catch{return json(400,{ok:false});}}
 if(!input||input.action!=='reserve-readiness'||Object.keys(input).length!==1)return json(503,{ok:false,stage:'staging_disabled'});
 let stage='catalog';
 try{
   const cat=currentCatalog();
   stage='ydb';
   const driver=await getDriver();
   const r=await driver.tableClient.withSessionRetry(session=>session.executeQuery('SELECT event_key FROM reserve_events LIMIT 1;'));
   if(!Array.isArray(r?.resultSets?.[0]?.rows))throw Error('Unexpected query result');
   return json(200,{ok:true,paymentsEnabled:false,catalog:true,points:cat.points.length,variants:cat.variants.length,ydb:true});
 }catch(e){
   return json(503,{ok:false,paymentsEnabled:false,stage});
 }
}
// Separate private audit mode: no checkout, provider keys, notifications, or catalog.
async function journalAudit(event,deps={}){
 const disabled=()=>json(503,{ok:false,stage:'disabled_guard',paymentsEnabled:false});
 if(process.env.RESERVE_JOURNAL_AUDIT!=='1'||process.env.RESERVE_STAGE_ONLY!=='1'||process.env.EMERGENCY_ENABLED!=='0'||process.env.EMERGENCY_EXPECT_TEST!=='1'||['RESERVE_NOTIFY_CHECK','RESERVE_YOOKASSA_CHECK','RESERVE_TEST_PURCHASE'].some(k=>process.env[k]==='1'))return disabled();
 if(['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY','EMERGENCY_TELEGRAM_BOT_TOKEN','EMERGENCY_TELEGRAM_CHAT_ID','EMERGENCY_SIGNING_KEY'].some(k=>process.env[k]))return json(503,{ok:false,stage:'credentials_guard',paymentsEnabled:false});
 let input=event;
 const raw=typeof event==='string'?event:event?.body;
 if(typeof raw==='string'){
   if(Buffer.byteLength(raw)>4096)return json(400,{ok:false,stage:'invalid_request'});
   try{input=JSON.parse(raw);}catch{return json(400,{ok:false,stage:'invalid_request'});}
 }
 if(!input||typeof input!=='object'||Array.isArray(input)||input.action!=='reserve-journal-audit'||Object.keys(input).some(k=>!['action','order','paymentId'].includes(k))||
   ('order' in input&&(typeof input.order!=='string'||!/^EM-[a-f0-9]{32}$/.test(input.order)))||
   ('paymentId' in input&&(typeof input.paymentId!=='string'||!/^[a-zA-Z0-9-]{10,100}$/.test(input.paymentId))))return json(400,{ok:false,stage:'invalid_request'});
 try{
   const summary=await (deps.audit|| (async query=>{
     const driver=await getDriver();
     return auditJournal(driver.tableClient,require('ydb-sdk').TypedValues,query);
   }))({order:input.order,paymentId:input.paymentId});
   return json(200,{ok:true,...summary,paymentsEnabled:false,readOnly:true});
 }catch{return json(503,{ok:false,stage:'journal_audit',paymentsEnabled:false});}
}
// Isolated operator recovery. Provider requests are GET only. Live credentials
// use distinct names that cannot enable checkout, even outside this mode.
async function reconcileReserve(event,deps={}){
 const fail=(statusCode,stage)=>json(statusCode,{ok:false,stage,paymentsEnabled:false});
 if(process.env.RESERVE_RECONCILE_ONLY!=='1'||process.env.RESERVE_STAGE_ONLY!=='1'||process.env.EMERGENCY_ENABLED!=='0'||process.env.EMERGENCY_EXPECT_TEST!=='1'||['RESERVE_NOTIFY_CHECK','RESERVE_YOOKASSA_CHECK','RESERVE_TEST_PURCHASE','RESERVE_JOURNAL_AUDIT'].some(k=>process.env[k]==='1'))return fail(503,'disabled_guard');
 if(['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY','EMERGENCY_TELEGRAM_BOT_TOKEN','EMERGENCY_TELEGRAM_CHAT_ID','EMERGENCY_SIGNING_KEY'].some(k=>process.env[k]))return fail(503,'credentials_guard');
 const c={shop:process.env.RESERVE_RECONCILE_SHOP,secret:process.env.RESERVE_RECONCILE_SECRET};
 if(c.shop!=='1409606'||!/^live_[A-Za-z0-9_-]+$/.test(c.secret||''))return fail(503,'live_credentials');
 const expires=Number(process.env.RESERVE_RECONCILE_EXPIRES);
 if(!Number.isSafeInteger(expires)||expires<=Date.now()||expires-Date.now()>30*60*1000)return fail(503,'session_expired');
 // No gateway-shaped HTTP requests. IAM-private raw operator invocation only.
 if(event?.httpMethod||event?.requestContext||event?.rawPath||event?.headers)return fail(400,'invalid_request');
 let input=event;
 const raw=typeof event==='string'?event:event?.body;
 if(typeof raw==='string'){
   if(Buffer.byteLength(raw)>4096)return fail(400,'invalid_request');
   try{input=JSON.parse(raw);}catch{return fail(400,'invalid_request');}
 }
 const preview=input?.action==='reserve-reconcile-preview';
 const restore=input?.action==='reserve-reconcile-restore';
 const list=input?.action==='reserve-reconcile-list';
 if(!input||typeof input!=='object'||Array.isArray(input)||(!preview&&!restore&&!list)||Object.keys(input).sort().join(',')!==(list?'action,from,to':preview?'action,from,order,to':'action,fingerprint,from,order,paymentId,to')||
    (restore&&(typeof input.paymentId!=='string'||!/^[a-zA-Z0-9-]{10,100}$/.test(input.paymentId)||typeof input.fingerprint!=='string'||!/^[a-f0-9]{64}$/.test(input.fingerprint))))return fail(400,'invalid_request');
 let stage='provider';
 try{
   const get=path=>(deps.provider||provider)(c,path);
   if(list){
     const rows=await listReservePayments(get,{shop:c.shop,from:input.from,to:input.to});
     if(expires<=Date.now())return fail(503,'session_expired');
     const keys=[...new Set(rows.flatMap(r=>['paid:'+r.paymentId,...(r.order?['attempt:'+r.order]:[])]))];
     stage='journal';
     const found=keys.length?await (deps.lookupJournal|| (async keys=>{
       const driver=await getDriver();
       return lookupJournalPresence(driver.tableClient,require('ydb-sdk').TypedValues,keys);
     }))(keys):new Map();
     if(!(found instanceof Map)||keys.some(k=>typeof found.get(k)!=='boolean'))throw Error('journal response');
     if(expires<=Date.now())return fail(503,'session_expired');
     const payments=rows.map(r=>({...r,paymentRecorded:found.get('paid:'+r.paymentId),
       attemptRecorded:r.order?found.get('attempt:'+r.order):null}));
     return json(200,{ok:true,from:input.from,to:input.to,basis:'payment_created_at',complete:true,
       payments,missingPaid:payments.filter(p=>p.eligible&&!p.paymentRecorded).length,
       reviewRequired:payments.filter(p=>!p.eligible).length,
       paymentsEnabled:false,readOnly:true,mainStoreChanged:false});
   }
   const id=await findReservePayment(get,{order:input.order,from:input.from,to:input.to});
   if(restore&&id!==input.paymentId)return fail(409,'payment_changed');
   const p=await get('/payments/'+encodeURIComponent(id));
   stage='validation';
   const candidate=reconcilePayment(p,{shop:c.shop,order:input.order,paymentId:id});
   if(Date.parse(candidate.preview.createdAt)<Date.parse(input.from)||Date.parse(candidate.preview.createdAt)>=Date.parse(input.to))return fail(409,'payment_changed');
   if(preview)return json(200,{ok:true,...candidate.preview,fingerprint:candidate.fingerprint,paymentsEnabled:false,readOnly:true});
   if(input.fingerprint!==candidate.fingerprint)return fail(409,'payment_changed');
   if(expires<=Date.now())return fail(503,'session_expired');
   stage='journal';
   const store=deps.store||createStore((await getDriver()).tableClient,require('ydb-sdk').TypedValues,{testNamespace:false});
   if(expires<=Date.now())return fail(503,'session_expired');
   const record={...candidate.event,createdAt:candidate.preview.createdAt,receiptRegistration:candidate.preview.receiptRegistration,recovered:true};
   const inserted=await store.insertIfAbsent(record.key,record);
   if(typeof inserted!=='boolean')throw Error('journal response');
   return json(200,{ok:true,order:record.order,paymentId:id,recorded:inserted,alreadyExists:!inserted,paymentsEnabled:false,mainStoreChanged:false});
 }catch(e){
   // Emit only allowlisted application codes, not a provider body, secret or URL.
   const safe=['invalid_range','not_found','multiple_payments','range_too_large','provider_response','payment_identity','not_eligible','invalid_metadata','invalid_items','amount_mismatch','invalid_timestamp'];
   const reason=safe.includes(e?.message)?e.message:stage;
   return fail(reason==='invalid_range'?400:['not_found','multiple_payments','range_too_large','payment_identity','not_eligible','invalid_metadata','invalid_items','amount_mismatch','invalid_timestamp'].includes(reason)?409:503,reason);
 }
}
// Explicit operator-only read check. Never create payments or disclose provider data.
async function yookassaCheck(event){
 const raw=typeof event==='string'?event:event?.body;
 let input=event;
 if(typeof raw==='string'){try{input=JSON.parse(raw);}catch{return json(400,{ok:false});}}
 if(!input||input.action!=='reserve-yookassa-check'||Object.keys(input).length!==1)return json(503,{ok:false,stage:'staging_disabled'});
 if(process.env.EMERGENCY_TELEGRAM_BOT_TOKEN)return json(503,{ok:false,stage:'credentials_guard'});
 let stage='test_credentials';
 try{
   const c=paymentCredentials();
   if(c.shop!=='1555370'||!/^test_[A-Za-z0-9_-]+$/.test(c.secret))throw Error('Only approved test store');
   stage='provider';
   const list=await provider(c,'/payments?limit=1');
   stage='provider_response';
   if(list?.type!=='list'||!Array.isArray(list.items)||list.items.length>1)throw Error('Unexpected provider response');
   if(list.items.some(p=>p?.test!==true||String(p?.recipient?.account_id||'')!==c.shop))throw Error('Not a confirmed test payment');
   return json(200,{ok:true,shopId:c.shop,authenticated:true,testPaymentObserved:list.items.length===1,paymentsEnabled:false});
 }catch{return json(503,{ok:false,stage,paymentsEnabled:false});}
}
// One synthetic checkout per short-lived deployment. Operator supplies no
// price, email, return URL or payment method; only fixed actions are accepted.
const TEST_SOURCE='hvostmarket_emergency_staging_v1';
async function testPurchase(event, deps={}){
 let input=event;
 const raw=typeof event==='string'?event:event?.body;
 if(typeof raw==='string'){try{input=JSON.parse(raw);}catch{return json(400,{ok:false});}}
 const action=input?.action;
 const start=action==='reserve-test-create';
 const confirm=action==='reserve-test-confirm';
 if(!input||(!start&&!confirm)||Object.keys(input).sort().join(',')!==(start?'action':'action,paymentId')||(confirm&&!/^[A-Za-z0-9-]{10,100}$/.test(input.paymentId||'')))return json(400,{ok:false,stage:'invalid_request'});
 let stage='test_credentials';
 try{
   const c=paymentCredentials();
   if(process.env.EMERGENCY_ENABLED!=='0'||process.env.EMERGENCY_EXPECT_TEST!=='1'||c.shop!=='1555370'||!/^test_[A-Za-z0-9_-]+$/.test(c.secret)||process.env.EMERGENCY_TELEGRAM_BOT_TOKEN||process.env.RESERVE_YOOKASSA_CHECK==='1')throw Error('Unsafe test configuration');
   stage='test_session';
   const session=process.env.RESERVE_TEST_SESSION||'';
   const expires=Number(process.env.RESERVE_TEST_EXPIRES);
   if(!/^[a-f0-9]{32}$/.test(session)||!Number.isSafeInteger(expires)||expires<=Date.now()||expires-Date.now()>2*60*60*1000)throw Error('Expired or invalid session');
   const code='EM-'+session;
   stage='catalog';
   const cat=(deps.catalog||currentCatalog)();
   const point=cat.points.find(p=>p.defaultPartner&&p.partners?.some(x=>x.id===p.defaultPartner));
   const variant=cat.variants.filter(v=>Number.isSafeInteger(v.price)&&v.price>=100&&v.price<=100000).sort((a,b)=>a.price-b.price||String(a.id).localeCompare(String(b.id)))[0];
   if(!point||!variant)throw Error('No eligible test cart');
   const cart=priceCart(cat,point.id,[{id:variant.id,qty:1}],'','reserve-test@example.com','auto');
   const version=catalogVersion(cat);
   // Use the existing domain, not an operator-controlled redirect.
   const payload=paymentPayload(cart,code,new URL('https://pay.хвостмаркет.рф/').href,version);
   payload.metadata.source=TEST_SOURCE;
   payload.description='TEST HvostMarket '+code;
   const call=deps.provider||provider;
   function match(p){
     return p?.test===true&&String(p.recipient?.account_id||'')===c.shop&&/^[A-Za-z0-9-]{10,100}$/.test(p.id||'')&&
       p.amount?.currency==='RUB'&&p.amount.value===payload.amount.value&&
       Object.keys(payload.metadata).every(k=>p.metadata?.[k]===payload.metadata[k]);
   }
   stage='journal';
   const store=deps.store||createStore((await getDriver()).tableClient,require('ydb-sdk').TypedValues,{testNamespace:true});
   const flow=createReserveFlow({store,expectedTest:true,expectedSource:TEST_SOURCE,notify:async()=>true,fetchPayment:async id=>{
     const p=await call(c,'/payments/'+encodeURIComponent(id));
     if(!match(p)||p.id!==id)throw Error('Unexpected payment');
     return p;
   }});
   const summary={order:code,point:point.name,advisor:cart.advisor.id,product:variant.name,amount:payload.amount.value,paymentsEnabled:false,test:true};
   if(start){
     const attempt=await flow.attempt(code,notificationOrder(cart,code));
     if(!attempt.recorded&&!attempt.duplicate)throw Error('Journal unavailable');
     stage='create';
     const key=createHash('sha256').update('reserve-test-v1:'+session).digest('hex');
     const p=await call(c,'/payments',payload,key);
     if(!match(p))throw Error('Unexpected test payment');
     if(p.status==='pending')return json(200,{ok:true,...summary,paymentId:p.id,status:p.status,confirmationUrl:confirmationUrl(p),attemptRecorded:true});
     if(p.status!=='succeeded'||p.paid!==true)return json(409,{ok:false,...summary,paymentId:p.id,status:'not_payable'});
     // Same idempotent request may be repeated after successful payment.
     return json(200,{ok:true,...summary,paymentId:p.id,status:p.status,attemptRecorded:true});
   }
   stage='confirm';
   const result=await flow.confirm(input.paymentId);
   if(!result.confirmed)return json(409,{ok:false,...summary,stage:'not_confirmed'});
   if(!result.recorded&&!result.duplicate)throw Error('Journal unavailable');
   const again=await flow.confirm(input.paymentId);
   if(!again.confirmed||!again.duplicate)throw Error('Duplicate protection failed');
   return json(200,{ok:true,...summary,paymentId:input.paymentId,confirmed:true,recorded:true,duplicate:true});
 }catch{return json(503,{ok:false,stage,paymentsEnabled:false});}
}
// Private operator-only transport test. No payment calls or journal mutations.
async function notificationCheck(event,transport=fetch){
 let input=event;
 const raw=typeof event==='string'?event:event?.body;
 if(typeof raw==='string'){try{input=JSON.parse(raw);}catch{return json(400,{ok:false,stage:'invalid_request'});}}
 const action=input?.action;
 if(['reserve-notify-max-check','reserve-notify-max-attempt','reserve-notify-max-paid'].includes(action))return maxNotificationCheck(input,transport);
 const inspect=action==='reserve-notify-check';
 const resolve=action==='reserve-notify-resolve-chat';
 const kind=action==='reserve-notify-attempt'?'attempt':action==='reserve-notify-paid'?'paid':null;
 if(!input||(!inspect&&!resolve&&!kind)||Object.keys(input).sort().join(',')!==(inspect?'action':resolve?'action,username':'action,confirmChatId'))return json(400,{ok:false,stage:'invalid_request'});
 if(resolve&&(typeof input.username!=='string'||!/^@[A-Za-z0-9_]{5,32}$/.test(input.username)))return json(400,{ok:false,stage:'invalid_username',paymentsEnabled:false});
 if(process.env.EMERGENCY_ENABLED!=='0'||process.env.EMERGENCY_EXPECT_TEST!=='1'||['RESERVE_TEST_PURCHASE','RESERVE_YOOKASSA_CHECK'].some(k=>process.env[k]==='1')||['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY'].some(k=>process.env[k]))return json(503,{ok:false,stage:'disabled_guard'});
 const token=process.env.EMERGENCY_TELEGRAM_BOT_TOKEN,chat=process.env.EMERGENCY_TELEGRAM_CHAT_ID;
 if(!/^\d+:[A-Za-z0-9_-]+$/.test(token||'')||! /^-?\d+$/.test(chat||''))return json(503,{ok:false,stage:'notification_credentials',paymentsEnabled:false});
 if(kind&&String(input.confirmChatId)!==chat)return json(400,{ok:false,stage:'confirm_recipient'});
 const expires=Number(process.env.RESERVE_NOTIFY_EXPIRES);
 if(!Number.isSafeInteger(expires)||expires<=Date.now()||expires-Date.now()>2*60*60*1000)return json(503,{ok:false,stage:'test_session'});
 let stage='bot',diagnostic={reason:'unexpected_response'};
 try{
   // Only the read-only getMe/getChat calls are retried. Never retry sendMessage.
   // Two attempts of five seconds per lookup keep this within the 30s version timeout.
   async function telegram(method,body){
     for(let attempt=0;attempt<2;attempt++){
       const signal=AbortSignal.timeout(5000);
       let r;
       try{
         r=await transport('https://api.telegram.org/bot'+token+'/'+method,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal,redirect:'error'});
       }catch(e){
         diagnostic={reason:signal.aborted||e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':'network_error',attempts:attempt+1};
         if(attempt===0)continue;
         throw Error('Telegram transport failed');
       }
       if(!r.ok){
         const status=Number.isInteger(r.status)&&r.status>=400&&r.status<=599?r.status:null;
         diagnostic={reason:status===401?'unauthorized':status===403?'forbidden':status===400?'bad_request':status===429?'rate_limited':status>=500?'upstream_unavailable':'http_error',httpStatus:status,attempts:attempt+1};
         if(attempt===0&&status>=500)continue;
         throw Error('Telegram HTTP request failed');
       }
       let d;
       try{d=await r.json();}catch(e){
         diagnostic={reason:signal.aborted||e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':'invalid_response',attempts:attempt+1};
         if(attempt===0&&diagnostic.reason==='timeout')continue;
         throw Error('Telegram response unavailable');
       }
       diagnostic={reason:'unexpected_response',attempts:attempt+1};
       if(d?.ok!==true||!d.result)throw Error('Telegram response failed');
       diagnostic={reason:'unexpected_identity',attempts:attempt+1};
       return d.result;
     }
   }
   const bot=await telegram('getMe',{});
   if(bot.is_bot!==true||typeof bot.username!=='string')throw Error('Bot identity unavailable');
   stage='chat';
   if(resolve){
     // Read-only lookup. Never use a supplied username as a delivery recipient.
     const target=await telegram('getChat',{chat_id:input.username});
     const resolvedId=String(target.id);
     const usernames=[target.username,...(Array.isArray(target.active_usernames)?target.active_usernames:[])];
     if(!/^-100\d+$/.test(resolvedId)||!['supergroup','channel'].includes(target.type)||!usernames.some(u=>typeof u==='string'&&('@'+u).toLowerCase()===input.username.toLowerCase()))throw Error('Unexpected public chat');
     return json(200,{ok:true,bot:bot.username,chatId:resolvedId,chatType:target.type,chatTitle:target.title||null,matchesConfigured:resolvedId===chat,paymentsEnabled:false});
   }
   const target=await telegram('getChat',{chat_id:chat});
   if(String(target.id)!==chat||!['private','group','supergroup','channel'].includes(target.type))throw Error('Unexpected chat');
   if(inspect)return json(200,{ok:true,bot:bot.username,chatId:chat,chatType:target.type,chatTitle:target.title||null,paymentsEnabled:false});
   stage='delivery';
   diagnostic={reason:'delivery_not_confirmed'};
   const sent=await sendReserveTelegramNotification(kind,{point:'Тестовая точка',advisor:'Тестовый грумер',items:'Тестовый товар × 1',amount:'90.00',code:'TEST-NOTIFY',test:true},process.env,transport);
   if(!sent)throw Error('Telegram delivery failed');
   return json(200,{ok:true,kind,delivered:true,test:true,paymentsEnabled:false});
 }catch{return json(503,{ok:false,stage,...diagnostic,paymentsEnabled:false});}
}
// MAX diagnostics are independent of Telegram, the main catalog and YDB.
// A successful fallback must never make a failing Telegram diagnostic pass.
async function maxNotificationCheck(input,transport){
 const action=input?.action,inspect=action==='reserve-notify-max-check';
 const kind=action==='reserve-notify-max-attempt'?'attempt':action==='reserve-notify-max-paid'?'paid':null;
 const fail=(statusCode,stage,reason)=>json(statusCode,{ok:false,channel:'max',stage,reason,paymentsEnabled:false});
 if((!inspect&&!kind)||Object.keys(input||{}).sort().join(',')!==(inspect?'action':'action,confirmChatId'))return fail(400,'request','invalid_request');
 if(process.env.RESERVE_NOTIFY_CHECK!=='1'||process.env.EMERGENCY_ENABLED!=='0'||process.env.EMERGENCY_EXPECT_TEST!=='1'||
    ['RESERVE_TEST_PURCHASE','RESERVE_YOOKASSA_CHECK','RESERVE_RECONCILE_ONLY','RESERVE_JOURNAL_AUDIT'].some(k=>process.env[k]==='1')||
    ['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY','RESERVE_RECONCILE_SECRET'].some(k=>process.env[k]))return fail(503,'guard','disabled_guard');
 const expires=Number(process.env.RESERVE_NOTIFY_EXPIRES);
 if(!Number.isSafeInteger(expires)||expires<=Date.now()||expires-Date.now()>2*60*60*1000)return fail(503,'guard','test_session');
 const c=maxNotificationConfig();
 if(!c)return fail(503,'configuration','notification_credentials');
 if(kind&&(typeof input.confirmChatId!=='string'||input.confirmChatId!==c.chat))return fail(400,'request','confirm_recipient');
 let stage='bot',reason='unexpected_response';
 async function read(path){
   const signal=AbortSignal.timeout(5000);
   let r;
   try{r=await transport(MAX_RESERVE_API+path,{method:'GET',headers:{Authorization:c.token,Accept:'application/json'},signal,redirect:'error'});}
   catch(e){
     const tlsCodes=['UNABLE_TO_VERIFY_LEAF_SIGNATURE','SELF_SIGNED_CERT_IN_CHAIN','DEPTH_ZERO_SELF_SIGNED_CERT','UNABLE_TO_GET_ISSUER_CERT_LOCALLY','CERT_HAS_EXPIRED','ERR_TLS_CERT_ALTNAME_INVALID'];
     reason=tlsCodes.includes(e?.cause?.code)||tlsCodes.includes(e?.code)?'tls_certificate':
       signal.aborted||e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':'network_error';
     throw Error('MAX unavailable');
   }
   if(!r.ok){
     reason=r.status===401?'unauthorized':r.status===403?'forbidden':r.status===404?'not_found':r.status===429?'rate_limited':r.status>=500?'upstream_unavailable':'http_error';
     throw Error('MAX HTTP request failed');
   }
   let data;
   try{data=await r.json();}catch{reason=signal.aborted?'timeout':'invalid_response';throw Error('MAX response unavailable');}
   reason='unexpected_response';
   if(!data||typeof data!=='object'||data.success===false)throw Error('MAX response failed');
   return data;
 }
 try{
   const bot=await read('/me');
   if(bot.is_bot!==true||typeof bot.username!=='string')throw Error('MAX bot identity unavailable');
   stage='chat';
   const chat=await read('/chats/'+encodeURIComponent(c.chat));
   if(!maxChatMatches(chat.chat_id,c.chat)||!['chat','channel','dialog'].includes(chat.type))throw Error('MAX chat identity mismatch');
   if(c.privateIdentity&&(!maxChatMatches(bot.user_id,c.privateIdentity.bot)||chat.type!=='dialog'||chat.status!=='active'||chat.dialog_with_user?.is_bot!==false||!maxChatMatches(chat.dialog_with_user.user_id,c.privateIdentity.user)))throw Error('MAX private identity mismatch');
   if(inspect)return json(200,{ok:true,channel:'max',bot:bot.username,chatId:c.chat,chatType:chat.type,paymentsEnabled:false});
   stage='delivery';reason='delivery_not_confirmed';
   const sent=await sendReserveMaxNotification(kind,{point:'Тестовая точка',advisor:'Тестовый грумер',items:'Тестовый товар × 1',amount:'90.00',code:'TEST-NOTIFY-MAX',test:true},process.env,transport);
   if(!sent)throw Error('MAX delivery not confirmed');
   return json(200,{ok:true,channel:'max',kind,delivered:true,test:true,paymentsEnabled:false});
 }catch{return fail(503,stage,reason);}
}
exports.createCheckoutFlow=createCheckoutFlow;
exports.getDriver=getDriver;
exports.notificationCheck=notificationCheck;
exports.testPurchase=testPurchase;
exports.journalAudit=journalAudit;
exports.reconcileReserve=reconcileReserve;
exports.handler=(event,context)=>{
 if(process.env.RESERVE_STAGE_ONLY==='1'||process.env.RESERVE_YOOKASSA_CHECK==='1'||process.env.RESERVE_TEST_PURCHASE==='1'||process.env.RESERVE_NOTIFY_CHECK==='1'||process.env.RESERVE_JOURNAL_AUDIT==='1'||process.env.RESERVE_RECONCILE_ONLY==='1')return stagingHandler(event);
 return checkoutHandler(event,context);
};
