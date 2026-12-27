'use strict';
// Async ImageMagick runner. Blocking execFileSync used to freeze every API
// handler while an uploaded photo was resized, even on an idle Node process.
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs=require('node:fs/promises');
const {constants}=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const defaultRun=promisify(execFile);
// Each request holds a decoded image plus base64 JSON in memory.
// Keep the backlog small on the compact Amvera container.
const IMAGE_MAX_QUEUED=2;

function createImageConverter(run=defaultRun) {
  let active=false;
  const queue=[];
  async function processFile(args) {
    // ImageMagick uses a separate process and can otherwise consume most of
    // a small Amvera container while decoding high-resolution phone photos.
    // Spill pixel cache to disk and avoid parallel image-processing threads.
    const options={timeout:30000,maxBuffer:128*1024,env:{
      ...process.env,
      MAGICK_MEMORY_LIMIT:'64MiB',
      MAGICK_MAP_LIMIT:'128MiB',
      MAGICK_DISK_LIMIT:'256MiB',
      MAGICK_THREAD_LIMIT:'1',
    }};
    try { await run('magick',args,options); }
    catch (error) {
      if (error.code!=='ENOENT') throw error;
      await run('convert',args,options);
    }
  }
  function drain() {
    if(active || !queue.length) return;
    active=true;
    const item=queue.shift();
    Promise.resolve().then(()=>processFile(item.args)).then(item.resolve,item.reject)
      .finally(()=>{active=false;drain();});
  }
  return function convert(args) {
    if(!Array.isArray(args)||!args.length)
      return Promise.reject(new TypeError('Неправильные аргументы конвертации изображения'));
    if(queue.length>=IMAGE_MAX_QUEUED){
      const error=new Error('Обработчик изображений занят. Попробуйте позже.');
      error.statusCode=503;
      return Promise.reject(error);
    }
    return new Promise((resolve,reject)=>{
      queue.push({args,resolve,reject});
      drain();
    });
  };
}
const convertImage=createImageConverter();
// Only the selected, finished image is written to the persistent volume.
// Copy across filesystems into a non-publicly referenced temporary name,
// then rename within the destination filesystem. No raw image or pixel
// cache has to pass through /data on the successful conversion path.
async function publishImage(source,destination,log){
  const dir=path.dirname(destination);
  await fs.mkdir(dir,{recursive:true});
  const stage=path.join(dir,'tmp-upload-'+randomUUID()+path.extname(destination));
  let ownsStage=true,copied=false,renamed=false;
  try{
    await fs.copyFile(source,stage,constants.COPYFILE_EXCL);
    copied=true;
    await fs.rename(stage,destination);
    renamed=true;
  }catch(error){
    if(!copied&&error.code==='EEXIST')ownsStage=false;
    throw error;
  }finally{
    if(ownsStage&&!renamed){
      try{await fs.unlink(stage);}
      catch(error){if(error.code!=='ENOENT')log('[image-upload] stage cleanup:',error.code||'unknown');}
    }
  }
}

let activeUploads=0;
async function storeUploadedImage(buffer,{
  extension,destination,resize,quality,fallbackDestination=null,
  stripMetadata=false,maxOutputBytes=null,mirrorConverted=null,stripLocalMetadata=false,
  persistentRoot=process.env.DATA_DIR||path.join(__dirname,'..','data'),
  tempRoot=os.tmpdir(),convert=convertImage,remoteConvert=null,log=console.warn
}){
  // Admission before writing the decoded original. At most one active
  // conversion and two queued upload workspaces, including final publishing.
  if(activeUploads>=IMAGE_MAX_QUEUED+1){
    const error=new Error('Обработчик изображений занят. Попробуйте позже.');
    error.statusCode=503;throw error;
  }
  if(!/^[a-z0-9]{1,6}$/.test(extension))throw Error('Invalid image extension');
  if(maxOutputBytes!==null&&(!Number.isFinite(maxOutputBytes)||maxOutputBytes<0))
    throw Error('Invalid image output limit');
  // Do not allow metadata stripping to fall back to an unprocessed original.
  if(stripMetadata&&fallbackDestination)throw Error('Cannot preserve metadata-stripping guarantee with fallback');
  const root=path.resolve(tempRoot),persistent=path.resolve(persistentRoot);
  if(root===persistent||root.startsWith(persistent+path.sep))
    throw Error('Image workspace must be outside persistent storage');
  activeUploads++;
  let workspace;
  try{
    workspace=await fs.mkdtemp(path.join(root,'hm-image-'));
    const source=path.join(workspace,'source.'+extension);
    const output=path.join(workspace,'converted.webp');
    let remote=null;
    if(typeof remoteConvert==='function'&&!fallbackDestination&&!stripMetadata&&maxOutputBytes===null){
      try{
        const candidate=await remoteConvert(buffer,{extension,resize,quality});
        if(Buffer.isBuffer(candidate)&&candidate.length)remote=candidate;
      }catch{/* Opt-in product pilot only: preserve the existing local path. */}
    }
    // A successful cloud conversion needs no original on local disk.
    // Local write errors are not conversion failures and are never retried.
    if(remote)await fs.writeFile(output,remote,{flag:'wx',mode:0o600});
    else await fs.writeFile(source,buffer,{flag:'wx',mode:0o600});
    let selected=output,storedPath=destination,conversionError=null;
    try{
      if(!remote)await convert([source,'-auto-orient',...((stripMetadata||stripLocalMetadata||typeof mirrorConverted==='function')?['-strip']:[]),
        '-resize',resize,'-quality',quality,output]);
    }catch(error){
      // Only a conversion failure may choose the validated original.
      // Never use the original to mask overload or a failed /data write.
      if(error.statusCode===503||!fallbackDestination)throw error;
      selected=source;storedPath=fallbackDestination;conversionError=error;
    }
    // Review photos retain their total storage cap. Check the finished
    // local file BEFORE copying a single byte onto the persistent volume.
    let sizeBytes=null;
    if(maxOutputBytes!==null){
      const size=(await fs.stat(selected)).size;
      if(!size||size>maxOutputBytes){
        const error=new Error('Хранилище фотографий заполнено.');
        error.statusCode=507;throw error;
      }
      sizeBytes=size;
    }
    await publishImage(selected,storedPath,log);
    // An opt-in mirror only sees the completed metadata-stripped WebP in
    // /tmp. Never send original fallbacks or read the persistent copy again.
    let cloudEntry=null;
    if(selected===output&&!conversionError&&typeof mirrorConverted==='function'){
      try{cloudEntry=await mirrorConverted(output)||null;}
      catch{log('[salon-media] optional mirror failed; local image retained');}
    }
    return {path:storedPath,conversionError,...(sizeBytes===null?{}:{sizeBytes}),
      ...(cloudEntry?{cloudEntry}:{})};
  }finally{
    try{if(workspace)await fs.rm(workspace,{recursive:true,force:true});}
    catch(error){log('[image-upload] workspace cleanup:',error.code||'unknown');}
    finally{activeUploads--;}
  }
}
module.exports={createImageConverter,convertImage,storeUploadedImage};
