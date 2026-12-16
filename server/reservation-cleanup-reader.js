'use strict';
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const {waitForWorkerResult}=require('./worker-result-lifecycle');
const MAX_WORKER_TIME_MS = 120000;

// Caller holds a single-flight slot. A hung /data I/O never stacks readers.
function createReservationCleanupReader({
  WorkerClass = Worker,
  workerPath = path.join(__dirname, 'reservation-cleanup-reader-worker.js'),
  timeoutMs = MAX_WORKER_TIME_MS,
} = {}) {
  return function readExpiredReservationsBatch(source, afterId = 0, limit = 8) {
    if (typeof source !== 'string' || !source)
      return Promise.reject(new TypeError('Database source is required'));
    const cursor = Number.isSafeInteger(afterId) && afterId > 0 ? afterId : 0;
    const size = Number.isSafeInteger(limit) ? Math.max(1, Math.min(20, limit)) : 8;
    let worker;
    try{
      worker=new WorkerClass(workerPath,{
        workerData:{source,afterId:cursor,limit:size},
        resourceLimits:{maxOldGenerationSizeMb:32},
      });
    }catch(error){return Promise.reject(error);}
    return waitForWorkerResult(worker,{
      timeoutMs,
      decode(message){
        if(message?.ok===true&&Array.isArray(message.rows))return message.rows;
        throw new Error('Reservation cleanup reader: '+(message?.code||'invalid response'));
      },
      timeoutError:()=>new Error('Reservation cleanup reader timed out'),
      exitError:code=>new Error('Reservation cleanup reader exited: '+code),
    });
  };
}
const readExpiredReservationsBatch=createReservationCleanupReader();
module.exports={
  createReservationCleanupReader, readExpiredReservationsBatch,
};

