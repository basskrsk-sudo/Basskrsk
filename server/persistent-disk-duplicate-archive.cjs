'use strict';
// A single, explicitly invoked pilot: preserve every existing JPEG pathname.
// Archive one identical payload and all four names privately before any
// atomic hardlink replacement. Explicit removal is separately bound to
// the authenticated archive. No scan-driven deletion or automatic jobs.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {constants}=require('node:fs');
const {collectCandidates,workerRead}=require('./persistent-disk-upload-references.cjs');
const {existingCloud,PRIVATE_BUCKET}=require('./existing-cloud-storage.cjs');
const MAX_FILE=2*1024*1024,MAX_HEADER=8192,MAX_BODY=MAX_FILE+MAX_HEADER+64;
const MAGIC=Buffer.from('HMJA1'),IV=12,TAG=16;
const BASE='https://storage.yandexcloud.net/'+PRIVATE_BUCKET;
const sha=raw=>crypto.createHash('sha256').update(raw).digest('hex');
const hmac=(key,value)=>crypto.createHmac('sha256',key).update(value).digest();
const validName=name=>typeof name==='string'&&name.length>0&&name.length<=255&&name===path.basename(name)&&
 !/[\\/\x00-\x1f\x7f]/.test(name)&&/\.jpe?g$/i.test(name);
const mode=st=>st.mode&0o7777;
const inode=st=>st.dev+':'+st.ino;
const same=(a,b)=>a&&b&&b.isFile()&&!b.isSymbolicLink()&&a.dev===b.dev&&a.ino===b.ino&&
 a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs&&a.uid===b.uid&&a.gid===b.gid&&a.mode===b.mode&&a.nlink===b.nlink;
const sameDataStat=(a,b)=>a&&b&&b.isFile()&&!b.isSymbolicLink()&&a.dev===b.dev&&a.ino===b.ino&&
 a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.uid===b.uid&&a.gid===b.gid&&a.mode===b.mode;
