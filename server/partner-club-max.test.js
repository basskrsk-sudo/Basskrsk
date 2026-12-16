'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-club-max-'));
process.env.MAX_BOT_TOKEN='mock-club-token';
const club=require('./partner-club-max');
const bot=require('./max-bot');
test('binding checks moderator, group and confirmed message, then mirrors each approved text only once',async()=>{
 const oldGet=bot.getClubMaxChat,oldPost=bot.postClubMaxMessage;
 const calls=[];
 let mode='sent';
 bot.getClubMaxChat=async id=>({chat_id:id,type:id==='-700001'?'chat':'dialog',status:'active',title:'Клуб'});
 bot.postClubMaxMessage=async(id,text)=>{calls.push({id,text});return mode==='sent'?{state:'sent',mid:'m'+calls.length}:{state:mode};};
 try{
  assert.equal((await club.control('/clubmax -700001',()=>false)).ok,false);
  assert.equal(calls.length,0);
  assert.equal((await club.control('/clubmax -700002',()=>true)).ok,false);
  assert.equal(club.configured(),undefined);
  mode='failed';
  assert.equal((await club.control('/clubmax -700001',()=>true)).ok,false);
  assert.equal(club.configured(),undefined);
  mode='sent';
  assert.equal((await club.control('/clubmax -700001',()=>true)).ok,true);
  assert.equal(club.configured().chat_id,'-700001');
  assert.equal(club.queue(1,'<b>Продажа</b>'), 'queued');
  assert.equal(club.queue(1,'<b>Продажа</b>'), 'existing');
  const before=calls.length;
  await Promise.all([club.deliver(1),club.deliver(1)]);
  assert.equal(calls.length,before+1);
  assert.equal((await club.deliver(1)).ok,true);
  assert.equal(calls.length,before+1);
  assert.equal(club.queue(2,'Пост с фото',1),'photos');
  assert.equal(club.queue(3,'Продажа 3'),'queued');
  mode='failed';
  assert.equal((await club.deliver(3)).ok,false);
  mode='sent';
  assert.equal((await club.control('/clubmax retry 3',()=>true)).ok,true);
  assert.equal(club.queue(4,'Продажа 4'),'queued');
  mode='uncertain';
  assert.equal((await club.deliver(4)).ok,false);
  const after=calls.length;
  await club.control('/clubmax retry 4',()=>true);
  assert.equal(calls.length,after);
  assert.equal(club.queue(5,'Продажа 5'),'queued');
  await club.control('/clubmax off',()=>true);
  assert.equal((await club.deliver(5)).ok,false);
  assert.equal(club.queue(6,'Продажа 6'),'disabled');
  assert.equal(calls.length,after);
 }finally{bot.getClubMaxChat=oldGet;bot.postClubMaxMessage=oldPost;}
});
test('MAX confirms actual API message IDs and treats ambiguous results conservatively',async()=>{
 const original=global.fetch;
 try{
  global.fetch=async(url,options)=>{
   assert.match(url,/platform-api2\.max\.ru\/messages\?chat_id=-700001$/);
   assert.equal(JSON.parse(options.body).format,'html');
   return {ok:true,json:async()=>({message:{recipient:{chat_type:'chat',chat_id:-700001},body:{mid:'m42'}}})};
  };
  assert.deepEqual(await bot.postClubMaxMessage('-700001','<b>Тест</b>'),{state:'sent',mid:'m42'});
  global.fetch=async()=>({ok:true,json:async()=>({})});
  assert.equal((await bot.postClubMaxMessage('-700001','Тест')).state,'uncertain');
  global.fetch=async()=>({ok:false,status:403,json:async()=>({message:'Forbidden'})});
  assert.equal((await bot.postClubMaxMessage('-700001','Тест')).state,'failed');
  global.fetch=async()=>{throw Error('timeout');};
  assert.equal((await bot.postClubMaxMessage('-700001','Тест')).state,'uncertain');
 }finally{global.fetch=original;}
});

test('locked acknowledgement does not block event loop or permit duplicate publication',async()=>{
 const db=require('./db');
 const {DatabaseSync}=require('node:sqlite');
 const lock=new DatabaseSync(db.DB_PATH);
 const original=bot.postClubMaxMessage;
 db.prepare('INSERT OR REPLACE INTO partner_club_max_config(id,chat_id,title) VALUES(1,?,?)').run('-700001','Test');
 club.queue(900,'Test');
 let calls=0,ticks=0;
 bot.postClubMaxMessage=async()=>{calls++;lock.exec('BEGIN IMMEDIATE');return {state:'sent',mid:'locked'};};
 const timer=setInterval(()=>ticks++,20);
 try{
  const result=await club.deliver(900);
  assert.equal(result.ok,false);
  assert.ok(ticks>=5,'event loop remains responsive during SQLite lock');
  lock.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT state FROM partner_club_max_delivery WHERE event_id=900').get().state,'sending');
  assert.equal((await club.deliver(900)).ok,false);
  assert.equal(calls,1);
 }finally{clearInterval(timer);bot.postClubMaxMessage=original;lock.close();}
});
