'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {BUCKET,MAX_FILE,OVERHEAD,config,objectPath,seal,unseal,signedRequest,createPrivateExpenseStorage}=require('./expense-cloud.cjs');
const {initializeExpenseCloudSchema,createExpenseCloudBackup}=require('./expense-cloud-backup.cjs');
const {handleMaxOwnerExpenseCloud}=require('./max-owner-expense-cloud.cjs');
const raw=Buffer.from('%PDF-1.7\nprivate test receipt\n%%EOF');
const doc={id:1,storage_name:'a'.repeat(32)+'.pdf',sha256:crypto.createHash('sha256').update(raw).digest('hex'),size_bytes:raw.length};
const env={HM_EXPENSE_CLOUD_MODE:'mirror',HM_EXPENSE_CLOUD_ACCESS_KEY_ID:'TESTACCESSKEY123456',
 HM_EXPENSE_CLOUD_SECRET_ACCESS_KEY:'test-secret-for-signature-0123456789',HM_EXPENSE_CLOUD_ENCRYPTION_KEY:Buffer.alloc(32,7).toString('base64url')};
const c=config(env),clock=()=>Date.parse('2026-12-27T12:00:00Z');
test('encrypted evidence is opaque, randomized, authenticated and tied to the exact original bytes',()=>{
 assert.ok(c);assert.equal(config({...env,HM_EXPENSE_CLOUD_MODE:'off'}),null);
 assert.deepEqual(config({...env,HM_EXPENSE_CLOUD_ENCRYPTION_KEY:Buffer.alloc(32,7).toString('hex')}),c);
 assert.equal(config({...env,HM_EXPENSE_CLOUD_ENCRYPTION_KEY:'bad'}),null);
 const a=seal(doc,raw,c),b=seal(doc,raw,c);
 assert.equal(a.length,raw.length+OVERHEAD);assert.notDeepEqual(a,b);assert.equal(a.includes(raw),false);
 assert.deepEqual(unseal(doc,a,c),raw);
 assert.match(objectPath(doc,c),new RegExp('^/'+BUCKET+'/expense/v1/[a-f0-9]{64}\\.bin$'));
 assert.equal(objectPath(doc,c).includes(doc.storage_name),false);
 assert.equal(objectPath(doc,c),objectPath(doc,c));
 const other={...doc,storage_name:'b'.repeat(32)+'.pdf'};
 assert.notEqual(objectPath(doc,c),objectPath(other,c));
 assert.throws(()=>unseal(other,a,c));assert.throws(()=>unseal(doc,a,config({...env,HM_EXPENSE_CLOUD_ENCRYPTION_KEY:Buffer.alloc(32,8).toString('base64url')})));
 a[a.length-1]^=1;assert.throws(()=>unseal(doc,a,c));
 assert.throws(()=>seal(doc,Buffer.alloc(raw.length),c));
 assert.throws(()=>objectPath({...doc,storage_name:'../private.pdf'},c));
});
test('signature fixes the bucket and opaque object; conditional write and read-only GET use separate payloads',()=>{
 const body=seal(doc,raw,c),put=signedRequest('PUT',doc,c,clock(),body),get=signedRequest('GET',doc,c,clock());
 assert.equal(put.url,'https://storage.yandexcloud.net'+objectPath(doc,c));
 assert.equal(put.url,get.url);
 assert.equal(put.headers['if-none-match'],'*');assert.equal(put.headers['content-type'],'application/octet-stream');
 assert.equal(put.headers['cache-control'],'private, no-store');
 assert.match(put.headers.Authorization,/^AWS4-HMAC-SHA256 Credential=TESTACCESSKEY123456\/20261227\/ru-central1\/s3\/aws4_request,/);
 assert.equal(get.headers['if-none-match'],undefined);assert.notEqual(put.headers.Authorization,get.headers.Authorization);
 assert.throws(()=>signedRequest('DELETE',doc,c,clock()));
});
function fakeCloud({listing=403,anonymous=403,putStatus=200,corrupt=false}={}){
 let encrypted=null;const calls=[];
 const fetchImpl=async(url,opt)=>{
  calls.push({url,method:opt.method,auth:!!opt.headers?.Authorization});
  assert.equal(opt.redirect,'error');assert.equal(opt.credentials,'omit');
  if(url.endsWith('?list-type=2&max-keys=1'))return new Response(null,{status:listing});
  if(opt.method==='PUT'){
   assert.equal(opt.headers['if-none-match'],'*');assert.equal(opt.body.includes(raw),false);
   if(putStatus===200)encrypted=Buffer.from(opt.body);
   if(putStatus===412)encrypted=seal(doc,raw,c);
   return new Response(null,{status:putStatus});
  }
  if(!opt.headers?.Authorization)return new Response(null,{status:anonymous});
  const body=Buffer.from(encrypted||seal(doc,raw,c));
  if(corrupt)body[body.length-1]^=1;
  return new Response(body,{headers:{'Content-Type':'application/octet-stream','Content-Length':String(body.length)}});
 };
 return {calls,storage:createPrivateExpenseStorage({clock,fetchImpl})};
}
test('copy and restore require denied public list and object GET, authenticated decryption and exact digest',async()=>{
 for(const putStatus of [200,412]){
  const f=fakeCloud({putStatus});
  assert.equal(await f.storage.copy(doc,raw,c,()=>true),true);
  assert.deepEqual(f.calls.map(x=>[x.method,x.auth]),[['GET',false],['PUT',true],['GET',true],['GET',false]]);
  assert.equal(await f.storage.verify(doc,c,()=>true),true);
  assert.deepEqual(f.calls.slice(4).map(x=>[x.method,x.auth]),[['GET',false],['GET',true],['GET',false]]);
 }
 for(const settings of [{listing:200},{anonymous:200},{putStatus:403},{corrupt:true}]){
  const f=fakeCloud(settings);assert.equal(await f.storage.copy(doc,raw,c,()=>true),false);
 }
 const f=fakeCloud();assert.equal(await f.storage.copy(doc,raw,c,()=>false),false);assert.equal(f.calls.length,0);
});
function fixture({cloud=fakeCloud(),enabled=env,allow=()=>true,readFile=async()=>raw}={}){
 const database=new DatabaseSync(':memory:');
 database.exec('PRAGMA foreign_keys=ON;CREATE TABLE expense_documents(id INTEGER PRIMARY KEY,storage_name TEXT,sha256 TEXT,size_bytes INTEGER)');
 initializeExpenseCloudSchema(database);
 database.prepare('INSERT INTO expense_documents VALUES(?,?,?,?)').run(doc.id,doc.storage_name,doc.sha256,doc.size_bytes);
 database.prepare('INSERT INTO expense_documents VALUES(?,?,?,?)').run(2,'b'.repeat(32)+'.pdf','b'.repeat(64),MAX_FILE+1);
 const backup=createExpenseCloudBackup({database,directory:'/tmp/unused',env:enabled,clock,allow,storage:cloud.storage,readFile});
 return {database,backup,cloud};
}
test('explicit bounded copy records only verified rows, larger docs stay local, verify needs no local bytes',async()=>{
 let localReads=0;const f=fixture({readFile:async()=>{localReads++;return raw;}});
 try{
  assert.equal(f.backup.status(()=>true).pending,1);assert.equal(f.backup.status(()=>true).outsidePilot,1);
  const r=await f.backup.copyBatch(()=>true);
  assert.equal(r.state,'ok');assert.equal(r.copied,1);assert.equal(r.inventory.verified,1);assert.equal(r.inventory.pending,0);
  assert.equal((await f.backup.copyBatch(()=>true)).copied,0);assert.equal(localReads,1);
  const restored=await f.backup.verifyBatch(()=>true);
  assert.equal(restored.state,'ok');assert.equal(restored.checked,1);assert.equal(restored.verified,1);assert.equal(restored.failed,0);
  assert.equal(restored.inventory.restored,1);assert.equal(restored.inventory.restorePending,0);
  assert.equal((await f.backup.verifyBatch(()=>true)).checked,0);
  assert.equal(localReads,1);
  f.database.exec('DELETE FROM expense_documents WHERE id=1');
  assert.equal(f.database.prepare('SELECT count(*) n FROM expense_document_cloud_backups').get().n,0);
 }finally{f.database.close();}
});
test('disabled, revoked, unhealthy, corrupt local data or failed cloud copy do not mark any rows',async()=>{
 for(const options of [{enabled:{}},{allow:()=>false},{readFile:async()=>Buffer.alloc(raw.length)},{cloud:fakeCloud({corrupt:true})}]){
  const f=fixture(options);try{
   await f.backup.copyBatch(()=>true);
   assert.equal(f.database.prepare('SELECT count(*) n FROM expense_document_cloud_backups').get().n,0);
  }finally{f.database.close();}
 }
 const f=fixture();try{
  assert.equal((await f.backup.copyBatch(()=>false)).state,'blocked');assert.equal(f.cloud.calls.length,0);
  assert.equal(await f.backup.mirrorNew(doc,raw,()=>true),false);
 }finally{f.database.close();}
});
test('automatic copy opt-in uses committed bytes and shared verification only; revocation blocks marking',async()=>{
 const f=fixture({enabled:{...env,HM_EXPENSE_CLOUD_AUTO:'1'},readFile:async()=>{throw Error('must not reread local file');}});
 try{
  assert.equal(await f.backup.mirrorNew(doc,raw,()=>true),true);
  assert.equal(f.backup.status(()=>true).verified,1);
 }finally{f.database.close();}
 let allowed=true;
 const revoked=fixture({cloud:{storage:{copy:async()=>{allowed=false;return true;}}}});
 try{
  const r=await revoked.backup.copyBatch(()=>allowed);
  assert.equal(r.state,'blocked');assert.equal(revoked.database.prepare('SELECT count(*) n FROM expense_document_cloud_backups').get().n,0);
 }finally{revoked.database.close();}
});
test('MAX command restricted to active uniquely linked super-admin dialog, rechecks before sending',async()=>{
 const database=new DatabaseSync(':memory:');
 database.exec("CREATE TABLE admins(id INTEGER PRIMARY KEY,role TEXT,active INTEGER,max_chat_id TEXT);INSERT INTO admins VALUES(1,'super',1,'12345'),(2,'admin',1,'22222')");
 const calls=[],replies=[],reply=async(chat,text)=>replies.push({chat,text});
 const backup={status:()=>({state:'ok',total:1,bytes:40,verified:0,verifiedBytes:0,pending:1,outsidePilot:0,configured:false,autoEnabled:false}),
 copyBatch:async authorize=>{assert.equal(authorize(),true);calls.push('copy');return {state:'disabled'};},
 verifyBatch:async()=>{calls.push('verify');database.exec('UPDATE admins SET active=0 WHERE id=1');return {state:'ok',checked:1,verified:1,failed:0};}};
 const message=(chat_id,chat_type='dialog')=>({recipient:{chat_id,chat_type},sender:{user_id:'99999',is_bot:false}});
 try{
  for(const m of [message('22222'),message('12345','chat'),message('33333')])
   assert.equal((await handleMaxOwnerExpenseCloud(m,'/expensecloud copy',reply,{database,backup})).denied,true);
  assert.equal(calls.length,0);assert.equal(replies.length,0);
  assert.equal((await handleMaxOwnerExpenseCloud(message('12345'),'/expensecloud status',reply,{database,backup})).ok,true);
  assert.match(replies[0].text,/Проверенные копии с текущим ключом: 0/);
  assert.equal((await handleMaxOwnerExpenseCloud(message('12345'),'/expensecloud copy',reply,{database,backup})).ok,true);
  assert.equal((await handleMaxOwnerExpenseCloud(message('12345'),'/expensecloud verify',reply,{database,backup})).denied,true);
  assert.deepEqual(calls,['copy','verify']);assert.equal(replies.length,2);
 }finally{database.close();}
});

