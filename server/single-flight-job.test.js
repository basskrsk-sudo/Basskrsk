'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createSingleFlightJob,createKeyedSingleFlight}=require('./single-flight-job');

test('recurring background work cannot overlap and starts again after completion',async()=>{
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  let starts=0;
  const run=createSingleFlightJob(async()=>{
    starts++;
    if(starts===1)await gate;
    return {ok:true};
  });
  const first=run();
  const second=await run();
  assert.deepEqual(second,{skipped:true,reason:'still_running'});
  assert.equal(starts,1);
  release();
  assert.deepEqual(await first,{ok:true});
  assert.deepEqual(await run(),{ok:true});
  assert.equal(starts,2);
});

test('failed scheduler tick is contained and does not prevent later work',async()=>{
  const errors=[];
  let attempt=0;
  const run=createSingleFlightJob(async()=>{
    attempt++;
    if(attempt===1)throw Error('upstream timeout');
    return {ok:true};
  },error=>errors.push(error.message));
  const first=await run();
  assert.deepEqual(first,{ok:false,error:'upstream timeout'});
  assert.deepEqual(errors,['upstream timeout']);
  assert.deepEqual(await run(),{ok:true});
});

test('single-flight validates its callback',()=>{
  assert.throws(()=>createSingleFlightJob(null),/job must be a function/);
});


test('keyed single-flight shares a pending read for the same key only',async()=>{
  const gates=new Map(),calls=[];
  const read=createKeyedSingleFlight(key=>new Promise(resolve=>{calls.push(key);gates.set(key,resolve);}));
  const first=read('payment-a'),duplicate=read('payment-a'),other=read('payment-b');
  assert.equal(first,duplicate);
  assert.notEqual(first,other);
  await Promise.resolve();
  assert.deepEqual(calls,['payment-a','payment-b']);
  gates.get('payment-a')({status:'pending'});
  gates.get('payment-b')({status:'succeeded'});
  assert.deepEqual(await Promise.all([first,duplicate,other]),[
    {status:'pending'},{status:'pending'},{status:'succeeded'}
  ]);
  const again=read('payment-a');
  await Promise.resolve();
  gates.get('payment-a')({status:'succeeded'});
  assert.deepEqual(await again,{status:'succeeded'});
  assert.deepEqual(calls,['payment-a','payment-b','payment-a']);
});

test('keyed single-flight releases rejected and synchronously throwing reads without caching',async()=>{
  let calls=0;
  const read=createKeyedSingleFlight(()=>{
    calls++;
    if(calls===1)throw Error('provider offline');
    return {status:'pending'};
  });
  const a=read('same'),b=read('same');
  assert.equal(a,b);
  await assert.rejects(a,/provider offline/);
  await assert.rejects(b,/provider offline/);
  assert.equal(calls,1);
  assert.deepEqual(await read('same'),{status:'pending'});
  assert.equal(calls,2);
  assert.throws(()=>createKeyedSingleFlight(null),/read must be a function/);
});
