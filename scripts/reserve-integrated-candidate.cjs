'use strict';
// Private dry-run: real cloud catalog, real YDB, GET-only MAX identity.
// The checkout handler uses synthetic provider and notification adapters.
const {randomBytes}=require('node:crypto');
const {createHandler,resolveCatalog,validateRemoteCatalog,CATALOG_BUCKET,catalogVersion,maxNotificationConfig,verifyPrivateMaxIdentity}=require('./build-emergency-payment.cjs');
const {createCheckoutFlow,getDriver}=require('./reserve-cloud-entry.cjs');
const {noticeKeys}=require('./reserve-notification-outbox.cjs');
const {parseCode,planScan}=require('./reserve-qr-scanner.cjs');
const ORIGIN=new URL('https://pay.хвостмаркет.рф').origin;
const FORBIDDEN=['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY','EMERGENCY_SIGNING_KEY','RESERVE_RECONCILE_SHOP','RESERVE_RECONCILE_SECRET','EMERGENCY_TELEGRAM_BOT_TOKEN','EMERGENCY_TELEGRAM_CHAT_ID'];
const json=(statusCode,body)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(body)});
const need=ok=>{if(!ok)throw Error('candidate check failed');};
const allKeys=k=>{const x=noticeKeys(k,true);return [x.event,x.pending,x.sent,...x.claims];};
function guard(env,now){
 const expires=Number(env.RESERVE_INTEGRATED_EXPIRES);
 const run=env.RESERVE_INTEGRATED_RUN;
 return env.RESERVE_INTEGRATED_CANDIDATE==='1'&&env.RESERVE_STAGE_ONLY==='1'&&env.EMERGENCY_ENABLED==='0'&&env.EMERGENCY_EXPECT_TEST==='1'&&
   env.RESERVE_NOTIFICATION_OUTBOX==='1'&&env.RESERVE_CATALOG_BUCKET===CATALOG_BUCKET&&
   env.RESERVE_YDB_ENDPOINT==='grpcs://ydb.serverless.yandexcloud.net:2135'&&/^\/ru-central1\/[a-z0-9]{20}\/etn61avdo771bma82st2$/.test(env.RESERVE_YDB_DATABASE||'')&&
   !FORBIDDEN.some(k=>env[k]!==undefined)&&typeof run==='string'&&/^integrated-[a-f0-9]{12}-[1-9]\d{0,19}-[1-9]\d{0,8}$/.test(run)&&Number.isSafeInteger(expires)&&expires>now&&expires-now<=3600000&&
   !!maxNotificationConfig(env)?.privateIdentity;
}
async function openResource(){
 const {TypedValues,TypedData}=require('ydb-sdk'),driver=await getDriver();
 return {pool:driver.tableClient,typed:TypedValues,decode:set=>TypedData.createNativeObjects(set)};
}
async function keysQuery(resource,keys,remove=false){
 need(keys.length===19&&new Set(keys).size===keys.length&&keys.every(k=>typeof k==='string'&&k.startsWith('test:')));
 const names=keys.map((_,i)=>'$k'+i);
 const params=Object.fromEntries(names.map((n,i)=>[n,resource.typed.utf8(keys[i])]));
 const sql=names.map(n=>'DECLARE '+n+' AS Utf8;').join(' ')+(remove?' DELETE FROM reserve_events':' SELECT event_key AS k FROM reserve_events')+' WHERE event_key IN ('+names.join(',')+');';
 const response=await resource.pool.withSessionRetry(s=>s.executeQuery(sql,params));
 if(remove)return;
 const set=response?.resultSets?.[0];
 need(Array.isArray(set?.rows)&&set.rows.length<=keys.length&&!set.truncated);
 const decoded=resource.decode(set);
 need(Array.isArray(decoded)&&decoded.length===set.rows.length&&decoded.every(row=>keys.includes(row.k)));
 return new Set(decoded.map(row=>row.k));
}
function createCandidateHandler({env=process.env,loadCatalog=resolveCatalog,open=openResource,verifyMax=verifyPrivateMaxIdentity,now=Date.now}={}){
 return async function handler(input,context){
   if(!guard(env,now()))return json(503,{ok:false,stage:'disabled_guard',paymentsEnabled:false});
   if(typeof input==='string'){
     if(Buffer.byteLength(input)>1024)return json(400,{ok:false,stage:'request',paymentsEnabled:false});
     try{input=JSON.parse(input);}catch{return json(400,{ok:false,stage:'request',paymentsEnabled:false});}
   }
   if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).sort().join(',')!=='action,run'||input.action!=='reserve-integrated-checkout'||input.run!==env.RESERVE_INTEGRATED_RUN)return json(400,{ok:false,stage:'request',paymentsEnabled:false});
   let stage='catalog',resource,keys,owned=false;
   const report={ok:false,run:env.RESERVE_INTEGRATED_RUN,test:true,paymentsEnabled:false,realPayments:0,realMessages:0,catalog:false,maxIdentity:false,qr:false,priceAndAdvisor:false,idempotent:false,callback:false,returnPage:false,journal:false,outboxRetry:false,receiptTask:false,receiptRetry:false,cleanup:false};
   try{
     const cat=validateRemoteCatalog(await loadCatalog(context,true),now());
     const point=cat.points.find(p=>p.defaultPartner&&p.partners.some(a=>a.id===p.defaultPartner));
     const variant=cat.variants.find(v=>v.price<=100000&&cat.variants.filter(x=>x.slug===v.slug||x.productId===v.slug).length===1)||cat.variants.find(v=>v.price<=100000);
     need(point&&variant);
     report.catalog=true;report.points=cat.points.length;report.variants=cat.variants.length;
     stage='max_identity';
     need(await verifyMax(maxNotificationConfig(env))===true);
     report.maxIdentity=true;
     stage='ydb';
     resource=await open();
     need(resource?.pool&&resource?.typed&&typeof resource.decode==='function');
     const c={origin:ORIGIN,key:randomBytes(32).toString('hex'),shop:'synthetic-only',secret:'synthetic-only',test:true,enabled:true,qrScannerEnabled:true,manualReceiptEmail:"merchant-test@example.com"};
     const paymentId='probe-'+randomBytes(16).toString('hex');
     let order,params,providerPayload,providerKey,providerCreates=0,settled=false,clock=now();
     const calls=[];
     const fakeProvider=async(config,path,body,key)=>{
       need(config===c&&config.test===true&&config.shop==='synthetic-only');
       if(path==='/payments'){
         need(body&&/^[a-f0-9]{64}$/.test(key||'')&&body.metadata.source==='hvostmarket_emergency_v2'&&body.metadata.emergency_order===order&&
           body.metadata.point_id===point.id&&body.metadata.partner_id===point.defaultPartner&&body.metadata.advisor_source===point.defaultSource&&
           body.metadata.items===JSON.stringify([[variant.id,1,variant.price]])&&body.amount.currency==='RUB'&&body.amount.value===(variant.price/100).toFixed(2)&&
           body.receipt.customer.email==='merchant-test@example.com'&&Object.keys(body.receipt.customer).length===1&&
           /^[a-f0-9]{64}$/.test(body.metadata.receipt_request||'')&&!JSON.stringify(body.metadata).includes('reserve-test@example.com')&&
           body.receipt.items.length===1&&body.receipt.items[0].amount.value===body.amount.value);
         if(providerPayload)need(JSON.stringify(body)===providerPayload&&key===providerKey);
         else{providerPayload=JSON.stringify(body);providerKey=key;}
         providerCreates++;
       }else need(path==='/payments/'+paymentId&&body===undefined&&providerPayload);
       const p=JSON.parse(providerPayload);
       return {id:paymentId,test:true,status:settled?'succeeded':'pending',paid:settled,receipt_registration:settled?'succeeded':'pending',amount:p.amount,metadata:p.metadata,confirmation:{confirmation_url:'https://yoomoney.ru/checkout/pay'}};
     };
     const notify=async(kind,message)=>{
       need(message.test===true&&message.code===order&&message.amount===(variant.price/100).toFixed(2)&&['attempt','paid','receipt'].includes(kind));
       if(kind==='receipt')need(settled&&message.paymentId===paymentId&&message.email==='reserve-test@example.com'&&message.receiptRegistration==='succeeded');
       else need(message.email===undefined);
       calls.push({kind,retry:message.retry});
       // Force an independent retry for both attempt and receipt messages.
       return !(['attempt','receipt'].includes(kind)&&calls.filter(x=>x.kind===kind).length===1);
     };
     const checkout=createHandler(async cfg=>createCheckoutFlow({...resource,c:cfg,outboxEnabled:true,callProvider:fakeProvider,notify,now:()=>clock,reportError:()=>{}}),
       {loadConfig:()=>c,loadCatalog,callProvider:fakeProvider,requireDurableAttempt:true});
     stage='qr';
     const get=(path,queryStringParameters)=>checkout({httpMethod:'GET',path,queryStringParameters},context);
     const home=await get('/');
     need(home.statusCode===200&&home.body.includes('id="reserve-qr-open"')&&home.body.includes('/?hm_asset=qr-scanner-v2')&&home.body.includes('id="reserve-cart-add"')&&home.headers['Content-Security-Policy'].includes("script-src 'self'"));
     // Exercise the exact packaged same-origin decoder and controller. The
     // test-only adapter cannot create a payment or send a real message.
     for(const name of ['qr-scanner-v2','qr-decoder-v1']){
       const asset=await get('/',{hm_asset:name});
       need(asset.statusCode===200&&asset.headers['Content-Type'].startsWith('application/javascript')&&typeof asset.body==='string'&&asset.body.length>1000&&asset.body.length<400000);
     }
     need((await get('/',{hm_asset:'../catalog.json'})).statusCode===404);
     need(providerCreates===0&&calls.length===0);
     const code=parseCode('https://qr.хвостмаркет.рф/q/p/'+encodeURIComponent(point.id)+'/'+encodeURIComponent(variant.productId));
     need(code?.point===point.id&&code?.product===variant.productId);
     const planned=planScan({code,points:cat.points,variants:cat.variants,rows:Array.from({length:5},()=>({id:'',qty:1})),variantId:variant.id});
     need(planned.ok===true&&planned.id===variant.id&&planned.point===point.id&&planned.qty===1);
     need((await get('/point/'+encodeURIComponent(point.id))).statusCode===200);
     const page=await get('/p/'+encodeURIComponent(point.id)+'/'+encodeURIComponent(variant.slug));
     need(page.statusCode===200&&page.body.includes('value="'+point.id+'" selected')&&page.body.includes('value="'+point.defaultPartner+'" selected'));
     if(cat.variants.filter(v=>v.slug===variant.slug||v.productId===variant.slug).length===1)need(page.body.includes('value="'+variant.id+'" selected'));
     const token=page.body.match(/name="a" value="([^"]+)"/)?.[1];
     need(typeof token==='string');
     const signed=JSON.parse(Buffer.from(token.split('.')[0],'base64url').toString('utf8'));
     need(/^[a-f0-9]{32}$/.test(signed.nonce)&&signed.version===catalogVersion(cat));
     order='EM-'+signed.nonce;
     const attemptKey='attempt:'+order,paidKey='paid:'+paymentId,receiptKey='receipt:'+paymentId,requestKey='test:receipt-request:'+order;
     keys=[...allKeys(attemptKey),...allKeys(paidKey),...allKeys(receiptKey),requestKey];
     need((await keysQuery(resource,keys)).size===0);
     owned=true;report.qr=true;
     stage='attempt';
     params=new URLSearchParams({a:token,point:point.id,item:variant.id,qty:'1',amount:'',advisor:'auto',email:'reserve-test@example.com',receipt_mode:'manual-v1',send_receipt_email:'1'});
     const post=p=>checkout({httpMethod:'POST',path:'/pay',headers:{origin:ORIGIN,'content-type':'application/x-www-form-urlencoded'},body:p.toString()},context);
     const invalid=new URLSearchParams(params);invalid.set('amount','0.01');
     need((await post(invalid)).statusCode===400&&providerCreates===0);
     const first=await post(params);
     need(first.statusCode===303&&first.headers.Location==='https://yoomoney.ru/checkout/pay'&&providerCreates===1&&calls.length===1);
     const beforePaid=await keysQuery(resource,keys);
     need(beforePaid.has(requestKey)&&!beforePaid.has(noticeKeys(receiptKey,true).event));
     report.priceAndAdvisor=true;
     need((await post(params)).statusCode===303&&providerCreates===2&&calls.length===1);
     clock+=120000;
     need((await post(params)).statusCode===303&&providerCreates===3&&calls.length===2&&calls[1].retry===true);
     report.idempotent=true;report.outboxRetry=true;
     stage='callback';
     const callback=()=>checkout({httpMethod:'POST',path:'/payment-notify',body:JSON.stringify({event:'payment.succeeded',object:{id:paymentId}})},context);
     need((await callback()).statusCode===503&&calls.length===2);
     settled=true;
     need((await callback()).statusCode===200&&(await callback()).statusCode===200&&calls.length===4&&calls[2].kind==='paid'&&calls[3].kind==='receipt'&&calls[3].retry===false);
     const queued=await keysQuery(resource,keys),rk=noticeKeys(receiptKey,true);
     need(!queued.has(requestKey)&&queued.has(rk.event)&&queued.has(rk.pending)&&!queued.has(rk.sent));
     report.callback=true;report.receiptTask=true;
     clock+=120000;
     need((await callback()).statusCode===200&&calls.length===5&&calls[4].kind==='receipt'&&calls[4].retry===true);
     need((await callback()).statusCode===200&&calls.length===5);
     report.receiptRetry=true;
     stage='return';
     const cookie=first.headers['Set-Cookie']?.split(';')[0];
     need(typeof cookie==='string');
     const result=await checkout({httpMethod:'GET',path:'/return',queryStringParameters:{a:token},headers:{cookie}},context);
     need(result.statusCode===200&&result.body.includes('Тестовый платёж подтверждён')&&calls.length===5);
     report.returnPage=true;
     stage='journal';
     const found=await keysQuery(resource,keys),a=noticeKeys(attemptKey,true),p=noticeKeys(paidKey,true),r=noticeKeys(receiptKey,true);
     need([a.event,a.sent,a.claims[0],a.claims[1],p.event,p.sent,p.claims[0],r.event,r.sent,r.claims[0],r.claims[1]].every(k=>found.has(k))&&!found.has(a.pending)&&!found.has(p.pending)&&!found.has(r.pending)&&!found.has(requestKey)&&found.size===11);
     report.journal=true;stage='done';
   }catch{report.stage=stage;}
   finally{
     if(owned){
       try{await keysQuery(resource,keys,true);need((await keysQuery(resource,keys)).size===0);report.cleanup=true;}
       catch{report.stage='cleanup';}
     }
   }
   report.ok=stage==='done'&&report.cleanup&&!report.stage;
   return json(report.ok?200:503,report);
 };
}
module.exports={handler:createCandidateHandler(),createCandidateHandler,guard};
