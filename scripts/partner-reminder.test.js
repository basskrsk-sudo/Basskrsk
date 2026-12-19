'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {isReminderDay,runPartnerReminder,MESSAGE}=require('./partner-reminder');
test('Krasnoyarsk schedule and February fallback',()=>{
  for(const s of ['2026-12-10T11:00Z','2026-12-20T11:00Z','2026-12-30T11:00Z','2027-02-28T11:00Z','2028-02-29T11:00Z','2026-12-09T17:00Z'])
    assert.equal(isReminderDay(Date.parse(s)),true,s);
  for(const s of ['2026-12-19T11:00Z','2026-12-31T11:00Z','2028-02-28T11:00Z','2027-02-27T11:00Z'])
    assert.equal(isReminderDay(Date.parse(s)),false,s);
});
test('only one private Telegram request, never calculations or group delivery',async()=>{
  const calls=[];
  const opts={now:()=>Date.parse('2026-12-20T11:00Z'),notify:async(...a)=>{calls.push(a);return {sent:true};},token:'test',chatId:'123',logger:{log(){},error(){}}};
  assert.equal((await runPartnerReminder({...opts,chatId:'-100123'})).status,'failed');
  assert.equal((await runPartnerReminder({...opts,now:()=>Date.parse('2026-12-19T11:00Z')})).status,'skipped');
  assert.equal(calls.length,0);
  assert.equal((await runPartnerReminder(opts)).status,'sent');
  assert.deepEqual(calls,[[MESSAGE,{token:'test',chatId:'123'}]]);
  assert.match(MESSAGE,/\/partner10/);
  assert.match(MESSAGE,/\/clubpost/);
});

test('workflow is scheduled for 18:00 Krasnoyarsk (11:00 UTC)',()=>{
  const workflow=require('node:fs').readFileSync(require('node:path').join(__dirname,'../.github/workflows/partner-reminder.yml'),'utf8');
  assert.match(workflow,/cron: '0 11 10,20,30 \* \*'/);
  assert.match(workflow,/cron: '0 11 28,29 2 \*'/);
});
