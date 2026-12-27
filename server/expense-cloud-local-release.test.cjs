'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {config}=require('./expense-cloud.cjs');
const {initializeExpenseCloudSchema,createExpenseCloudBackup}=require('./expense-cloud-backup.cjs');
const {backupIncludesPlan}=require('./expense-cloud-local-release.cjs');
const {handleMaxOwnerExpenseCloud}=require('./max-owner-expense-cloud.cjs');
const raw=Buffer.from('%PDF-1.7\nprivate test\n%%EOF'),hash=crypto.createHash('sha256').update(raw).digest('hex');
const env={HM_EXPENSE_CLOUD_DOWNLOAD:'1'};
const shared={expenseMaster:()=>Buffer.alloc(32,7),expenseKeyBackedUp:()=>true};
const c=config(env,shared),at=Date.parse('2026-12-27T18:00:00Z'),ok=()=>true;
async function fixture(t,n=2){
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'hm-release-'));
 const database=new DatabaseSync(':memory:');
 t.after(async()=>{database.close();await fs.rm(directory,{recursive:true,force:true});});
 database.exec('PRAGMA foreign_keys=ON;CREATE TABLE expense_documents(id INTEGER PRIMARY KEY,storage_name TEXT UNIQUE,sha256 TEXT,size_bytes INTEGER)');
 initializeExpenseCloudSchema(database);
 const docs=[];
 for(let id=1;id<=n;id++){
  const d={id,storage_name:id.toString(16).padStart(32,'0')+'.pdf',sha256:hash,size_bytes:raw.length};
  docs.push(d);
  database.prepare('INSERT INTO expense_documents VALUES(?,?,?,?)').run(id,d.storage_name,hash,raw.length);
  database.prepare('INSERT INTO expense_document_cloud_backups(document_id,storage_name,sha256,size_bytes,key_tag,verified_at,restored_at) VALUES(?,?,?,?,?,?,?)')
   .run(id,d.storage_name,hash,raw.length,c.keyTag,new Date(at-2000).toISOString(),new Date(at-1000).toISOString());
  await fs.writeFile(path.join(directory,d.storage_name),raw,{mode:0o600});
 }
 let status={configured:true,schedule_known:true,running:false,result:'success',
  started_at:new Date(at-2000).toISOString(),last_success_at:new Date(at-1000).toISOString()};
 let reads=0,available=true,allowed=true;
 const make=()=>createExpenseCloudBackup({database,directory,env,shared,clock:()=>at,allow:()=>allowed,backupStatus:()=>status,
  storage:{read:async(doc,c,authorize)=>{reads++;assert.equal(authorize(),true);return available?raw:null;}}});
 const backup=make();
 return {directory,database,docs,backup,make,reads:()=>reads,setCloud:v=>available=v,setAllow:v=>allowed=v,
  fresh:()=>{status={...status,started_at:new Date(at+1000).toISOString(),last_success_at:new Date(at+2000).toISOString()};}};
}
test('backup proof is actual successful start after plan, not just a later send timestamp',()=>{
 const plan=new Date(at).toISOString(),valid={configured:true,schedule_known:true,running:false,result:'success',
  started_at:new Date(at+1000).toISOString(),last_success_at:new Date(at+2000).toISOString()};
 assert.equal(backupIncludesPlan(valid,plan),true);
 for(const bad of [{...valid,started_at:plan},{...valid,started_at:null},{...valid,running:true},{...valid,result:'failed'},{...valid,last_success_at:plan}])
  assert.equal(backupIncludesPlan(bad,plan),false);
});
test('plan is persisted before new backup, release only exact verified bytes, recovery restores independently',async t=>{
 const f=await fixture(t,12);
 const r=await f.backup.prepareRelease(ok);assert.equal(r.state,'planned');assert.equal(r.planned,12);
 assert.equal(f.backup.status(ok).planned,12);assert.equal(f.reads(),0);
 assert.equal((await f.backup.releaseBatch(ok)).state,'plan_backup_pending');assert.equal(f.reads(),0);
 assert.equal((await fs.readdir(f.directory)).length,12);
 f.fresh();
 const service=f.make();
 const a=await service.releaseBatch(ok);
 assert.equal(a.removed,10);assert.equal(a.inventory.released,10);assert.equal(a.inventory.planned,2);
 const b=await service.releaseBatch(ok);
 assert.equal(b.removed,2);assert.equal(b.inventory.released,12);assert.equal(b.inventory.planned,0);
 assert.deepEqual(await fs.readdir(f.directory),[]);
 assert.equal(f.database.prepare('SELECT COUNT(*) n FROM expense_documents').get().n,12);
 assert.equal(f.database.prepare('SELECT COUNT(*) n FROM expense_document_cloud_backups').get().n,12);
 assert.deepEqual(await service.readVerified(f.docs[0],ok),raw);
 assert.equal((await service.releaseBatch(ok)).removed,0);
 assert.equal((await service.restoreLocalBatch(ok)).restoredLocal,10);
 assert.equal((await service.restoreLocalBatch(ok)).restoredLocal,2);
 assert.equal(service.status(ok).released,0);
 for(const d of f.docs)assert.deepEqual(await fs.readFile(path.join(f.directory,d.storage_name)),raw);
});
test('unverified docs, missing backup, changed bytes, cloud failure and closed guard prevent removal',async t=>{
 const f=await fixture(t);
 f.database.exec('UPDATE expense_document_cloud_backups SET restored_at=NULL WHERE document_id=2');
 assert.equal((await f.backup.prepareRelease(ok)).state,'restore_pending');
 f.database.prepare('UPDATE expense_document_cloud_backups SET restored_at=? WHERE document_id=2').run(new Date(at-1000).toISOString());
 assert.equal((await f.backup.prepareRelease(ok)).state,'planned');
 f.fresh();f.setCloud(false);
 assert.equal((await f.backup.releaseBatch(ok)).state,'cloud_unconfirmed');
 assert.equal((await fs.readdir(f.directory)).length,2);
 f.setCloud(true);const p=path.join(f.directory,f.docs[0].storage_name);
 await fs.writeFile(p,Buffer.alloc(raw.length,2));
 assert.equal((await f.backup.releaseBatch(ok)).state,'local_unconfirmed');
 assert.equal((await fs.readdir(f.directory)).length,2);
 f.setAllow(false);
 assert.equal((await f.backup.releaseBatch(ok)).state,'blocked');
});
test('interruption after unlink resumes from backed-up plan; restore will not overwrite a changed file',async t=>{
 const f=await fixture(t);
 await f.backup.prepareRelease(ok);f.fresh();
 await fs.unlink(path.join(f.directory,f.docs[0].storage_name));
 const r=await f.backup.releaseBatch(ok);
 assert.equal(r.alreadyAbsent,1);assert.equal(r.removed,1);assert.equal(r.inventory.released,2);
 await fs.writeFile(path.join(f.directory,f.docs[0].storage_name),Buffer.alloc(raw.length,2));
 assert.equal((await f.backup.restoreLocalBatch(ok)).state,'local_unconfirmed');
 assert.deepEqual(await fs.readFile(path.join(f.directory,f.docs[0].storage_name)),Buffer.alloc(raw.length,2));
});
test('MAX prepare, release and rollback are private super-admin operations',async()=>{
 const database=new DatabaseSync(':memory:');
 database.exec("CREATE TABLE admins(id INTEGER PRIMARY KEY,role TEXT,active INTEGER,max_chat_id TEXT);INSERT INTO admins VALUES(1,'super',1,'12345'),(2,'admin',1,'22222')");
 const calls=[],reply=async()=>{};
 const message=(chat_id,chat_type='dialog')=>({recipient:{chat_id,chat_type},sender:{user_id:'99999',is_bot:false}});
 const backup={prepareRelease:async a=>{assert.equal(a(),true);calls.push('prepare');return {state:'planned',planned:2};},
  releaseBatch:async a=>{assert.equal(a(),true);calls.push('release');return {state:'ok',removed:2,alreadyAbsent:0,bytes:12};},
  restoreLocalBatch:async a=>{assert.equal(a(),true);calls.push('restore');return {state:'ok',restoredLocal:2,alreadyLocal:0,bytes:12};}};
 try{
  for(const m of [message('22222'),message('12345','chat')])assert.equal((await handleMaxOwnerExpenseCloud(m,'/expensecloud release',reply,{database,backup})).denied,true);
  for(const a of ['prepare','release','restore'])assert.equal((await handleMaxOwnerExpenseCloud(message('12345'),'/expensecloud '+a,reply,{database,backup})).ok,true);
  assert.deepEqual(calls,['prepare','release','restore']);
 }finally{database.close();}
});
