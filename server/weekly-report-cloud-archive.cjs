'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
// New uniquely named immutable files for cloud-generated archives. Only the
// existing DB record selects the visible pair; a failed write cannot replace
// the previous generation. No deletion of existing archived files.
async function prepareWeeklyCloudArchive({root,baseName,model,cloud,spreadsheet,authorize,io=fs}){
  cloud.validate(model);
  if(!authorize())throw Object.assign(Error('Доступ к отчёту отозван.'),{publicMessage:true});
  if(!/^weekly-gd-\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}$/.test(baseName))throw Error('Invalid archive name');
  const suffix='-cloud-'+crypto.randomBytes(8).toString('hex');
  const excelName=baseName+suffix+'.xls',pdfName=baseName+suffix+'.pdf';
  const excelPath=path.join(root,excelName),pdfPath=path.join(root,pdfName);
  let directory,publishedPdf=false,publishedExcel=false,ready=false;
  try{
    await cloud.reserve();
    directory=await io.mkdtemp(path.join(root,'.hm-weekly-cloud-'));
    const pdf=path.join(directory,'report.pdf'),excel=path.join(directory,'report.xls');
    if(!authorize())throw Object.assign(Error('Доступ к отчёту отозван.'),{publicMessage:true});
    await cloud.render(model,pdf);
    if(!authorize())throw Object.assign(Error('Доступ к отчёту отозван.'),{publicMessage:true});
    await io.writeFile(excel,spreadsheet(),{encoding:'utf8',mode:0o600,flag:'wx'});
    // Exclusive links to final names on the same filesystem; no replacement.
    await io.link(pdf,pdfPath);publishedPdf=true;
    await io.link(excel,excelPath);publishedExcel=true;
    if(!authorize())throw Object.assign(Error('Доступ к отчёту отозван.'),{publicMessage:true});
    ready=true;
    return {excelName,pdfName,excelPath,pdfPath,discard:async()=>{
      await Promise.allSettled([io.unlink(excelPath),io.unlink(pdfPath)]);
    }};
  }finally{
    if(!ready){
      const cleanup=[];
      if(publishedPdf)cleanup.push(io.unlink(pdfPath));
      if(publishedExcel)cleanup.push(io.unlink(excelPath));
      await Promise.allSettled(cleanup);
    }
    if(directory)await io.rm(directory,{recursive:true,force:true}).catch(()=>{});
  }
}
module.exports={prepareWeeklyCloudArchive};
