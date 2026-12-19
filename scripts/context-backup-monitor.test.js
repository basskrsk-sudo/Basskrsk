'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {krasnoyarskDay,lookupArchive,formatReport,runContextBackupMonitor}=require('./context-backup-monitor');

test('05:45 Krasnoyarsk uses the local date, including month and year rollover',()=>{
  assert.equal(krasnoyarskDay(Date.parse('2026-12-08T22:45:00Z')),'2026-12-09');
  assert.equal(krasnoyarskDay(Date.parse('2026-12-31T22:45:00Z')),'2027-01-01');
});

test('one bounded metadata lookup, never archive bytes; missing differs from unavailable',async()=>{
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
  for(const [state,response] of [
    ['missing',()=>new Response('[]')],
    ['unavailable',()=>new Response('',{status:403})],
    ['unavailable',()=>new Response(JSON.stringify(Array(1000).fill({name:'old'})))],
    ['unavailable',()=>new Response(JSON.stringify([{...item,size:0}]))],
    ['unavailable',()=>new Response('x'.repeat(2*1024*1024+1))],
  ])assert.equal((await lookupArchive('2026-12-09',{fetchImpl:async()=>response()})).state,state);
  assert.equal((await lookupArchive('2026-12-09',{fetchImpl:async()=>{throw Error('timeout')}})).state,'unavailable');
});

test('one daily report; missing, inaccessible and failed delivery fail the run without retry',async()=>{
  for(const [state,sent] of [['found',true],['found',false],['missing',true],['unavailable',true]]){
    const checks=[],messages=[],logs=[];
    const result=await runContextBackupMonitor({
      now:()=>Date.parse('2026-12-08T22:45:00Z'),
      lookup:async day=>{checks.push(day);return {state,bytes:1025};},
      notify:async(msg,opts)=>{messages.push(msg);assert.equal(opts.token,'test-token');assert.equal(opts.chatId,'test-chat');return {sent,code:'telegram_timeout'};},
      token:'test-token',chatId:'test-chat',
      logger:{log:s=>logs.push(s),error:s=>logs.push(s)}
    });
    assert.deepEqual(checks,['2026-12-09']);assert.equal(messages.length,1);
    assert.equal(result.ok,state==='found'&&sent);
    assert.equal(result.delivered,sent);
    assert.ok(!logs.join(' ').includes('test-token')&&!logs.join(' ').includes('test-chat'));
    if(state==='missing')assert.match(messages[0],/не найден/);
    if(state==='unavailable')assert.match(messages[0],/Не удалось проверить GitHub/);
  }
});

test('context backup has no Amvera scheduler, database or persistent file I/O',()=>{
  const root=path.join(__dirname,'..');
  const server=fs.readFileSync(path.join(root,'server/server.js'),'utf8');
  assert.doesNotMatch(server,/context-backup-telegram|ContextBackupReports|context-backup-monitor/);
  assert.match(server,/require\('\.\/backup'\)\.scheduleBackups\(\)/);
  assert.match(server,/require\('\.\/backup'\)\.stopBackups\(\)/);
  const script=fs.readFileSync(path.join(__dirname,'context-backup-monitor.js'),'utf8');
  assert.doesNotMatch(script,/require\(['"](?:node:fs|\.\.\/server|\.\/db)|setInterval\(|setTimeout\(|writeFile\(|\/api\/health|\/api\/checkout-health/);
  const workflow=fs.readFileSync(path.join(root,'.github/workflows/context-backup-report.yml'),'utf8');
  assert.match(workflow,/cron: '45 22 \* \* \*'/);
  assert.match(workflow,/contents: read/);
  assert.match(workflow,/HM_MONITOR_TELEGRAM_TOKEN/);
  assert.match(workflow,/HM_MONITOR_CHAT_ID/);
});
