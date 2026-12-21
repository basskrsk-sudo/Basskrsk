'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createWeeklySetup,handleMaxWeeklySetup}=require('./max-owner-weekly-setup.cjs');
const {encodeCompactValue}=require('./owner-pdf-cloud.cjs');
const labels={points:['Точка А'],products:['Лакомство'],weights:['50 г'],cities:['Красноярск']};
const period={start_local:'2026-12-14',end_local:'2026-12-20'};
const owner={recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}};
function fixture(){
  let role='super',allowed=true,held=false,reads=0,releases=0,params=null;
  const database={prepare(){return {all:id=>id==='88111'&&role?[{id:7,role}]:[]};}};
  const env={HM_OWNER_PDF_CONFIG:encodeCompactValue({mode:'local',approved_month:'2026-12',
    approved_labels:{points:['Прежняя точка'],products:[],weights:[],expenses:['Логистика']},monthly_limit:2})};
  const setup=createWeeklySetup({database,env,now:()=>new Date('2026-12-21T06:00:00Z'),
    allow:()=>allowed,acquire:()=>{if(held)return null;held=true;return ()=>{held=false;releases++;};},
    read:async(at,dates)=>{reads++;params=dates;return {period,labels};}});
  const messages=[],reply=async(chatId,message)=>{messages.push({chatId,message});return {ok:true};};
  const invoke=(message=owner,cmd='/ownerpdf gdlabels',send=setup)=>handleMaxWeeklySetup(message,cmd,reply,{database,send});
  return {invoke,messages,setRole:v=>{role=v;},setAllowed:v=>{allowed=v;},setHeld:v=>{held=v;},counts:()=>({reads,releases,params})};
}
test('only active linked super-admin can review GD labels; no additional scans or cloud call when storage is blocked',async()=>{
  const f=fixture();
  assert.equal((await f.invoke({...owner,recipient:{...owner.recipient,chat_type:'chat'}})).denied,true);
  f.setRole('admin');assert.equal((await f.invoke()).denied,true);assert.equal(f.messages.length,0);
  f.setRole('super');f.setAllowed(false);
  assert.equal((await f.invoke()).ok,false);
  assert.match(f.messages[0].message,/отложена/);
  assert.deepEqual(f.counts(),{reads:0,releases:0,params:null});
  f.setAllowed(true);f.setHeld(true);assert.equal((await f.invoke()).ok,false);
  assert.equal(f.counts().reads,0);f.setHeld(false);
  f.messages.length=0;
  assert.equal((await f.invoke(owner,'/ownerpdf gdlabels 2026-12-14 2026-12-20')).ok,true);
  assert.equal(f.messages.length,2);
  assert.equal(f.messages[0].chatId,'88111');
  assert.match(f.messages[0].message,/Период для проверки названий: 2026-12-14 — 2026-12-20/);
  assert.match(f.messages[0].message,/Облачных вызовов не было/);
  assert.match(f.messages[1].message,/^local_/);
  const config=JSON.parse(Buffer.from(f.messages[1].message.slice(6),'base64url'));
  assert.deepEqual(config.weekly_pdf,{mode:'cloud',approved_cities:['Красноярск']});
  assert.deepEqual(config.approved_labels.points,['Прежняя точка','Точка А']);
  assert.deepEqual(f.counts(),{reads:1,releases:1,params:['2026-12-14','2026-12-20']});
});
test('revoked owner cannot receive either review or copyable value',async()=>{
  const f=fixture();
  const r=await f.invoke(owner,'/ownerpdf gdlabels',async()=>{f.setRole('admin');return {ok:true,message:'private review',copyValue:'local_abc'};});
  assert.equal(r.denied,true);assert.equal(f.messages.length,0);
});
