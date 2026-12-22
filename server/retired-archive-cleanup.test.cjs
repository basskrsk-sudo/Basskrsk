'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {createArchiveCleanup,archiveName,MAX_FILES}=require('./retired-archive-cleanup.cjs');
const {handleMaxOwnerArchiveCleanup}=require('./max-owner-archive-cleanup.cjs');
const owner={adminId:'7',chatId:'88111',userId:'99111'};
const auth=()=>true;
const gd='weekly-gd-2026-11-02_2026-11-08';
async function fixture(t){
  // realpath accommodates platforms where the OS temp directory is an alias.
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'hm-archive-clean-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const reports=path.join(root,'reports');await fs.mkdir(reports);
  const put=(name,data='report')=>fs.writeFile(path.join(reports,name),data);
  return {root,reports,put};
}
test('exact archive names only, preview never deletes; confirm protects all unrelated data',async t=>{
  const {root,reports,put}=await fixture(t);
  const pdf=gd+'.pdf',xls=gd+'-cloud-0123456789abcdef.xls';
  await put(pdf,'12345');await put(xls,'abc');
  await put('payout.pdf');await put('notes.xls');await put(gd+'.pdf\n');
  await fs.writeFile(path.join(root,'taiga.db'),'db');await fs.writeFile(path.join(root,'taiga.db-wal'),'wal');
  await fs.mkdir(path.join(root,'expense-documents'));await fs.writeFile(path.join(root,'expense-documents',pdf),'invoice');
  await fs.mkdir(path.join(reports,'nested'));await fs.writeFile(path.join(reports,'nested',pdf),'nested');
  await fs.symlink(path.join(root,'taiga.db'),path.join(reports,gd+'-cloud-aaaaaaaaaaaaaaaa.pdf'));
  await fs.link(path.join(root,'taiga.db'),path.join(reports,gd+'-cloud-bbbbbbbbbbbbbbbb.xls'));
  assert.equal(archiveName(gd+'.pdf\n'),false);
  assert.equal(archiveName('../'+pdf),false);
  const tool=createArchiveCleanup({root,allow:auth});
  const p=await tool.preview(owner,auth);
  assert.equal(p.state,'planned');assert.equal(p.count,2);assert.equal(p.bytes,8);
  assert.equal(await fs.readFile(path.join(reports,pdf),'utf8'),'12345');
  const d=await tool.confirm(owner,p.token,auth);
  assert.deepEqual(d,{state:'finished',planned:2,deleted:2,bytes:8,skipped:0,remaining:0,reason:null});
  await assert.rejects(fs.stat(path.join(reports,pdf)),{code:'ENOENT'});
  await assert.rejects(fs.stat(path.join(reports,xls)),{code:'ENOENT'});
  for(const name of ['payout.pdf','notes.xls',gd+'.pdf\n','nested/'+pdf,gd+'-cloud-aaaaaaaaaaaaaaaa.pdf',gd+'-cloud-bbbbbbbbbbbbbbbb.xls'])await fs.lstat(path.join(reports,name));
  assert.equal(await fs.readFile(path.join(root,'taiga.db'),'utf8'),'db');
  assert.equal(await fs.readFile(path.join(root,'taiga.db-wal'),'utf8'),'wal');
  assert.equal(await fs.readFile(path.join(root,'expense-documents',pdf),'utf8'),'invoice');
  assert.equal((await tool.confirm(owner,p.token,auth)).state,'invalid');
});
test('confirmation binds owner, user, chat, expiry and immutable preview; no new files deleted',async t=>{
  const {root,reports,put}=await fixture(t);await put(gd+'.pdf','a');let now=100;
  const tool=createArchiveCleanup({root,allow:auth,now:()=>now});
  const p=await tool.preview(owner,auth);
  assert.equal((await tool.confirm({...owner,userId:'99112'},p.token,auth)).state,'invalid');
  assert.equal((await tool.confirm(owner,p.token,()=>false)).state,'denied');
  now+=300001;assert.equal((await tool.confirm(owner,p.token,auth)).state,'invalid');
  const q=await tool.preview(owner,auth);
  await put(gd+'.pdf','different');await put(gd+'.xls','new');
  const d=await tool.confirm(owner,q.token,auth);
  assert.equal(d.deleted,0);assert.equal(d.skipped,1);
  assert.equal(await fs.readFile(path.join(reports,gd+'.xls'),'utf8'),'new');
  assert.equal(await fs.readFile(path.join(reports,gd+'.pdf'),'utf8'),'different');
});
test('symlinked report directory and replaced directory are rejected',async t=>{
  const {root,reports,put}=await fixture(t);
  await put(gd+'.pdf');
  const tool=createArchiveCleanup({root,allow:auth});
  const p=await tool.preview(owner,auth);
  await fs.rename(reports,path.join(root,'old'));
  await fs.mkdir(reports);await put(gd+'.pdf');
  const d=await tool.confirm(owner,p.token,auth);
  assert.equal(d.reason,'changed');assert.equal(d.deleted,0);
  await fs.rm(reports,{recursive:true});await fs.symlink(path.join(root,'old'),reports);
  assert.deepEqual(await tool.preview(owner,auth),{state:'stopped',reason:'unsafe'});
  assert.equal(await fs.readFile(path.join(root,'old',gd+'.pdf'),'utf8'),'report');
});
test('batch limit, storage or permission loss stops new unlinks without automatic retry',async t=>{
  const {root,reports,put}=await fixture(t);
  for(let i=0;i<MAX_FILES+2;i++)await put(gd+'-cloud-'+String(i).padStart(16,'0')+'.pdf');
  let allowed=true,unlinks=0;
  const tool=createArchiveCleanup({root,allow:()=>allowed,io:{...fs,unlink:async file=>{
    await fs.unlink(file);unlinks++;allowed=false;
  }}});
  const p=await tool.preview(owner,auth);
  assert.equal(p.count,MAX_FILES);assert.equal(p.partial,true);
  allowed=false;assert.equal((await tool.confirm(owner,p.token,auth)).state,'blocked');
  allowed=true;const d=await tool.confirm(owner,p.token,auth);
  assert.equal(d.deleted,1);assert.equal(d.remaining,MAX_FILES-1);assert.equal(d.reason,'blocked');
  assert.equal(unlinks,1);assert.equal((await fs.readdir(reports)).length,MAX_FILES+1);
  allowed=true;assert.equal((await tool.confirm(owner,p.token,auth)).state,'invalid');
});
test('a timed-out native unlink keeps the slot until actual completion; no second unlink',async t=>{
  const {root,put}=await fixture(t);await put(gd+'.pdf');await put(gd+'.xls');
  let release,started;const began=new Promise(resolve=>{started=resolve;});
  const pending=new Promise(resolve=>{release=resolve;});
  let unlinks=0,clock=0;
  const tool=createArchiveCleanup({root,allow:auth,responseMs:100,clock:()=>clock,io:{...fs,unlink:async file=>{
    unlinks++;started();await pending;await fs.unlink(file);
  }}});
  const p=await tool.preview(owner,auth);assert.equal(p.state,'planned');
  const action=tool.confirm(owner,p.token,auth);await began;clock=5000;
  assert.equal((await action).state,'timeout');
  assert.equal(tool.status(owner).state,'busy');
  assert.equal((await tool.preview(owner,auth)).state,'busy');
  release();
  let result;
  for(let i=0;i<100;i++){result=tool.status(owner);if(result.state!=='busy')break;await new Promise(r=>setTimeout(r,5));}
  assert.equal(result.state,'finished');assert.equal(result.deleted,1);assert.equal(result.reason,'time');assert.equal(unlinks,1);
});
test('MAX private linked super-admin only; no file access for group or ordinary admin; revoke before reply',async()=>{
  const msg={recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}};
  const database={rows:[{id:7,role:'super'}],prepare(){return {all:id=>id==='88111'?this.rows:[]};}};
  const replies=[],reply=async(...x)=>replies.push(x);let calls=0;
  const cleanup={preview:async()=>{calls++;return {state:'empty'};},status:()=>({state:'no_status'})};
  const run=(m,command='/archivecleanup')=>handleMaxOwnerArchiveCleanup(m,command,reply,{database,cleanup});
  assert.equal((await run({...msg,recipient:{chat_id:'88111',chat_type:'chat'}})).denied,true);
  database.rows=[{id:7,role:'admin'}];assert.equal((await run(msg)).denied,true);
  assert.equal(calls,0);database.rows=[{id:7,role:'super'}];
  await run(msg);assert.equal(calls,1);assert.equal(replies.length,1);
  cleanup.preview=async()=>{database.rows=[];return {state:'empty'};};
  assert.equal((await run(msg)).denied,true);assert.equal(replies.length,1);
});
