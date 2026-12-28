'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {auditUploadReferences,collectCandidates,references,canonicalName,compareDuplicates,MAX_FILES}=require('./persistent-disk-upload-references.cjs');
const {renderUploadReferences,handleMaxOwnerDiskInventory}=require('./max-owner-disk-inventory.cjs');
function schema(db){
 db.exec("CREATE TABLE products(img TEXT,desc TEXT,active INTEGER,archived_at TEXT);"+
  "CREATE TABLE points(active INTEGER,is_hub INTEGER,salon_page_published INTEGER,salon_photo_url TEXT,salon_photo_urls TEXT,salon_description TEXT);"+
  "CREATE TABLE partners(salon_photo_url TEXT,salon_photo_urls TEXT,salon_description TEXT);"+
  "CREATE TABLE product_reviews(photos_json TEXT);CREATE TABLE guest_product_reviews(photos_json TEXT);CREATE TABLE news(body TEXT)");
}
const photo=(name,bytes=100)=>({name,bytes,format:/webp$/i.test(name)?'WebP':'JPEG'});
test('known upload URLs are matched exactly, not arbitrary foreign hosts or traversal',()=>{
 for(const ref of ['/images/uploads/a.jpg','images/uploads/a.jpg?local=1',
  'https://хвостмаркет.рф/images/uploads/a.jpg','https://taiga-feed.ru/images/uploads/a.jpg'])
  assert.equal(canonicalName(ref),'a.jpg');
 assert.equal(canonicalName('/images/uploads/a%20b.jpg'),'a b.jpg');
 for(const ref of ['https://foreign.invalid/images/uploads/a.jpg','/images/uploads/../a.jpg',
  '/images/uploads/a%2Fb.jpg','/review-photos/a.jpg','/images/uploads/a.pdf'])
  assert.equal(canonicalName(ref),null);
});
test('read-only reference matching separates active, legacy, review and unknown; does not expose filenames',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  schema(db);
  db.prepare('INSERT INTO products VALUES(?,?,?,?)').run('images/uploads/one.jpg',null,1,null);
  db.prepare('INSERT INTO products VALUES(?,?,?,?)').run('https://foreign.invalid/images/uploads/three.jpg',null,1,null);
  db.prepare('INSERT INTO points VALUES(?,?,?,?,?,?)').run(1,0,1,'/images/uploads/two.jpg',JSON.stringify(['/images/uploads/two.jpg']),null);
  db.prepare('INSERT INTO partners VALUES(?,?,?)').run('/images/uploads/two.jpg','[]',null);
  db.prepare('INSERT INTO product_reviews VALUES(?)').run('["three.jpg"]');
  db.prepare('INSERT INTO news VALUES(?)').run('old text /images/uploads/four.jpg');
  const r=references(db,['one.jpg','two.jpg','three.jpg','four.jpg','five.jpg'].map(n=>photo(n)));
  assert.equal(r.complete,true);assert.equal(r.tablesRead,6);
  assert.deepEqual(r.items.map(x=>x.refs),[{productActive:1},{salonPublished:1,legacy:1},{ambiguous:1,reviewMention:1},{textMention:1},{}]);
  const out=renderUploadReferences({state:'ok',result:{...r,readOnly:true,visited:5,skipped:0,errors:0}});
  assert.match(out,/Назначение не установлено/);assert.match(out,/Удалять/);
  assert.doesNotMatch(JSON.stringify(r)+out,/(?:one|two|three|four|five)\.jpg/);
 }finally{db.close();}
});
test('truncated fields and row limits never become complete evidence of missing references',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  schema(db);db.prepare('INSERT INTO news VALUES(?)').run('x'.repeat(8193));
  db.prepare('INSERT INTO points VALUES(?,?,?,?,?,?)').run(1,0,0,null,'not json',null);
  db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1001) INSERT INTO products SELECT NULL,NULL,1,NULL FROM n");
  const r=references(db,[photo('unknown.jpg')]);assert.equal(r.complete,false);assert.equal(r.incompleteTables,3);
  assert.deepEqual(r.items[0].refs,{});
 }finally{db.close();}
});
test('metadata-only candidates prioritize JPEG, skip manifest entries and symlinks, never open image bytes',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'hm-refs-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const dir=path.join(root,'uploads');await fs.mkdir(dir);
 await fs.writeFile(path.join(dir,'private.jpg'),Buffer.alloc(7));
 await fs.writeFile(path.join(dir,'reviewed.webp'),Buffer.alloc(9));
 await fs.symlink(path.join(dir,'private.jpg'),path.join(dir,'linked.jpg'));
 for(let i=0;i<MAX_FILES;i++)await fs.writeFile(path.join(dir,i+'.webp'),Buffer.alloc(1));
 const r=await collectCandidates(root,{reviewed:new Set(['reviewed.webp']),clock:()=>0,
  io:{lstat:fs.lstat,opendir:fs.opendir,readFile:()=>assert.fail('never read image bytes')}});
 assert.equal(r.files.length,MAX_FILES);assert.equal(r.files[0].name,'private.jpg');assert.equal(r.limited,true);assert.equal(r.skipped,1);
 assert.ok(!r.files.some(x=>x.name==='reviewed.webp'||x.name==='linked.jpg'));
});
test('actual read-only worker produces aggregate references; guard blocks I/O and stale results',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'hm-refs-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 await fs.mkdir(path.join(root,'uploads'));await fs.writeFile(path.join(root,'uploads','private.jpg'),Buffer.alloc(7));
 const source=path.join(root,'taiga.db'),db=new DatabaseSync(source);
 schema(db);db.prepare('INSERT INTO products VALUES(?,?,?,?)').run('/images/uploads/private.jpg',null,0,null);db.close();
 const result=await auditUploadReferences(root,{source});
 assert.equal(result.complete,true);assert.deepEqual(result.items,[{bytes:7,format:'JPEG',refs:{productOther:1}}]);
 assert.doesNotMatch(JSON.stringify(result),/private\.jpg/);
 let reads=0;
 const blocked=await auditUploadReferences(root,{source,allow:()=>false,read:()=>{reads++;}});
 assert.equal(blocked.blocked,true);assert.equal(reads,0);
 assert.equal((await fs.stat(path.join(root,'uploads','private.jpg'))).size,7);
});
test('new MAX reference command is private, separate from ordinary inventory and rechecks authorization',async()=>{
 const message={recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}};
 const database={rows:[{id:7,role:'super'}],prepare(){return {all:id=>id==='88111'?this.rows:[]};}};
 const replies=[],reply=async(...args)=>replies.push(args);let scans=0;
 const opts={database,run:()=>assert.fail('ordinary inventory not needed'),runRefs:async()=>{scans++;return {state:'ok',result:{items:[],complete:true,tablesRead:0,tableLimit:6,visited:0,skipped:0,errors:0}};}};
 assert.equal((await handleMaxOwnerDiskInventory({...message,recipient:{chat_id:'88111',chat_type:'chat'}},'/diskplan refs',reply,opts)).denied,true);
 assert.equal(scans,0);
 await handleMaxOwnerDiskInventory(message,'/diskplan refs',reply,opts);
 assert.equal(scans,1);assert.match(replies[0][1],/Назначение загрузок/);
 assert.equal((await handleMaxOwnerDiskInventory(message,'/diskplan refs',reply,{...opts,runRefs:async()=>{database.rows=[];return {state:'failed'};}})).denied,true);
 assert.equal(replies.length,1);
});

