'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {createExistingCloud,validBucket,PUBLIC_BUCKET,PRIVATE_BUCKET,FOLDER,SETTING,KEY_TABLE}=require('./existing-cloud-storage.cjs');
const {SA}=require('./settlement-pdf-cloud.cjs');
const {privateKey}=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
const env={HM_SETTLEMENT_PDF_SA_KEY_B64:Buffer.from(JSON.stringify({id:'a'.repeat(20),service_account_id:SA,private_key:privateKey.export({format:'pem',type:'pkcs8'})})).toString('base64')};
const now=Date.parse('2026-12-27T12:00:00Z'),at=new Date(now+1000).toISOString();
const bucket=name=>({name,folderId:FOLDER,defaultStorageClass:'STANDARD',maxSize:String(32*1048576),anonymousAccessFlags:{read:name===PUBLIC_BUCKET,list:false,configRead:false},acl:{grants:[]}});
test('existing bucket identity, cap and privacy are fail closed',()=>{
 assert.ok(validBucket(bucket(PUBLIC_BUCKET),PUBLIC_BUCKET));
 assert.ok(validBucket(bucket(PRIVATE_BUCKET),PRIVATE_BUCKET));
 for(const b of [{...bucket(PRIVATE_BUCKET),anonymousAccessFlags:{read:true}},{...bucket(PRIVATE_BUCKET),maxSize:'0'},{...bucket(PRIVATE_BUCKET),policy:{Statement:[]}},{...bucket(PRIVATE_BUCKET),folderId:'other'}])
  assert.equal(validBucket(b,PRIVATE_BUCKET),false);
});
function fixture({ephemeral=true,deny=false}={}){
 const db=new DatabaseSync(':memory:');db.exec("CREATE TABLE site_settings(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT DEFAULT (datetime('now')))");
 const calls=[];let backup={configured:true,schedule_known:true,last_success_at:'2026-12-26T12:00:00Z'};
 const fetchImpl=async(url,opt)=>{
  calls.push({url,opt});assert.equal(opt.redirect,'error');
  if(url.endsWith('/iam/v1/tokens'))return Response.json({iamToken:'IAM_TEST_TOKEN_NOT_REAL',expiresAt:new Date(now+3600000).toISOString()});
  if(url.includes('ephemeralAccessKeys')){
   const p=JSON.parse(opt.body);assert.equal(p.subjectId,SA);
   assert.deepEqual(JSON.parse(p.policy).Statement[0].Resource,['arn:aws:s3:::'+PRIVATE_BUCKET+'/salon/*']);
   return ephemeral?Response.json({accessKeyId:'A'.repeat(20),secret:'YC'+ 's'.repeat(41),sessionToken:'s1.'+'a'.repeat(60),expiresAt:new Date(now+900000).toISOString()}):new Response(null,{status:403});
  }
  if(url.includes('storage.api.cloud.yandex.net')){
   const name=url.split('/').pop().split('?')[0];return deny?new Response(null,{status:403}):Response.json(bucket(name));
  }
  if(url.endsWith('list-type=2&max-keys=1'))return new Response(null,{status:opt.headers.Authorization?200:403});
  throw Error('unexpected network');
 };
 const service=createExistingCloud({env,fetchImpl,clock:()=>now,healthy:()=>true,backupStatus:()=>backup});
 service.initialize(db);
 return {db,service,calls,setBackup:v=>backup=v,fetchImpl};
}
test('single explicit activation reuses PDF key, persists separate recovery key and never sends it to cloud',async()=>{
 const f=fixture();
 try{
  assert.equal(f.service.enabled(env),false);assert.equal(f.calls.length,0);
  assert.deepEqual(await f.service.activate(f.db,()=>true),{ok:true,salonSigner:true});
  assert.equal(f.service.enabled(env),true);assert.equal(f.service.expenseMaster(env).length,32);
  assert.equal(f.service.expenseKeyBackedUp(env),false);
  f.setBackup({configured:true,schedule_known:true,last_success_at:at});assert.equal(f.service.expenseKeyBackedUp(env),true);
  const k=f.service.expenseMaster(env).toString('hex');
  assert.equal(f.db.prepare('SELECT key_hex FROM '+KEY_TABLE).get().key_hex,k);
  assert.equal(f.db.prepare('SELECT value FROM site_settings WHERE key=?').get(SETTING).value,'1');
  assert.equal(JSON.stringify(f.calls).includes(k),false);
  assert.equal(f.calls.filter(x=>x.url.endsWith('/iam/v1/tokens')).length,1);
  const next=createExistingCloud({env,fetchImpl:f.fetchImpl,clock:()=>now,backupStatus:()=>({configured:true,schedule_known:true,last_success_at:at})});
  next.initialize(f.db);assert.equal(next.expenseMaster(env).toString('hex'),k);assert.equal(next.expenseKeyBackedUp(env),true);
  assert.ok(f.service.salonSigner(env));
  assert.equal(f.service.deactivate(f.db,()=>true),true);assert.equal(f.service.enabled(env),false);assert.equal(f.service.salonSigner(env),null);
  assert.equal(f.db.prepare('SELECT key_hex FROM '+KEY_TABLE).get().key_hex,k);
 }finally{f.db.close();}
});
test('permission failure does not enable writes; ephemeral denial preserves closed local delivery',async()=>{
 const fail=fixture({deny:true});try{
  assert.equal((await fail.service.activate(fail.db,()=>true)).ok,false);
  assert.equal(fail.service.enabled(env),false);
  assert.equal(fail.db.prepare('SELECT count(*) n FROM site_settings').get().n,0);
 }finally{fail.db.close();}
 const f=fixture({ephemeral:false});try{
  assert.deepEqual(await f.service.activate(f.db,()=>true),{ok:true,salonSigner:false});
  assert.equal(f.service.salonSigner(env),null);
  const n=f.calls.length;assert.equal(await f.service.prepareSalonSigner(env),null);assert.equal(f.calls.length,n);
 }finally{f.db.close();}
});

test('shared mode cannot be disabled while a document release plan or released copy exists',async()=>{
 const f=fixture();try{
  assert.equal((await f.service.activate(f.db,()=>true)).ok,true);
  f.db.exec("CREATE TABLE expense_document_cloud_backups(local_state TEXT);INSERT INTO expense_document_cloud_backups VALUES('planned')");
  assert.equal(f.service.deactivate(f.db,()=>true),false);assert.equal(f.service.enabled(env),true);
  f.db.exec("UPDATE expense_document_cloud_backups SET local_state='released'");
  assert.equal(f.service.deactivate(f.db,()=>true),false);
  f.db.exec("UPDATE expense_document_cloud_backups SET local_state=NULL");
  assert.equal(f.service.deactivate(f.db,()=>true),true);
 }finally{f.db.close();}
});
