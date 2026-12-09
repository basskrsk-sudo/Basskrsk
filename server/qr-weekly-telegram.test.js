'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');

process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-qr-scheduler-'));
process.env.TG_TOKEN='test-token-not-real';
process.env.TG_CHAT_ID='123';
const db=require('./db');
const {previousCompletedWeek,sendWeeklyQrReport}=require('./qr-weekly-telegram');

test('repeated approved QR request skips aggregation after successful delivery',async()=>{
  const now=new Date('2026-11-09T02:06:00.000Z'); // Monday 09:06 Krasnoyarsk
  const week=previousCompletedWeek(now);
  assert.deepEqual([week.weekStart,week.weekEnd],['2026-11-02','2026-11-08']);
  assert.equal(new Date(week.dueUtcMs).toISOString(),'2026-11-09T02:00:00.000Z');
  db.prepare('INSERT INTO qr_weekly_telegram_delivery '+
    '(week_start,week_end,summary_sent_at,file_sent_at) VALUES(?,?,?,?)')
    .run(week.weekStart,week.weekEnd,'2026-11-09 02:00:00','2026-11-09 02:00:01');

  // Deliberately make the expensive report query impossible. An approved request
  // must still return "already delivered" without touching the funnel table.
  // This is an isolated, temporary test database — not production data.
  db.exec('DROP TABLE qr_funnel_events');
  for(const offsetSeconds of [0,60,120,300]){
    const result=await sendWeeklyQrReport({approved:true,manual:true,now:new Date(now.getTime()+offsetSeconds*1000)});
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(result.skipped,true);
    assert.equal(result.week,week.weekStart);
    assert.match(result.message,/Отчёт уже доставлен/);
  }
  const delivery=db.prepare(
    'SELECT summary_sent_at,file_sent_at,last_error FROM qr_weekly_telegram_delivery WHERE week_start=?'
  ).get(week.weekStart);
  assert.equal(delivery.last_error,null);
  assert.equal(delivery.summary_sent_at,'2026-11-09 02:00:00');
  assert.equal(delivery.file_sent_at,'2026-11-09 02:00:01');
});

test('QR analytics cannot be aggregated without explicit approval',async()=>{
  const result=await sendWeeklyQrReport({manual:true});
  assert.equal(result.ok,false);
  assert.equal(result.skipped,true);
  assert.match(result.reason,/Подтвердите/);
});
test('QR report remains approval-only and no longer initializes a schedule',()=>{
  const qr=require('./qr-weekly-telegram');
  assert.equal(qr.getStatus().enabled,false);
  assert.equal(qr.getStatus().next_run_utc,null);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='qr_weekly_telegram_schedule'").get().n,0);
});

test('approved QR CSV export awaits asynchronous disk writes and preserves exact bytes',async()=>{
  const {writeCsv,buildCsv}=require('./qr-weekly-telegram');
  const week=previousCompletedWeek(new Date('2026-11-09T02:06:00.000Z'));
  const report={week,points:[],totals:{opens:0,visits:0,checkouts:0,payments:0,paid_orders:0,revenue:0,sample_scans:0,active_points:0}};
  const original=fs.promises.writeFile;
  let entered,release,task,finished=false;
  const started=new Promise(resolve=>{entered=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  fs.promises.writeFile=async function(file,...args){
    if(String(file).endsWith('.csv')){entered();await gate;}
    return original.call(this,file,...args);
  };
  try{
    task=writeCsv(report).then(file=>{finished=true;return file;});
    await started;
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(finished,false);
    release();
    const file=await task;
    assert.equal(path.basename(file),'qr-weekly-2026-11-02_2026-11-08.csv');
    assert.equal(await fs.promises.readFile(file,'utf8'),buildCsv(report));
  }finally{release();if(task)await task.catch(()=>{});fs.promises.writeFile=original;}
});
