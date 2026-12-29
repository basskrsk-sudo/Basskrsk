'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {EventEmitter}=require('node:events');
const {DatabaseSync}=require('node:sqlite');
const {createMaxOwnerReader}=require('./report-access-reader.cjs');
const {createMaxOwnerReadAccess}=require('./report-access');
const {handleMaxOwnerDiskInventory}=require('./max-owner-disk-inventory.cjs');
const {handleMaxOwnerCloudStatus}=require('./max-owner-cloud-status.cjs');
const message=(chat='12345',type='dialog',user='98765')=>({recipient:{chat_id:chat,chat_type:type},sender:{user_id:user,is_bot:false}});
async function fixture(t){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'hm-owner-access-'));
 const source=path.join(dir,'fixture.db'),db=new DatabaseSync(source);
 t.after(async()=>{db.close();await fs.rm(dir,{recursive:true,force:true});});
 db.exec("PRAGMA journal_mode=WAL;CREATE TABLE admins(id INTEGER PRIMARY KEY,role TEXT,active INTEGER,max_chat_id TEXT);INSERT INTO admins VALUES(1,'super',1,'12345'),(2,'admin',1,'22222'),(3,'super',0,'33333')");
 return {source,db,dir};
}
test('real read-only worker uses committed current permissions and refuses duplicate bindings, revocation and missing database',async t=>{
 const {source,db,dir}=await fixture(t);
 const read=createMaxOwnerReader();
 const access=createMaxOwnerReadAccess(id=>read(source,id));
 assert.equal(await read(source,'12345'),'1');
 assert.equal(await read(source,'22222'),null);
 assert.equal(await read(source,'33333'),null);
 assert.equal(await read(source,'44444'),null);
 const identity=await access.identify(message());
 assert.deepEqual(identity,{chatId:'12345',userId:'98765',adminId:'1'});
 assert.equal(await access.recheck(message(),identity),true);
 assert.equal(await access.recheck(message('12345','dialog','98766'),identity),false);
 db.exec("INSERT INTO admins VALUES(4,'super',1,'12345')");
 assert.equal(await access.recheck(message(),identity),false);
 db.exec("DELETE FROM admins WHERE id=4;UPDATE admins SET active=0 WHERE id=1");
 assert.equal(await access.identify(message()),null);
 db.exec("UPDATE admins SET active=1,role='admin' WHERE id=1");
 assert.equal(await access.identify(message()),null);
 const missing=path.join(dir,'missing.db');
 assert.equal(await read(missing,'12345'),null);
 await assert.rejects(fs.stat(missing),{code:'ENOENT'});
});
test('timeout releases the caller without blocking its event loop or allowing a second native worker; late results discarded',async()=>{
 const workers=[];
 class FakeWorker extends EventEmitter{
  constructor(file,options){super();this.options=options;workers.push(this);}
  unref(){}
 }
 const read=createMaxOwnerReader({WorkerClass:FakeWorker,timeoutMs:40});
 const source=path.resolve('fixture.db');
 const first=read(source,'12345');
 assert.equal(workers.length,1);
 assert.deepEqual(workers[0].options.env,{});
 assert.equal(workers[0].options.workerData.chatId,'12345');
 assert.equal(await read(source,'22222'),null);
 let tick=false;
 await new Promise(resolve=>setImmediate(()=>{tick=true;resolve();}));
 assert.equal(tick,true);
 assert.equal(await first,null);
 assert.equal(await read(source,'12345'),null);
 assert.equal(workers.length,1);
 workers[0].emit('message',{adminId:'1'});
 assert.equal(await read(source,'12345'),null);
 workers[0].emit('exit',0);
 const fresh=read(source,'12345');
 assert.equal(workers.length,2);
 workers[1].emit('message',{adminId:'2'});
 workers[1].emit('exit',0);
 assert.equal(await fresh,'2');
 const failing=read(source,'12345');
 workers[2].emit('error',Error('synthetic I/O failure'));
 assert.equal(await failing,null);
 assert.equal(await read(source,'12345'),null);
 workers[2].emit('exit',1);
 const malformed=read(source,'12345');
 workers[3].emit('message',{adminId:'1',unexpected:true});
 workers[3].emit('exit',0);
 assert.equal(await malformed,null);
});
test('rejects invalid dialog before database reads and does not cache authority or accept a different binding',async()=>{
 let reads=0,adminId='1';
 const access=createMaxOwnerReadAccess(async()=>{reads++;return adminId;});
 for(const m of [message('12345','chat'),message('not-id'),{...message(),sender:{user_id:'98765',is_bot:true}},{recipient:{chat_id:'12345',chat_type:'dialog'}}])
  assert.equal(await access.identify(m),null);
 assert.equal(reads,0);
 const identity=await access.identify(message());
 adminId='2';
 assert.equal(await access.recheck(message(),identity),false);
 assert.equal(reads,2);
});
test('read-only MAX status and inventory recheck the actual committed permission before each reply; mutation paths retain synchronous guards',async t=>{
 const {source,db}=await fixture(t);
 const read=createMaxOwnerReader(),readAccess=createMaxOwnerReadAccess(id=>read(source,id));
 const replies=[],reply=async(chat,text)=>replies.push({chat,text});
 const m=message();
 // A supplied failing database makes accidental main-thread authorization
 // on these read-only handler paths immediately visible.
 const forbidden={prepare(){throw Error('synchronous lookup is forbidden');}};
 const opts={database:forbidden,readAccess,status:()=>({allowed:true}),run:()=>assert.fail('status must not scan')};
 assert.equal((await handleMaxOwnerDiskInventory(m,'/diskplan qr',reply,opts)).ok,true);
 assert.equal((await handleMaxOwnerCloudStatus(m,'/cloudstatus',reply,{database:forbidden,readAccess,render:()=> 'cached configuration'})).ok,true);
 const revoke=()=>{db.exec("UPDATE admins SET active=0 WHERE id=1");return 'sensitive status';};
 assert.equal((await handleMaxOwnerCloudStatus(m,'/cloudstatus',reply,{database:forbidden,readAccess,render:revoke})).denied,true);
 assert.equal(replies.length,2);
 db.exec("UPDATE admins SET active=1 WHERE id=1");
 // Simulate a change in permissions during a disk scan, not after delivery.
 assert.equal((await handleMaxOwnerDiskInventory(m,'/diskplan',reply,{...opts,run:async()=>{
  db.exec("UPDATE admins SET active=0 WHERE id=1");return {state:'busy'};
 }})).denied,true);
 assert.equal(replies.length,2);
 const neverAsync={identify:()=>assert.fail('mutation must use existing guard'),recheck:()=>assert.fail('mutation must use existing guard')};
 db.exec("UPDATE admins SET active=1 WHERE id=1");
 let mutations=0;
 const compact=async(action,authorize)=>{
  assert.equal(action,'archive');assert.equal(authorize(),true);mutations++;
  return {state:'busy'};
 };
 assert.equal((await handleMaxOwnerDiskInventory(m,'/diskplan archive',reply,{database:db,readAccess:neverAsync,compact})).ok,true);
 const shared={deactivate(connection,authorize){assert.equal(connection,db);assert.equal(authorize(),true);mutations++;return false;}};
 assert.equal((await handleMaxOwnerCloudStatus(m,'/cloudstatus off',reply,{database:db,readAccess:neverAsync,shared})).ok,true);
 assert.equal(mutations,2);
});

