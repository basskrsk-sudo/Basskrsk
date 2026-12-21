'use strict';
// Private archive only: async metadata and streamed downloads. No cloud
// reads, no full file buffer, no queue, no extra health probes.
const fs=require('node:fs');
const path=require('node:path');
const {pipeline}=require('node:stream/promises');
const {sendJson}=require('./http-utils');
function archiveName(record,format){
  const filename=format==='excel'?record?.excel_file:record?.pdf_file;
  const ext=format==='excel'?'.xls':'.pdf';
  // Retain legacy safe ASCII basenames, not just newly generated names.
  return typeof filename==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(filename)&&
    path.basename(filename)===filename&&filename.toLowerCase().endsWith(ext)?filename:null;
}
function createArchiveDownload({io=fs.promises,allow=()=>true}={}){
  let active=false;
  return async function download(res,{root,record,format,authorize}){
    if(res.destroyed)return;
    const filename=archiveName(record,format);
    if(!filename)return sendJson(res,404,{error:'Файл отчёта не найден. Сформируйте отчёт повторно.'});
    const busy=()=>sendJson(res,503,{error:'Скачивание архива временно недоступно. Повторите позднее.'});
    if(active||!allow())return busy();
    active=true;let file,stat;
    try{
      const dir=await io.lstat(root);
      if(res.destroyed)return;
      if(!allow())return busy();
      if(!dir.isDirectory()||dir.isSymbolicLink())return sendJson(res,404,{error:'Архив недоступен'});
      file=await io.open(path.join(root,filename),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      if(res.destroyed)return;
      stat=await file.stat();
      if(res.destroyed)return;
      if(!stat.isFile())return sendJson(res,404,{error:'Файл отчёта не найден'});
      if(!allow())return busy();
      if(!authorize())return;
      res.writeHead(200,{'Content-Type':format==='excel'?'application/vnd.ms-excel':'application/pdf',
        'Content-Disposition':'attachment; filename="'+filename+'"','Content-Length':stat.size,
        'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
      if(stat.size===0){res.end();return;}
      await pipeline(file.createReadStream({autoClose:false,start:0,end:stat.size-1}),res);
    }catch(error){
      if(res.destroyed)return;
      if(res.headersSent){res.destroy();return;}
      if(['ENOENT','ELOOP','ENOTDIR'].includes(error?.code))return sendJson(res,404,{error:'Файл отчёта не найден. Сформируйте отчёт повторно.'});
      return busy();
    }finally{
      try{await file?.close();}catch{}finally{active=false;}
    }
  };
}
module.exports={archiveName,createArchiveDownload};
