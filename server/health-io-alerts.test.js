'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createIoAlertTracker,createDelayedSampler,IO_CONFIRM_INTERVAL_MS,HEALTH_STARTUP_DELAY_MS}=require('./health-io-alerts');
const flush=()=>new Promise(resolve=>setImmediate(resolve));

test('one timeout is logged, cached reads cannot confirm it, renewed check confirms and recovery notifies once',async()=>{
  let t=100000;
  const records=[],notifications=[];
  const tracker=createIoAlertTracker({now:()=>t,record:(...args)=>records.push(args),
    notify:async(...args)=>{notifications.push(args);return true;}});
  const first={status:'error',timedOut:true,probeAt:t,attempted:true,detail:'timeout'};
  tracker.observe('storage',first);
  await flush();
  assert.equal(records.length,1);
  assert.equal(records[0][1],'warning');
  assert.equal(notifications.length,0);
  assert.equal(tracker.needsConfirmation('storage'),true);
  t+=60000;
  tracker.observe('storage',{...first,attempted:false});
  assert.equal(records.length,1,'stale cached result is not a second check');
  tracker.observe('storage',first);
  await flush();
  assert.equal(records.length,2);
  assert.equal(records[1][1],'critical');
  assert.equal(notifications.length,1);
  assert.equal(tracker.needsConfirmation('storage'),false);
  t+=60000;
  tracker.observe('storage',first);
  await flush();
  assert.equal(notifications.length,1,'no repeated alert for same incident');
  tracker.observe('storage',{status:'ok',probeAt:t,attempted:true});
  await flush();
  assert.equal(records.at(-1)[0],'recovered');
  assert.equal(notifications.length,2);
  assert.equal(notifications[1][3].recovery,true);
  tracker.observe('storage',{status:'ok',probeAt:t,attempted:false});
  await flush();
  assert.equal(notifications.length,2);
});
test('a quick recovery from a single timeout is logged but not sent to Telegram',async()=>{
  let t=100000;
  const records=[],notifications=[];
  const tracker=createIoAlertTracker({now:()=>t,record:(...args)=>records.push(args),
    notify:async(...args)=>{notifications.push(args);return true;}});
  tracker.observe('database',{status:'error',timedOut:true,probeAt:t,attempted:true,detail:'timeout'});
  t+=60000;
  tracker.observe('database',{status:'ok',probeAt:t,attempted:true});
  await flush();
  assert.equal(tracker.needsConfirmation('database'),false);
  assert.deepEqual(records.map(x=>x[0]),['database','recovered']);
  assert.equal(notifications.length,0);
});
test('explicit I/O errors are not delayed, failed alert delivery does not cause a misleading recovery',async()=>{
  let t=100000;
  const records=[],notifications=[];
  const tracker=createIoAlertTracker({now:()=>t,record:(...args)=>records.push(args),
    notify:async(...args)=>{notifications.push(args);return false;}});
  tracker.observe('storage',{status:'error',probeAt:t,attempted:true,detail:'read only'});
  await flush();
  assert.equal(records[0][1],'critical');
  assert.equal(notifications.length,1);
  t+=60000;
  tracker.observe('storage',{status:'ok',probeAt:t,attempted:true});
  await flush();
  assert.equal(records.at(-1)[0],'recovered');
  assert.equal(notifications.length,1);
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