test('cloud fallback requires explicit opt-in, current verified record and correct encryption key',async()=>{
 const enabled={...env,HM_EXPENSE_CLOUD_DOWNLOAD:'1'};
 const f=fixture({enabled});
 try{
  assert.equal(await f.backup.readVerified(doc,()=>true),null);
  assert.equal(f.cloud.calls.length,0);
  assert.equal((await f.backup.copyBatch(()=>true)).copied,1);
  const before=f.cloud.calls.length;
  assert.equal(await f.backup.readVerified(doc,()=>false),null);
  assert.equal(await f.backup.readVerified({...doc,size_bytes:doc.size_bytes+1},()=>true),null);
  enabled.HM_EXPENSE_CLOUD_DOWNLOAD='0';
  assert.equal(await f.backup.readVerified(doc,()=>true),null);
  enabled.HM_EXPENSE_CLOUD_DOWNLOAD='1';
  enabled.HM_EXPENSE_CLOUD_ENCRYPTION_KEY=Buffer.alloc(32,8).toString('hex');
  assert.equal(await f.backup.readVerified(doc,()=>true),null);
  assert.equal(f.cloud.calls.length,before);
  enabled.HM_EXPENSE_CLOUD_ENCRYPTION_KEY=env.HM_EXPENSE_CLOUD_ENCRYPTION_KEY;
  assert.deepEqual(await f.backup.readVerified(doc,()=>true),raw);
  assert.deepEqual(f.cloud.calls.slice(before).map(x=>[x.method,x.auth]),[['GET',false],['GET',true],['GET',false]]);
  f.database.exec('DELETE FROM expense_documents WHERE id=1');
  assert.equal(await f.backup.readVerified(doc,()=>true),null);
 }finally{f.database.close();}
});
test('fallback refuses bytes if rights change during the cloud request',async()=>{
 const cloud=fakeCloud();
 let allowed=true;
 const f=fixture({enabled:{...env,HM_EXPENSE_CLOUD_DOWNLOAD:'1'},cloud:{
  ...cloud,storage:{...cloud.storage,read:async()=>{allowed=false;return raw;}}
 }});
 try{
  assert.equal((await f.backup.copyBatch(()=>true)).copied,1);
  assert.equal(await f.backup.readVerified(doc,()=>allowed),null);
 }finally{f.database.close();}
});

