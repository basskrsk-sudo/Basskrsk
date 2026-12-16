'use strict';
// One PDF worker at a time; one waiting request at most. On low-RAM Amvera,
// parallel ImageMagick renderers can exhaust the container.
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const {waitForWorkerResult}=require('./worker-result-lifecycle');

function createWeeklyPdfRunner({
  WorkerClass = Worker,
  workerPath = path.join(__dirname, 'weekly-report-pdf-worker.js'),
  timeoutMs = 180000,
  maxQueued = 1,
  acquireSlot = () => ({release(){}}),
} = {}) {
  let running = false;
  const queue = [];

  function runWorker(report,outputPath){
    let worker;
    try{
      worker=new WorkerClass(workerPath,{
        workerData:{report,outputPath},
        resourceLimits:{maxOldGenerationSizeMb:128},
      });
    }catch(error){return Promise.reject(error);}
    return waitForWorkerResult(worker,{
      timeoutMs,
      decode(message){
        if(message?.ok===true)return outputPath;
        throw new Error(message?.error||'PDF не сформирован');
      },
      timeoutError:()=>new Error('Превышено время формирования PDF'),
      exitError:code=>new Error('Формирование PDF остановлено (код '+code+')'),
    });
  }

  function drain() {
    if (running || !queue.length) return;
    running = true;
    const task = queue.shift();
    let slot;
    try { slot=acquireSlot('weekly-report'); }
    catch(error){ running=false;task.reject(error);drain();return; }
    runWorker(task.report, task.outputPath).then(task.resolve, task.reject)
      .finally(() => { try{slot.release();}finally{running = false; drain();} });
  }

  return function renderWeeklyPdf(report, outputPath) {
    if (!report || typeof report !== 'object' ||
        typeof outputPath !== 'string' || !outputPath) {
      return Promise.reject(new TypeError('Некорректные данные PDF'));
    }
    if (running && queue.length >= maxQueued) {
      const error = new Error('Формирование отчётов занято. Повторите запрос позднее.');
      error.statusCode = 503;
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      queue.push({ report, outputPath, resolve, reject });
      drain();
    });
  };
}
const renderWeeklyPdf = createWeeklyPdfRunner({acquireSlot:require('./pdf-resource-gate').acquirePdfSlot});
module.exports = { createWeeklyPdfRunner, renderWeeklyPdf };