test('legacy partners without migrated gallery field still read all known available groups',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  schema(db);db.exec('ALTER TABLE partners DROP COLUMN salon_photo_urls');
  db.prepare('INSERT INTO partners VALUES(?,?)').run('/images/uploads/legacy.jpg','');
  const r=references(db,[photo('legacy.jpg')]);
  assert.equal(r.complete,true);assert.equal(r.tablesRead,6);assert.equal(r.legacyGalleryFieldAbsent,true);
  assert.deepEqual(r.items[0].refs,{legacy:1});assert.deepEqual(r.unavailableGroups,[]);
  db.exec('DROP TABLE news');
  const partial=references(db,[photo('legacy.jpg')]);
  assert.equal(partial.complete,false);assert.equal(partial.tablesRead,5);assert.deepEqual(partial.unavailableGroups,['news']);
 }finally{db.close();}
});
test('existing insurance snapshot adds exact and ambiguous references without changing files or disclosing data',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'hm-refs-snapshot-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const source=path.join(root,'taiga.db'),db=new DatabaseSync(source);
 schema(db);db.close();
 await fs.mkdir(path.join(root,'uploads'));
 for(const name of ['old.jpg','maybe.jpg'])await fs.writeFile(path.join(root,'uploads',name),Buffer.alloc(7));
 const value=JSON.stringify({version:1,salons:[{name:'Private salon',addr:'Private address',
  salon_photo_url:'/images/uploads/old.jpg',salon_photo_urls:JSON.stringify(['/images/uploads/old.jpg']),
  salon_description:'possible reference maybe.jpg'}]});
 await fs.writeFile(path.join(root,'salon-pages-backup.json'),value);
 const result=await auditUploadReferences(root,{source});
 assert.equal(result.complete,true);assert.equal(result.snapshotState,'checked');
 assert.equal(result.items.filter(x=>x.refs.snapshot===1).length,1);
 assert.equal(result.items.filter(x=>x.refs.snapshotMention===1).length,1);
 assert.doesNotMatch(JSON.stringify(result),/old\.jpg|maybe\.jpg|Private salon|Private address/);
 assert.equal(await fs.readFile(path.join(root,'salon-pages-backup.json'),'utf8'),value);
});
test('only equal exact-size files are hashed; equal bytes not just rounded sizes; no filenames or digests leave report',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'hm-hash-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const dir=path.join(root,'uploads');await fs.mkdir(dir);
 const contents=[Buffer.from('same'),Buffer.from('same'),Buffer.from('diff'),Buffer.from('other')];
 const files=[];
 for(let i=0;i<contents.length;i++){
  const name='private-'+i+'.jpg';await fs.writeFile(path.join(dir,name),contents[i]);
  files.push(photo(name,contents[i].length));
 }
 const r=await compareDuplicates(root,files,{clock:()=>0});
 assert.equal(r.complete,true);assert.equal(r.eligible,3);assert.equal(r.checked,3);
 assert.equal(r.bytesRead,12);assert.equal(r.redundantBytes,4);
 assert.deepEqual(r.groups,[{indices:[1,2],bytesEach:4,distinctInodes:2}]);
 assert.doesNotMatch(JSON.stringify(r),/private-|[a-f0-9]{64}/);
 await fs.unlink(path.join(dir,'private-1.jpg'));await fs.link(path.join(dir,'private-0.jpg'),path.join(dir,'private-1.jpg'));
 assert.equal((await compareDuplicates(root,files,{clock:()=>0})).groups[0].distinctInodes,1);
 const stopped=await compareDuplicates(root,files,{allow:()=>false});
 assert.equal(stopped.complete,false);assert.equal(stopped.checked,0);assert.equal(stopped.bytesRead,0);
 const replaced=files.map(f=>({...f}));replaced[0].bytes=3;replaced[3].bytes=3;
 const changed=await compareDuplicates(root,replaced,{clock:()=>0});
 assert.equal(changed.complete,false);assert.equal(changed.groups.length,0);
});
test('hash mode refuses symlinks, bounds total bytes, and never opens images in ordinary refs mode',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'hm-hash-limit-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const dir=path.join(root,'uploads');await fs.mkdir(dir);
 const files=[];
 for(let i=0;i<5;i++){
  const name=i+'.jpg';await fs.writeFile(path.join(dir,name),Buffer.alloc(2*1024*1024));
  files.push(photo(name,2*1024*1024));
 }
 await fs.unlink(path.join(dir,'1.jpg'));await fs.symlink(path.join(dir,'0.jpg'),path.join(dir,'1.jpg'));
 const r=await compareDuplicates(root,files,{clock:()=>0});
 assert.equal(r.complete,false);assert.equal(r.eligible,5);assert.equal(r.checked,3);assert.equal(r.skipped,2);
 assert.equal(r.bytesRead,6*1024*1024);assert.deepEqual(r.groups[0].indices,[1,3,4]);
 let hashes=0;
 const read=async()=>({items:files.map(f=>({format:f.format,bytes:f.bytes,refs:{}})),complete:true});
 const collect=async()=>({files,visited:5,skipped:0,errors:0,limited:false,blocked:false});
 const args={source:path.join(root,'taiga.db'),read,collect,compare:async()=>{hashes++;return r;}};
 assert.equal((await auditUploadReferences(root,args)).duplicates,undefined);assert.equal(hashes,0);
 assert.equal((await auditUploadReferences(root,{...args,hash:true})).duplicates.checked,3);assert.equal(hashes,1);
});
test('new hash command is distinct, private, and only returns group numbers',async()=>{
 const message={recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}};
 const database={rows:[{id:7,role:'super'}],prepare(){return {all:id=>id==='88111'?this.rows:[]};}};
 const replies=[],reply=async(...args)=>replies.push(args);
 const result={items:[{format:'JPEG',bytes:7,refs:{}},{format:'JPEG',bytes:7,refs:{}}],complete:true,tablesRead:6,tableLimit:6,
  visited:2,skipped:0,errors:0,snapshotState:'checked',duplicates:{complete:true,eligible:2,checked:2,skipped:0,bytesRead:14,
   groups:[{indices:[1,2],bytesEach:7,distinctInodes:2}],redundantBytes:7}};
 const opts={database,run:()=>assert.fail('wrong mode'),runRefs:()=>assert.fail('wrong mode'),runHashes:async()=>({state:'ok',result})};
 assert.equal((await handleMaxOwnerDiskInventory({...message,recipient:{chat_id:'88111',chat_type:'chat'}},'/diskplan refs hash',reply,opts)).denied,true);
 await handleMaxOwnerDiskInventory(message,'/diskplan refs hash',reply,opts);
 assert.match(replies[0][1],/Совпадают байт в байт: №1, №2/);
 assert.match(replies[0][1],/Страховочная копия страниц: проверена/);
 assert.match(replies[0][1],/Удалять/);
});


