'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createIoAlertTracker,createDelayedSampler,IO_CONFIRM_INTERVAL_MS,IO_ALERT_AFTER_MS,HEALTH_STARTUP_DELAY_MS}=require('./health-io-alerts');
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(delivered=true){
  let t=100000;
  const records=[],notifications=[];
  const tracker=createIoAlertTracker({now:()=>t,record:(...args)=>records.push(args),
    notify:async(...args)=>{notifications.push(args);return delivered;}});
  const bad=(type,extra={})=>({type,status:'error',timedOut:true,probeAt:t,attempted:true,detail:'timeout',...extra});
  const good=(type,extra={})=>({type,status:'ok',probeAt:t,attempted:true,...extra});
  return {tracker,records,notifications,bad,good,advance:(ms=60000)=>{t+=ms;}};
}
test('correlated timeouts yield one alarm after five minutes, and one recovery after two fresh successes each',async()=>{
  const {tracker,records,notifications,bad,good,advance}=fixture();
  const first=bad('database');
  tracker.observeBatch([first]);
  advance();
  tracker.observeBatch([first,bad('storage')]);
  advance(4*60000);
  tracker.observeBatch([{...first,attempted:false}]);
  await flush();
  assert.equal(notifications.length,0,'cached errors cannot confirm');
  tracker.observeBatch([first,bad('storage')],{capacity:{timed_out:true,cached:false},context:'CPU 5%; бэкап idle'});
  await flush();
  assert.equal(IO_ALERT_AFTER_MS,300000);
  assert.equal(notifications.length,1);
  assert.equal(notifications[0][0],'storage_incident');
  assert.match(notifications[0][2],/SQLite/);
  assert.match(notifications[0][2],/\/data/);
  assert.match(notifications[0][2],/Свободное место/);
  assert.match(notifications[0][2],/CPU 5%/);
  advance();
  const d=good('database'),s=good('storage');
  tracker.observeBatch([d,s]);
  tracker.observeBatch([d,s]);
  await flush();
  assert.equal(notifications.length,1);
  assert.equal(tracker.needsConfirmation('database'),true);
  advance();
  tracker.observeBatch([good('database'),s]);
  assert.equal(tracker.needsConfirmation('database'),false);
  assert.equal(tracker.needsConfirmation('storage'),true);
  await flush();
  assert.equal(notifications.length,1);
  advance();
  tracker.observeBatch([good('storage')]);
  await flush();
  assert.equal(notifications.length,2);
  assert.equal(notifications[1][3].recovery,true);
  assert.match(notifications[1][2],/Хранилище восстановлено/);
  assert.equal(records.filter(x=>x[0]==='storage_incident').length,1);
});
test('incident context includes the original failure time and current confirmation, not only the idle backup phase',async()=>{
  const {tracker,notifications,bad,advance}=fixture();
  const first=bad('database');
  tracker.observeBatch([first]);
  advance(300000);
  let window;
  tracker.observeBatch([bad('database')],{context:'бэкап: idle',incidentContext:span=>{
    window=span;return 'Бэкап завершён внутри окна наблюдения; причина не доказана.';
  }});
  await flush();
  assert.deepEqual(window,{startedAt:first.probeAt,at:first.probeAt+300000});
  assert.equal(notifications.length,1);
  assert.match(notifications[0][2],/бэкап: idle/);
  assert.match(notifications[0][2],/Бэкап завершён внутри окна наблюдения; причина не доказана/);
});

