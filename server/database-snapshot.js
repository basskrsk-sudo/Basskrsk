'use strict';
// VACUUM INTO is synchronous inside SQLite, so it must run outside the HTTP
// event loop. Independent read-only WAL connection keeps website requests
// responsive while a backup is being built.
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const {waitForWorkerResult}=require('./worker-result-lifecycle');
const {maintenanceGate}=require('./maintenance-gate');
const MAX_SNAPSHOT_TIME_MS = 120000;
let queue = Promise.resolve();

function runWorker(source,destination,timeoutMs,{WorkerClass=Worker}={}){
  let worker;
  try{
    worker=new WorkerClass(path.join(__dirname,'database-snapshot-worker.js'),{
      workerData:{source,destination},
    });
  }catch(error){return Promise.reject(error);}
  return waitForWorkerResult(worker,{
    timeoutMs,
    decode(message){
      if(message?.ok===true)return destination;
      throw new Error(message?.error||'Не удалось создать резервную копию SQLite');
    },
    timeoutError:()=>new Error('Превышено время создания резервной копии SQLite'),
    exitError:code=>new Error('Поток резервного копирования остановился (код '+code+')'),
  });
}

function createDatabaseSnapshot(source, destination, { timeoutMs = MAX_SNAPSHOT_TIME_MS, signal } = {}) {
  if (!source || !destination) return Promise.reject(new Error('Не указан путь базы данных или снимка'));
  // Never launch two VACUUM INTO operations in parallel. Failed jobs must not
  // poison the queue and block all later backups.
  if(signal?.aborted)return Promise.reject(signal.reason);
  const job = queue.then(async()=>{
    signal?.throwIfAborted();
    const release=await maintenanceGate.acquireBackup();
    try{
      // Do not start a queued native snapshot for a disconnected browser.
      // Once started, let the worker finish before releasing its workspace.
      signal?.throwIfAborted();
      return await runWorker(source,destination,timeoutMs);
    }
    finally{release();}
  });
  queue = job.catch(() => {});
  return job;
}

module.exports = { createDatabaseSnapshot, runWorker };
