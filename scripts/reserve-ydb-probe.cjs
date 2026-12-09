'use strict';
const {randomBytes}=require('node:crypto');
const {createStore}=require('./reserve-ydb-store.cjs');
const {noticeKeys,createNotificationRepository,createNotificationOutbox}=require('./reserve-notification-outbox.cjs');
const {ledgerKey,sourceKey,createModerationRepository,createModeration}=require('./reserve-club-moderation.cjs');
const {ROUTE,createWebhook}=require('./reserve-club-max-ingress.cjs');

// No payment API, notifications, or customer data. Only a fresh synthetic
// attempt record, using the same store adapter as the reserve checkout.
exports.handler=async function(input){
  let stage='configuration',driver,pool,typed,key,inserted=false,probeKeys=[];
  let requested=input;
  if(typeof input==='string'){try{requested=JSON.parse(input);}catch{requested=null;}}
  const outboxCheck=requested?.action==='reserve-outbox-probe'&&Object.keys(requested).length===1;
  const clubCheck=requested?.action==='reserve-club-moderation-probe'&&Object.keys(requested).length===1;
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
    if(clubCheck){
      stage='moderation';
      // A fresh test-scoped paid event, never a provider payment.
      const id='probe-'+randomBytes(16).toString('hex'),order=key.slice(8);
      const event={key:'paid:'+id,paymentId:id,order,pointId:'synthetic-point',partnerId:null,amount:'1.00',items:[['synthetic',1,100]],catalogVersion:'0'.repeat(24)};
      const testStore=createStore(pool,typed,{testNamespace:true});
      const source=sourceKey(id,true);
      // The record is random and confined to the test namespace.
      if(!await testStore.insertIfAbsent(event.key,event))throw Error('Fresh moderation source already exists');
      inserted=true;
      probeKeys=[source,ledgerKey(order,true,0),ledgerKey(order,true,1),ledgerKey(order,true,2)];
      const repository=createModerationRepository(pool,typed,set=>TypedData.createNativeObjects(set),{testNamespace:true});
      const make=()=>createModeration({repository,groups:{telegram:'-101',max:'-102'}});
      const first=await make().ensureDraft(id);
      if(!first.created||first.draft.state!=='pending'||first.draft.test!==true)throw Error('Moderation insert failed');
      result.insert=true;
      const duplicate=await make().ensureDraft(id);
      if(duplicate.created||duplicate.draft.revision!==first.draft.revision)throw Error('Moderation duplicate failed');
      result.duplicate=true;
      // Exercise the same MAX ingress against durable YDB, without a network
      // request, public endpoint, subscription, bot token or live recipient.
      const clock=Date.now(),secret=randomBytes(32).toString('hex'),outputs=[];
      const human={user_id:702,is_bot:false},bot={user_id:703,is_bot:true};
      const receiver=createWebhook({enabled:true,secret,reviewer:{chatId:'-701',userId:'702',botId:'703'},now:()=>clock,
        open:async()=>({testNamespace:true,moderation:make()}),
        deliver:async body=>{outputs.push(body);return true;}});
      const send=(update,auth=secret)=>receiver({httpMethod:'POST',path:ROUTE,headers:{'X-Max-Bot-Api-Secret':auth},body:JSON.stringify(update)});
      const msg=text=>({update_type:'message_created',timestamp:clock,message:{timestamp:clock,sender:human,recipient:{chat_id:-701,chat_type:'dialog',user_id:703},body:{mid:'synthetic-input',text}}});
      const callback=(action,rev)=>({update_type:'message_callback',timestamp:clock,callback:{timestamp:clock,callback_id:'synthetic-callback',payload:'rclub:'+action+':'+order+':'+rev,user:human},message:{sender:bot,recipient:{chat_id:-701,chat_type:'dialog',user_id:702},body:{mid:'synthetic-preview'}}});
      if((await send(callback('approve',first.draft.revision),'wrong')).statusCode!==401)throw Error('Unexpected webhook authentication');
      const foreign=callback('approve',first.draft.revision);foreign.callback={...foreign.callback,user:{user_id:999,is_bot:false}};
      if(JSON.parse((await send(foreign)).body).ignored!==true||outputs.length!==0||(await make().get(order)).state!=='pending')throw Error('Foreign MAX user not blocked');
      result.maxAuth=true;
      if(JSON.parse((await send(msg('/rclub '+order))).body).replied!==true||outputs.at(-1)?.attachments?.[0]?.payload?.buttons?.length!==3)throw Error('MAX preview failed');
      result.maxPreview=true;
      if(JSON.parse((await send(callback('edit',first.draft.revision))).body).replied!==true)throw Error('MAX edit callback failed');
      if(JSON.parse((await send(msg('/rclubtext '+order+' '+first.draft.revision+' Synthetic edited text'))).body).replied!==true)throw Error('MAX edit message failed');
      const saved=await make().get(order),edited={ok:true,draft:saved};
      if(saved.state!=='pending'||saved.text!=='Synthetic edited text'||saved.version!==1)throw Error('Moderation edit failed');
      result.maxEdit=true;
      result.edited=true;
      const stale=await make().decide(order,first.draft.revision,'approve');
      if(stale.ok||stale.reason!=='stale_revision')throw Error('Stale approval not rejected');
      result.staleBlocked=true;
      const staleResponse=await send(callback('approve',first.draft.revision));
      if(JSON.parse(staleResponse.body).replied!==true||(await make().get(order)).revision!==edited.draft.revision)throw Error('Stale MAX approval was not blocked');
      const decisions=await Promise.all([send(callback('approve',edited.draft.revision)),send(callback('reject',edited.draft.revision))]);
      const final=await make().get(order);
      if(decisions.some(d=>d.statusCode!==200)||!['approved','rejected'].includes(final.state)||final.version!==2)throw Error('Concurrent moderation decision failed');
      const savedRevision=final.revision;
      await send(callback('approve',edited.draft.revision));
      if((await make().get(order)).revision!==savedRevision)throw Error('Replayed MAX decision mutated ledger');
      result.maxDecision=true;
      if((await make().decide(order,final.revision,'approve')).reason!=='already_decided')throw Error('Terminal decision changed');
      result.singleDecision=true;result.moderation=true;
    }else if(outboxCheck){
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
    if((outboxCheck||clubCheck)&&probeKeys.length&&pool&&typed){
      try{
        for(const k of probeKeys){
          await pool.withSessionRetry(session=>session.executeQuery('DECLARE $key AS Utf8; DELETE FROM reserve_events WHERE event_key=$key;',{'$key':typed.utf8(k)}));
          const check=await pool.withSessionRetry(session=>session.executeQuery('DECLARE $key AS Utf8; SELECT event_key FROM reserve_events WHERE event_key=$key;',{'$key':typed.utf8(k)}));
          if(check?.resultSets?.[0]?.rows?.length!==0)throw Error('Probe cleanup failed');
        }
        result.cleanup=true;
      }catch{result.cleanup=false;result.stage='cleanup';result.probeKey=clubCheck?probeKeys[0]:'test:'+key;}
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
    }else if(key){result.probeKey=clubCheck?'test:'+key:key;}
    if(driver){try{await driver.destroy();}catch{}}
  }
  result.ok=result.insert&&result.duplicate&&result.cleanup&&!result.stage&&(!clubCheck||(result.edited&&result.staleBlocked&&result.singleDecision&&result.moderation&&result.maxAuth&&result.maxPreview&&result.maxEdit&&result.maxDecision));
  return {statusCode:result.ok?200:500,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(result)};
};
