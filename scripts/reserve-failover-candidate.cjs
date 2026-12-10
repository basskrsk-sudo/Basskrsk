'use strict';
// One closed cloud acceptance. Uses actual YDB in a random test namespace,
// actual MAX identity read-only, simulated health and incoming MAX events.
// No native subscription, outgoing message, live mode, DNS, gateway or payment.
const {randomBytes}=require('node:crypto');
const {getDriver}=require('./reserve-cloud-entry.cjs');
const {maxNotificationConfig,verifyPrivateMaxIdentity}=require('./build-emergency-payment.cjs');
const {createRepository,createController,routePlan,MINUTE}=require('./reserve-failover-control.cjs');
const {createWebhook,ROUTE}=require('./reserve-failover-max.cjs');
const json=(statusCode,body)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(body)});
const need=x=>{if(!x)throw Error('control_acceptance_failed');};
const FLAGS=['maxIdentity','ydb','autoSwitch','manualOn','manualOff','autoMode','duplicateRejected','unauthorizedRejected','recovery','postNotRedirected','cleanup'];
function guard(env,now){
 const expires=Number(env.RESERVE_CONTROL_EXPIRES);
 return env.RESERVE_CONTROL_CANDIDATE==='1'&&env.RESERVE_STAGE_ONLY==='1'&&env.EMERGENCY_ENABLED==='0'&&env.EMERGENCY_EXPECT_TEST==='1'&&
   Number.isSafeInteger(expires)&&expires>now&&expires-now<=3600000&&
   env.RESERVE_YDB_ENDPOINT==='grpcs://ydb.serverless.yandexcloud.net:2135'&&/^\/ru-central1\/[a-z0-9]{20}\/etn61avdo771bma82st2$/.test(env.RESERVE_YDB_DATABASE||'')&&
   !['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY','EMERGENCY_SIGNING_KEY','EMERGENCY_TELEGRAM_BOT_TOKEN','RESERVE_RECONCILE_SECRET'].some(k=>env[k]!==undefined)&&!!maxNotificationConfig(env)?.privateIdentity;
}
async function open(){
 const {TypedValues,TypedData}=require('ydb-sdk'),driver=await getDriver();
 return {pool:driver.tableClient,typed:TypedValues,decode:set=>TypedData.createNativeObjects(set)};
}
function createHandler({env=process.env,clock=Date.now,openResource=open,verify=verifyPrivateMaxIdentity}={}){
 return async input=>{
   const report={ok:false,test:true,liveRoutingChanged:false,realPayments:0,realMessages:0,...Object.fromEntries(FLAGS.map(k=>[k,false]))};
   if(!guard(env,clock()))return json(503,{...report,stage:'guard'});
   if(typeof input==='string'){if(Buffer.byteLength(input)>1024)return json(400,{...report,stage:'request'});try{input=JSON.parse(input);}catch{return json(400,{...report,stage:'request'});}}
   if(!input||Object.keys(input).join(',')!=='action'||input.action!=='reserve-control-acceptance')return json(400,{...report,stage:'request'});
   let stage='identity',repo;
   try{
     const c=maxNotificationConfig(env);
     need(await verify(c)===true);report.maxIdentity=true;
     stage='ydb';
     const resource=await openResource();
     repo=createRepository(resource.pool,resource.typed,resource.decode,{testId:randomBytes(16).toString('hex')});
     let now=clock(),controller=createController(repo,{now:()=>now});
     need((await controller.status()).revision===0);report.ydb=true;
     const qr={httpMethod:'GET',path:'/p/TEST/item',queryStringParameters:{}};
     stage='auto';
     for(let i=0;i<3;i++){
       if(i)now+=MINUTE;
       const s=await controller.observe({at:now,main:'down',reserveReady:true});
       need(s.target===(i<2?'main':'reserve'));
     }
     let s=await controller.status();
     need(routePlan(qr,s).action==='redirect');
     need(routePlan({...qr,httpMethod:'POST'},s).action==='main');
     report.autoSwitch=true;report.postNotRedirected=true;
     stage='manual';
     const reviewer={chatId:c.chat,userId:c.privateIdentity.user,botId:c.privateIdentity.bot},secret=randomBytes(32).toString('hex');
     const user={user_id:reviewer.userId,is_bot:false},bot={user_id:reviewer.botId,is_bot:true};
     let message=null;
     const handler=createWebhook({enabled:true,secret,reviewer,controller,verify:async()=>true,now:()=>now,deliver:async v=>{message=v;return true;}});
     const send=(u,good=true)=>handler({httpMethod:'POST',path:ROUTE,headers:{'X-Max-Bot-Api-Secret':good?secret:'wrong'},body:JSON.stringify(u)});
     const msg=text=>({update_type:'message_created',message:{timestamp:now,sender:user,recipient:{chat_id:reviewer.chatId,chat_type:'dialog',user_id:reviewer.botId},body:{mid:'synthetic-input',text}}});
     const cb=payload=>({update_type:'message_callback',callback:{timestamp:now,callback_id:'synthetic-confirm',payload,user},message:{sender:bot,recipient:{chat_id:reviewer.chatId,chat_type:'dialog',user_id:reviewer.userId},body:{mid:'synthetic-preview'}}});
     need((await send(msg('/reserve_on'),false)).statusCode===401);
     need((await controller.status()).revision===0);report.unauthorizedRejected=true;
     async function command(text){
       need((await send(msg(text))).statusCode===200);
       const payload=message?.attachments?.[0]?.payload?.buttons?.[0]?.[0]?.payload;need(typeof payload==='string');
       need((await send(cb(payload))).statusCode===200);
       return payload;
     }
     const previous=await command('/reserve_on');
     s=await controller.status();need(s.mode==='force_reserve'&&s.revision===1&&s.target==='reserve');report.manualOn=true;
     await send(cb(previous));need((await controller.status()).revision===1);report.duplicateRejected=true;
     await command('/reserve_off');need((await controller.status()).revision===1);
     // Recovery does not override manual reserve. Five full minutes of
     // consecutive health are simulated, not waited out in the cloud function.
     for(let i=0;i<6;i++){now+=MINUTE;s=await controller.observe({at:now,main:'healthy',reserveReady:true});need(s.target==='reserve');}
     report.recovery=true;
     await command('/reserve_off');s=await controller.status();need(s.mode==='force_main'&&s.target==='main'&&s.revision===2);report.manualOff=true;
     await command('/reserve_auto');s=await controller.status();need(s.mode==='auto'&&s.target==='main'&&s.revision===3);report.autoMode=true;
     // Reopen the repository/controller to verify persistence, not process memory.
     need((await controller.status()).revision===3);
     stage='done';
   }catch{report.stage=stage;}
   finally{if(repo){try{report.cleanup=await repo.cleanup()===true;}catch{report.stage='cleanup';}}}
   report.ok=stage==='done'&&FLAGS.every(k=>report[k])&&!report.stage;
   return json(report.ok?200:503,report);
 };
}
module.exports={handler:createHandler(),createHandler,guard,FLAGS};
