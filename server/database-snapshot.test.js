'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createDatabaseSnapshot } = require('./database-snapshot');

test('snapshot is consistent and does not block the HTTP event loop', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-snapshot-'));
  try {
    const original = path.join(directory, 'site.db');
    const snapshot = path.join(directory, 'backup.db');
    const db = new DatabaseSync(original);
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE orders(id INTEGER PRIMARY KEY, amount INTEGER); INSERT INTO orders(amount) VALUES(250),(360)');
    let timerTriggered = false;
    setTimeout(() => { timerTriggered = true; }, 0);
    await createDatabaseSnapshot(original, snapshot);
    assert.equal(timerTriggered, true, 'backup must yield to unrelated HTTP timers');
    const check = new DatabaseSync(snapshot, { readOnly: true });
    assert.deepEqual(check.prepare('SELECT amount FROM orders ORDER BY id').all().map(x => x.amount), [250, 360]);
    assert.equal(check.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    check.close();
    db.close();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('failed snapshot does not prevent the next backup; concurrent snapshots queue', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-snapshot-'));
  try {
    const original = path.join(directory, 'site.db');
    const db = new DatabaseSync(original);
    db.exec('CREATE TABLE a(n INTEGER); INSERT INTO a VALUES(42)');
    await assert.rejects(createDatabaseSnapshot(path.join(directory, 'missing.db'), path.join(directory, 'bad.db')));
    const a = path.join(directory, 'a.db');
    const b = path.join(directory, 'b.db');
    await Promise.all([createDatabaseSnapshot(original, a), createDatabaseSnapshot(original, b)]);
    for (const name of [a, b]) {
      const check = new DatabaseSync(name, { readOnly: true });
      assert.equal(check.prepare('SELECT n FROM a').get().n, 42);
      check.close();
    }
    db.close();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('backup waits for existing optional maintenance and has priority over the next probe',async()=>{
  const {maintenanceGate}=require('./maintenance-gate');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hm-snapshot-gate-'));
  const original=path.join(directory,'site.db'),target=path.join(directory,'backup.db');
  const db=new DatabaseSync(original);
  db.exec('CREATE TABLE test(n INTEGER); INSERT INTO test VALUES(1)');
  const release=maintenanceGate.tryAcquire('health_io');
  assert.equal(typeof release,'function');
  try{
    const job=createDatabaseSnapshot(original,target);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(maintenanceGate.snapshot().backup_waiting,true);
    assert.equal(fs.existsSync(target),false);
    release();
    assert.equal(maintenanceGate.snapshot().active.name,'backup');
    assert.equal(maintenanceGate.tryAcquire('health_io'),null);
    await job;
    assert.equal(maintenanceGate.snapshot().active,null);
    assert.equal(fs.existsSync(target),true);
  }finally{release();db.close();fs.rmSync(directory,{recursive:true,force:true});}
});


test('a cancelled snapshot is rejected before opening SQLite',async()=>{
  const controller=new AbortController();
  controller.abort();
  await assert.rejects(createDatabaseSnapshot('not-opened.db','not-created.db',{signal:controller.signal}),
    error=>error===controller.signal.reason);
});

test('a queued snapshot cancelled while maintenance is active never creates a file',async()=>{
  const {maintenanceGate}=require('./maintenance-gate');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-snapshot-cancel-'));
  const source=path.join(dir,'source.db'),target=path.join(dir,'cancelled.db');
  const database=new DatabaseSync(source);
  database.exec('CREATE TABLE test(n INTEGER)');
  const release=maintenanceGate.tryAcquire('health_io');
  const controller=new AbortController();
  try{
    const job=createDatabaseSnapshot(source,target,{signal:controller.signal});
    const rejected=assert.rejects(job,error=>error===controller.signal.reason);
    await new Promise(resolve=>setImmediate(resolve));
    controller.abort();
    release();
    await rejected;
    assert.equal(fs.existsSync(target),false);
    assert.equal(maintenanceGate.snapshot().active,null);
    await createDatabaseSnapshot(source,target);
    assert.equal(fs.existsSync(target),true);
  }finally{release();database.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test('snapshot worker does not resolve while its isolate is still alive',async()=>{
  const {EventEmitter}=require('node:events');
  const {runWorker}=require('./database-snapshot');
  let worker,done=false;
  class FakeWorker extends EventEmitter{
    constructor(){super();worker=this;}
    terminate(){return Promise.resolve(0);}
  }
  const result=runWorker('source','target',1000,{WorkerClass:FakeWorker}).finally(()=>{done=true;});
  worker.emit('message',{ok:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(done,false);
  worker.emit('exit',0);
  assert.equal(await result,'target');
});