function validateArchive(a){
 if(!a||!Buffer.isBuffer(a.raw)||a.raw.length<3||a.raw.length>MAX_FILE||
  a.raw[0]!==255||a.raw[1]!==216||a.raw[2]!==255||!Array.isArray(a.files)||a.files.length!==4||
  new Set(a.files.map(f=>f.name)).size!==4||!a.files.every(f=>validName(f.name)&&
   Number.isSafeInteger(f.mode)&&f.mode>=0&&f.mode<=0o777&&
   Number.isSafeInteger(f.uid)&&f.uid>=0&&f.uid<=0xffffffff&&
   Number.isSafeInteger(f.gid)&&f.gid>=0&&f.gid<=0xffffffff&&
   Number.isFinite(f.mtimeMs)&&f.mtimeMs>=0&&f.mtimeMs<=8640000000000000)||
  a.sha256!==sha(a.raw))throw Error('Invalid duplicate archive');
 return a;
}
function archiveConfig(master){
 if(!Buffer.isBuffer(master)||master.length!==32)throw Error('Missing recovery key');
 return {key:hmac(master,'hvostmarket JPEG archive encryption v1'),
  url:BASE+'/archive/v1/'+hmac(master,'hvostmarket four JPEG pilot v1').toString('hex')+'.bin'};
}
function pack(a,c){
 validateArchive(a);
 const header=Buffer.from(JSON.stringify({version:1,files:a.files,sha256:a.sha256,bytes:a.raw.length}));
 if(header.length>MAX_HEADER)throw Error('Archive metadata limit');
 const length=Buffer.alloc(4);length.writeUInt32BE(header.length);
 const clear=Buffer.concat([length,header,a.raw]),iv=crypto.randomBytes(IV);
 const cipher=crypto.createCipheriv('aes-256-gcm',c.key,iv);
 cipher.setAAD(MAGIC);
 const body=Buffer.concat([cipher.update(clear),cipher.final()]);
 return Buffer.concat([MAGIC,iv,cipher.getAuthTag(),body]);
}
function unpack(raw,c){
 if(!Buffer.isBuffer(raw)||raw.length<=MAGIC.length+IV+TAG+4||raw.length>MAX_BODY||
  !raw.subarray(0,MAGIC.length).equals(MAGIC))throw Error('Archive format');
 const decipher=crypto.createDecipheriv('aes-256-gcm',c.key,raw.subarray(MAGIC.length,MAGIC.length+IV));
 decipher.setAAD(MAGIC);
 decipher.setAuthTag(raw.subarray(MAGIC.length+IV,MAGIC.length+IV+TAG));
 const clear=Buffer.concat([decipher.update(raw.subarray(MAGIC.length+IV+TAG)),decipher.final()]);
 const len=clear.readUInt32BE(0);
 if(len<2||len>MAX_HEADER||4+len>=clear.length)throw Error('Archive metadata');
 const h=JSON.parse(clear.subarray(4,4+len).toString('utf8')),bytes=clear.subarray(4+len);
 if(h?.version!==1||h.bytes!==bytes.length)throw Error('Archive version or size');
 return validateArchive({files:h.files,sha256:h.sha256,raw:bytes});
}
function matchesArchive(a,b){
 return a.sha256===b.sha256&&a.raw.equals(b.raw)&&
  a.files.every(f=>b.files.some(g=>g.name===f.name&&g.uid===f.uid&&g.gid===f.gid&&g.mode===f.mode));
}
async function cancel(r){try{await r?.body?.cancel();}catch{}}
async function boundedBody(r){
 let reader,done=false;
 try{
  if(r.status!==200||r.redirected||r.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/octet-stream')
   throw Error('Archive response');
  const length=r.headers.get('content-length');
  if(length!==null&&(!/^\d+$/.test(length)||Number(length)<1||Number(length)>MAX_BODY))throw Error('Archive response size');
  reader=r.body?.getReader();if(!reader)throw Error('Archive body missing');
  const out=Buffer.allocUnsafe(MAX_BODY);let n=0;
  for(;;){
   const next=await reader.read();
   if(next.done){done=true;break;}
   if(!next.value||n+next.value.byteLength>MAX_BODY)throw Error('Archive body limit');
   out.set(next.value,n);n+=next.value.byteLength;
  }
  if(length!==null&&n!==Number(length))throw Error('Archive response truncated');
  return out.subarray(0,n);
 }finally{if(reader){if(!done)try{await reader.cancel();}catch{}reader.releaseLock();}else await cancel(r);}
}
function createArchiveStore({shared=existingCloud,env=process.env,fetchImpl=(...a)=>globalThis.fetch(...a)}={}){
 function available(){return shared.enabled(env)&&shared.expenseKeyBackedUp(env);}
 async function session(live,signal){
  if(!available()||!live())return null;
  const c=archiveConfig(shared.expenseMaster(env)),token=await shared.token(env);
  if(!token||!available()||!live())return null;
  return {c,token,options:{redirect:'error',credentials:'omit',cache:'no-store',signal}};
 }
 async function denied(url,s,allowed,live){
  if(!live()||!available())return false;
  const r=await fetchImpl(url,{...s.options,method:'GET'});
  const ok=!r.redirected&&allowed.includes(r.status);await cancel(r);return ok;
 }
 async function readWith(s,live){
  if(!await denied(BASE+'?list-type=2&max-keys=1',s,[401,403],live)||!live())return {state:'unconfirmed'};
  const r=await fetchImpl(s.c.url,{...s.options,method:'GET',headers:{Authorization:'Bearer '+s.token}});
  if(r.status===404&&!r.redirected){await cancel(r);return {state:'absent'};}
  const archive=unpack(await boundedBody(r),s.c);
  if(!await denied(s.c.url,s,[401,403,404],live)||!live())return {state:'unconfirmed'};
  return {state:'verified',archive};
 }
 return {
  available,
  async read(live,signal){
   try{const s=await session(live,signal);return s?await readWith(s,live):{state:'key_pending'};}
   catch{return {state:'unconfirmed'};}
  },
  async ensure(archive,live,signal){
   try{
    validateArchive(archive);
    const s=await session(live,signal);if(!s)return {state:'key_pending'};
    const prior=await readWith(s,live);
    if(prior.state==='verified')return matchesArchive(prior.archive,archive)?prior:{state:'conflict'};
    if(prior.state!=='absent'||!live()||!available())return {state:'unconfirmed'};
    const body=pack(archive,s.c);
    const r=await fetchImpl(s.c.url,{...s.options,method:'PUT',body,headers:{
     Authorization:'Bearer '+s.token,'Content-Type':'application/octet-stream','Cache-Control':'private, no-store',
     'Content-MD5':crypto.createHash('md5').update(body).digest('base64'),'If-None-Match':'*'}});
    const accepted=!r.redirected&&[200,201,412].includes(r.status);await cancel(r);
    if(!accepted||!live())return {state:'unconfirmed'};
    const restored=await readWith(s,live);
    return restored.state==='verified'&&matchesArchive(restored.archive,archive)?restored:{state:'unconfirmed'};
   }catch{return {state:'unconfirmed'};}
  }
 };
}
async function safeDirectory(root){
 if(!path.isAbsolute(root)||root===path.parse(root).root)throw Error('Unsafe root');
 const a=await fs.lstat(root),dir=path.join(root,'uploads'),b=await fs.lstat(dir);
 if(!a.isDirectory()||a.isSymbolicLink()||!b.isDirectory()||b.isSymbolicLink())throw Error('Unsafe directory');
 return dir;
}
async function readFile(dir,name,live,expected){
 if(!validName(name)||!live())throw Error('File not admitted');
 const p=path.join(dir,name),h=await fs.open(p,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const a=await h.stat();
  if(!a.isFile()||a.size<3||a.size>MAX_FILE||(expected!==undefined&&a.size!==expected))throw Error('File size');
  const raw=Buffer.allocUnsafe(a.size);let n=0;
  while(n<a.size){
   if(!live())throw Error('Guard closed');
   const {bytesRead}=await h.read(raw,n,Math.min(65536,a.size-n),n);
   if(bytesRead<=0)throw Error('Short read');n+=bytesRead;
  }
  if(!same(a,await h.stat())||!same(a,await fs.lstat(p)))throw Error('File changed');
  return {raw,stat:a};
 }finally{await h.close();}
}
function allocated(stats){
 const unique=new Map(stats.map(s=>[inode(s),s]));
 if([...unique.values()].some(s=>!Number.isSafeInteger(s.blocks)||s.blocks<0))return null;
 return [...unique.values()].reduce((n,s)=>n+s.blocks*512,0);
}
async function selectGroup(root,source,live,{collect=collectCandidates,read=workerRead}={}){
 const meta=await collect(root,{allow:live});
 if(!live()||meta.blocked||meta.limited||meta.skipped||meta.errors)return null;
 const jpg=meta.files.filter(f=>f.format==='JPEG');
 if(jpg.length!==4||jpg.some(f=>!validName(f.name)||f.bytes!==jpg[0].bytes||f.bytes<3||f.bytes>MAX_FILE))return null;
 const references=await read(source,jpg,root);
 if(!live()||!references.complete||references.tablesRead!==6||references.snapshotState!=='checked'||
  references.items.length!==4||references.items.some(f=>Object.keys(f.refs).length))return null;
 const dir=await safeDirectory(root),entries=[];let raw=null,digest=null;
 for(const f of jpg){
  const current=await readFile(dir,f.name,live,f.bytes),d=sha(current.raw);
  if(!raw){raw=current.raw;digest=d;}else if(d!==digest||!current.raw.equals(raw))return null;
  entries.push({name:f.name,stat:current.stat});
 }
 if(!live())return null;
 // Hardlinking is allowed only for compatible owner/permissions. No
 // unobserved aliases, directories, symlinks or special permission bits.
 const groups=new Map();
 for(const e of entries){const k=inode(e.stat);groups.set(k,(groups.get(k)||0)+1);}
 const first=entries[0].stat;
 if(entries.some(e=>mode(e.stat)>0o777||mode(e.stat)!==mode(first)||e.stat.uid!==first.uid||e.stat.gid!==first.gid||
  e.stat.nlink!==groups.get(inode(e.stat)))||[...groups.values()].filter(n=>n>1).length>1)return null;
 entries.sort((a,b)=>b.stat.nlink-a.stat.nlink||b.stat.mtimeMs-a.stat.mtimeMs||a.name.localeCompare(b.name,'en'));
 const archive=validateArchive({raw,sha256:digest,files:entries.map(e=>({name:e.name,mode:mode(e.stat),uid:e.stat.uid,
  gid:e.stat.gid,mtimeMs:e.stat.mtimeMs})).sort((a,b)=>a.name.localeCompare(b.name,'en'))});
 return {dir,entries,archive};
}
async function linkCopies(group,live,{io=fs}={}){
 const {dir,entries}=group,source=entries[0],sourcePath=path.join(dir,source.name);
 const result={state:'ok',linked:0,files:entries.length,logicalSavedBytes:0,allocatedBefore:allocated(entries.map(e=>e.stat)),allocatedAfter:null};
 let expected=source.stat;
 try{
  // Fail closed on any mutation since verification/archiving.
  for(const entry of entries){
   if(!live()||!same(entry.stat,await io.lstat(path.join(dir,entry.name))))throw Error('Changed group');
  }
  for(const entry of entries.slice(1)){
   if(inode(entry.stat)===inode(expected))continue;
   if(!live())throw Error('Guard closed');
   const target=path.join(dir,entry.name),tmp=path.join(dir,'tmp-upload-'+crypto.randomUUID()+'.jpg');
   let created=false;
   try{
    if(!same(expected,await io.lstat(sourcePath))||!same(entry.stat,await io.lstat(target)))throw Error('Changed file');
    await io.link(sourcePath,tmp);created=true;
    const after=await io.lstat(sourcePath),stage=await io.lstat(tmp);
    if(!live()||!sameDataStat(expected,after)||after.nlink!==expected.nlink+1||!same(after,stage)||
     !same(entry.stat,await io.lstat(target)))throw Error('Changed link');
    // Atomic pathname replacement: the original name never disappears.
    await io.rename(tmp,target);created=false;result.linked++;result.logicalSavedBytes+=entry.stat.size;
    expected=await io.lstat(sourcePath);
    if(!sameDataStat(after,expected)||!same(expected,await io.lstat(target)))throw Error('Link unconfirmed');
   }finally{if(created)try{await io.unlink(tmp);}catch{result.state='partial';}}
  }
  const stats=[];
  for(const entry of entries){const st=await io.lstat(path.join(dir,entry.name));
   if(!sameDataStat(expected,st))throw Error('Link unconfirmed');stats.push(st);}
  result.allocatedAfter=allocated(stats);
  if(result.linked===0&&result.state==='ok')result.state='already';
 }catch{result.state=result.linked?'partial':'not_compacted';}
 return result;
}
async function restoreCopies(root,archive,live){
 validateArchive(archive);
 const dir=await safeDirectory(root),result={state:'ok',restored:0,files:archive.files.length};
 const entries=[];
 try{
  // Do not overwrite any changed file, even if a different archived name
  // is missing. Verify all existing originals before writing any file.
  for(const f of archive.files){
   if(!live())throw Error('Guard closed');
   let current=null;
   try{current=await readFile(dir,f.name,live);}
   catch(error){if(error.code!=='ENOENT')throw error;}
   if(current&&!current.raw.equals(archive.raw))return {...result,state:'conflict'};
   entries.push({f,stat:current?.stat||null});
  }
  for(const {f,stat} of entries){
   if(!live())throw Error('Guard closed');
   const target=path.join(dir,f.name);
   let current=null;try{current=await fs.lstat(target);}catch(error){if(error.code!=='ENOENT')throw error;}
   if(stat){
    // Earlier restorations can reduce a shared inode's link count/ctime.
    if(!sameDataStat(stat,current))throw Error('Changed file');
    if(current.nlink===1&&mode(current)===f.mode&&current.uid===f.uid&&current.gid===f.gid&&Math.abs(current.mtimeMs-f.mtimeMs)<2)continue;
   }else if(current)throw Error('Path appeared');
   const tmp=path.join(dir,'tmp-upload-'+crypto.randomUUID()+'.jpg');let created=false,h;
   try{
    h=await fs.open(tmp,'wx',0o600);created=true;
    await h.writeFile(archive.raw);
    const attrs=await h.stat();
    if(attrs.uid!==f.uid||attrs.gid!==f.gid)await h.chown(f.uid,f.gid);
    await h.chmod(f.mode);await h.utimes(new Date(f.mtimeMs),new Date(f.mtimeMs));await h.sync();await h.close();h=null;
    if(!live())throw Error('Guard closed');
    if(current){
     if(!same(current,await fs.lstat(target)))throw Error('Changed file');
     await fs.rename(tmp,target);created=false;
    }else{
     // Exclusive atomic creation, never overwrite a newly appeared name.
     await fs.link(tmp,target);
    }
    result.restored++;
   }finally{if(h)await h.close().catch(()=>{});if(created)await fs.unlink(tmp).catch(()=>{});}
  }
  if(result.restored===0)result.state='already';
 }catch{result.state=result.restored?'partial':'not_restored';}
 return result;
}
// Bind the explicit removal request to the exact authenticated archive,
// not to whichever duplicate group happens to exist on a later scan.
// Only the short confirmation code is returned to the owner.
function removalCode(archive){
 validateArchive(archive);
 const files=[...archive.files].sort((a,b)=>a.name.localeCompare(b.name,'en'));
 return crypto.createHash('sha256').update('hvostmarket archived JPEG removal v1\0')
  .update(JSON.stringify({sha256:archive.sha256,files})).digest('hex').slice(0,24);
}
async function proveLocalRecovery(dir,archive,live){
 // Check the real uploads filesystem before removing anything. Use a
 // private temporary directory on that filesystem, one sample only.
 // This exercises exclusive creation, permissions, timestamp and the
 // same atomic link path that restoreCopies uses for missing names.
 if(!live())return false;
 let probe=null,handle=null,ok=false;
 try{
  probe=await fs.mkdtemp(path.join(dir,'.jpeg-recovery-'));
  const stage=path.join(probe,'stage.jpg'),target=path.join(probe,'restored.jpg');
  if(!live())throw Error('Guard closed');
  handle=await fs.open(stage,'wx',0o600);
  await handle.writeFile(archive.raw);
  const a=archive.files[0],st=await handle.stat();
  if(st.uid!==a.uid||st.gid!==a.gid)await handle.chown(a.uid,a.gid);
  await handle.chmod(a.mode);
  await handle.utimes(new Date(a.mtimeMs),new Date(a.mtimeMs));
  await handle.sync();await handle.close();handle=null;
  if(!live())throw Error('Guard closed');
  await fs.link(stage,target);
  const recovered=await readFile(probe,'restored.jpg',live,archive.raw.length);
  ok=recovered.raw.equals(archive.raw)&&mode(recovered.stat)===a.mode&&
    recovered.stat.uid===a.uid&&recovered.stat.gid===a.gid&&Math.abs(recovered.stat.mtimeMs-a.mtimeMs)<2;
 }catch{ok=false;}
 finally{
  if(handle)await handle.close().catch(()=>{ok=false;});
  // Only remove the two files created by this probe, never user paths.
  if(probe){
   for(const name of ['stage.jpg','restored.jpg'])try{await fs.unlink(path.join(probe,name));}catch(e){if(e.code!=='ENOENT')ok=false;}
   try{await fs.rmdir(probe);}catch{ok=false;}
  }
 }
 return ok&&live();
}
async function purgeArchivedCopies(root,source,archive,live,{read=workerRead,prove=proveLocalRecovery,io=fs}={}){
 validateArchive(archive);
 const dir=await safeDirectory(root);
 const result={state:'not_removed',removed:0,alreadyAbsent:0,files:4,logicalRemovedBytes:0,allocatedBefore:null,allocatedAfter:null};
 const candidates=archive.files.map(f=>({name:f.name,bytes:archive.raw.length,format:'JPEG'}));
 const entries=[];
 try{
  // Recheck the archived names themselves, even after a partial removal.
  // Never discover a replacement group or remove an unrelated upload.
  const refs=await read(source,candidates,root);
  if(!live()||!refs.complete||refs.tablesRead!==6||refs.snapshotState!=='checked'||
     refs.items.length!==4||refs.items.some(f=>Object.keys(f.refs).length))
   return {...result,state:'references_changed'};
  for(const f of archive.files){
   if(!live())return result;
   let current=null;
   try{current=await readFile(dir,f.name,live,archive.raw.length);}
   catch(error){if(error.code!=='ENOENT')throw error;}
   if(!current){result.alreadyAbsent++;continue;}
   if(!current.raw.equals(archive.raw)||mode(current.stat)!==f.mode||current.stat.uid!==f.uid||current.stat.gid!==f.gid)
    return {...result,state:'conflict'};
   entries.push({name:f.name,stat:current.stat});
  }
  if(!entries.length)return {...result,state:'already_removed',allocatedBefore:0,allocatedAfter:0};
  const counts=new Map();
  for(const e of entries){const k=inode(e.stat);counts.set(k,(counts.get(k)||0)+1);}
  if(entries.some(e=>e.stat.nlink!==counts.get(inode(e.stat))))return {...result,state:'conflict'};
  result.allocatedBefore=allocated(entries.map(e=>e.stat));
  if(!await prove(dir,archive,live))return {...result,state:'recovery_unconfirmed'};
  // A second reference check after the filesystem recovery probe, and
  // a fresh stat for every path before any original is unlinked.
  const currentRefs=await read(source,candidates,root);
  if(!live()||!currentRefs.complete||currentRefs.tablesRead!==6||currentRefs.snapshotState!=='checked'||
     currentRefs.items.length!==4||currentRefs.items.some(f=>Object.keys(f.refs).length))
   return {...result,state:'references_changed'};
  for(const e of entries)if(!live()||!same(e.stat,await io.lstat(path.join(dir,e.name))))return {...result,state:'conflict'};
  const remaining=[...entries];
  for(const e of entries){
   if(!live())throw Error('Guard closed');
   const target=path.join(dir,e.name),st=await io.lstat(target);
   const count=counts.get(inode(e.stat));
   if(!sameDataStat(e.stat,st)||st.nlink!==count|| (count===e.stat.nlink&&!same(e.stat,st)))
    throw Error('File changed');
   if(!live())throw Error('Guard closed');
   await io.unlink(target);
   result.removed++;result.logicalRemovedBytes+=e.stat.size;
   counts.set(inode(e.stat),count-1);
   remaining.splice(remaining.indexOf(e),1);
   // A concurrent replacement is never deleted by a retry unless it
   // independently matches the archived identity and all checks again.
   try{await io.lstat(target);throw Error('Path reappeared');}catch(error){if(error.code!=='ENOENT')throw error;}
  }
  // Confirm all four exact archived paths are now absent.
  for(const f of archive.files){
   try{await io.lstat(path.join(dir,f.name));throw Error('Path reappeared');}catch(error){if(error.code!=='ENOENT')throw error;}
  }
  result.allocatedAfter=0;result.state='removed';
 }catch{result.state=result.removed?'partial':'not_removed';}
 return result;
}

async function runDuplicateArchive(root,{action,code,source,authorize,allow,store=createArchiveStore(),select=selectGroup,purge=purgeArchivedCopies}={}){
 const signal=AbortSignal.timeout(25000);
 const live=()=>!signal.aborted&&allow()&&authorize();
 if(!live())return {state:'blocked'};
 if(!store.available())return {state:'key_pending'};
 try{
  if(action==='verify'){
   const found=await store.read(live,signal);
   return found.state==='verified'?{state:'verified',files:found.archive.files.length,bytes:found.archive.raw.length}: {state:found.state};
  }
  if(action==='restore'){
   const found=await store.read(live,signal);
   if(found.state!=='verified')return {state:found.state};
   return {...await restoreCopies(root,found.archive,live),archiveVerified:true};
  }
  if(action==='remove'){
   if(typeof code!=='string'||!(/^[a-f0-9]{24}$/).test(code))return {state:'code_mismatch'};
   const found=await store.read(live,signal);
   if(found.state!=='verified')return {state:found.state};
   if(code!==removalCode(found.archive))return {state:'code_mismatch'};
   if(!live())return {state:'blocked',archiveVerified:true};
   return {...await purge(root,source,found.archive,live),archiveVerified:true};
  }
  if(action!=='compact'&&action!=='archive')return {state:'invalid'};
  const group=await select(root,source,live);
  if(!group||!live())return {state:'group_unconfirmed'};
  const found=await store.ensure(group.archive,live,signal);
  if(found.state!=='verified'||!matchesArchive(found.archive,group.archive))return {state:found.state==='verified'?'conflict':found.state};
  if(!live())return {state:'blocked',archiveVerified:true};
  if(action==='archive')return {state:'archived',archiveVerified:true,files:4,bytes:found.archive.raw.length,code:removalCode(found.archive)};
  return {...await linkCopies(group,live),archiveVerified:true};
 }catch{return {state:'unconfirmed'};}
}
module.exports={archiveConfig,pack,unpack,matchesArchive,createArchiveStore,selectGroup,linkCopies,restoreCopies,removalCode,proveLocalRecovery,purgeArchivedCopies,runDuplicateArchive};
