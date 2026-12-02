'use strict';
// Process-local coordination of optional bulk maintenance. Backups have
// priority over new background probes and tier reviews. The snapshot module
// already serializes its callers, so there is at most one waiting backup.
// Public readiness, checkout and payment webhooks never acquire this lease.
function createMaintenanceGate({now=Date.now}={}){
  let active=null,lastCompleted=null,waitingBackup=null;
  function acquire(name){
    const lease={name,started_at:new Date(now()).toISOString()};
    active=lease;
    return ()=>{
      if(active!==lease)return;
      lastCompleted={...lease,finished_at:new Date(now()).toISOString()};
      active=null;
      if(waitingBackup){
        const wake=waitingBackup;waitingBackup=null;
        wake(acquire('backup'));
      }
    };
  }
  function tryAcquire(name){
    if(!['backup','tier_review','health_io','owner_month_report','payout_period_preview'].includes(name))throw new TypeError('Unknown maintenance job');
    if(active||waitingBackup)return null;
    return acquire(name);
  }
  function acquireBackup(){
    if(!active)return Promise.resolve(acquire('backup'));
    if(waitingBackup)return Promise.reject(new Error('Backup already waiting'));
    return new Promise(resolve=>{waitingBackup=resolve;});
  }
  function snapshot(){
    return {active:active?{...active}:null,backup_waiting:!!waitingBackup,
      last_completed:lastCompleted?{...lastCompleted}:null};
  }
  return {tryAcquire,acquireBackup,snapshot};
}
const maintenanceGate=createMaintenanceGate();
module.exports={createMaintenanceGate,maintenanceGate};
