'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {isReminderDay,runPartnerReminder,MESSAGE}=require('./partner-reminder');
test('Moscow schedule: next calendar day after the report cutoff, including short months',()=>{
  for(const s of ['2026-12-11T06:00Z','2026-12-21T06:00Z','2026-12-31T06:00Z','2027-03-01T06:00Z','2028-03-01T06:00Z','2027-05-01T06:00Z','2027-07-01T06:00Z','2027-10-01T06:00Z','2027-12-01T06:00Z','2026-12-20T21:00Z'])
    assert.equal(isReminderDay(Date.parse(s)),true,s);
  for(const s of ['2026-12-10T06:00Z','2026-12-20T06:00Z','2026-12-30T06:00Z','2027-01-01T06:00Z','2027-02-01T06:00Z','2027-04-01T06:00Z','2027-06-01T06:00Z','2027-08-01T06:00Z','2027-09-01T06:00Z','2027-11-01T06:00Z','2027-02-28T06:00Z','2028-02-29T06:00Z','2026-12-20T20:59Z'])
    assert.equal(isReminderDay(Date.parse(s)),false,s);
});
test('calendar guard agrees with both cron lines on every day for 2026–2032',()=>{
  for(let ms=Date.UTC(2026,0,1,6);ms<Date.UTC(2033,0,1,6);ms+=86400000){
    const d=new Date(ms),day=d.getUTCDate(),month=d.getUTCMonth()+1;
    const cron=[11,21,31].includes(day)||(day===1&&[3,5,7,10,12].includes(month));
    assert.equal(isReminderDay(ms),cron,d.toISOString());
  }
});
test('only one private Telegram request, never calculations or group delivery',async()=>{
  const calls=[];
  const opts={now:()=>Date.parse('2026-12-21T06:00Z'),notify:async(...a)=>{calls.push(a);return {sent:true};},token:'test',chatId:'123',logger:{log(){},error(){}}};
  assert.deepEqual(await runPartnerReminder({...opts,chatId:'-100123'}),{status:'failed',code:'invalid_private_chat_id'});
  assert.deepEqual(await runPartnerReminder({...opts,token:'',chatId:''}),{status:'failed',code:'missing_both_secrets'});
  assert.deepEqual(await runPartnerReminder({...opts,token:''}),{status:'failed',code:'missing_bot_token'});
  assert.deepEqual(await runPartnerReminder({...opts,chatId:''}),{status:'failed',code:'missing_chat_id'});
  assert.equal((await runPartnerReminder({...opts,now:()=>Date.parse('2026-12-20T06:00Z')})).status,'skipped');
  assert.equal(calls.length,0);
  assert.equal((await runPartnerReminder(opts)).status,'sent');
  assert.deepEqual(calls,[[MESSAGE,{token:'test',chatId:'123'}]]);
  assert.match(MESSAGE,/\/partner10/);
  assert.match(MESSAGE,/\/clubpost/);
  assert.equal((await runPartnerReminder({...opts,manual:true,now:()=>Date.parse('2026-12-20T06:00Z')})).status,'sent');
  assert.equal(calls.length,2);
  assert.match(calls[1][0],/Тест личного напоминания/);
  assert.deepEqual(await runPartnerReminder({...opts,notify:async()=>({sent:false,code:'bot_token_invalid'})}),{status:'failed',code:'bot_token_invalid'});
});
test('workflow scheduled at 09:00 Moscow; no PR or retry sends; dedicated private credentials',()=>{
  const workflow=require('node:fs').readFileSync(require('node:path').join(__dirname,'../.github/workflows/partner-reminder.yml'),'utf8');
  assert.ok(workflow.includes("cron: '0 6 11,21,31 * *'"));
  assert.ok(workflow.includes("cron: '0 6 1 3,5,7,10,12 *'"));
  assert.ok(workflow.includes("github.event_name != 'pull_request'"));
  assert.ok(workflow.includes("github.ref == 'refs/heads/main'"));
  assert.ok(workflow.includes('github.run_attempt == 1'));
  assert.ok(workflow.includes('secrets.HM_PARTNER_REMINDER_TELEGRAM_TOKEN'));
  assert.ok(workflow.includes('secrets.HM_PARTNER_REMINDER_CHAT_ID'));
});
