'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {auditUploadReferences,collectCandidates,references,canonicalName,MAX_FILES}=require('./persistent-disk-upload-references.cjs');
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
