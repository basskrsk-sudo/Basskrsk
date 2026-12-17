'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createMaintenanceGate}=require('./maintenance-gate');
test('maintenance leases are exclusive; a queued backup gets priority and releases exactly once',async()=>{
  let t=100000;
  const gate=createMaintenanceGate({now:()=>t});
  const release=gate.tryAcquire('health_io');
  assert.equal(typeof release,'function');
  assert.equal(gate.tryAcquire('tier_review'),null);
  const queued=gate.acquireBackup();
  assert.equal(gate.snapshot().backup_waiting,true);
  await assert.rejects(gate.acquireBackup(),/already waiting/);
  t+=1000;
  release();
  const finish=await queued;
  assert.equal(gate.snapshot().active.name,'backup');
  assert.equal(gate.snapshot().backup_waiting,false);
  assert.equal(gate.tryAcquire('health_io'),null);
  release();
  assert.equal(gate.snapshot().active.name,'backup');
  finish();
  assert.equal(gate.snapshot().active,null);
  assert.equal(gate.snapshot().last_completed.name,'backup');
  const tier=gate.tryAcquire('tier_review');assert.equal(typeof tier,'function');tier();
});

test('PDF rendering excludes snapshots and optional background maintenance',async()=>{
  const gate=createMaintenanceGate();
  const release=gate.tryAcquireRender('weekly-report');
  assert.equal(typeof release,'function');
  assert.equal(gate.snapshot().render_active,true);
  assert.equal(gate.tryAcquire('health_io'),null);
  const queued=gate.acquireBackup();
  assert.equal(gate.snapshot().backup_waiting,true);
  assert.equal(gate.tryAcquireRender('personal-payout'),null);
  release();release();
  const done=await queued;
  assert.equal(gate.snapshot().active.name,'backup');
  assert.equal(gate.tryAcquireRender('weekly-report'),null);
  done();
  const next=gate.tryAcquireRender('weekly-report');
  assert.equal(typeof next,'function');next();
});
test('existing nested report leases do not deadlock and backup waits for both releases',async()=>{
  for(const [name,kind] of [['owner_month_report','owner-month'],['payout_period_preview','payout-preview-read']]){
    for(const reverse of [false,true]){
      const gate=createMaintenanceGate();
      const outer=gate.tryAcquire(name);
      assert.equal(gate.tryAcquireRender('weekly-report'),null);
      const inner=gate.tryAcquireRender(kind);
      assert.equal(typeof inner,'function');
      const queued=gate.acquireBackup();
      (reverse?inner:outer)();
      assert.equal(gate.snapshot().backup_waiting,true);
      (reverse?outer:inner)();
      const done=await queued;
      assert.equal(gate.snapshot().active.name,'backup');
      done();
      assert.equal(gate.snapshot().active,null);
    }
  }
});


test('bulk start listeners are advisory, removable and skip lightweight health I/O',async()=>{
  const gate=createMaintenanceGate(),events=[];
  const stop=gate.onBulkStart(()=>{events.push(gate.isBulkActive());});
  const stopThrow=gate.onBulkStart(()=>{throw Error('cleanup failed');});
  const health=gate.tryAcquire('health_io');
  assert.equal(gate.isBulkActive(),false);
  assert.deepEqual(events,[]);
  const queued=gate.acquireBackup();
  assert.equal(gate.isBulkActive(),true);
  assert.deepEqual(events,[true]);
  health();const backup=await queued;
  assert.equal(gate.snapshot().active.name,'backup');
  assert.deepEqual(events,[true,true]);
  backup();assert.equal(gate.isBulkActive(),false);
  const render=gate.tryAcquireRender('weekly-report');
  assert.deepEqual(events,[true,true,true]);
  render();stop();stopThrow();
  const tier=gate.tryAcquire('tier_review');
  assert.equal(gate.isBulkActive(),true);tier();
  assert.deepEqual(events,[true,true,true]);
});