test('reviewed media audit hashes only exact manifest paths; missing, same-size changes and symlinks remain distinct',async t=>{
 const {verifyReviewedMedia}=require('./persistent-disk-upload-references.cjs'),{createHash}=require('node:crypto');
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'hm-reviewed-media-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const dir=path.join(root,'uploads');await fs.mkdir(dir);
 const raw=Buffer.from('synthetic fixed bytes'),other=Buffer.from('synthetic other bytes');
 assert.equal(raw.length,other.length);
 const entry=(name)=>({name,bytes:raw.length,sha256:createHash('sha256').update(raw).digest('hex')});
 const p=['product-0000000000000001.webp','product-0000000000000002.webp','product-0000000000000003.webp','product-0000000000000004.webp'].map(entry);
 const s=[entry('salon-demo-0000000000000001.webp')];
 const productManifest={version:1,bucket:require('./public-media-redirect.cjs').BUCKET,files:p};
 const salonManifest={version:1,bucket:require('./salon-media-delivery.cjs').BUCKET,files:s};
 await fs.writeFile(path.join(dir,p[0].name),raw);
 await fs.writeFile(path.join(dir,p[1].name),other);
 await fs.writeFile(path.join(dir,'private.webp'),raw);
 await fs.symlink(path.join(dir,'private.webp'),path.join(dir,p[3].name));
 await fs.writeFile(path.join(dir,s[0].name),Buffer.alloc(raw.length+1));
 const opened=[],io={lstat:fs.lstat,open:async(file,flags)=>{opened.push(path.basename(file));return fs.open(file,flags);}};
 const opts={productManifest,salonManifest,io,clock:()=>0};
 const report=await verifyReviewedMedia(root,opts);
 assert.deepEqual(report.groups.products,{expected:4,expectedBytes:4*raw.length,matched:1,matchedBytes:raw.length,missing:1,mismatched:1,unconfirmed:1,unchecked:0});
 assert.deepEqual(report.groups.salons,{expected:1,expectedBytes:raw.length,matched:0,matchedBytes:0,missing:0,mismatched:1,unconfirmed:0,unchecked:0});
 assert.equal(report.complete,false);assert.equal(report.bytesRead,2*raw.length);
 assert.deepEqual(opened,[p[0].name,p[1].name]);
 assert.doesNotMatch(JSON.stringify(report),/product-0|salon-demo|private\.webp|sha256/);
 assert.equal(await fs.readFile(path.join(dir,'private.webp'),'utf8'),raw.toString());
 const blocked=await verifyReviewedMedia(root,{...opts,allow:()=>false,io:{lstat:()=>assert.fail('no disk access')}});
 assert.equal(blocked.blocked,true);assert.equal(blocked.groups.products.unchecked,4);
 const limited=await verifyReviewedMedia(root,{...opts,clock:(()=>{let n=0;return ()=>n++?5000:0;})(),io:{lstat:()=>assert.fail('no disk access')}});
 assert.equal(limited.limited,true);assert.equal(limited.complete,false);
 await fs.unlink(path.join(dir,p[3].name));await fs.writeFile(path.join(dir,p[3].name),raw);
 await fs.writeFile(path.join(dir,p[1].name),raw);await fs.writeFile(path.join(dir,p[2].name),raw);
 opened.length=0;
 const complete=await verifyReviewedMedia(root,{...opts,scope:'products'});
 assert.equal(complete.complete,true);assert.equal(complete.groups.products.matched,4);assert.equal(complete.groups.salons,undefined);
 assert.equal(complete.bytesRead,4*raw.length);
 assert.equal(opened.length,4);
});

