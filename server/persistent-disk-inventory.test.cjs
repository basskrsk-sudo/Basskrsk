'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {inspectPersistentDisk,createInventoryRunner}=require('./persistent-disk-inventory.cjs');
const {handleMaxOwnerDiskInventory,renderInventory}=require('./max-owner-disk-inventory.cjs');
async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'hm-disk-test-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  for(const [name,size] of [['taiga.db',100],['taiga.db-wal',20],['taiga-before-restore-old.db',50],['taiga-restore-pending.db',70],['uploads/photo.webp',40],['expense-documents/private.pdf',60],['review-photos/review.jpg',35],['.sqlite-maintenance-backups/old.db',30],['salon-pages-backup.json',10],['other.txt',15]]){
    const file=path.join(root,name);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,Buffer.alloc(size));
  }
  return root;
}
test('classifies only metadata and does not change contents or disclose names',async t=>{
  const root=await fixture(t);const r=await inspectPersistentDisk(root);
  assert.equal(r.complete,true);
  assert.equal(r.buckets.database.bytes,100);assert.equal(r.buckets.journal.bytes,20);
  assert.equal(r.buckets.restore_backups.bytes,50);assert.equal(r.buckets.restore_pending.bytes,70);
  assert.equal(r.buckets.uploads.bytes,40);assert.equal(r.buckets.expense_documents.bytes,60);assert.equal(r.buckets.review_photos.bytes,35);
  assert.equal(r.buckets.maintenance_backups.bytes,30);assert.equal(r.buckets.salon_snapshot.bytes,10);
  assert.equal(r.buckets.other.bytes,15);
  assert.equal((await fs.stat(path.join(root,'expense-documents/private.pdf'))).size,60);
  assert.doesNotMatch(JSON.stringify(r),/private\.pdf|photo\.webp/);
  const text=renderInventory({state:'ok',result:r});
  assert.match(text,/Ничего не удалено/);assert.doesNotMatch(text,/private\.pdf|photo\.webp/);
});
test('cloud manifest metadata counts only direct local product copies',async t=>{
  const root=await fixture(t);
  const a='product-'+'a'.repeat(16)+'.webp',b='product-'+'b'.repeat(16)+'.webp',c='product-'+'c'.repeat(16)+'.webp';
  const reviewedMedia=new Map([[a,{bytes:16}],[b,{bytes:20}],[c,{bytes:30}]]);
  await fs.writeFile(path.join(root,'uploads',a),Buffer.alloc(16));
  await fs.writeFile(path.join(root,'uploads',b),Buffer.alloc(21));
  await fs.mkdir(path.join(root,'uploads','nested'));
  await fs.writeFile(path.join(root,'uploads','nested',c),Buffer.alloc(30));
  const result=await inspectPersistentDisk(root,{reviewedMedia});
  assert.deepEqual(result.publicMedia,{manifestFiles:3,manifestBytes:66,matchingLocalFiles:1,
    matchingLocalBytes:16,localSizeMismatchFiles:1,notSeenLocalFiles:1});
  assert.equal(result.complete,true);
  assert.doesNotMatch(JSON.stringify(result),/product-[a-f0-9]+/);
  const msg=renderInventory({state:'ok',result});
  assert.match(msg,/совпадающими именем и размером: 1/);
  assert.match(msg,/удалять файлы по этому замеру нельзя/);
  const partial=await inspectPersistentDisk(root,{reviewedMedia,maxEntries:1});
  assert.equal(partial.publicMedia.notSeenLocalFiles,null);
});
test('bounded scan skips symlinks and reports partial data',async t=>{
  const root=await fixture(t);await fs.symlink(path.join(root,'taiga.db'),path.join(root,'uploads','link'));
  const r=await inspectPersistentDisk(root);
  assert.equal(r.complete,false);assert.equal(r.skipped,1);assert.equal(r.buckets.uploads.bytes,40);
  const short=await inspectPersistentDisk(root,{maxEntries:2});assert.equal(short.complete,false);assert.equal(short.stop,'entry_limit');
  const blocked=await inspectPersistentDisk(root,{canContinue:()=>false});
  assert.equal(blocked.complete,false);assert.equal(blocked.visited,0);assert.equal(blocked.stop,'storage_or_maintenance');
});
test('timeout keeps single native operation; no new scan during pressure; cached result reused',async()=>{
  let now=1000,allow=true,finish,calls=0;
  const run=createInventoryRunner({allow:()=>allow,now:()=>now,timeoutMs:5,cooldownMs:1000,scan:()=>{calls++;return new Promise(r=>{finish=r;});}});
  const timed=await run();assert.equal(timed.state,'timeout');
  assert.equal((await run()).state,'busy');assert.equal(calls,1);
  finish({complete:true});await new Promise(r=>setImmediate(r));
  allow=false;assert.equal((await run()).state,'blocked');allow=true;
  assert.equal((await run()).state,'cached');assert.equal(calls,1);
});
test('private MAX super-admin only; revocation blocks delivery',async()=>{
  const message={recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}};
  const database={rows:[{id:7,role:'super'}],prepare(){return {all:id=>id==='88111'?this.rows:[]};}};
  const replies=[],reply=async(...args)=>replies.push(args);let scans=0;
  const run=async()=>{scans++;return {state:'blocked'};};
  assert.equal((await handleMaxOwnerDiskInventory({...message,recipient:{chat_id:'88111',chat_type:'chat'}},'/diskplan',reply,{database,run})).denied,true);
  await handleMaxOwnerDiskInventory(message,'/diskplan',reply,{database,run});
  assert.equal(scans,1);assert.equal(replies.length,1);assert.match(replies[0][1],/Диск сейчас не проверяем/);
  assert.equal((await handleMaxOwnerDiskInventory(message,'/diskplan',reply,{database,run:async()=>{database.rows=[];return {state:'blocked'};}})).denied,true);
  assert.equal(replies.length,1);
});

