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
  assert.match(source('telegram-login-poller.js'),/sendManualTaskPdf\(chatId\)/);
  assert.match(source('telegram-login-poller.js'),/sendWeeklyQrReport\(\{manual:true,approved:true\}\)/);
  assert.match(source('routes-task-page.js'),/sendTaskReminder\(task.id, \{ manual: true \}\)/);
  assert.match(source('server.js'),/registerPaymentRoutes\(router\)/);
  assert.match(source('server.js'),/registerQrWeeklyTelegramRoutes\(router\)/);
  assert.doesNotMatch(source('db.js'),/DROP TABLE(?: IF EXISTS)? (?:task_daily_digest_log|site_health_events|site_health_heartbeat)/i);
});
