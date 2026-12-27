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


test('retired weekly report shim is absent; all consumers use the date helper directly',()=>{
  assert.equal(fs.existsSync(path.join(__dirname,'weekly-report.js')),false);
  const oldImport=/(?:require(?:\.resolve)?\s*\(\s*|import\s*\(\s*|from\s+)['"][^'"\r\n]*\/weekly-report(?:\.js)?['"]/;
  const oldCiPath=/\bserver\/weekly-report\.js\b/;
  for(const dir of ['server','public','scripts','cloud','.github/workflows']){
    for(const file of files(path.join(root,dir))){
      if(file===__filename||!/\.(?:js|cjs|mjs|html|py|sh|ya?ml)$/.test(file))continue;
      const code=fs.readFileSync(file,'utf8');
      assert.doesNotMatch(code,oldImport,path.relative(root,file));
      if(!/\.test\.(?:js|cjs|mjs)$/.test(file))
        assert.doesNotMatch(code,oldCiPath,path.relative(root,file));
    }
  }
  assert.equal(typeof require('./report-periods.cjs').previousCompletedWeek,'function');
  assert.match(fs.readFileSync(path.join(__dirname,'week-over-week.js'),'utf8'),/require\('\.\/report-periods\.cjs'\)/);
  assert.match(fs.readFileSync(path.join(__dirname,'payout-period-preview.js'),'utf8'),/acquirePdfSlot/);
});

test('legacy keeper registration is retired without touching accounts or removing reconciliation access',()=>{
  const vm=require('node:vm');
  const handlers=new Map(),reads=[];
  const keeper={id:9,full_name:'Existing keeper',city_id:'krsk',active:1,password_hash:'not public'};
  const db={prepare(sql){
    reads.push(sql);
    assert.match(sql,/^SELECT/);
    return {get:()=>keeper,all:()=>[keeper]};
  }};
  const mod={exports:{}};
  const source=fs.readFileSync(path.join(__dirname,'routes-warehouse-keepers.js'),'utf8');
  const deps={
    './db':db,
    './auth':{hashPassword:()=>{throw Error('must not hash a new account password');}},
    './http-utils':{sendJson(res,status,data){res.status=status;res.data=data;}},
    './routes-auth':{requireAuth:roles=>(req,res)=>roles.includes(req.role)?{id:9}:(res.status=401,null)}
  };
  vm.runInNewContext(source,{module:mod,exports:mod.exports,require:name=>Object.hasOwn(deps,name)?deps[name]:require(name)});
  const router={};
  for(const method of ['get','post','put'])router[method]=(route,fn)=>handlers.set(method+' '+route,fn);
  mod.exports.registerWarehouseKeeperRoutes(router);
  function call(method,route,role){
    const res={};
    handlers.get(method+' '+route)({role},res,{body:{login:'test',password:'test'},query:{},params:{}});
    return res;
  }
  assert.equal(call('post','/api/warehouse-keepers','manager').status,401);
  assert.equal(call('post','/api/warehouse-keepers','admin').status,410);
  assert.deepEqual(reads,[]);
  assert.equal(call('get','/api/warehouse-keepers','admin').data.keepers[0].id,9);
  const self=call('get','/api/warehouse-keepers/me','warehouse');
  assert.equal(self.status,200);
  assert.equal(self.data.keeper.id,9);
  assert.equal(Object.hasOwn(self.data.keeper,'password_hash'),false);
  assert.equal(typeof handlers.get('put /api/warehouse-keepers/:id'),'function');
  assert.equal(typeof handlers.get('post /api/warehouse-keepers/:id/reset-password'),'function');
});
