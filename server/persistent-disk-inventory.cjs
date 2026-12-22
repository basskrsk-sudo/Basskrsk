'use strict';
// On-demand metadata only. Never open file contents or SQLite, never write,
// unlink, upload, follow symlinks, or run a background scan.
const fs=require('node:fs/promises');
const path=require('node:path');
const {performance}=require('node:perf_hooks');
const {parseManifest}=require('./public-media-redirect.cjs');
let defaultReviewed=null;
try{defaultReviewed=parseManifest(require('./public-media-manifest.json'));}catch{}

const KEYS=['database','journal','restore_pending','restore_backups','maintenance_backups','uploads','expense_documents','review_photos','salon_snapshot','reports','other'];
function category(name){
  if(name==='taiga.db')return 'database';
  if(['taiga.db-wal','taiga.db-shm','taiga.db-journal'].includes(name))return 'journal';
  if(name==='taiga-restore-pending.db'||/^restore-upload-.*\.db$/.test(name))return 'restore_pending';
  if(/^taiga-before-restore-.*\.db$/.test(name))return 'restore_backups';
  if(name==='.sqlite-maintenance-backups')return 'maintenance_backups';
  if(name==='reports')return 'reports';
  if(name==='uploads')return 'uploads';
  if(name==='expense-documents')return 'expense_documents';
  if(name==='review-photos')return 'review_photos';
  if(name==='salon-pages-backup.json')return 'salon_snapshot';
  return 'other';
}
// Fixed extension families only; raw filenames and arbitrary extensions
// must not escape the metadata scan. This is not content identification.
const OTHER_UPLOAD_TYPES=Object.freeze({
  webp:'WebP',jpeg:'JPEG',png:'PNG',image:'Прочие растровые изображения',
  svg:'SVG',document:'Документы',archive:'Архивы',media:'Аудио/видео',
  data:'Данные/текст',unknown:'Неизвестный формат',
});
function otherUploadType(name){
  const ext=path.extname(name).toLowerCase();
  if(ext==='.webp')return 'webp';
  if(['.jpg','.jpeg'].includes(ext))return 'jpeg';
  if(ext==='.png')return 'png';
  if(['.gif','.bmp','.avif','.heic','.heif','.tif','.tiff','.ico'].includes(ext))return 'image';
  if(ext==='.svg')return 'svg';
  if(['.pdf','.doc','.docx','.xls','.xlsx','.ppt','.pptx','.odt'].includes(ext))return 'document';
  if(['.zip','.gz','.tar','.7z','.rar'].includes(ext))return 'archive';
  if(['.mp4','.mov','.webm','.mp3','.wav','.ogg','.m4a'].includes(ext))return 'media';
  if(['.json','.csv','.txt','.xml','.db','.sqlite'].includes(ext))return 'data';
  return 'unknown';
}
async function inspectPersistentDisk(root,{
  io=fs,canContinue=()=>true,clock=()=>performance.now(),
  limitMs=4000,maxEntries=600,maxDepth=4,reviewedMedia=defaultReviewed,now=Date.now,
}={}){
  if(!path.isAbsolute(root)||root===path.parse(root).root||
    !Number.isInteger(maxEntries)||maxEntries<1||maxEntries>1000||
    !Number.isInteger(maxDepth)||maxDepth<1||maxDepth>4||
    !Number.isFinite(limitMs)||limitMs<=0||limitMs>5000)throw Error('Invalid inventory limits');
  const start=clock(),asOf=now(),oldCutoff=asOf-30*86400000;
  const archives=Object.fromEntries(['reportsPdf','reportsExcel','reportsOther','restoreOlder30d','maintenanceOlder30d'].map(k=>[k,{files:0,bytes:0}]));
  const newestBackup={restore_backups:null,maintenance_backups:null};
  const uploadKinds=Object.fromEntries(['reviewedProduct','otherProduct','salonWebp','salonOriginal','temporary','other'].map(k=>[k,{files:0,bytes:0}]));
  const otherUploads={types:Object.fromEntries(Object.keys(OTHER_UPLOAD_TYPES).map(k=>[k,{files:0,bytes:0}])),
    nested:{files:0,bytes:0}};
  const addArchive=(key,size)=>{archives[key].files++;archives[key].bytes+=size;};
  const buckets=Object.fromEntries(KEYS.map(k=>[k,{files:0,bytes:0}]));
  let visited=0,errors=0,skipped=0,stop=null;
  // Reuse metadata from the existing scan; never open files or hash contents.
  const media=reviewedMedia instanceof Map?{
    manifestFiles:reviewedMedia.size,manifestBytes:[...reviewedMedia.values()].reduce((n,x)=>n+x.bytes,0),
    matchingLocalFiles:0,matchingLocalBytes:0,localSizeMismatchFiles:0,
  }:null;
  const seenMedia=new Set();
  function proceed(){
    if(stop)return false;
    if(!canContinue())stop='storage_or_maintenance';
    else if(clock()-start>=limitMs)stop='time_limit';
    else if(visited>=maxEntries)stop='entry_limit';
    return stop===null;
  }
  async function walk(directory,depth,group){
    if(!proceed())return;
    let handle;
    try{
      handle=await io.opendir(directory,{bufferSize:16});
      while(proceed()){
        const entry=await handle.read();
        if(!entry)break;
        visited++;
        // Use Dirent type as well as lstat. No symlink traversal, no devices.
        if(entry.isSymbolicLink()){skipped++;continue;}
        const file=path.join(directory,entry.name);
        if(!canContinue()){stop='storage_or_maintenance';break;}
        if(clock()-start>=limitMs){stop='time_limit';break;}
        let stat;
        try{stat=await io.lstat(file);}catch{errors++;continue;}
        const key=group||category(entry.name);
        if(stat.isSymbolicLink()){skipped++;continue;}
        if(stat.isDirectory()){
          if(depth>=maxDepth){skipped++;continue;}
          await walk(file,depth+1,key);
        }else if(stat.isFile()){
          buckets[key].files++;
          buckets[key].bytes+=stat.size;
          // Metadata from the existing lstat only; no extra filesystem or DB reads.
          if(key==='reports'){
            const kind=depth===1&&/^weekly-gd-\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}(?:-cloud-[a-f0-9]{16})?\.pdf$/.test(entry.name)?'reportsPdf':
              depth===1&&/^weekly-gd-\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}(?:-cloud-[a-f0-9]{16})?\.xls$/.test(entry.name)?'reportsExcel':'reportsOther';
            addArchive(kind,stat.size);
          }
          // The age is mtime only, not evidence that a recovery file is safe to remove.
          if((key==='restore_backups'&&depth===0||key==='maintenance_backups'&&depth===1)&&
             /\.db$/.test(entry.name)&&Number.isFinite(stat.mtimeMs)&&stat.mtimeMs<=asOf){
            newestBackup[key]=Math.max(newestBackup[key]??0,stat.mtimeMs);
            if(stat.mtimeMs<oldCutoff)addArchive(key==='restore_backups'?'restoreOlder30d':'maintenanceOlder30d',stat.size);
          }
          if(key==='uploads'){
            // Classify only names already obtained by the bounded scan.
            // A name or an extension alone never proves publication, file
            // contents, metadata removal, recoverability or deletion safety.
            const name=entry.name;
            const kind=depth!==1||group!=='uploads'?'other':
              /^product-[a-f0-9]{16}\.webp$/.test(name)?(media&&reviewedMedia.has(name)?'reviewedProduct':'otherProduct'):
              /^salon-[a-zA-Z0-9_-]{1,40}-[a-f0-9]{16}\.webp$/.test(name)?'salonWebp':
              /^salon-[a-zA-Z0-9_-]{1,40}-[a-f0-9]{16}\.(?:jpg|jpeg|png)$/.test(name)?'salonOriginal':
              /^tmp-upload-[a-f0-9-]{36}\.[a-z0-9]{1,6}$/.test(name)?'temporary':'other';
            uploadKinds[kind].files++;uploadKinds[kind].bytes+=stat.size;
            if(kind==='other'){
              const aggregate=otherUploads.types[otherUploadType(name)];
              aggregate.files++;aggregate.bytes+=stat.size;
              if(depth!==1||group!=='uploads'){
                otherUploads.nested.files++;otherUploads.nested.bytes+=stat.size;
              }
            }
          }
          if(media&&depth===1&&group==='uploads'&&reviewedMedia.has(entry.name)){
            seenMedia.add(entry.name);
            if(stat.size===reviewedMedia.get(entry.name).bytes){
              media.matchingLocalFiles++;media.matchingLocalBytes+=stat.size;
            }else media.localSizeMismatchFiles++;
          }
        }else skipped++;
      }
    }catch{errors++;}
    finally{if(handle)try{await handle.close();}catch{errors++;}}
  }
  if(proceed()){
    const rootStat=await io.lstat(root);
    if(!rootStat.isDirectory()||rootStat.isSymbolicLink())throw Error('Unsafe inventory root');
    await walk(root,0,null);
  }
  const complete=!stop&&!errors&&!skipped;
  if(media)media.notSeenLocalFiles=complete?media.manifestFiles-seenMedia.size:null;
  return {at:new Date(asOf).toISOString(),buckets,visited,errors,skipped,stop,
    complete,publicMedia:media,archives,newestBackup,uploadKinds,otherUploads};
}
function createInventoryRunner({scan,allow,describeBlock=null,now=Date.now,cooldownMs=600000,timeoutMs=5000}){
  let active=null,lastResult=null,lastStart=-Infinity;
  return async()=>{
    if(active)return {state:'busy'};
    if(!allow())return {state:'blocked',...(describeBlock?{readiness:describeBlock()}: {})};
    if(now()-lastStart<cooldownMs)return lastResult?{state:'cached',result:lastResult}:{state:'cooldown'};
    lastStart=now();lastResult=null;
    const job=Promise.resolve().then(scan).then(result=>{
      lastResult=result;
      return {state:'ok',result};
    },()=>({state:'failed'}));
    active=job;
    // The slot belongs to the actual asynchronous operation, not the
    // five-second response deadline. Never pile up native filesystem calls.
    void job.then(()=>{if(active===job)active=null;});
    let timer;
    try{return await Promise.race([job,new Promise(resolve=>{
      timer=setTimeout(()=>resolve({state:'timeout'}),timeoutMs);
    })]);}
    finally{clearTimeout(timer);}
  };
}
module.exports={KEYS,category,inspectPersistentDisk,createInventoryRunner,OTHER_UPLOAD_TYPES};
