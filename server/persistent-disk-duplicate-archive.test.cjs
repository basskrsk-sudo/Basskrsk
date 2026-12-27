'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {archiveConfig,pack,unpack,createArchiveStore,selectGroup,linkCopies,restoreCopies,purgeArchivedCopies,runDuplicateArchive}=require('./persistent-disk-duplicate-archive.cjs');
const raw=Buffer.concat([Buffer.from([255,216,255]),Buffer.alloc(8000,7)]);
const digest=crypto.createHash('sha256').update(raw).digest('hex'),master=Buffer.alloc(32,42),live=()=>true;
async function fixture(t){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'hm-archive-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const dir=path.join(root,'uploads');await fs.mkdir(dir);
 const names=['one.jpg','two.jpeg','three.jpg','four.jpg'];
 for(const [i,name] of names.entries()){
  const p=path.join(dir,name);await fs.writeFile(p,raw,{mode:0o600});
  await fs.utimes(p,new Date(1700000000000+i*10000),new Date(1700000000000+i*10000));
 }
 const options={collect:async()=>({files:names.map(name=>({name,bytes:raw.length,format:'JPEG'})),visited:4,errors:0,skipped:0}),
  read:async()=>({complete:true,tablesRead:6,snapshotState:'checked',items:names.map(()=>({refs:{}}))})};
 const select=(r,s,allow)=>selectGroup(r,s,allow,options);
 return {root,dir,names,options,select};
}
function cloud({keyReady=true,anonymous=403,corrupt=false,putStatus=200}={}){
 let saved=null;const calls=[];
 const shared={enabled:()=>true,expenseKeyBackedUp:()=>keyReady,expenseMaster:()=>master,token:async()=> 'test-token'};
 const fetchImpl=async(url,opt)=>{
  calls.push({url,method:opt.method,auth:!!opt.headers?.Authorization});
  assert.equal(opt.redirect,'error');
  if(url.endsWith('?list-type=2&max-keys=1')){assert.equal(opt.headers?.Authorization,undefined);return new Response(null,{status:anonymous});}
  assert.equal(url,archiveConfig(master).url);
  if(!opt.headers?.Authorization)return new Response(null,{status:anonymous});
  if(opt.method==='PUT'){
   assert.equal(opt.headers['If-None-Match'],'*');
   assert.doesNotMatch(opt.body.toString(),/one\.jpg|two\.jpeg/);
   if(putStatus===200&&!saved)saved=Buffer.from(opt.body);
   return new Response(null,{status:saved&&putStatus===200?200:putStatus});
  }
  if(!saved)return new Response(null,{status:404});
  const body=Buffer.from(saved);if(corrupt)body[body.length-1]^=1;
  return new Response(body,{headers:{'Content-Type':'application/octet-stream','Content-Length':String(body.length)}});
 };
 return {calls,store:createArchiveStore({shared,fetchImpl,env:{}})};
}
const stats=async f=>Promise.all(f.names.map(n=>fs.stat(path.join(f.dir,n))));
test('archive preserves encrypted exact filenames and data and rejects wrong key or tampering',async t=>{
 const f=await fixture(t),g=await f.select(f.root,'unused',live),c=archiveConfig(master);
 const sealed=pack(g.archive,c);
 assert.doesNotMatch(sealed.toString(),/one\.jpg|three\.jpg/);
 assert.equal(unpack(sealed,c).sha256,digest);assert.deepEqual(unpack(sealed,c).files,g.archive.files);
 const broken=Buffer.from(sealed);broken[broken.length-1]^=1;
 assert.throws(()=>unpack(broken,c));assert.throws(()=>unpack(sealed,archiveConfig(Buffer.alloc(32,1))));
});
test('copy is denied until backed-up key, closed bucket and successful authenticated readback',async t=>{
 const f=await fixture(t),g=await f.select(f.root,'unused',live);
 for(const opts of [{keyReady:false},{anonymous:200},{corrupt:true},{putStatus:503}]){
  const c=cloud(opts),r=await runDuplicateArchive(f.root,{action:'compact',source:'unused',authorize:live,allow:live,store:c.store,select:f.select});
  assert.notEqual(r.archiveVerified,true);
  assert.equal(new Set((await stats(f)).map(s=>s.ino)).size,4);
  if(opts.keyReady===false)assert.equal(c.calls.length,0);
 }
 const c=cloud(),r=await c.store.ensure(g.archive,live,AbortSignal.timeout(5000));
 assert.equal(r.state,'verified');assert.equal(r.archive.sha256,digest);
 assert.equal(c.calls.filter(x=>x.method==='PUT').length,1);
 assert.equal((await c.store.ensure(g.archive,live,AbortSignal.timeout(5000))).state,'verified');
 assert.equal(c.calls.filter(x=>x.method==='PUT').length,1);
});
test('verified archive then atomic hardlinks preserve every name; repeat is idempotent and rollback restores independent files',async t=>{
 const f=await fixture(t),c=cloud(),initial=await stats(f);
 const options={source:'unused',authorize:live,allow:live,store:c.store,select:f.select};
 const r=await runDuplicateArchive(f.root,{...options,action:'compact'});
 assert.equal(r.state,'ok');assert.equal(r.archiveVerified,true);assert.equal(r.linked,3);assert.equal(r.logicalSavedBytes,3*raw.length);
 assert.equal(new Set((await stats(f)).map(s=>s.ino)).size,1);
 for(const n of f.names)assert.deepEqual(await fs.readFile(path.join(f.dir,n)),raw);
 assert.equal((await runDuplicateArchive(f.root,{...options,action:'compact'})).state,'already');
 assert.equal(c.calls.filter(x=>x.method==='PUT').length,1);
 assert.equal((await runDuplicateArchive(f.root,{...options,action:'verify'})).state,'verified');
 const restore=await runDuplicateArchive(f.root,{...options,action:'restore'});
 assert.equal(restore.state,'ok');assert.equal(new Set((await stats(f)).map(s=>s.ino)).size,4);
 for(const [i,n] of f.names.entries()){
  assert.deepEqual(await fs.readFile(path.join(f.dir,n)),raw);
  assert.ok(Math.abs((await fs.stat(path.join(f.dir,n))).mtimeMs-initial[i].mtimeMs)<2);
 }
 assert.equal((await runDuplicateArchive(f.root,{...options,action:'restore'})).state,'already');
});
test('changed or referenced file prevents compaction; changed restore target is not overwritten',async t=>{
 const f=await fixture(t),c=cloud();
 const options={...f.options,read:async()=>({complete:true,tablesRead:6,snapshotState:'checked',items:[{refs:{salonOther:1}},{refs:{}},{refs:{}},{refs:{}}]})};
 assert.equal(await selectGroup(f.root,'unused',live,options),null);
 const group=await f.select(f.root,'unused',live);
 assert.ok(group);
 const p=path.join(f.dir,'one.jpg');await fs.writeFile(p,Buffer.alloc(raw.length,3));
 assert.equal((await linkCopies(group,live)).state,'not_compacted');
 assert.equal((await restoreCopies(f.root,group.archive,live)).state,'conflict');
 assert.deepEqual(await fs.readFile(p),Buffer.alloc(raw.length,3));
 assert.equal(c.calls.length,0);
});
test('unsupported link or permission mismatch fails closed with no original path removed',async t=>{
 const f=await fixture(t),g=await f.select(f.root,'unused',live);
 const r=await linkCopies(g,live,{io:{...fs,link:async()=>{throw Error('not supported');}}});
 assert.equal(r.state,'not_compacted');assert.equal(r.linked,0);
 assert.equal(new Set((await stats(f)).map(s=>s.ino)).size,4);
 for(const n of f.names)assert.deepEqual(await fs.readFile(path.join(f.dir,n)),raw);
 await fs.chmod(path.join(f.dir,'one.jpg'),0o644);
 assert.equal(await f.select(f.root,'unused',live),null);
});
test('restore can recreate an absent archived path without replacing different files',async t=>{
 const f=await fixture(t),g=await f.select(f.root,'unused',live);
 await fs.unlink(path.join(f.dir,'one.jpg'));
 const r=await restoreCopies(f.root,g.archive,live);
 assert.equal(r.state,'ok');assert.equal(r.restored,1);
 assert.deepEqual(await fs.readFile(path.join(f.dir,'one.jpg')),raw);
});

