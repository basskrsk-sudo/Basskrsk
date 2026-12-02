'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { createTemporaryBackupWorkspace } = require('./backup-temp-storage');
const { createDatabaseSnapshot } = require('./database-snapshot');

test('SMTP/download snapshots use private ephemeral storage and preserve live SQLite',async()=>{
  const data = fs.mkdtempSync(path.join(os.tmpdir(),'hm-backup-source-'));
  let workspace;
  try {
    const source=path.join(data,'live.db');
    const database=new DatabaseSync(source);
    database.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE receipts(id INTEGER PRIMARY KEY,amount INTEGER);"+
      "INSERT INTO receipts(amount) VALUES(250),(360)");
    workspace=await createTemporaryBackupWorkspace();
    assert.ok(!workspace.path.startsWith(data+path.sep));
    assert.equal(fs.statSync(workspace.directory).mode&0o777,0o700);
    await createDatabaseSnapshot(source,workspace.path);
    const snapshot=new DatabaseSync(workspace.path,{readOnly:true});
    assert.deepEqual(snapshot.prepare('SELECT amount FROM receipts ORDER BY id').all()
      .map(row=>row.amount),[250,360]);
    assert.equal(snapshot.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    snapshot.close();
    database.close();
    await workspace.cleanup();
    assert.equal(fs.existsSync(workspace.directory),false);
    workspace=null;
    assert.equal(fs.existsSync(source),true,'live database remains in /data');
  }finally {
    if(workspace)await workspace.cleanup();
    fs.rmSync(data,{recursive:true,force:true});
  }
});

test('workspace must never target persistent /data',async()=>{
  const persistent=fs.mkdtempSync(path.join(os.tmpdir(),'hm-backup-persist-'));
  const previous=process.env.DATA_DIR;
  try{
    process.env.DATA_DIR=persistent;
    await assert.rejects(createTemporaryBackupWorkspace({tempRoot:persistent}),
      /outside persistent storage/);
  }finally{
    if(previous===undefined)delete process.env.DATA_DIR;
    else process.env.DATA_DIR=previous;
    fs.rmSync(persistent,{recursive:true,force:true});
  }
});


const {Writable}=require('node:stream');
const {sendTemporaryBackup}=require('./backup-temp-storage');

function downloadFixture(){
  const output=[];
  const res=new Writable({write(chunk,encoding,done){output.push(Buffer.from(chunk));done();}});
  res.writeHead=(status,headers)=>{res.status=status;res.headers=headers;};
  let workspace;
  return {res,output,get workspace(){return workspace;},
    createWorkspace:async()=>workspace=await createTemporaryBackupWorkspace()};
}

test('disconnected browser does not allocate a temporary snapshot',async()=>{
  const f=downloadFixture();
  f.res.destroy();
  await sendTemporaryBackup(f.res,{createWorkspace:f.createWorkspace,
    createSnapshot:async()=>assert.fail('snapshot started'),stamp:'test'});
  assert.equal(f.workspace,undefined);
});

test('disconnect during snapshot waits for the worker and removes the workspace without opening a stream',async()=>{
  const f=downloadFixture();
  let started;
  const ready=new Promise(resolve=>{started=resolve;});
  let finish;
  const gate=new Promise(resolve=>{finish=resolve;});
  let observedSignal;
  const job=sendTemporaryBackup(f.res,{createWorkspace:f.createWorkspace,stamp:'test',
    createSnapshot:async(file,signal)=>{observedSignal=signal;started();await gate;await fs.promises.writeFile(file,'snapshot');}});
  try{
    await ready;
    const closed=new Promise(resolve=>f.res.once('close',resolve));
    f.res.destroy();await closed;
    assert.equal(observedSignal.aborted,true);
    assert.equal(fs.existsSync(f.workspace.directory),true,'worker still owns the directory');
  }finally{finish();await job;}
  assert.equal(f.res.status,undefined);
  assert.equal(fs.existsSync(f.workspace.directory),false);
});

test('completed download streams the snapshot and cleans up before returning',async()=>{
  const f=downloadFixture();
  await sendTemporaryBackup(f.res,{createWorkspace:f.createWorkspace,stamp:'test',
    createSnapshot:file=>fs.promises.writeFile(file,'snapshot')});
  assert.equal(f.res.status,200);
  assert.equal(f.res.headers['Content-Length'],8);
  assert.equal(Buffer.concat(f.output).toString(),'snapshot');
  assert.equal(fs.existsSync(f.workspace.directory),false);
});

test('failed snapshot still removes temporary directory',async()=>{
  const f=downloadFixture();
  await assert.rejects(sendTemporaryBackup(f.res,{createWorkspace:f.createWorkspace,stamp:'test',
    createSnapshot:async file=>{await fs.promises.writeFile(file,'partial');throw new Error('test failure');}}),/test failure/);
  assert.equal(fs.existsSync(f.workspace.directory),false);
});
