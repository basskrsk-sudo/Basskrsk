'use strict';
// Manual sandbox pilot only. Never uses the payment shop credentials,
// recipient registry, production payout ledger, timers or checkout hooks.
const {createHash}=require('node:crypto');
const BASE='https://api.yookassa.ru/v3';
const WALLETS=Object.freeze({success:'4100116075156746',fail:'410011806060766'});
const AMOUNT='2.00';
const ID=/^[0-9]{1,24}$/;
const PAYOUT_ID=/^po-[a-zA-Z0-9-]{10,80}$/;
const safeStatus=s=>['pending','succeeded','canceled'].includes(s)?s:'unknown';
const safeCode=s=>typeof s==='string'&&/^[a-z_]{1,60}$/.test(s)?s:'unknown';
function failure(code){return Object.assign(new Error(code),{code});}
function configFromEnv(env=process.env){
  return {gatewayId:String(env.YOOKASSA_PAYOUT_TEST_GATEWAY_ID||'').trim(),
    secret:String(env.YOOKASSA_PAYOUT_TEST_SECRET_KEY||'').trim()};
}
function createPilot({config=configFromEnv(),fetchImpl=fetch,now=Date.now}={}){
  const {gatewayId,secret}=config;
  async function request(path,method='GET',body,key){
    if(!ID.test(gatewayId)||!secret||secret.length>512)throw failure('not_configured');
    const headers={Authorization:'Basic '+Buffer.from(gatewayId+':'+secret).toString('base64'),Accept:'application/json'};
    if(body){headers['Content-Type']='application/json';headers['Idempotence-Key']=key;}
    let response,data;
    try{
      response=await fetchImpl(BASE+path,{method,headers,redirect:'error',
        signal:AbortSignal.timeout(8000),...(body?{body:JSON.stringify(body)}:{})});
      data=await response.json();
    }catch(_){throw failure('network_or_response_error');}
    if(!response.ok)throw failure('http_'+response.status+'_'+safeCode(data?.code));
    return data;
  }
  async function check(){
    const data=await request('/me');
    // Fail closed on live or unknown gateway, using the same credentials for POST.
    if(data?.test!==true)throw failure('not_test_gateway');
    if(String(data.account_id)!==gatewayId)throw failure('gateway_mismatch');
    if(data.status!=='enabled'||!Array.isArray(data.payout_methods)||!data.payout_methods.includes('yoo_money'))
      throw failure('wallet_payouts_not_enabled');
    return {test:true,enabled:true};
  }
  function validate(data,expectedId,expectedScenario){
    const wallet=data?.payout_destination?.account_number;
    const scenario=Object.keys(WALLETS).find(k=>WALLETS[k]===wallet);
    if(data?.test!==true||!PAYOUT_ID.test(String(data.id||''))||
      (expectedId&&data.id!==expectedId)||data.amount?.currency!=='RUB'||
      data.amount?.value!==AMOUNT||data.payout_destination?.type!=='yoo_money'||
      !scenario||(expectedScenario&&scenario!==expectedScenario)||
      data.metadata?.purpose!=='hm_payout_sandbox_v1'||
      safeStatus(data.status)==='unknown')
      throw failure('unexpected_test_payout_response');
    return {id:data.id,status:data.status,reason:safeCode(data.cancellation_details?.reason),test:true,scenario};
  }
  async function status(id){
    if(!PAYOUT_ID.test(String(id||'')))throw failure('invalid_payout_id');
    await check();
    return validate(await request('/payouts/'+id),id);
  }
  async function run(scenario='success'){
    if(!Object.hasOwn(WALLETS,scenario))throw failure('invalid_scenario');
    await check();
    // Same scenario, gateway and UTC day -> same key. No automatic POST retry.
    const key=createHash('sha256').update('hm-payout-sandbox-v1:'+gatewayId+':'+scenario+':'+new Date(now()).toISOString().slice(0,10)).digest('hex');
    const body={amount:{value:AMOUNT,currency:'RUB'},
      payout_destination_data:{type:'yoo_money',account_number:WALLETS[scenario]},
      description:'HvostMarket sandbox test',metadata:{purpose:'hm_payout_sandbox_v1'}};
    return validate(await request('/payouts','POST',body,key),null,scenario);
  }
  // Separate test purpose and a durable caller-assigned operation ID.
  // Never transmit a real recipient wallet, order number, phone or name.
  function orderSpec(amount,operationId){
    if(!Number.isSafeInteger(amount)||amount<1||amount>10000||
      !/^[a-f0-9]{32}$/.test(String(operationId||'')))throw failure('invalid_order_test');
    return {value:amount.toFixed(2),operationId};
  }
  function validateOrder(data,spec,id){
    if(data?.test!==true||!PAYOUT_ID.test(String(data.id||''))||
      (id&&data.id!==id)||data.amount?.currency!=='RUB'||data.amount?.value!==spec.value||
      data.payout_destination?.type!=='yoo_money'||data.payout_destination?.account_number!==WALLETS.success||
      data.metadata?.purpose!=='hm_order_payout_sandbox_v1'||
      data.metadata?.operation!==spec.operationId||safeStatus(data.status)==='unknown')
      throw failure('unexpected_order_test_response');
    return {id:data.id,status:data.status,reason:safeCode(data.cancellation_details?.reason)};
  }
  async function runOrder({amount,operationId}){
    const spec=orderSpec(amount,operationId);
    await check();
    const body={amount:{value:spec.value,currency:'RUB'},
      payout_destination_data:{type:'yoo_money',account_number:WALLETS.success},
      description:'HvostMarket sandbox order test '+operationId,
      metadata:{purpose:'hm_order_payout_sandbox_v1',operation:operationId}};
    return validateOrder(await request('/payouts','POST',body,operationId),spec);
  }
  async function orderStatus({amount,operationId,id}){
    const spec=orderSpec(amount,operationId);
    if(!PAYOUT_ID.test(String(id||'')))throw failure('invalid_payout_id');
    await check();
    return validateOrder(await request('/payouts/'+id),spec,id);
  }
  return {check,run,status,gatewayId,runOrder,orderStatus};
}
function allowedChat({chatId,senderId,chatType,isSuperAdmin}){
  const id=String(chatId||'');
  return chatType==='private'&&/^[1-9]\d{0,19}$/.test(id)&&id===String(senderId)&&isSuperAdmin(id,id)===true;
}
let inFlight=false;
async function handlePilotCommand({action,scenario='success',id,chatId,senderId,chatType,isSuperAdmin,pilotFactory=createPilot}){
  if(!allowedChat({chatId,senderId,chatType,isSuperAdmin}))return {status:'forbidden'};
  if(!['check','test','status'].includes(action))return {status:'forbidden'};
  if(inFlight)return {status:'busy',message:'Проверка уже выполняется.'};
  inFlight=true;
  try{
    const pilot=pilotFactory();
    if(action==='check'){
      await pilot.check();
      return {status:'ok',message:'✅ ЮKassa: тестовый шлюз выплат подтверждён, выплаты на ЮMoney доступны. Денежных операций нет.'};
    }
    const result=action==='status'?await pilot.status(id):await pilot.run(scenario);
    const expected=result.scenario==='fail'?'canceled / insufficient_funds':'succeeded';
    const match=result.scenario==='fail'?result.status==='canceled'&&result.reason==='insufficient_funds':result.status==='succeeded';
    return {status:result.status,message:'🧪 ЮKassa: тестовая выплата 2 ₽. Статус: '+result.status+
      '\nID: '+result.id+'\nОжидалось: '+expected+(result.status==='canceled'?'\nПричина: '+result.reason:'')+
      (result.status==='pending'?'\nПроверьте позже: /payoutstatus '+result.id:match?'\n✅ Ожидаемый результат подтверждён.':'\n⚠️ Результат отличается от ожидаемого.')+
      '\nТолько тестовый кошелёк. Реальные деньги и учёт задолженности не затронуты.'};
  }catch(e){
    // Never echo raw provider responses, fetch exceptions, keys or account IDs.
    const code=typeof e?.code==='string'&&/^[a-z0-9_]{1,100}$/.test(e.code)?e.code:'pilot_error';
    return {status:'error',message:'⚠️ Тест ЮKassa не подтверждён: '+code+'. Реальный шлюз не используется.'};
  }finally{inFlight=false;}
}
module.exports={configFromEnv,createPilot,allowedChat,handlePilotCommand};
