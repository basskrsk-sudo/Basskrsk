'use strict';
// Ignore repeat reads of the same cache entry. A genuinely renewed check of
// an unresolved operation counts as persistent failure, not another worker.
const IO_CONFIRM_INTERVAL_MS=55000;
const HEALTH_STARTUP_DELAY_MS=120000;
function createIoAlertTracker({record,notify,now=Date.now}){
  const states=new Map();
  function observe(type,{status,timedOut=false,probeAt,attempted=false,at=now(),detail}){
    if(!['ok','error'].includes(status)||!Number.isFinite(probeAt)||probeAt<=0)return;
    const prev=states.get(type)||{probeAt:null,firstTimeoutAt:null,confirmed:false,notification:null};
    const newResult=prev.probeAt!==probeAt;
    const persistent=timedOut&&attempted&&prev.firstTimeoutAt!==null&&
      at-prev.firstTimeoutAt>=IO_CONFIRM_INTERVAL_MS;
    if(!newResult&&!persistent)return;
    const state={...prev,probeAt};
    if(status==='ok'){
      if(prev.firstTimeoutAt!==null||prev.confirmed){
        const message='Восстановлено: '+(type==='storage'?'запись в /data':'чтение SQLite')+
          '. Диагностическая проверка успешна.';
        record('recovered','info',message);
        if(prev.confirmed&&prev.notification){
          void prev.notification.then(sent=>{
            if(sent)return notify(type,'info',message,{recovery:true});
          }).catch(()=>{});
        }
      }
      states.set(type,{probeAt,firstTimeoutAt:null,confirmed:false,notification:null});
      return;
    }
    if(!state.confirmed){
      if(timedOut&&state.firstTimeoutAt===null){
        state.firstTimeoutAt=at;
        record(type,'warning',detail+' Одиночный таймаут, ожидается подтверждение.');
      }else if(!timedOut||at-state.firstTimeoutAt>=IO_CONFIRM_INTERVAL_MS){
        state.confirmed=true;
        const message=timedOut?'Повторная проверка подтвердила проблему. '+detail:detail;
        record(type,'critical',message);
        state.notification=Promise.resolve().then(()=>notify(type,'critical',message)).catch(()=>false);
      }
    }
    states.set(type,state);
  }
  function needsConfirmation(type){
    const state=states.get(type);
    return !!state&&!state.confirmed&&state.firstTimeoutAt!==null;
  }
  return {observe,needsConfirmation};
}
function createDelayedSampler({sample,onError=()=>{},delayMs=HEALTH_STARTUP_DELAY_MS,
  intervalMs=60000,setTimer=setTimeout,clearTimer=clearTimeout,
  setRepeating=setInterval,clearRepeating=clearInterval}){
  let initial=null,repeating=null,started=false;
  function tick(){return Promise.resolve().then(sample).catch(onError);}
  return {
    start(){
      if(started)return false;
      started=true;
      initial=setTimer(()=>{
        initial=null;
        if(!started)return;
        repeating=setRepeating(tick,intervalMs);
        repeating?.unref?.();
        return tick();
      },delayMs);
      initial?.unref?.();
      return true;
    },
    stop(){
      started=false;
      if(initial!==null)clearTimer(initial);
      if(repeating!==null)clearRepeating(repeating);
      initial=null;repeating=null;
    },
    get started(){return started;},
  };
}
module.exports={createIoAlertTracker,createDelayedSampler,IO_CONFIRM_INTERVAL_MS,HEALTH_STARTUP_DELAY_MS};
