'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..');
function files(dir){
  return fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>{
    const file=path.join(dir,entry.name);
    return entry.isDirectory()?files(file):[file];
  });
}
test('retired scheduler and diagnostic worker references are absent from runtime',()=>{
  for(const name of ['health-write-queue.js','health-write-worker.js'])
    assert.equal(fs.existsSync(path.join(__dirname,name)),false,name);
  const retired=/health-write-(?:queue|worker)|scheduleTaskReminders|runTaskReminderCheck|runDailyTaskDigest|scheduleWeeklyQrTelegramReport|initializeWeeklyQrSchedule|qr_weekly_telegram_schedule/;
  for(const file of [...files(path.join(root,'server')),...files(path.join(root,'public')),...files(path.join(root,'scripts'))]){
    if(!/\.(?:js|html)$/.test(file)||file.endsWith('.test.js'))continue;
    assert.doesNotMatch(fs.readFileSync(file,'utf8'),retired,path.relative(root,file));
  }
});
test('existing reports and payment entry points remain connected',()=>{
  const source=name=>fs.readFileSync(path.join(__dirname,name),'utf8');
  assert.doesNotMatch(source('telegram-login-poller.js'),/sendManualTaskPdf\(|task-daily-digest-pdf/);
  assert.match(source('telegram-login-poller.js'),/await sendTaskInbox\(msg.chat.id\)/);
  assert.doesNotMatch(source('telegram-login-poller.js'),/sendWeeklyQrReport\(\{manual:true,approved:true\}\)/);
  assert.match(source('routes-task-page.js'),/sendTaskReminder\(task.id, \{ manual: true \}\)/);
  assert.match(source('server.js'),/registerPaymentRoutes\(router\)/);
  assert.doesNotMatch(source('server.js'),/registerQrWeeklyTelegramRoutes\(router\)/);
  assert.doesNotMatch(source('db.js'),/DROP TABLE(?: IF EXISTS)? (?:task_daily_digest_log|site_health_events|site_health_heartbeat)/i);
});


test('retired standalone pending-order readers cannot return through runtime, tests, scripts or CI',()=>{
  for(const name of ['unpaid-order-background-read.js','unpaid-order-background-read-worker.js'])
    assert.equal(fs.existsSync(path.join(__dirname,name)),false,name);
  const obsolete=/unpaid-order-background-read|createPendingOrderBackgroundReader|readPendingOrderBackgroundRows|createReservationDeadlineReader|readEarliestReservationExpiry|deadlineOnly/;
  for(const dir of ['server','public','scripts','.github/workflows']){
    for(const file of files(path.join(root,dir))){
      if(file===__filename||!/\.(?:js|cjs|mjs|html|yml|yaml|sh)$/.test(file))continue;
      assert.doesNotMatch(fs.readFileSync(file,'utf8'),obsolete,path.relative(root,file));
    }
  }
  for(const name of ['Dockerfile','package.json']){
    assert.doesNotMatch(fs.readFileSync(path.join(root,name),'utf8'),obsolete,name);
  }
  const payment=fs.readFileSync(path.join(__dirname,'routes-payment.js'),'utf8');
  const alerts=fs.readFileSync(path.join(__dirname,'unpaid-order-alerts.js'),'utf8');
  const cleanup=fs.readFileSync(path.join(__dirname,'reservation-cleanup-reader-worker.js'),'utf8');
  const shared=fs.readFileSync(path.join(__dirname,'pending-order-snapshot-worker.js'),'utf8');
  assert.match(payment,/readExpiry: \(\) => readSharedReservationExpiry\(db\.DB_PATH\)/);
  assert.match(payment,/readExpiredReservationsBatch/);
  assert.match(alerts,/backgroundRead: \(\) => readSharedPendingAlertRows\(db\.DB_PATH\)/);
  assert.match(cleanup,/EXPIRED_RESERVATIONS_BATCH_SQL/);
  assert.match(shared,/ACTIVE_RESERVATION_DEADLINE_SQL/);
  assert.match(shared,/PENDING_ALERT_ROWS_SQL/);
});