test('archive-only command leaves all files, returns identity-bound code; remove verifies cloud and proves actual local recovery',async t=>{
 const f=await fixture(t),c=cloud(),options={source:'unused',authorize:live,allow:live,store:c.store,select:f.select,
  purge:(root,source,archive,allow)=>purgeArchivedCopies(root,source,archive,allow,{read:f.options.read})};
 const stage=await runDuplicateArchive(f.root,{...options,action:'archive'});
 assert.equal(stage.state,'archived');assert.equal(stage.archiveVerified,true);assert.match(stage.code,/^[a-f0-9]{24}$/);
 assert.equal(new Set((await stats(f)).map(s=>s.ino)).size,4);
 const wrong=await runDuplicateArchive(f.root,{...options,action:'remove',code:'0'.repeat(24)});
 assert.equal(wrong.state,'code_mismatch');assert.equal((await stats(f)).length,4);
 const remove=await runDuplicateArchive(f.root,{...options,action:'remove',code:stage.code});
 assert.equal(remove.state,'removed');assert.equal(remove.archiveVerified,true);assert.equal(remove.removed,4);
 assert.equal(remove.logicalRemovedBytes,4*raw.length);
 assert.deepEqual(await fs.readdir(f.dir),[]);
 assert.equal((await runDuplicateArchive(f.root,{...options,action:'remove',code:stage.code})).state,'already_removed');
 const recovered=await runDuplicateArchive(f.root,{...options,action:'restore'});
 assert.equal(recovered.state,'ok');assert.equal(recovered.restored,4);
 for(const name of f.names)assert.deepEqual(await fs.readFile(path.join(f.dir,name)),raw);
 assert.equal(new Set((await stats(f)).map(s=>s.ino)).size,4);
});
test('removal fails closed on changed references, failed recovery probe or changed content',async t=>{
 const f=await fixture(t),g=await f.select(f.root,'unused',live);
 const read=f.options.read;
 for(const options of [
  {read:async()=>({complete:true,tablesRead:6,snapshotState:'checked',items:[{refs:{salonOther:1}},{refs:{}},{refs:{}},{refs:{}}]}),prove:()=>assert.fail('must not probe')},
  {read,prove:async()=>false},
 ]){
  const r=await purgeArchivedCopies(f.root,'unused',g.archive,live,options);
  assert.equal(r.removed,0);assert.equal((await stats(f)).length,4);
 }
 await fs.writeFile(path.join(f.dir,f.names[2]),Buffer.alloc(raw.length,2));
 const changed=await purgeArchivedCopies(f.root,'unused',g.archive,live,{read,prove:()=>assert.fail('must not probe')});
 assert.equal(changed.removed,0);assert.equal(changed.state,'conflict');
 assert.equal((await stats(f)).length,4);
});
test('partial removal can resume only by the same archive; unrelated files survive',async t=>{
 const f=await fixture(t),g=await f.select(f.root,'unused',live),read=f.options.read;
 await fs.writeFile(path.join(f.dir,'unrelated.jpg'),raw);
 let removed=0;
 const partial=await purgeArchivedCopies(f.root,'unused',g.archive,live,{read,prove:async()=>true,
  io:{...fs,unlink:async p=>{if(removed++)throw Error('I/O');return fs.unlink(p);}}});
 assert.equal(partial.state,'partial');assert.equal(partial.removed,1);
 const resumed=await purgeArchivedCopies(f.root,'unused',g.archive,live,{read,prove:async()=>true});
 assert.equal(resumed.state,'removed');assert.equal(resumed.removed,3);assert.equal(resumed.alreadyAbsent,1);
 assert.deepEqual(await fs.readdir(f.dir),['unrelated.jpg']);
});
test('new removal command is owner-only and requires exact archive code',async()=>{
 const {handleMaxOwnerDiskInventory}=require('./max-owner-disk-inventory.cjs');
 const message={recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}};
 const database={rows:[{id:7,role:'super'}],prepare(){return {all:id=>id==='88111'?this.rows:[]};}};
 const replies=[],reply=async(...args)=>replies.push(args),calls=[];
 const code='a'.repeat(24);
 const compact=async(action,authorize,provided)=>{assert.equal(authorize(),true);calls.push([action,provided]);return {state:'archived',code,archiveVerified:true};};
 const options={database,compact};
 assert.equal((await handleMaxOwnerDiskInventory({...message,recipient:{chat_id:'88111',chat_type:'chat'}},'/diskplan archive remove '+code,reply,options)).denied,true);
 await handleMaxOwnerDiskInventory(message,'/diskplan archive',reply,options);
 assert.deepEqual(calls,[['archive',undefined]]);
 assert.match(replies[0][1],new RegExp('/diskplan archive remove '+code));
 await handleMaxOwnerDiskInventory(message,'/diskplan archive remove',reply,options);
 assert.equal(calls.length,1);
 await handleMaxOwnerDiskInventory(message,'/diskplan archive remove '+code,reply,options);
 assert.deepEqual(calls[1],['remove',code]);
 database.rows=[];
 assert.equal((await handleMaxOwnerDiskInventory(message,'/diskplan archive remove '+code,reply,options)).denied,true);
 assert.equal(calls.length,2);
});