test('archive breakdown and backup ages reuse the same bounded metadata scan',async t=>{
  const root=await fixture(t),now=Date.parse('2026-12-21T06:00:00Z');
  const names=[['reports/weekly-gd-2026-11-02_2026-11-08.pdf',101],['reports/weekly-gd-2026-11-02_2026-11-08.xls',21],['reports/notes.txt',12],['reports/nested/weekly-gd-2026-11-02_2026-11-08.pdf',7]];
  for(const [name,size] of names){const f=path.join(root,name);await fs.mkdir(path.dirname(f),{recursive:true});await fs.writeFile(f,Buffer.alloc(size));}
  const old=new Date(now-31*86400000),recent=new Date(now-5*86400000);
  await fs.utimes(path.join(root,'taiga-before-restore-old.db'),old,old);
  await fs.utimes(path.join(root,'.sqlite-maintenance-backups/old.db'),recent,recent);
  const r=await inspectPersistentDisk(root,{now:()=>now});
  assert.equal(r.complete,true);assert.equal(r.buckets.reports.bytes,141);
  assert.deepEqual(r.archives,{reportsPdf:{files:1,bytes:101},reportsExcel:{files:1,bytes:21},reportsOther:{files:2,bytes:19},restoreOlder30d:{files:1,bytes:50},maintenanceOlder30d:{files:0,bytes:0}});
  assert.equal(r.newestBackup.restore_backups,+old);assert.equal(r.newestBackup.maintenance_backups,+recent);
  assert.match(renderInventory({state:'ok',result:r}),/старше 30 дней/);
  assert.doesNotMatch(JSON.stringify(r),/weekly-gd-|notes\.txt/);
  assert.equal((await fs.stat(path.join(root,'taiga-before-restore-old.db'))).size,50);
  const partial=await inspectPersistentDisk(root,{now:()=>now,maxEntries:1});
  assert.equal(partial.complete,false);assert.match(renderInventory({state:'ok',result:partial}),/Неполный замер/);
});

test('blocked inventory reports cached reason without starting a scan; status is owner-only',async()=>{
  const ready={allowed:false,reasons:['database_slow','storage_recovery'],database:{state:'ok',timedOut:false,ageMs:2000,durationMs:1700,maxAgeMs:900000},
    storage:{state:'ok',timedOut:false,ageMs:4000,durationMs:20,maxAgeMs:3600000}};
  let scans=0,reads=0;
  const run=createInventoryRunner({allow:()=>false,scan:()=>{scans++;},describeBlock:()=>{reads++;return ready;}});
  const message={recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}};
  const database={rows:[{id:7,role:'super'}],prepare(){return {all:id=>id==='88111'?this.rows:[]};}};
  const replies=[],reply=async(...args)=>replies.push(args);
  const status=()=>{reads++;return ready;};
  await handleMaxOwnerDiskInventory(message,'/diskplan',reply,{database,run,status});
  assert.equal(scans,0);assert.equal(reads,1);
  assert.match(replies[0][1],/SQLite: последняя проверка заняла не менее 1500 мс/);
  assert.match(replies[0][1],/\/data: ещё не получены две успешные проверки/);
  assert.match(replies[0][1],/1700 мс/);
  await handleMaxOwnerDiskInventory(message,'/diskplan status',reply,{database,run:()=>{throw Error('must not scan');},status});
  assert.equal(reads,2);assert.equal(replies.length,2);
  assert.match(replies[1][1],/Новых проверок не запускали/);
  database.rows=[];
  assert.equal((await handleMaxOwnerDiskInventory(message,'/diskplan status',reply,{database,run,status})).denied,true);
  assert.equal(reads,2);assert.equal(replies.length,2);
});

