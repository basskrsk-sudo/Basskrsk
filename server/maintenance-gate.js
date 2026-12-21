'use strict';
// Process-local coordination of optional bulk maintenance. Backups have
// priority over new background probes and tier reviews. The snapshot module
// already serializes its callers, so there is at most one waiting backup.
// Public readiness, checkout and payment webhooks never acquire this lease.
function createMaintenanceGate({now=Date.now}={}){
  let active=null,render=null,lastCompleted=null,waitingBackup=null;
  const bulkListeners=new Set();
  function isBulkActive(){return Boolean(render||waitingBackup||(active&&active.name!=='health_io'));}
  function onBulkStart(listener){
    if(typeof listener!=='function')throw new TypeError('Expected bulk maintenance listener');
    bulkListeners.add(listener);
    return ()=>bulkListeners.delete(listener);
  }
  function notifyBulkStart(){
    // Advisory cleanup only: a listener failure must not stop backups or
    // reports. Never wait here for native I/O or for public payment paths.
    for(const listener of bulkListeners){try{listener();}catch(_){}}
  }
  function wakeBackup(){
    if(active||render||!waitingBackup)return;
    const wake=waitingBackup;waitingBackup=null;
    wake(acquire('backup'));
  }
  function acquire(name){
    const lease={name,started_at:new Date(now()).toISOString()};
    active=lease;
    if(name!=='health_io')notifyBulkStart();
    return ()=>{
      if(active!==lease)return;
      lastCompleted={...lease,finished_at:new Date(now()).toISOString()};
      active=null;
      wakeBackup();
    };
  }
  function tryAcquire(name){
    if(!['backup','tier_review','health_io','owner_month_report','payout_period_preview','club_analytics','weekly_cloud_report'].includes(name))throw new TypeError('Unknown maintenance job');
    if(active||render||waitingBackup)return null;
    return acquire(name);
  }
  // Two reports already acquire their own maintenance lease before the
  // shared rendering slot. Allow only those exact nested combinations.
  // Public readiness and payment/order readers never wait for this gate.
  function tryAcquireRender(kind){
    if(render||waitingBackup)return null;
    if(active&&!((active.name==='owner_month_report'&&kind==='owner-month')||
      (active.name==='payout_period_preview'&&kind==='payout-preview-read')))return null;
    const lease={kind};render=lease;
    notifyBulkStart();
    return ()=>{if(render!==lease)return;render=null;wakeBackup();};
  }
  function acquireBackup(){
    if(!active&&!render)return Promise.resolve(acquire('backup'));
    if(waitingBackup)return Promise.reject(new Error('Backup already waiting'));
    return new Promise(resolve=>{waitingBackup=resolve;notifyBulkStart();});
  }
  function snapshot(){
    return {active:active?{...active}:null,render_active:!!render,backup_waiting:!!waitingBackup,
      last_completed:lastCompleted?{...lastCompleted}:null};
  }
  return {tryAcquire,tryAcquireRender,acquireBackup,snapshot,isBulkActive,onBulkStart};
}
const maintenanceGate=createMaintenanceGate();
module.exports={createMaintenanceGate,maintenanceGate};
