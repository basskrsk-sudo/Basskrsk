'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {KEY,MESSAGE,windowFor,createPartnerReminderTick,testPrivateReminder}=require('./partner-reminder');
const quiet={log(){},warn(){}};
function fixture(){
  const db=new DatabaseSync(':memory:');
  db.exec("CREATE TABLE site_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  return db;
}
test('09:00 Moscow next-day calendar including short months and leap years',()=>{
  for(let ms=Date.UTC(2026,0,1,6);ms<Date.UTC(2033,0,1,6);ms+=86400000){
    const d=new Date(ms),day=d.getUTCDate(),month=d.getUTCMonth()+1;
    const expected=[11,21,31].includes(day)||(day===1&&[3,5,7,10,12].includes(month));
    const w=windowFor(ms);
    assert.equal(w.due,expected,d.toISOString());
    assert.equal(w.at,ms);
    assert.equal(w.end-ms,15*3600000);
  }
  assert.equal(windowFor(Date.parse('2026-12-21T05:59:59Z')).at,Date.parse('2026-12-21T06:00Z'));
});
test('no database or Telegram work outside the due window; no repeated reads in the poll loop',async()=>{
  let now=Date.parse('2026-12-20T12:00Z'),reads=0,sends=0;
  const tick=createPartnerReminderTick({database:{prepare(){throw Error('must not read or write');}},
    recipient(){reads++;throw Error('must not resolve');},send(){sends++;},now:()=>now,logger:quiet});
  for(let i=0;i<1000;i++)await tick();
  now=Date.parse('2026-12-21T05:59Z');await tick();
  assert.equal(reads,0);assert.equal(sends,0);
});
test('single durable attempt even with concurrent ticks and restart; new period gets its own attempt',async()=>{
  const db=fixture();
  let now=Date.parse('2026-12-21T06:00Z');const calls=[];
  const opts={database:db,recipient:()=> '123',send:async(...a)=>{calls.push(a);return true;},now:()=>now,logger:quiet};
  const tick=createPartnerReminderTick(opts);
  assert.deepEqual(await Promise.all([tick(),tick()]),[{status:'sent'},{status:'idle'}]);
  assert.equal((await createPartnerReminderTick(opts)()).status,'already_attempted');
  for(let i=0;i<100;i++)await tick();
  assert.equal(calls.length,1);assert.equal(calls[0][0],'123');assert.match(calls[0][1],/2026-12-20/);
  assert.equal(db.prepare('SELECT value FROM site_settings WHERE key=?').get(KEY).value,'2026-12-20');
  now=Date.parse('2026-12-31T08:00Z');assert.equal((await tick()).status,'sent');
  assert.equal(calls.length,2);db.close();
});
test('group or missing recipient never sends or claims; no retry after ambiguous delivery',async()=>{
  const db=fixture();let calls=0;const now=()=>Date.parse('2026-12-21T07:00Z');
  const opts={database:db,now,logger:quiet,send:async()=>{calls++;throw Error('timeout');}};
  for(const id of [null,'-100123','0','abc']){
    assert.equal((await createPartnerReminderTick({...opts,recipient:()=>id})()).status,'no_recipient');
  }
  assert.equal(db.prepare('SELECT count(*) n FROM site_settings').get().n,0);
  const linked={...opts,recipient:()=> '123'};
  assert.equal((await createPartnerReminderTick(linked)()).status,'failed');
  assert.equal((await createPartnerReminderTick(linked)()).status,'already_attempted');
  assert.equal(calls,1);db.close();
});
test('manual test only for the existing private moderator, never marks scheduled delivery',async()=>{
  const calls=[];const opts={chatId:'123',senderId:'123',chatType:'private',recipient:()=> '123',
    send:async(...a)=>{calls.push(a);return true;}};
  for(const bad of [{chatType:'group'},{chatId:'-1001'},{senderId:'124'},{recipient:()=> '456'}])
    assert.equal((await testPrivateReminder({...opts,...bad})).status,'forbidden');
  assert.equal(calls.length,0);
  assert.equal((await testPrivateReminder(opts)).status,'sent');assert.equal(calls.length,1);
  assert.match(calls[0][1],/Тест личного напоминания/);
  assert.match(MESSAGE,/\/partner10/);assert.match(MESSAGE,/\/clubpost/);
});
test('runtime uses existing polling/token and reviewer; CI does not send notifications',()=>{
  const root=path.join(__dirname,'..'),read=name=>fs.readFileSync(path.join(root,name),'utf8');
  const bot=read('server/telegram-login-poller.js'),club=read('server/routes-partner-club.js');
  const workflow=read('.github/workflows/partner-reminder.yml');
  assert.match(bot,/createPartnerReminderTick\(/);
  assert.match(bot,/void partnerReminderTick\(\)/);
  assert.match(bot,/callBotApi\('sendMessage',\{chat_id:chat,text\}\)/);
  assert.match(bot,/reviewerForClub\(\)/);
  assert.match(club,/module\.exports=\{[^}]*reviewerForClub/s);
  assert.match(bot,/partnerremindertest/);
  assert.doesNotMatch(workflow,/\b(schedule:|cron:|secrets\.|node scripts\/partner-reminder\.js)/);
  assert.equal(fs.existsSync(path.join(root,'scripts/partner-reminder.js')),false);
});
