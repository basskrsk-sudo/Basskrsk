'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {renderCloudStatus,handleMaxOwnerCloudStatus}=require('./max-owner-cloud-status.cjs');
const id='TESTACCESSKEY123456',secret='test-secret-for-signature-0123456789';
const env={
 HM_SALON_MEDIA_DELIVERY:'1',HM_SALON_MEDIA_UPLOAD:'1',HM_SALON_MEDIA_S3_ACCESS_KEY_ID:id,HM_SALON_MEDIA_S3_SECRET_ACCESS_KEY:secret,
 HM_PRODUCT_MEDIA_UPLOAD:'1',HM_PRODUCT_MEDIA_S3_ACCESS_KEY_ID:id,HM_PRODUCT_MEDIA_S3_SECRET_ACCESS_KEY:secret,
 HM_EXPENSE_CLOUD_MODE:'mirror',HM_EXPENSE_CLOUD_AUTO:'1',HM_EXPENSE_CLOUD_DOWNLOAD:'1',
 HM_EXPENSE_CLOUD_ACCESS_KEY_ID:id,HM_EXPENSE_CLOUD_SECRET_ACCESS_KEY:secret,HM_EXPENSE_CLOUD_ENCRYPTION_KEY:Buffer.alloc(32,7).toString('hex')
};
test('reports configuration only, cached backup date and no credentials',()=>{
 const text=renderCloudStatus({env,registryReady:true,backup:{configured:true,schedule_known:true,last_success_at:'2026-12-27T00:00:00Z',snapshot_ms:345}});
 assert.match(text,/Новые фото салонов — параметры настроены/);
 assert.match(text,/Новые фото товаров — параметры настроены/);
 assert.match(text,/Резервное скачивание документов — параметры настроены/);
 assert.match(text,/Последняя успешная отправка \(Красноярск\): 27\.12\.2026/);
 assert.match(text,/345 мс/);
 assert.doesNotMatch(text,/TESTACCESSKEY|test-secret|07070707/);
 assert.match(text,/не проверка доступа к Яндексу/);
});
test('missing flags or keys and unloaded registry are not reported as active',()=>{
 const off=renderCloudStatus({env:{},registryReady:false});
 assert.match(off,/Новые фото товаров — выключено/);
 assert.match(off,/Последняя успешная отправка \(Красноярск\): не подтверждено/);
 const missing=renderCloudStatus({env:{...env,HM_EXPENSE_CLOUD_ENCRYPTION_KEY:'bad'},registryReady:false});
 assert.match(missing,/Новые фото товаров — не хватает корректных параметров/);
 assert.match(missing,/Новые документы — не хватает корректных параметров/);
});
test('only linked active super-admin private dialog can read status',async()=>{
 const database=new DatabaseSync(':memory:');
 database.exec("CREATE TABLE admins(id INTEGER PRIMARY KEY,role TEXT,active INTEGER,max_chat_id TEXT);INSERT INTO admins VALUES(1,'super',1,'12345'),(2,'admin',1,'22222')");
 let reads=0;const replies=[],reply=async(chat,text)=>replies.push({chat,text});
 const render=()=>{reads++;return 'configuration only';};
 const message=(chat_id,chat_type='dialog')=>({recipient:{chat_id,chat_type},sender:{user_id:'99999',is_bot:false}});
 try{
  for(const m of [message('22222'),message('12345','chat'),message('33333')])
   assert.equal((await handleMaxOwnerCloudStatus(m,'/cloudstatus',reply,{database,render})).denied,true);
  assert.equal(reads,0);
  assert.equal((await handleMaxOwnerCloudStatus(message('12345'),'/cloudstatus',reply,{database,render})).ok,true);
  assert.equal(reads,1);assert.deepEqual(replies,[{chat:'12345',text:'configuration only'}]);
  const revoked=()=>{database.exec('UPDATE admins SET active=0 WHERE id=1');return 'no longer authorized';};
  assert.equal((await handleMaxOwnerCloudStatus(message('12345'),'/cloudstatus',reply,{database,render:revoked})).denied,true);
  assert.equal(replies.length,1);
 }finally{database.close();}
});

test('cold shared signer cache is not reported as missing configuration or proof of live delivery',()=>{
 const {describeSalonDelivery}=require('./max-owner-cloud-status.cjs');
 assert.match(describeSalonDelivery({},{sharedOn:true,signerReady:false,staticReady:false}),/временный ключ пока не в памяти/);
 assert.equal(describeSalonDelivery({},{sharedOn:true,signerReady:true,staticReady:false}),'параметры настроены');
 assert.equal(describeSalonDelivery({HM_SALON_MEDIA_DELIVERY:'0'},{sharedOn:true,signerReady:true,staticReady:true}),'выключено');
 assert.equal(describeSalonDelivery({HM_SALON_MEDIA_DELIVERY:'1'},{sharedOn:false,signerReady:false,staticReady:false}),'не хватает корректных параметров');
 assert.equal(describeSalonDelivery({HM_SALON_MEDIA_DELIVERY:'1'},{sharedOn:false,signerReady:false,staticReady:true}),'параметры настроены');
});