test('short delays and isolated statfs timeout remain in logs and cause no Telegram messages',async()=>{
  const {tracker,records,notifications,bad,good,advance}=fixture();
  tracker.observeBatch([],{capacity:{timed_out:true,cached:false}});
  tracker.observeBatch([],{capacity:{timed_out:true,cached:true}});
  tracker.observeBatch([bad('database'),bad('storage')]);
  advance(240000);
  tracker.observeBatch([good('database'),good('storage')]);
  advance();
  tracker.observeBatch([good('database'),good('storage')],{capacity:{free:1000,cached:false}});
  await flush();
  assert.equal(notifications.length,0);
  assert.equal(records.filter(x=>x[0]==='storage_capacity').length,1);
  assert.equal(tracker.needsConfirmation('storage'),false);
});
test('explicit errors escalate immediately, unsuccessful delivery never causes green Telegram notice',async()=>{
  const {tracker,records,notifications,bad,good,advance}=fixture(false);
  tracker.observeBatch([bad('storage',{timedOut:false,detail:'read only'})]);
  await flush();
  assert.equal(notifications.length,1);
  assert.equal(records[0][1],'critical');
  advance();tracker.observeBatch([good('storage')]);
  advance();tracker.observeBatch([good('storage')]);
  await flush();
  assert.equal(notifications.length,1);
  assert.equal(records.at(-1)[0],'recovered');
});
test('explicit error after timeout alarm escalates once; no duplicate alerts on repeated failures',async()=>{
  const {tracker,notifications,bad,advance}=fixture();
  tracker.observeBatch([bad('database')]);
  advance(300000);tracker.observeBatch([bad('database')]);
  await flush();assert.equal(notifications.length,1);
  advance();tracker.observeBatch([bad('database',{timedOut:false})]);
  await flush();assert.equal(notifications.length,2);
  advance();tracker.observeBatch([bad('database',{timedOut:false}),bad('storage',{timedOut:false})]);
  await flush();assert.equal(notifications.length,2);
});
test('one successful probe resets continuous-timeout duration, and stale results do not confirm recovery',async()=>{
  const {tracker,notifications,bad,good,advance}=fixture();
  tracker.observeBatch([bad('storage')]);
  advance(240000);tracker.observeBatch([good('storage')]);
  advance(60000);tracker.observeBatch([bad('storage')]);
  await flush();assert.equal(notifications.length,0);
  advance(300000);tracker.observeBatch([bad('storage')]);
  await flush();assert.equal(notifications.length,1);
  advance();const success=good('storage');tracker.observeBatch([success]);
  advance();tracker.observeBatch([bad('storage')]);
  advance();tracker.observeBatch([good('storage')]);
  await flush();assert.equal(notifications.length,1);
  advance();tracker.observeBatch([good('storage')]);
  await flush();assert.equal(notifications.length,2);
});
test('startup sampling waits two minutes, starts once, repeats every minute and cancels cleanly',async()=>{
  const timers=[],repeats=[];
  let calls=0;
  const timer=(list,fn,delay)=>{const entry={fn,delay,cancelled:false,unref(){}};list.push(entry);return entry;};
  const sampler=createDelayedSampler({sample:async()=>{calls++;},
    setTimer:(fn,delay)=>timer(timers,fn,delay),clearTimer:x=>{x.cancelled=true;},
    setRepeating:(fn,delay)=>timer(repeats,fn,delay),clearRepeating:x=>{x.cancelled=true;}});
  assert.equal(HEALTH_STARTUP_DELAY_MS,120000);
  assert.equal(IO_CONFIRM_INTERVAL_MS,55000);
  assert.equal(sampler.start(),true);
  assert.equal(sampler.start(),false);
  assert.equal(timers.length,1);
  assert.equal(timers[0].delay,120000);
  assert.equal(calls,0);
  await timers[0].fn();
  assert.equal(calls,1);
  assert.equal(repeats[0].delay,60000);
  await repeats[0].fn();
  assert.equal(calls,2);
  sampler.stop();
  assert.equal(repeats[0].cancelled,true);
  sampler.start();
  sampler.stop();
  assert.equal(timers[1].cancelled,true);
  await timers[1].fn();
  assert.equal(calls,2);
});

test('an older successful observation cannot confirm recovery',async()=>{
  const {tracker,notifications,bad,good,advance}=fixture();
  const old=good('storage');advance();tracker.observeBatch([bad('storage',{timedOut:false})]);
  advance();tracker.observeBatch([good('storage')]);
  tracker.observeBatch([old]);await flush();assert.equal(notifications.length,1);
  assert.equal(tracker.needsConfirmation('storage'),true);
  advance();tracker.observeBatch([good('storage')]);await flush();assert.equal(notifications.length,2);
});


test('health transition builds diagnostic details only on a new warning, with identical recovery and repeat semantics',()=>{
  const {createHealthTransitions}=require('./health-io-alerts');
  const records=[],notifications=[];
  const transition=createHealthTransitions({record:(...args)=>records.push(args),
    notify:(...args)=>notifications.push(args)});
  let calls=0;
  const detail=()=>{calls++;return 'diagnostic '+calls;};
  for(let i=0;i<60;i++)transition('event_loop',false,'warning',detail);
  assert.equal(calls,0);
  transition('event_loop',true,'warning',detail);
  for(let i=0;i<60;i++)transition('event_loop',true,'warning',detail);
  assert.equal(calls,1);
  assert.deepEqual(records,[['event_loop','warning','diagnostic 1']]);
  assert.deepEqual(notifications,records);
  transition('event_loop',false,'warning',detail);
  transition('event_loop',false,'warning',detail);
  assert.equal(calls,1);
  assert.deepEqual(records[1],['recovered','info','Восстановлено: event_loop']);
  transition('event_loop',true,'warning',detail);
  transition('disk',true,'warning','disk full');
  assert.equal(calls,2);
  assert.deepEqual(notifications,[['event_loop','warning','diagnostic 1'],
    ['event_loop','warning','diagnostic 2'],['disk','warning','disk full']]);
});
