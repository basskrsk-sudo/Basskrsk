'use strict';
// A single process-local lease for optional bulk maintenance. No queues,
// polling, database writes, or blocking of checkout/webhooks/public health.
function createMaintenanceGate({now=Date.now}={}){
  let active=null,lastCompleted=null;
  function tryAcquire(name){
    if(!['backup','tier_review','health_io'].includes(name))throw new TypeError('Unknown maintenance job');
    if(active)return null;
    const lease={name,started_at:new Date(now()).toISOString()};
    active=lease;
    return ()=>{
      if(active!==lease)return;
      lastCompleted={...lease,finished_at:new Date(now()).toISOString()};
      active=null;
    };
  }
  function snapshot(){
    return {active:active?{...active}:null,last_completed:lastCompleted?{...lastCompleted}:null};
  }
  return {tryAcquire,snapshot};
}
const maintenanceGate=createMaintenanceGate();
module.exports={createMaintenanceGate,maintenanceGate};
