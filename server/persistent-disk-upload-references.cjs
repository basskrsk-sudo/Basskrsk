'use strict';
// On-demand reference inventory. Only explicit hash mode reads bounded image
// bytes for duplicate comparison. Never change DB, upload, publish or delete.
const fs=require('node:fs/promises'),path=require('node:path');
const {performance}=require('node:perf_hooks');
const {Worker,isMainThread,workerData,parentPort}=require('node:worker_threads');
const {waitForWorkerResult}=require('./worker-result-lifecycle');
const MAX_ENTRIES=300,MAX_FILES=24,MAX_ROWS=1000,MAX_FIELD=8192;
const HOSTS=new Set(['xn--80adktilqfjfx.xn--p1ai','www.xn--80adktilqfjfx.xn--p1ai',
 'xn----7sbal3ajopsm.xn--p1ai','www.xn----7sbal3ajopsm.xn--p1ai','taiga-feed.ru','www.taiga-feed.ru']);
const LABELS=Object.freeze({
 productActive:'активная карточка товара',productOther:'неактивный/архивный товар',
 salonPublished:'опубликованная галерея салона',salonOther:'неопубликованная/неактивная галерея',
 legacy:'старая карточка партнёра',reviewMention:'совпадение имени в отзыве (другая папка)',
 textMention:'упоминание в тексте',ambiguous:'неоднозначная ссылка',
 snapshot:'ссылка в страховочной копии салонов',snapshotMention:'упоминание в страховочной копии'
});
function validName(name){
 return typeof name==='string'&&name.length>0&&name.length<=255&&name===path.basename(name)&&
  !/[\\/\x00-\x1f\x7f]/.test(name)&&/\.(?:jpe?g|webp)$/i.test(name);
}
function format(name){return /\.webp$/i.test(name)?'WebP':'JPEG';}
function knownNames(){
 return new Set([...require('./public-media-manifest.json').files,...require('./salon-media-manifest.json').files].map(x=>x.name));
}
function canonicalName(value){
 if(typeof value!=='string'||value.length>MAX_FIELD)return null;
 let ref=value.trim(),p;
 if(/^https?:\/\//i.test(ref)){
  try{
   const url=new URL(ref);
   if(!HOSTS.has(url.hostname)||url.username||url.password||url.port)return null;
   p=url.pathname;
  }catch{return null;}
 }else p=ref.split(/[?#]/,1)[0];
 const prefix=p.startsWith('/images/uploads/')?'/images/uploads/':p.startsWith('images/uploads/')?'images/uploads/':null;
 if(!prefix)return null;
 try{const name=decodeURIComponent(p.slice(prefix.length));return validName(name)?name:null;}catch{return null;}
}
async function collectCandidates(root,{allow=()=>true,io=fs,clock=()=>performance.now(),reviewed=knownNames()}={}){
 if(!path.isAbsolute(root)||root===path.parse(root).root)throw Error('Invalid inventory root');
 const start=clock(),directory=path.join(root,'uploads');
 let visited=0,skipped=0,errors=0,limited=false,blocked=false;
 const names=[],files=[];
 const proceed=()=>{
  if(!allow()){blocked=true;return false;}
  if(clock()-start>=1500){limited=true;return false;}
  return true;
 };
 if(!proceed())return {files,visited,skipped,errors,limited,blocked};
 const rootStat=await io.lstat(root);
 if(!rootStat.isDirectory()||rootStat.isSymbolicLink())throw Error('Unsafe inventory root');
 if(!proceed())return {files,visited,skipped,errors,limited,blocked};
 const st=await io.lstat(directory);
 if(!st.isDirectory()||st.isSymbolicLink())throw Error('Unsafe uploads directory');
 if(!proceed())return {files,visited,skipped,errors,limited,blocked};
 const dir=await io.opendir(directory,{bufferSize:16});
 try{
  while(proceed()){
   const entry=await dir.read();if(!entry)break;
   if(++visited>MAX_ENTRIES){limited=true;break;}
   if(entry.isSymbolicLink()||entry.isDirectory()){skipped++;continue;}
   if(!entry.isFile()||!validName(entry.name)||reviewed.has(entry.name))continue;
   names.push(entry.name);
  }
 }finally{await dir.close();}
 names.sort((a,b)=>(format(a)==='JPEG'?0:1)-(format(b)==='JPEG'?0:1)||a.localeCompare(b,'en'));
 if(names.length>MAX_FILES)limited=true;
 for(const name of names.slice(0,MAX_FILES)){
  if(!proceed())break;
  try{
   const stat=await io.lstat(path.join(directory,name));
   if(!stat.isFile()||stat.isSymbolicLink()||!Number.isSafeInteger(stat.size)||stat.size<0){skipped++;continue;}
   files.push({name,bytes:stat.size,format:format(name)});
  }catch{errors++;}
 }
 return {files,visited,skipped,errors,limited,blocked};
}
// Fixed schema/fields only, with bounded row and string limits. No dynamic SQL
// from filenames or user input, no arbitrary tables, no payment/secret fields.
const SOURCES=[
 {table:'products',kind:"CASE WHEN active=1 AND archived_at IS NULL THEN 'productActive' ELSE 'productOther' END",
  fields:[['img','url'],['desc','text']]},
 {table:'points',kind:"CASE WHEN active=1 AND is_hub=0 AND salon_page_published=1 THEN 'salonPublished' ELSE 'salonOther' END",
  fields:[['salon_photo_url','url'],['salon_photo_urls','array'],['salon_description','text']]},
 {table:'partners',kind:"'legacy'",fields:[['salon_photo_url','url'],['salon_photo_urls','array'],['salon_description','text']],optional:['salon_photo_urls']},
 {table:'product_reviews',kind:"'reviewMention'",fields:[['photos_json','review']]},
 {table:'guest_product_reviews',kind:"'reviewMention'",fields:[['photos_json','review']]},
 {table:'news',kind:"'textMention'",fields:[['body','text']]}
];
function references(database,files){
 if(!Array.isArray(files)||files.length>MAX_FILES||files.some(f=>!validName(f.name)||f.format!==format(f.name)||!Number.isSafeInteger(f.bytes)||f.bytes<0)
    ||new Set(files.map(f=>f.name)).size!==files.length)throw Error('Invalid candidate metadata');
 const items=files.map(f=>({format:f.format,bytes:f.bytes,refs:{}}));
 const indices=new Map(files.map((f,i)=>[f.name,i]));
 const incomplete=new Set();
 const contains=(s,name)=>s.includes(name)||s.includes(encodeURIComponent(name));
 let tablesRead=0,legacyGalleryFieldAbsent=false;
 const unavailableGroups=[];
 for(const source of SOURCES){
  try{
   // Long-lived installations may have only the original single photo
   // column on legacy partner pages. Do not lose that entire group.
   let fields=source.fields;
   if(source.optional){
    const cols=new Set(database.prepare('PRAGMA table_info("'+source.table+'")').all().map(c=>c.name));
    fields=fields.filter(([name])=>cols.has(name)||!source.optional.includes(name));
    legacyGalleryFieldAbsent=!cols.has('salon_photo_urls');
   }
   const projections=fields.map(([field],i)=>'CASE WHEN length("'+field+'")<='+MAX_FIELD+' THEN "'+field+'" END AS v'+i+
     ', CASE WHEN length("'+field+'")>'+MAX_FIELD+' THEN 1 ELSE 0 END AS cut'+i);
   const sql='SELECT '+source.kind+' AS kind,'+projections.join(',')+' FROM "'+source.table+'" LIMIT '+(MAX_ROWS+1);
   let count=0;
   for(const row of database.prepare(sql).iterate()){
    if(++count>MAX_ROWS){incomplete.add(source.table);break;}
    if(!Object.hasOwn(LABELS,row.kind)){incomplete.add(source.table);continue;}
    const seen=new Set();
    function hit(index,kind){seen.add(index+':'+kind);}
    for(let i=0;i<fields.length;i++){
     if(row['cut'+i])incomplete.add(source.table);
     const value=row['v'+i],mode=fields[i][1];
     if(value==null||value==='')continue;
     if(typeof value!=='string'){incomplete.add(source.table);continue;}
     let exact=new Set();
     if(mode==='url'||mode==='array'){
      let values=[value];
      if(mode==='array'){
       try{
        values=JSON.parse(value);
        if(!Array.isArray(values)||values.length>64||values.some(v=>typeof v!=='string'))throw Error('Invalid gallery');
       }catch{incomplete.add(source.table);values=[];}
      }
      for(const ref of values){
       const index=indices.get(canonicalName(ref));
       if(index!==undefined){exact.add(index);hit(index,row.kind);}
      }
     }
     for(let j=0;j<files.length;j++){
      if(!exact.has(j)&&contains(value,files[j].name))hit(j,mode==='review'?'reviewMention':mode==='text'?'textMention':'ambiguous');
     }
    }
    for(const entry of seen){
     const [index,kind]=entry.split(':');
     items[index].refs[kind]=(items[index].refs[kind]||0)+1;
    }
   }
   tablesRead++;
  }catch{incomplete.add(source.table);unavailableGroups.push(source.table);}
 }
 return {items,tablesRead,tableLimit:SOURCES.length,complete:incomplete.size===0,incompleteTables:incomplete.size,
  unavailableGroups,legacyGalleryFieldAbsent};
}
// Read the one existing salon insurance JSON, not other files or backups.
// Keep all row contents inside the worker. Only reference counts escape.
function inspectSnapshot(root,files,report){
 const fs=require('node:fs'),{constants}=fs;
 const max=256*1024;
 let fd;
 try{
  fd=fs.openSync(path.join(root,'salon-pages-backup.json'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const a=fs.fstatSync(fd);
  if(!a.isFile()||a.size<2||a.size>max)throw Error('Snapshot limit');
  const raw=Buffer.alloc(a.size+1);let n=0;
  while(n<raw.length){const got=fs.readSync(fd,raw,n,raw.length-n,n);if(!got)break;n+=got;}
  const b=fs.fstatSync(fd),current=fs.lstatSync(path.join(root,'salon-pages-backup.json'));
  if(n!==a.size||!sameFile(a,b)||!sameFile(a,current))throw Error('Snapshot changed');
  const data=JSON.parse(raw.subarray(0,n).toString('utf8'));
  if(data?.version!==1||!Array.isArray(data.salons)||data.salons.length>MAX_ROWS)throw Error('Snapshot format');
  const counts=files.map(()=>0),ambiguous=files.map(()=>0);
  let partial=false;
  for(const row of data.salons){
   if(!row||typeof row!=='object'||Array.isArray(row)){partial=true;continue;}
   const refs=[],mentions=[];
   if(row.salon_photo_url!=null){
    if(typeof row.salon_photo_url==='string'&&row.salon_photo_url.length<=MAX_FIELD)refs.push(row.salon_photo_url);
    else partial=true;
   }
   if(row.salon_photo_urls!=null){
    try{
     if(typeof row.salon_photo_urls!=='string'||row.salon_photo_urls.length>MAX_FIELD)throw Error('Gallery limit');
     const values=JSON.parse(row.salon_photo_urls);
     if(!Array.isArray(values)||values.length>64||values.some(v=>typeof v!=='string'))throw Error('Gallery format');
     refs.push(...values);
    }catch{partial=true;}
   }
   if(row.salon_description!=null){
    if(typeof row.salon_description==='string'&&row.salon_description.length<=MAX_FIELD)mentions.push(row.salon_description);
    else partial=true;
   }
   const exact=new Set(refs.map(canonicalName).filter(Boolean));
   for(let i=0;i<files.length;i++){
    const name=files[i].name;
    if(exact.has(name))counts[i]++;
    if([...refs.filter(ref=>canonicalName(ref)!==name),...mentions].some(s=>s.includes(name)||s.includes(encodeURIComponent(name))))ambiguous[i]++;
   }
  }
  for(let i=0;i<files.length;i++){
   if(counts[i])report.items[i].refs.snapshot=counts[i];
   if(ambiguous[i])report.items[i].refs.snapshotMention=ambiguous[i];
  }
  return partial?'partial':'checked';
 }catch(error){return error.code==='ENOENT'&&fd===undefined?'absent':'unconfirmed';}
 finally{if(fd!==undefined)fs.closeSync(fd);}
}
function sameFile(a,b){
 return !!a&&!!b&&a.isFile()&&b.isFile()&&!b.isSymbolicLink()&&a.dev===b.dev&&a.ino===b.ino&&
  a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
}
// Explicit opt-in byte audit only, for candidate groups with the same exact
// size. No decoding, EXIF extraction, network or file mutation. Hashes and
// inode identities stay internal; report only ordinal groups and byte counts.
async function compareDuplicates(root,files,{allow=()=>true,clock=()=>performance.now(),io=fs}={}){
 const {constants}=require('node:fs'),{createHash}=require('node:crypto');
 const MAX_ONE=2*1024*1024,MAX_TOTAL=8*1024*1024,MAX_MS=2500;
 const result={complete:true,eligible:0,checked:0,bytesRead:0,groups:[],redundantBytes:0,skipped:0};
 const start=clock(),groups=new Map(),bySize=new Map();
 let reserved=0;
 const proceed=()=>allow()&&clock()-start<MAX_MS;
 for(let i=0;i<files.length;i++){
  const f=files[i];
  if(!validName(f.name)||!Number.isSafeInteger(f.bytes)||f.bytes<0)throw Error('Invalid candidate metadata');
  if(!bySize.has(f.bytes))bySize.set(f.bytes,[]);
  bySize.get(f.bytes).push(i);
 }
 const candidates=files.map((_,i)=>i).filter(i=>bySize.get(files[i].bytes).length>1);
 result.eligible=candidates.length;
 const directory=path.join(root,'uploads');
 for(const i of candidates){
  const f=files[i];
  if(!proceed()||f.bytes===0||f.bytes>MAX_ONE||reserved+f.bytes>MAX_TOTAL){
   result.complete=false;result.skipped++;continue;
  }
  reserved+=f.bytes;
  let handle;
  try{
   const st=await io.lstat(directory);
   if(!st.isDirectory()||st.isSymbolicLink()||!proceed())throw Error('Unsafe directory');
   const file=path.join(directory,f.name);
   handle=await io.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
   const before=await handle.stat();
   if(!before.isFile()||before.size!==f.bytes)throw Error('Changed size');
   const hash=createHash('sha256'),buf=Buffer.allocUnsafe(Math.min(64*1024,f.bytes));
   let n=0;
   while(n<f.bytes){
    if(!proceed())throw Error('Audit blocked');
    const {bytesRead}=await handle.read(buf,0,Math.min(buf.length,f.bytes-n),n);
    if(bytesRead<=0)throw Error('Short read');
    n+=bytesRead;result.bytesRead+=bytesRead;
    hash.update(buf.subarray(0,bytesRead));
   }
   const after=await handle.stat(),current=await io.lstat(file);
   if(!proceed()||!sameFile(before,after)||!sameFile(before,current))throw Error('File changed');
   const key=f.bytes+':'+hash.digest('hex');
   if(!groups.has(key))groups.set(key,{indices:[],bytesEach:f.bytes,inodes:new Set()});
   const group=groups.get(key);
   group.indices.push(i+1);group.inodes.add(String(before.dev)+':'+String(before.ino));
   result.checked++;
  }catch{result.complete=false;result.skipped++;}
  finally{if(handle)try{await handle.close();}catch{result.complete=false;}}
 }
 for(const g of groups.values()){
  if(g.indices.length<2)continue;
  result.groups.push({indices:g.indices,bytesEach:g.bytesEach,distinctInodes:g.inodes.size});
  result.redundantBytes+=(g.indices.length-1)*g.bytesEach;
 }
 return result;
}

// Read-only comparison against the exact two reviewed cloud manifests.
// Never use names from a request, directory listing or runtime registry.
// A hash match is not permission to remove a live fallback.
async function verifyReviewedMedia(root,{scope='all',allow=()=>true,clock=()=>performance.now(),io=fs,
 productManifest=require('./public-media-manifest.json'),salonManifest=require('./salon-media-manifest.json')}={}){
 if(!path.isAbsolute(root)||root===path.parse(root).root||!['all','products','salons'].includes(scope))throw Error('Invalid media audit scope');
 const {constants}=require('node:fs'),{createHash}=require('node:crypto');
 const MAX_COUNT=80,MAX_ONE=2*1024*1024,MAX_TOTAL=8*1024*1024,MAX_MS=4000;
 const manifests={
  products:require('./public-media-redirect.cjs').parseManifest(productManifest),
  salons:require('./salon-media-delivery.cjs').parseManifest(salonManifest)
 };
 const groups={},entries=[];
 for(const [kind,map] of Object.entries(manifests)){
  if(scope!=='all'&&scope!==kind)continue;
  const items=[...map.values()];
  groups[kind]={expected:items.length,expectedBytes:items.reduce((n,f)=>n+f.bytes,0),matched:0,matchedBytes:0,missing:0,mismatched:0,unconfirmed:0,unchecked:items.length};
  for(const entry of items)entries.push({kind,...entry});
 }
 const result={scope,at:Date.now(),groups,bytesRead:0,complete:false,blocked:false,limited:false,readOnly:true};
 const start=clock();
 const proceed=()=>{
  if(!allow()){result.blocked=true;return false;}
  if(clock()-start>=MAX_MS){result.limited=true;return false;}
  return true;
 };
 if(!proceed())return result;
 const directory=path.join(root,'uploads'),rootStat=await io.lstat(root);
 if(!rootStat.isDirectory()||rootStat.isSymbolicLink()||!proceed())return result;
 const dirStat=await io.lstat(directory);
 if(!dirStat.isDirectory()||dirStat.isSymbolicLink()||!proceed())return result;
 const sameDir=(a,b)=>a.isDirectory()&&b.isDirectory()&&!b.isSymbolicLink()&&a.dev===b.dev&&a.ino===b.ino;
 async function checkDirectory(){
  if(!proceed())return false;
  const currentRoot=await io.lstat(root);
  if(!sameDir(rootStat,currentRoot)||!proceed())return false;
  const current=await io.lstat(directory);
  return sameDir(dirStat,current)&&proceed();
 }
 let reserved=0,attempted=0;
 for(const f of entries){
  if(!proceed())break;
  if(attempted>=MAX_COUNT||f.bytes>MAX_ONE||reserved+f.bytes>MAX_TOTAL){result.limited=true;break;}
  if(!await checkDirectory())break;
  attempted++;reserved+=f.bytes;
  const group=groups[f.kind],file=path.join(directory,f.name);
  let handle,verdict='unconfirmed';
  try{
   let metadata;
   try{metadata=await io.lstat(file);}
   catch(error){
    if(error.code==='ENOENT'&&await checkDirectory())verdict='missing';
    else throw error;
   }
   if(metadata){
    if(!metadata.isFile()||metadata.isSymbolicLink()||!proceed())throw Error('Unsafe or changed file');
    if(metadata.size!==f.bytes)verdict='mismatched';
    else{
     handle=await io.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
     const before=await handle.stat();
     if(!sameFile(metadata,before)||!proceed())throw Error('Changed before reading');
     const buf=Buffer.allocUnsafe(Math.min(64*1024,f.bytes)),digest=createHash('sha256');let n=0;
     while(n<f.bytes){
      if(!proceed())throw Error('Audit stopped');
      const {bytesRead}=await handle.read(buf,0,Math.min(buf.length,f.bytes-n),n);
      if(bytesRead<=0)throw Error('Short read');
      n+=bytesRead;result.bytesRead+=bytesRead;digest.update(buf.subarray(0,bytesRead));
     }
     if(!proceed())throw Error('Audit stopped');
     const after=await handle.stat(),current=await io.lstat(file);
     if(!sameFile(before,after)||!sameFile(before,current)||!await checkDirectory())throw Error('Changed after reading');
     verdict=digest.digest('hex')===f.sha256?'matched':'mismatched';
    }
   }
  }catch{verdict='unconfirmed';}
  finally{if(handle)try{await handle.close();}catch{verdict='unconfirmed';}}
  group[verdict]++;group.unchecked--;
  if(verdict==='matched')group.matchedBytes+=f.bytes;
 }
 result.complete=!result.blocked&&!result.limited&&proceed()&&Object.values(groups).every(g=>g.unchecked===0&&g.unconfirmed===0);
 return result;
}

function readDatabase(source,files,root){
 const {DatabaseSync}=require('node:sqlite');
 const db=new DatabaseSync(source,{readOnly:true});
 try{
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100; BEGIN');
  const report=references(db,files);
  // Finish the read-only transaction before reading the independent JSON.
  return report;
 }finally{try{db.exec('ROLLBACK');}finally{db.close();}}
}
if(!isMainThread&&workerData?.kind==='upload-reference-audit'){
 try{
  const result=readDatabase(workerData.source,workerData.files);
  result.snapshotState=inspectSnapshot(workerData.root,workerData.files,result);
  if(['partial','unconfirmed'].includes(result.snapshotState))result.complete=false;
  parentPort.postMessage({ok:true,result});
 }catch{parentPort.postMessage({ok:false});}
}
function workerRead(source,files,root){
 const worker=new Worker(__filename,{workerData:{kind:'upload-reference-audit',source,files,root},
  resourceLimits:{maxOldGenerationSizeMb:32},execArgv:['--disable-warning=ExperimentalWarning']});
 return waitForWorkerResult(worker,{timeoutMs:3500,
  decode:m=>{if(!m?.ok||!m.result||!Array.isArray(m.result.items))throw Error('Reference read unconfirmed');return m.result;},
  timeoutError:()=>Error('Reference read deadline'),exitError:()=>Error('Reference worker failed'),
  errorMessage:()=>Error('Reference worker failed')});
}
async function auditUploadReferences(root,{source,allow=()=>true,collect=collectCandidates,read=workerRead,hash=false,compare=compareDuplicates}={}){
 const meta=await collect(root,{allow});
 const {visited,skipped,errors,limited,blocked}=meta;
 const base={visited,skipped,errors,limited,blocked,readOnly:true};
 if(blocked||!allow())return {...base,blocked:true,complete:false,items:[]};
 if(!meta.files.length)return {...base,complete:!limited&&!skipped&&!errors,items:[],tablesRead:0,tableLimit:SOURCES.length,incompleteTables:0};
 if(!path.isAbsolute(source))throw Error('Invalid database source');
 const result=await read(source,meta.files,root);
 if(!allow())return {...base,blocked:true,complete:false,items:[]};
 const duplicates=hash?await compare(root,meta.files,{allow}):undefined;
 return {...base,...result,complete:result.complete&&!limited&&!skipped&&!errors,
  ...(duplicates?{duplicates}:{})};
}
module.exports={auditUploadReferences,collectCandidates,references,canonicalName,readDatabase,compareDuplicates,verifyReviewedMedia,workerRead,LABELS,MAX_FILES};
