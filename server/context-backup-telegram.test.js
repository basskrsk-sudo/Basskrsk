'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {reportWindow,lookupArchive,formatReport,createContextBackupReportScheduler}=require('./context-backup-telegram');

test('05:15 and 05:45 Krasnoyarsk belong to the next UTC calendar day',()=>{
  const w=reportWindow(Date.parse('2026-12-08T22:16:00Z'));
  assert.equal(w.day,'2026-12-09');
  assert.equal(new Date(w.first).toISOString(),'2026-12-08T22:15:00.000Z');
  assert.equal(new Date(w.final).toISOString(),'2026-12-08T22:45:00.000Z');
  assert.equal(new Date(w.next).toISOString(),'2026-12-09T22:15:00.000Z');
});
test('read-only public directory lookup checks the exact file; errors are not missing archives',async()=>{
  const item={name:'2026-12-09.json',path:'context-backups/snapshots/2026-12-09.json',type:'file',size:1025,sha:'a'.repeat(40)};
  let calls=0;
  const found=await lookupArchive('2026-12-09',{fetchImpl:async(url,options)=>{
    calls++;
    assert.match(url,/\/contents\/context-backups\/snapshots\?ref=hvostmarket-context-backups$/);
    assert.equal(options.method,undefined);
    assert.ok(options.signal);
    return new Response(JSON.stringify([item]));
  }});
  assert.equal(calls,1);
  assert.deepEqual(found,{state:'found',bytes:1025,sha:item.sha});
  const message=formatReport('2026-12-09',found);
  assert.match(message,/09\.12\.2026/);
  assert.match(message,/Размер: 2 КБ/);
  assert.match(message,/snapshots\/2026-12-09\.json/);
  assert.match(message,/не расшифровка/);
  assert.equal((await lookupArchive('2026-12-08',{fetchImpl:async()=>new Response(JSON.stringify([item]))})).state,'missing');
  assert.equal((await lookupArchive('2026-12-09',{fetchImpl:async()=>new Response('',{status:403})})).state,'unavailable');
  assert.equal((await lookupArchive('2026-12-09',{fetchImpl:async()=>{throw Error('timeout')}})).state,'unavailable');
  assert.equal((await lookupArchive('2026-12-09',{fetchImpl:async()=>new Response(JSON.stringify(Array(1000).fill({name:'old'})))})).state,'unavailable');
  assert.equal((await lookupArchive('2026-12-09',{fetchImpl:async()=>new Response(JSON.stringify([{...item,size:0}]))})).state,'unavailable');
});
function harness(start,results,initial=null,delivery={ok:true,data:{ok:true}}){
  let ms=Date.parse(start),state=initial,seq=0;
  const timers=new Map(),reads=[],messages=[],marks=[],warnings=[];
  const make=()=>createContextBackupReportScheduler({
    enabled:true,now:()=>ms,lookup:async(day)=>{reads.push(day);return results.shift()||{state:'missing'}},
    readState:async()=>state,writeState:async(record)=>{state=record;marks.push(record)},
    send:async(msg)=>{messages.push(msg);return delivery},warn:()=>warnings.push(1),
    setTimer:(fn,delay)=>{const id=++seq;timers.set(id,{fn,at:ms+delay});return id;},
    clearTimer:id=>timers.delete(id)
  });
  async function tick(){
    assert.equal(timers.size,1);
    const [id,t]=timers.entries().next().value;
    timers.delete(id);ms=t.at;await t.fn();
  }
  return {make,tick,reads,messages,marks,warnings,timers,at:()=>[...timers.values()][0]?.at};
}
test('checks once after backup and sends to service chat; restart does not duplicate',async()=>{
  const h=harness('2026-12-08T21:59:00Z',[{state:'found',bytes:1000}]);
  let s=h.make();s.start();s.start();
  await h.tick();assert.equal(h.reads.length,0);
  assert.equal(new Date(h.at()).toISOString(),'2026-12-08T22:15:00.000Z');
  await h.tick();assert.deepEqual(h.reads,['2026-12-09']);
  assert.equal(h.messages.length,1);assert.equal(h.marks.at(-1).status,'sent');
  s.stop();s=h.make();s.start();await h.tick();
  assert.equal(h.messages.length,1);assert.equal(h.reads.length,1);
  s.stop();assert.equal(h.timers.size,0);
});
test('missing archive is checked again at 05:45; distinguish missing from inaccessible',async()=>{
  for(const state of ['missing','unavailable']){
    const h=harness('2026-12-08T22:15:00Z',[{state:'missing'},{state}]);
    const s=h.make();s.start();await h.tick();
    assert.equal(h.messages.length,0);
    assert.equal(new Date(h.at()).toISOString(),'2026-12-08T22:45:00.000Z');
    await h.tick();assert.equal(h.messages.length,1);
    assert.match(h.messages[0],state==='missing'?/не найден/:/Не удалось проверить GitHub/);
    s.stop();
  }
});
test('a late archive is reported as found; ambiguous delivery is not repeated on restart',async()=>{
  const h=harness('2026-12-08T22:15:00Z',[{state:'missing'},{state:'found',bytes:2048}],null,{ok:false,error:'timeout'});
  let s=h.make();s.start();await h.tick();await h.tick();
  assert.equal(h.messages.length,1);assert.match(h.messages[0],/найден в GitHub/);
  assert.equal(h.marks.at(-1).status,'attempted');
  assert.equal(h.warnings.length,1);
  s.stop();s=h.make();s.start();await h.tick();
  assert.equal(h.messages.length,1);
  s.stop();
});