test('upload names split the remaining bytes without assuming publication or reading contents',async t=>{
  const root=await fixture(t);
  const a='product-'+'a'.repeat(16)+'.webp',b='product-'+'b'.repeat(16)+'.webp';
  const reviewedMedia=new Map([[a,{bytes:16}]]);
  const names=[[a,16],[b,25],['salon-point_1-'+'c'.repeat(16)+'.webp',61],['salon-point_1-'+'d'.repeat(16)+'.jpg',91],
    ['tmp-upload-12345678-1234-1234-1234-123456789abc.webp',10],['unknown.png',14],['nested/'+a,15]];
  for(const [name,size] of names){const file=path.join(root,'uploads',name);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,Buffer.alloc(size));}
  const r=await inspectPersistentDisk(root,{reviewedMedia});
  assert.equal(r.complete,true);
  assert.deepEqual(r.uploadKinds,{reviewedProduct:{files:1,bytes:16},otherProduct:{files:1,bytes:25},salonWebp:{files:1,bytes:61},salonOriginal:{files:1,bytes:91},temporary:{files:1,bytes:10},other:{files:3,bytes:69}});
  assert.equal(Object.values(r.uploadKinds).reduce((n,x)=>n+x.bytes,0),r.buckets.uploads.bytes);
  assert.equal(Object.values(r.uploadKinds).reduce((n,x)=>n+x.files,0),r.buckets.uploads.files);
  assert.doesNotMatch(JSON.stringify(r.uploadKinds),/point_1|unknown\.png/);
  const msg=renderInventory({state:'ok',result:r});
  assert.match(msg,/не проверка публикации/);
  assert.match(msg,/Фото салонов JPG\/PNG/);
});


test('unknown upload breakdown uses only fixed extension families and existing metadata reads',async t=>{
  const root=await fixture(t);
  const files=[['private-name.JPG',100],['nested/private-name.pdf',200],
    ['private-name.secret-extension',300],['nested/private-name.webp',400]];
  for(const [name,size] of files){
    const target=path.join(root,'uploads',name);
    await fs.mkdir(path.dirname(target),{recursive:true});await fs.writeFile(target,Buffer.alloc(size));
  }
  let stats=0,dirs=0;
  const io={lstat:async(...args)=>{stats++;return fs.lstat(...args);},
    opendir:async(...args)=>{dirs++;return fs.opendir(...args);},
    readFile:()=>assert.fail('must not inspect file contents')};
  const r=await inspectPersistentDisk(root,{io});
  assert.equal(r.complete,true);assert.equal(stats,r.visited+1);assert.ok(dirs>0);
  assert.deepEqual(r.otherUploads.types.jpeg,{files:1,bytes:100});
  assert.deepEqual(r.otherUploads.types.document,{files:1,bytes:200});
  assert.deepEqual(r.otherUploads.types.webp,{files:2,bytes:440});
  assert.deepEqual(r.otherUploads.types.unknown,{files:1,bytes:300});
  assert.deepEqual(r.otherUploads.nested,{files:2,bytes:600});
  assert.equal(Object.values(r.otherUploads.types).reduce((n,x)=>n+x.bytes,0),r.uploadKinds.other.bytes);
  assert.equal(Object.values(r.otherUploads.types).reduce((n,x)=>n+x.files,0),r.uploadKinds.other.files);
  const rendered=renderInventory({state:'ok',result:r});
  assert.match(rendered,/предполагаемый формат по расширению/);
  assert.match(rendered,/Содержимое, назначение и право на публикацию не проверены/);
  for(const out of [rendered,JSON.stringify(r.otherUploads)]){
    assert.doesNotMatch(out,/private-name|secret-extension|nested\/private/);
  }
  assert.equal((await fs.stat(path.join(root,'uploads','private-name.JPG'))).size,100);
});


test('owner QR load uses only existing RAM counters and preserves private authorization',async()=>{
  const {createQrBaseline}=require('./qr-load-baseline.cjs');
  const b=createQrBaseline({now:()=>Date.UTC(2026,11,23)});
  b.record('open','inserted',14);b.record('checkout','duplicate',6);
  let reads=0;
  const message={recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}};
  const database={rows:[{id:7,role:'super'}],prepare(){return {all:id=>id==='88111'?this.rows:[]};}};
  const replies=[],reply=async(...args)=>replies.push(args);
  const opts={database,run:()=>{throw Error('must not scan');},status:()=>{throw Error('must not probe');},
    qrLoad:()=>{reads++;return {baseline:b.snapshot(),mp:{configured:false,active:false,attempted:0,limit:20,accepted:0,failed:0}};}};
  assert.equal((await handleMaxOwnerDiskInventory(message,'/diskplan qr',reply,opts)).ok,true);
  assert.match(replies[0][1],/QR-просмотры: 1 запросов, 1 записано/);
  assert.match(replies[0][1],/14 \/ 14 мс/);
  assert.match(replies[0][1],/Метрика QR: выключена/);
  database.rows=[];
  assert.equal((await handleMaxOwnerDiskInventory(message,'/diskplan qr',reply,opts)).denied,true);
  assert.equal(reads,1);assert.equal(replies.length,1);
});
