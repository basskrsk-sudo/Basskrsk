'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-backup-schedule-'));
process.env.DATA_DIR = directory;
const db = require('./db');
const {
  createBackupScheduler, nextBackupDelay, BACKUP_INTERVAL_MS,
  BACKUP_START_DELAY_MS, BACKUP_RETRY_MS,
  BACKUP_NIGHT_UTC_HOUR, BACKUP_MIN_SUCCESS_GAP_MS,nextNightBackupAt,
  getBackupRuntimeStatus, stopBackups, refreshBackupSchedule,
} = require('./backup');

const MINUTE = 60 * 1000;
const NOW = Date.parse('2026-11-14T12:00:00.000Z');
function iso(ms) { return new Date(ms).toISOString(); }

test('a fresh database sends first backup two minutes after start', () => {
  assert.equal(nextBackupDelay({}, NOW), 2 * MINUTE);
  assert.equal(nextBackupDelay({last_success_at:null,last_attempt_at:null},NOW),2*MINUTE);
});

test('recently successful backup suppresses repeated snapshots after redeploy', () => {
  const state = {last_success_at:iso(NOW-10*MINUTE),last_attempt_at:iso(NOW-10*MINUTE)};
  const expected=nextNightBackupAt(NOW-10*MINUTE+BACKUP_MIN_SUCCESS_GAP_MS);
  assert.equal(nextBackupDelay(state,NOW),expected-NOW);
  assert.equal(nextBackupDelay({last_success_at:iso(NOW-25*60*MINUTE),
    last_attempt_at:iso(NOW-25*60*MINUTE)},NOW),8*60*MINUTE);
  assert.equal(BACKUP_NIGHT_UTC_HOUR,20,'03:00 in Krasnoyarsk');
  const last=Date.parse('2026-11-14T20:01:00.000Z');
  const due=Date.parse('2026-11-15T20:00:00.000Z');
  assert.equal(nextBackupDelay({last_success_at:iso(last),
    last_attempt_at:iso(last)},due),BACKUP_START_DELAY_MS,
    'a midnight timer must not defer another entire day');
});

test('failed SMTP or snapshot attempts keep a one-hour cooldown across restarts', () => {
  const state = {last_attempt_at:iso(NOW-5*MINUTE)};
  assert.equal(nextBackupDelay(state,NOW),BACKUP_RETRY_MS-5*MINUTE);
  assert.equal(nextBackupDelay({last_success_at:iso(NOW-2*60*MINUTE),
    last_attempt_at:iso(NOW-5*MINUTE)},NOW),BACKUP_RETRY_MS-5*MINUTE,
    'failed backup retries hourly after a successful older snapshot');
});

function fakeScheduler(initialState = {}, backupResult = true) {
  let current = NOW, state = { ...initialState }, reads=0;
  const scheduled = [];
  const history = [];
  const scheduler = createBackupScheduler({
    enabled:true,
    now:()=>current,
    readState:async()=>{reads++;return {...state};},
    send:async()=>{
      history.push(current);
      state.last_attempt_at=iso(current);
      if(backupResult)state.last_success_at=iso(current);
      return {ok:backupResult};
    },
    setTimer:(fn,delay)=>{
      const timer = {fn,delay,active:true,unref(){}};
      scheduled.push(timer);
      return timer;
    },
    clearTimer:(timer)=>{timer.active=false;},
  });
  return {
    scheduler,scheduled,history,reads:()=>reads,
    advance:ms=>{current+=ms;},
    recent:()=>scheduled.filter(x=>x.active).at(-1),
    updateState:next=>{state={...state,...next};},
    async runNext() {
      const timer=this.recent();
      assert.ok(timer,'expected a scheduled backup check');
      timer.active=false;
      current+=timer.delay;
      await timer.fn();
    },
  };
}

test('idle process schedules one backup, then next day, without intervals',async()=>{
  const h=fakeScheduler();
  await h.scheduler.start();
  await h.scheduler.start();
  assert.equal(h.scheduled.length,1);
  assert.equal(h.recent().delay,BACKUP_START_DELAY_MS);
  await h.runNext();
  assert.equal(h.history.length,1);
  assert.equal(h.recent().delay,nextNightBackupAt(
    h.history[0]+BACKUP_MIN_SUCCESS_GAP_MS)-h.history[0]);
  h.scheduler.stop();
  assert.equal(h.recent(),undefined);
});

test('successful manual backup before a pending tick suppresses duplicate auto send',async()=>{
  const h=fakeScheduler();
  await h.scheduler.start();
  h.updateState({last_success_at:iso(NOW+MINUTE),last_attempt_at:iso(NOW+MINUTE)});
  await h.runNext();
  assert.equal(h.history.length,0);
  assert.equal(h.reads(),2,'skipped tick reuses its read');
  assert.ok(h.recent().delay>=BACKUP_MIN_SUCCESS_GAP_MS);
  h.scheduler.stop();
});

