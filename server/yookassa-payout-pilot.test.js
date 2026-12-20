'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {configFromEnv,createPilot,handlePilotCommand}=require('./yookassa-payout-pilot');
const config={gatewayId:'123456',secret:'sandbox-secret'};
const settings={account_id:'123456',test:true,status:'enabled',payout_methods:['yoo_money']};
const payout={id:'po-12345678-0000-0000-0000-123456789012',test:true,status:'succeeded',
  amount:{value:'2.00',currency:'RUB'},payout_destination:{type:'yoo_money',account_number:'4100116075156746'},metadata:{purpose:'hm_payout_sandbox_v1'}};
const failed={...payout,status:'canceled',payout_destination:{type:'yoo_money',account_number:'410011806060766'},
  cancellation_details:{reason:'insufficient_funds'}};
function setup(responses,opts={}){
  const calls=[];
  const fetchImpl=async(url,options)=>{
    calls.push({url,options});const r=responses.shift();
    if(r instanceof Error)throw r;
    if(!r)throw Error('unexpected network request');
    return {ok:r.ok!==false,status:r.http||200,json:async()=>r.data||r};
  };
  return {calls,pilot:createPilot({config,fetchImpl,now:()=>Date.parse('2026-12-20T12:00Z'),...opts})};
}
test('only dedicated sandbox credentials, never payment credentials',()=>{
  assert.deepEqual(configFromEnv({YOOKASSA_SHOP_ID:'1',YOOKASSA_SECRET_KEY:'live'}),{gatewayId:'',secret:''});
});
test('read-only check validates gateway, type and status; blocks all POST for live or incomplete gateway',async()=>{
  for(const s of [{...settings,test:false},{...settings,test:'true'},{...settings,account_id:'999'},
    {...settings,status:'disabled'},{...settings,payout_methods:[]}]){
    const {pilot,calls}=setup([s]);
    await assert.rejects(pilot.run());assert.equal(calls.length,1);assert.equal(calls[0].options.method,'GET');
  }
  const {pilot,calls}=setup([settings]);
  assert.deepEqual(await pilot.check(),{test:true,enabled:true});assert.equal(calls.length,1);
});
test('POST is fixed 2 RUB documented test wallets and uses stable scenario-specific daily key',async()=>{
  const keys=[];
  for(const scenario of ['success','success','fail']){
    const {pilot,calls}=setup([settings,scenario==='fail'?failed:payout]);
    const result=await pilot.run(scenario);
    assert.equal(result.status,scenario==='fail'?'canceled':'succeeded');
    assert.equal(result.scenario,scenario);
    assert.equal(calls.length,2);assert.equal(calls[0].url,'https://api.yookassa.ru/v3/me');
    assert.equal(calls[1].url,'https://api.yookassa.ru/v3/payouts');
    assert.equal(calls[1].options.method,'POST');
    assert.deepEqual(JSON.parse(calls[1].options.body).payout_destination_data,{type:'yoo_money',
      account_number:scenario==='fail'?'410011806060766':'4100116075156746'});
    assert.deepEqual(JSON.parse(calls[1].options.body).amount,{value:'2.00',currency:'RUB'});
    assert.equal(calls[1].options.headers.Authorization,calls[0].options.headers.Authorization);
    keys.push(calls[1].options.headers['Idempotence-Key']);
  }
  assert.equal(keys[0],keys[1]);assert.notEqual(keys[0],keys[2]);assert.equal(keys[0].length,64);
});
test('pending does not poll; status uses only GET and rejects wrong test objects',async()=>{
  let h=setup([settings,{...payout,status:'pending'}]);
  assert.equal((await h.pilot.run()).status,'pending');assert.equal(h.calls.length,2);
  h=setup([settings,payout]);assert.equal((await h.pilot.status(payout.id)).status,'succeeded');
  assert.equal(h.calls.length,2);assert.ok(h.calls.every(c=>c.options.method==='GET'));
  for(const invalid of [{...payout,test:false},{...payout,metadata:{}},{...payout,amount:{value:'3.00',currency:'RUB'}}]){
    h=setup([settings,invalid]);await assert.rejects(h.pilot.status(payout.id));assert.equal(h.calls.length,2);
  }
  h=setup([settings,new Error('secret must not leak')]);await assert.rejects(h.pilot.run(),/network_or_response_error/);assert.equal(h.calls.length,2);
  h=setup([]);await assert.rejects(h.pilot.status('../me'));assert.equal(h.calls.length,0);
});
test('commands are restricted to own linked superadmin private chat; errors do not echo secrets',async()=>{
  const good={action:'test',chatId:'123',senderId:'123',chatType:'private',isSuperAdmin:()=>true};
  let calls=0;
  const pilotFactory=()=>{calls++;return {run:async()=>{throw Error('raw secret')}};};
  for(const bad of [{chatType:'group'},{senderId:'124'},{isSuperAdmin:()=>false},{chatId:'-100'}]){
    assert.equal((await handlePilotCommand({...good,...bad,pilotFactory})).status,'forbidden');
  }
  assert.equal(calls,0);
  const result=await handlePilotCommand({...good,pilotFactory});
  assert.equal(result.status,'error');assert.doesNotMatch(result.message,/raw secret/);
});
test('command returns expected cancellation and pending status instructions',async()=>{
  const good={action:'test',chatId:'123',senderId:'123',chatType:'private',isSuperAdmin:()=>true};
  const r=await handlePilotCommand({...good,scenario:'fail',pilotFactory:()=>({run:async()=>({id:payout.id,status:'canceled',scenario:'fail',reason:'insufficient_funds'})})});
  assert.match(r.message,/Ожидаемый результат подтверждён/);
  const p=await handlePilotCommand({...good,pilotFactory:()=>({run:async()=>({id:payout.id,status:'pending',scenario:'success'})})});
  assert.match(p.message,/\/payoutstatus po-/);
});
test('integration is opt-in only, no checkout hook or automatic payout job',()=>{
  const source=fs.readFileSync(require('node:path').join(__dirname,'telegram-login-poller.js'),'utf8');
  assert.match(source,/payoutcheck\|payouttest\|payoutstatus/);assert.match(source,/isSuperAdmin:mayReadOwnerReport/);
  const pilot=fs.readFileSync(require('node:path').join(__dirname,'yookassa-payout-pilot.js'),'utf8');
  assert.doesNotMatch(pilot,/setInterval|setTimeout|require\('\.\/db'\)|partner_payout_items|owner_payout_items/);
});