test('manifest hash audit remains private, supports scoped retries and does not authorize removal',async()=>{
 const {handleMaxOwnerDiskInventory}=require('./max-owner-disk-inventory.cjs');
 const message={recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}};
 const database={rows:[{id:7,role:'super'}],prepare(){return {all:id=>id==='88111'?this.rows:[]};}};
 const replies=[],scopes=[];
 const opts={database,run:()=>assert.fail('ordinary inventory not needed'),runMedia:async scope=>{
  scopes.push(scope);return {state:'ok',result:{scope,at:0,groups:{products:{expected:1,expectedBytes:123,matched:1,matchedBytes:123,missing:0,mismatched:0,unconfirmed:0,unchecked:0}},bytesRead:123,complete:true,readOnly:true}};
 }};
 const reply=async(...args)=>replies.push(args);
 assert.equal((await handleMaxOwnerDiskInventory({...message,recipient:{chat_id:'88111',chat_type:'chat'}},'/diskplan media',reply,opts)).denied,true);
 assert.equal(scopes.length,0);
 await handleMaxOwnerDiskInventory(message,'/diskplan media',reply,opts);
 await handleMaxOwnerDiskInventory(message,'/diskplan media products',reply,opts);
 await handleMaxOwnerDiskInventory(message,'/diskplan media salons',reply,opts);
 assert.deepEqual(scopes,['all','products','salons']);
 assert.match(replies[0][1],/Совпали SHA-256: 1/);
 assert.match(replies[0][1],/не разрешает удалять/);
 assert.equal((await handleMaxOwnerDiskInventory(message,'/diskplan media',reply,{...opts,runMedia:async()=>{database.rows=[];return {state:'failed'};}})).denied,true);
 assert.equal(replies.length,3);
});