test('independent restore verification advances across batches and retains progress after restart',async()=>{
 const seen=[];
 const f=fixture({cloud:{storage:{verify:async(doc,c,authorize)=>{
  assert.equal(authorize(),true);seen.push(doc.id);return true;
 }}}});
 try{
  f.database.exec('DELETE FROM expense_documents');
  for(let id=1;id<=7;id++){
   const name=id.toString(16).padStart(32,'0')+'.pdf';
   f.database.prepare('INSERT INTO expense_documents VALUES(?,?,?,?)').run(id,name,doc.sha256,doc.size_bytes);
   f.database.prepare('INSERT INTO expense_document_cloud_backups(document_id,storage_name,sha256,size_bytes,key_tag,verified_at) VALUES(?,?,?,?,?,?)')
    .run(id,name,doc.sha256,doc.size_bytes,c.keyTag,new Date(clock()).toISOString());
  }
  assert.equal(f.backup.status(()=>true).restorePending,7);
  const a=await f.backup.verifyBatch(()=>true);
  assert.equal(a.verified,3);assert.equal(a.inventory.restorePending,4);
  const restarted=createExpenseCloudBackup({database:f.database,directory:'/tmp/unused',env,clock,allow:()=>true,
    storage:{verify:async(doc,c,authorize)=>{assert.equal(authorize(),true);seen.push(doc.id);return true;}}});
  const b=await restarted.verifyBatch(()=>true),d=await restarted.verifyBatch(()=>true);
  assert.equal(b.verified,3);assert.equal(d.verified,1);
  assert.equal(d.inventory.restored,7);assert.equal(d.inventory.restorePending,0);
  assert.equal((await restarted.verifyBatch(()=>true)).checked,0);
  assert.deepEqual(seen,[1,2,3,4,5,6,7]);
 }finally{f.database.close();}
});
test('existing copy markers survive nullable restore-progress schema migration',()=>{
 const database=new DatabaseSync(':memory:');
 try{
  database.exec('CREATE TABLE expense_documents(id INTEGER PRIMARY KEY,storage_name TEXT,sha256 TEXT,size_bytes INTEGER);'+
   'CREATE TABLE expense_document_cloud_backups(document_id INTEGER PRIMARY KEY,storage_name TEXT NOT NULL,sha256 TEXT NOT NULL,size_bytes INTEGER NOT NULL,key_tag TEXT NOT NULL,verified_at TEXT NOT NULL)');
  database.prepare('INSERT INTO expense_document_cloud_backups VALUES(?,?,?,?,?,?)').run(doc.id,doc.storage_name,doc.sha256,doc.size_bytes,c.keyTag,'2026-12-27');
  initializeExpenseCloudSchema(database);initializeExpenseCloudSchema(database);
  const row=database.prepare('SELECT * FROM expense_document_cloud_backups').get();
  assert.equal(row.key_tag,c.keyTag);assert.equal(row.restored_at,null);assert.equal(row.local_state,null);assert.equal(row.local_plan_at,null);assert.equal(row.sha256,doc.sha256);
 }finally{database.close();}
});
