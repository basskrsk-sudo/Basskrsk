'use strict';
const {randomBytes}=require('node:crypto');
const {createStore}=require('./reserve-ydb-store.cjs');
const {noticeKeys,createNotificationRepository,createNotificationOutbox}=require('./reserve-notification-outbox.cjs');

// No payment API, notifications, or customer data. Only a fresh synthetic
// attempt record, using the same store adapter as the reserve checkout.
exports.handler=async function(input){
  let stage='configuration',driver,pool,typed,key,inserted=false,probeKeys=[];
  let requested=input;
  if(typeof input==='string'){try{requested=JSON.parse(input);}catch{requested=null;}}
  const outboxCheck=requested?.action==='reserve-outbox-probe'&&Object.keys(requested).length===1;
  const result={ok:false,insert:false,duplicate:false,cleanup:false};
  try{
    if(process.env.RESERVE_PROBE_ONLY!=='1'||process.env.EMERGENCY_ENABLED!=='0'||process.env.EMERGENCY_EXPECT_TEST!=='1')throw Error('Disabled probe configuration required');
    if(!/^grpcs:\/\/ydb\.serverless\.yandexcloud\.net:2135$/.test(process.env.RESERVE_YDB_ENDPOINT||'')||!/^\/ru-central1\/[a-z0-9]{20}\/etn61avdo771bma82st2$/.test(process.env.RESERVE_YDB_DATABASE||''))throw Error('Unexpected database');
    stage='metadata';
    const response=await fetch('http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',{headers:{'Metadata-Flavor':'Google'},signal:AbortSignal.timeout(2000),redirect:'error'});
    if(!response.ok)throw Error('Metadata request failed');
    const token=await response.json();
    if(typeof token.access_token!=='string'||!Number.isFinite(token.expires_in))throw Error('Invalid metadata token');
    stage='driver';
    const {Driver,TokenAuthService,TypedValues,TypedData}=require('ydb-sdk');
    typed=TypedValues;
    driver=new Driver({endpoint:process.env.RESERVE_YDB_ENDPOINT,database:process.env.RESERVE_YDB_DATABASE,authService:new TokenAuthService(token.access_token)});
    if(!await driver.ready(5000))throw Error('Driver not ready');
    pool=driver.tableClient;
    const store=createStore(pool,typed);
    key='attempt:EM-'+randomBytes(16).toString('hex');
    if(outboxCheck){
      stage='outbox';
      const k=noticeKeys(key,true);
      probeKeys=[k.event,k.pending,k.sent,...k.claims];
      const repository=createNotificationRepository(pool,typed,set=>TypedData.createNativeObjects(set),{testNamespace:true});
      let clock=Date.now(),calls=0;
      const code=key.slice(8),event={key,order:code,test_probe:true};
      const message={point:'Synthetic',advisor:'Synthetic',items:'Synthetic',amount:'1.00',code};
      const make=()=>createNotificationOutbox({repository,now:()=>clock,notify:async(_kind,notice)=>{if(notice.test!==true)throw Error('Expected test notice');return ++calls===2;}});
      const first=await make().capture(event,'attempt',message);
      inserted=first.recorded;
      if(!inserted||first.notificationStatus!=='failed'||calls!==1)throw Error('Initial notice test failed');
      result.insert=true;
      if((await make().capture(event,'attempt',message)).notificationStatus!=='deferred'||calls!==1)throw Error('Cooldown test failed');
      clock+=120000;
      if((await make().retry(key)).status!=='sent')throw Error('Retry test failed');
      if((await make().retry(key)).notified!==true||calls!==2)throw Error('Delivery deduplication failed');
      result.duplicate=true;result.outbox=true;result.simulatedDelivery=true;
    }else{
    const event={key,order:key.slice(8),test_probe:true};
    stage='insert';
    inserted=await store.insertIfAbsent(key,event);
    if(!inserted)throw Error('Fresh probe key already exists');
    result.insert=true;
    stage='duplicate';
    if(await store.insertIfAbsent(key,event)!==false)throw Error('Duplicate not rejected');
    result.duplicate=true;
    }
  }catch(e){
    result.stage=stage;
    if(Number.isInteger(e?.code))result.code=e.code;
    if(Number.isInteger(e?.status))result.status=e.status;
    else if(Number.isInteger(e?.constructor?.status))result.status=e.constructor.status;
  }finally{
    if(outboxCheck&&probeKeys.length&&pool&&typed){
      try{
        for(const k of probeKeys){
          await pool.withSessionRetry(session=>session.executeQuery('DECLARE $key AS Utf8; DELETE FROM reserve_events WHERE event_key=$key;',{'$key':typed.utf8(k)}));
          const check=await pool.withSessionRetry(session=>session.executeQuery('DECLARE $key AS Utf8; SELECT event_key FROM reserve_events WHERE event_key=$key;',{'$key':typed.utf8(k)}));
          if(check?.resultSets?.[0]?.rows?.length!==0)throw Error('Probe cleanup failed');
        }
        result.cleanup=true;
      }catch{result.cleanup=false;result.stage='cleanup';result.probeKey='test:'+key;}
    }else if(inserted&&pool&&typed){
      try{
        await pool.withSessionRetry(session=>session.executeQuery(
          'DECLARE $key AS Utf8; DELETE FROM reserve_events WHERE event_key=$key;',
          {'$key':typed.utf8(key)}));
        const check=await pool.withSessionRetry(session=>session.executeQuery(
          'DECLARE $key AS Utf8; SELECT event_key FROM reserve_events WHERE event_key=$key;',
          {'$key':typed.utf8(key)}));
        result.cleanup=Array.isArray(check?.resultSets?.[0]?.rows)&&check.resultSets[0].rows.length===0;
      }catch{result.cleanup=false;}
      if(!result.cleanup){result.stage='cleanup';result.probeKey=key;}
    }else if(key){result.probeKey=key;}
    if(driver){try{await driver.destroy();}catch{}}
  }
  result.ok=result.insert&&result.duplicate&&result.cleanup&&!result.stage;
  return {statusCode:result.ok?200:500,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(result)};
};
