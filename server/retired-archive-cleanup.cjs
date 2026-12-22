'use strict';
// Manual, bounded metadata/delete operation for retired weekly GD artifacts.
// No startup scan, recurring timer, DB access, new network call or arbitrary path.
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const {performance}=require('node:perf_hooks');
const FILE=/^weekly-gd-\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}(?:-cloud-[a-f0-9]{16})?\.(?:pdf|xls)$/;
const MAX_FILES=24,MAX_ENTRIES=300,PLAN_MS=5*60*1000;
const archiveName=name=>typeof name==='string'&&FILE.exec(name)?.[0]===name;
const stop=reason=>Object.assign(Error(reason),{cleanupReason:reason});
const reasonOf=e=>e?.cleanupReason||'io';
const equalOwner=(a,b)=>a&&b&&a.adminId===b.adminId&&a.chatId===b.chatId&&a.userId===b.userId;
const dirId=s=>[s.dev,s.ino].join(':');
const fingerprint=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.mode,s.nlink].join(':');
const eligible=(s,dev)=>s.isFile()&&!s.isSymbolicLink()&&s.nlink===1n&&s.dev===dev&&s.size>=0n&&s.size<=BigInt(Math.floor(Number.MAX_SAFE_INTEGER/MAX_FILES));
function createArchiveCleanup({root,allow,io=fs,now=Date.now,clock=()=>performance.now(),limitMs=4000,responseMs=5000,token=()=>crypto.randomBytes(12).toString('hex')}={}){
  if(typeof root!=='string'||!path.isAbsolute(root)||path.resolve(root)!==root||root===path.parse(root).root||typeof allow!=='function')throw Error('Invalid archive cleanup configuration');
  const directory=path.join(root,'reports');
  let active=null,plan=null,last=null;
  async function location(guard){
    guard();
    const base=await io.lstat(root,{bigint:true});guard();
    if(!base.isDirectory()||base.isSymbolicLink()||await io.realpath(root)!==root)throw stop('unsafe');
    guard();
    let dir;
    try{dir=await io.lstat(directory,{bigint:true});}
    catch(e){if(e.code==='ENOENT')return null;throw e;}
    guard();
    if(!dir.isDirectory()||dir.isSymbolicLink()||dir.dev!==base.dev||await io.realpath(directory)!==directory)throw stop('unsafe');
    guard();
    return {root:dirId(base),dir:dirId(dir),dev:dir.dev};
  }
  const sameLocation=(a,b)=>a&&b&&a.root===b.root&&a.dir===b.dir&&a.dev===b.dev;
  async function run(owner,authorize,work){
    if(active)return {state:'busy'};
    if(!authorize())return {state:'denied'};
    if(!allow())return {state:'blocked'};
    const marker={owner},deadline=clock()+limitMs;
    let expired=false;
    const guard=()=>{
      if(expired||clock()>=deadline)throw stop('time');
      if(!allow())throw stop('blocked');
    };
    active=marker;
    const job=Promise.resolve().then(()=>work(guard)).catch(e=>({state:'stopped',reason:reasonOf(e)})).then(result=>{
      last={owner,result};if(active===marker)active=null;return result;
    });
    let timer;
    try{return await Promise.race([job,new Promise(resolve=>{
      timer=setTimeout(()=>{expired=true;resolve({state:'timeout'});},responseMs);
    })]);}
    finally{clearTimeout(timer);}
  }
  async function preview(owner,authorize){
    if(active)return {state:'busy'};
    if(!authorize())return {state:'denied'};
    plan=null;
    return run(owner,authorize,async guard=>{
      const loc=await location(guard);
      if(!loc)return {state:'empty',checked:0,ignored:0};
      guard();
      const handle=await io.opendir(directory,{bufferSize:16});
      const files=[];let checked=0,ignored=0,bytes=0,partial=false;
      try{
        while(checked<MAX_ENTRIES&&files.length<MAX_FILES){
          guard();const entry=await handle.read();guard();
          if(!entry)break;
          checked++;
          if(!archiveName(entry.name)||!entry.isFile()||entry.isSymbolicLink()){ignored++;continue;}
          const s=await io.lstat(path.join(directory,entry.name),{bigint:true});guard();
          if(!eligible(s,loc.dev)){ignored++;continue;}
          files.push({name:entry.name,fingerprint:fingerprint(s),bytes:Number(s.size)});
          bytes+=Number(s.size);
        }
        partial=checked>=MAX_ENTRIES||files.length>=MAX_FILES;
      }finally{await handle.close();}
      guard();
      if(!authorize())throw stop('denied');
      if(!sameLocation(loc,await location(guard)))throw stop('changed');
      if(!authorize())throw stop('denied');
      if(!files.length)return {state:'empty',checked,ignored,partial};
      const value=token();
      if(typeof value!=='string'||!/^[a-f0-9]{24}$/.test(value))throw stop('unsafe');
      plan={owner,token:value,expires:now()+PLAN_MS,loc,files,bytes};
      return {state:'planned',token:value,count:files.length,bytes,checked,ignored,partial};
    });
  }
  async function confirm(owner,value,authorize){
    if(active)return {state:'busy'};
    if(!authorize())return {state:'denied'};
    if(!plan||!equalOwner(plan.owner,owner)||value!==plan.token||now()>=plan.expires)return {state:'invalid'};
    if(!allow())return {state:'blocked'};
    const approved=plan;plan=null; // Consume before first I/O; no retry.
    return run(owner,authorize,async guard=>{
      let deleted=0,bytes=0,skipped=0,reason=null;
      try{
        for(const file of approved.files){
          guard();
          if(!authorize())throw stop('denied');
          if(!archiveName(file.name)||!sameLocation(approved.loc,await location(guard)))throw stop('changed');
          const target=path.join(directory,file.name);
          guard();
          let s;
          try{s=await io.lstat(target,{bigint:true});}
          catch(e){if(e.code==='ENOENT'){skipped++;continue;}throw e;}
          if(!eligible(s,approved.loc.dev)||fingerprint(s)!==file.fingerprint){skipped++;continue;}
          guard();if(!authorize())throw stop('denied');
          // Recheck identity after asynchronous metadata reads, immediately before unlink.
          // There is no untrusted archive writer after retirement; never recurse or follow a link.
          try{await io.unlink(target);}
          catch(e){if(e.code==='ENOENT'){skipped++;continue;}throw e;}
          deleted++;bytes+=file.bytes;
        }
      }catch(e){reason=reasonOf(e);}
      return {state:'finished',planned:approved.files.length,deleted,bytes,skipped,remaining:approved.files.length-deleted-skipped,reason};
    });
  }
  function status(owner){
    if(active)return {state:'busy'};
    if(!last||!equalOwner(last.owner,owner))return {state:'no_status'};
    if(last.result.state==='planned'&&(!plan||now()>=plan.expires))return {state:'invalid'};
    return last.result;
  }
  return {preview,confirm,status};
}
module.exports={archiveName,createArchiveCleanup,MAX_FILES,MAX_ENTRIES};
