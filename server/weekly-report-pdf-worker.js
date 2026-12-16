'use strict';
// ImageMagick runs outside the HTTP event loop. Stream JPEGs into the final
// PDF instead of holding every JPEG and another full PDF buffer in memory.
// Do not require weekly-report.js here: its import opens/migrates SQLite.
const {parentPort,workerData}=require('node:worker_threads');
const {readContainerMemory}=require('./container-memory');
async function run(){
  try{
    if(!workerData||!workerData.report||!workerData.outputPath)
      throw new Error('Отсутствуют данные для формирования PDF');
    const checkpoint=()=>{
      const m=readContainerMemory();
      if(m.ratio!==null&&m.ratio>=0.90)
        throw new Error('Формирование PDF остановлено: недостаточно памяти. Повторите запрос позднее.');
    };
    await require('./weekly-report-pdf').buildPdfAsync(workerData.report,workerData.outputPath,{checkpoint});
    parentPort.postMessage({ok:true});
  }catch(error){parentPort.postMessage({ok:false,error:String(error.message||error)});}
}
void run();