test('menu shares the exact owner reader slot and rejects mixed, malformed and late responses',async()=>{
 const workers=[];
 class FakeWorker extends EventEmitter{
  constructor(file,options){super();this.options=options;workers.push(this);}
  unref(){}
 }
 const read=createMaxOwnerReader({WorkerClass:FakeWorker,timeoutMs:40});
 const source=path.resolve('fixture.db'),flags={hasTasks:true,hasStock:false,hasOwnerTools:true};
 const first=read(source,'12345','menu');
 assert.equal(workers[0].options.workerData.mode,'menu');
 assert.equal(await read(source,'12345'),null);
 assert.equal(await first,null);
 assert.equal(await read(source,'12345','menu'),null);
 assert.equal(workers.length,1);
 workers[0].emit('message',{menu:flags});workers[0].emit('exit',0);
 const owner=read(source,'12345');
 workers[1].emit('message',{menu:flags});workers[1].emit('exit',0);
 assert.equal(await owner,null);
 const menu=read(source,'12345','menu');
 workers[2].emit('message',{menu:flags});workers[2].emit('exit',0);
 assert.deepEqual(await menu,flags);
 const malformed=read(source,'12345','menu');
 workers[3].emit('message',{menu:{...flags,hasStock:1}});workers[3].emit('exit',0);
 assert.equal(await malformed,null);
 assert.equal(await read(source,'-100','menu'),null);
 assert.equal(await read(source,'12345','arbitrary'),null);
 assert.equal(workers.length,4);
});

test('access worker metrics count deadlines only once and distinguish native exit from caller completion',async()=>{
 const workers=[];
 class FakeWorker extends EventEmitter{
  constructor(){super();workers.push(this);}
  unref(){}
 }
 const read=createMaxOwnerReader({WorkerClass:FakeWorker,timeoutMs:35});
 const source=path.resolve('fixture.db');
 const first=read(source,'12345');
 assert.equal(await read(source,'12345','menu'),null);
 assert.equal(await first,null);
 assert.equal(read.snapshot().timeouts,1);
 assert.equal(read.snapshot().worker_starts,1);
 assert.equal(read.snapshot().worker_exits,0);
 assert.equal(read.snapshot().busy,1);
 assert.equal(read.snapshot().in_flight,true);
 workers[0].emit('message',{adminId:'1'});workers[0].emit('exit',0);
 assert.equal(read.snapshot().timeouts,1);
 assert.equal(read.snapshot().confirmed,0);
 assert.equal(read.snapshot().worker_exits,1);
 assert.equal(read.snapshot().in_flight,false);
 const menu=read(source,'12345','menu');
 workers[1].emit('message',{menu:{hasTasks:false,hasStock:false,hasOwnerTools:false}});
 workers[1].emit('exit',0);await menu;
 assert.equal(read.snapshot().confirmed,1);
 assert.equal(read.snapshot().menu_starts,1);
 assert.equal(read.snapshot().owner_starts,1);
 assert.ok(read.snapshot().max_ms>=read.snapshot().last_ms);
 const copy=read.snapshot();copy.timeouts=99;
 assert.equal(read.snapshot().timeouts,1);
 assert.doesNotMatch(JSON.stringify(read.snapshot()),/12345|fixture\.db/);
});
