'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {isReminderDay,runPartnerReminder,MESSAGE}=require('./partner-reminder');
test('Krasnoyarsk schedule and February fallback',()=>{
  for(const s of ['2026-12-10T03:17Z','2026-12-20T03:17Z','2026-12-30T03:17Z','2027-02-28T03:17Z','2028-02-29T03:17Z','2026-12-09T17:00Z'])
    assert.equal(isReminderDay(Date.parse(s)),true,s);
  for(const s of ['2026-12-19T03:17Z','2026-12-31T03:17Z','2028-02-28T03:17Z','2027-02-27T03:17Z'])
    assert.equal(isReminderDay(Date.parse(s)),false,s);
});
test('only one private Telegram request, never calculations or group delivery',async()=>{
  const calls=[];
  const opts={now:()=>Date.parse('2026-12-20T03:17Z'),notify:async(...a)=>{calls.push(a);return {sent:true};},token:'test',chatId:'123',logger:{log(){},error(){}}};
  assert.equal((await runPartnerReminder({...opts,chatId:'-100123'})).status,'failed');
  assert.equal((await runPartnerReminder({...opts,now:()=>Date.parse('2026-12-19T03:17Z')})).status,'skipped');
  assert.equal(calls.length,0);
  assert.equal((await runPartnerReminder(opts)).status,'sent');
  assert.deepEqual(calls,[[MESSAGE,{token:'test',chatId:'123'}]]);
  assert.match(MESSAGE,/\/partner10/);
  assert.match(MESSAGE,/\/clubpost/);
});
