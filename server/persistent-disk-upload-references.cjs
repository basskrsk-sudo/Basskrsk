'use strict';
// On-demand reference inventory only. Never read image contents, change DB
// records, upload, publish or delete. A missing match is NOT an orphan proof.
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
 textMention:'упоминание в тексте',ambiguous:'неоднозначная ссылка'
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
 {table:'partners',kind:"'legacy'",fields:[['salon_photo_url','url'],['salon_photo_urls','array'],['salon_description','text']]},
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
 let tablesRead=0;
 for(const source of SOURCES){
  const projections=source.fields.map(([field],i)=>'CASE WHEN length("'+field+'")<='+MAX_FIELD+' THEN "'+field+'" END AS v'+i+
     ', CASE WHEN length("'+field+'")>'+MAX_FIELD+' THEN 1 ELSE 0 END AS cut'+i);
  try{
   const sql='SELECT '+source.kind+' AS kind,'+projections.join(',')+' FROM "'+source.table+'" LIMIT '+(MAX_ROWS+1);
   let count=0;
   for(const row of database.prepare(sql).iterate()){
    if(++count>MAX_ROWS){incomplete.add(source.table);break;}
    if(!Object.hasOwn(LABELS,row.kind)){incomplete.add(source.table);continue;}
    const seen=new Set();
    function hit(index,kind){seen.add(index+':'+kind);}
    for(let i=0;i<source.fields.length;i++){
     if(row['cut'+i])incomplete.add(source.table);
     const value=row['v'+i],mode=source.fields[i][1];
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
  }catch{incomplete.add(source.table);}
 }
 return {items,tablesRead,tableLimit:SOURCES.length,complete:incomplete.size===0,incompleteTables:incomplete.size};
}
function readDatabase(source,files){
 const {DatabaseSync}=require('node:sqlite');
 const db=new DatabaseSync(source,{readOnly:true});
 try{
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100; BEGIN');
  return references(db,files);
 }finally{try{db.exec('ROLLBACK');}finally{db.close();}}
}
if(!isMainThread&&workerData?.kind==='upload-reference-audit'){
 try{parentPort.postMessage({ok:true,result:readDatabase(workerData.source,workerData.files)});}
 catch{parentPort.postMessage({ok:false});}
}
function workerRead(source,files){
 const worker=new Worker(__filename,{workerData:{kind:'upload-reference-audit',source,files},
  resourceLimits:{maxOldGenerationSizeMb:32},execArgv:['--disable-warning=ExperimentalWarning']});
 return waitForWorkerResult(worker,{timeoutMs:3500,
  decode:m=>{if(!m?.ok||!m.result||!Array.isArray(m.result.items))throw Error('Reference read unconfirmed');return m.result;},
  timeoutError:()=>Error('Reference read deadline'),exitError:()=>Error('Reference worker failed'),
  errorMessage:()=>Error('Reference worker failed')});
}
async function auditUploadReferences(root,{source,allow=()=>true,collect=collectCandidates,read=workerRead}={}){
 const meta=await collect(root,{allow});
 const {visited,skipped,errors,limited,blocked}=meta;
 const base={visited,skipped,errors,limited,blocked,readOnly:true};
 if(blocked||!allow())return {...base,blocked:true,complete:false,items:[]};
 if(!meta.files.length)return {...base,complete:!limited&&!skipped&&!errors,items:[],tablesRead:0,tableLimit:SOURCES.length,incompleteTables:0};
 if(!path.isAbsolute(source))throw Error('Invalid database source');
 const result=await read(source,meta.files);
 if(!allow())return {...base,blocked:true,complete:false,items:[]};
 return {...base,...result,complete:result.complete&&!limited&&!skipped&&!errors};
}
module.exports={auditUploadReferences,collectCandidates,references,canonicalName,readDatabase,LABELS,MAX_FILES};