test('a failed automatic attempt waits one hour rather than storming SMTP',async()=>{
  const h=fakeScheduler({},false);
  await h.scheduler.start();
  await h.runNext();
  assert.equal(h.history.length,1);
  assert.equal(h.recent().delay,BACKUP_RETRY_MS);
  h.scheduler.stop();
});

test('real backup schedule metadata survives restarts without customer data',()=>{
  db.exec('INSERT INTO backup_email_schedule(id,last_attempt_at,last_success_at) '+
    "VALUES(1,'2026-11-14T10:00:00.000Z','2026-11-14T10:01:00.000Z')");
  const row=db.prepare('SELECT * FROM backup_email_schedule WHERE id=1').get();
  assert.equal(row.last_success_at,'2026-11-14T10:01:00.000Z');
  assert.equal(nextBackupDelay(row,NOW),
    nextNightBackupAt(Date.parse(row.last_success_at)+BACKUP_MIN_SUCCESS_GAP_MS)-NOW);
});

test('backup diagnostics are cached without synchronous reads',async()=>{
  await refreshBackupSchedule();
  const status=getBackupRuntimeStatus();
  assert.equal(typeof status.configured,'boolean');
  assert.equal(status.phase,'idle');
  assert.equal(status.running,false);
  assert.equal(status.last_success_at,'2026-11-14T10:01:00.000Z');
  assert.equal(status.last_attempt_at,'2026-11-14T10:00:00.000Z');
  assert.ok(!JSON.stringify(status).includes('BACKUP_EMAIL'));
  const lightweight=getBackupRuntimeStatus(false);
  assert.equal(lightweight.last_success_at,null);
  assert.equal(lightweight.next_due_at,null);
  assert.equal(lightweight.schedule_known,true);
  assert.equal(lightweight.last_success_at_cached,'2026-11-14T10:01:00.000Z');
  assert.equal(getBackupRuntimeStatus('cached').last_success_at,status.last_success_at);
  // A direct test-only SQL mutation must not affect the cache until a normal
  // schedule refresh occurs; no implicit SQL in lightweight diagnostics.
  db.prepare('UPDATE backup_email_schedule SET last_success_at=? WHERE id=1')
    .run('2026-11-15T10:01:00.000Z');
  assert.equal(getBackupRuntimeStatus('cached').last_success_at,status.last_success_at);
  assert.equal(getBackupRuntimeStatus(false).last_success_at_cached,status.last_success_at);
  assert.equal(getBackupRuntimeStatus().last_success_at,status.last_success_at);
  await refreshBackupSchedule();
  assert.equal(getBackupRuntimeStatus().last_success_at,'2026-11-15T10:01:00.000Z');
  stopBackups();
});
test.after(()=>{
  try{db.close();}catch(_){}
  fs.rmSync(directory,{recursive:true,force:true});
});

test('stale async schedule read cannot arm a timer after stop',async()=>{
  let resolveRead,armed=0;
  const scheduler=createBackupScheduler({enabled:true,now:()=>NOW,
    readState:()=>new Promise(resolve=>{resolveRead=resolve;}),
    setTimer:()=>{armed++;return {unref(){}};},clearTimer(){},send:async()=>{}
  });
  const start=scheduler.start();
  scheduler.stop();
  resolveRead({});
  await start;
  assert.equal(armed,0);
});
test('durable backup metadata writes do not block the main loop under a SQLite write lock',async()=>{
  const {createBackupScheduleStore}=require('./backup-schedule-storage');
  const {DatabaseSync}=require('node:sqlite');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-backup-metadata-'));
  const filename=path.join(dir,'source.db');
  const connection=new DatabaseSync(filename);
  try{
    connection.exec('CREATE TABLE backup_email_schedule(id INTEGER PRIMARY KEY,last_attempt_at TEXT,last_success_at TEXT)');
    const store=createBackupScheduleStore(filename);
    await store.markSuccess(iso(NOW-MINUTE));
    connection.exec('BEGIN IMMEDIATE');
    let timerRan=false;
    const unlock=new Promise(resolve=>setTimeout(()=>{timerRan=true;connection.exec('ROLLBACK');resolve();},75));
    await Promise.all([store.markAttempt(iso(NOW)),unlock]);
    assert.equal(timerRan,true);
    assert.deepEqual(await createBackupScheduleStore(filename).read(),{
      last_attempt_at:iso(NOW),last_success_at:iso(NOW-MINUTE)
    });
  }finally{connection.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('metadata queue recovers after failure and never overlaps work',async()=>{
  const {createBackupScheduleStore}=require('./backup-schedule-storage');
  let active=0,peak=0,calls=0;
  const store=createBackupScheduleStore('test',{run:async()=>{
    peak=Math.max(peak,++active);
    const attempt=++calls;
    await Promise.resolve();
    active--;
    if(attempt===1)throw Error('SQLITE_BUSY');
    return {};
  }});
  const first=store.markAttempt(iso(NOW)),next=store.read();
  await assert.rejects(first,/SQLITE_BUSY/);
  assert.deepEqual(await next,{});
  assert.equal(peak,1);
});
