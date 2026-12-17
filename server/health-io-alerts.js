'use strict';
// A single incident for related SQLite and persistent-volume failures.
// Notification policy is independent of the bounded probe deadlines.
const IO_CONFIRM_INTERVAL_MS=55000;
const IO_ALERT_AFTER_MS=5*60*1000;
const HEALTH_STARTUP_DELAY_MS=120000;
const IO_RECOVERY_SAMPLES=2;
const LABELS={database:'SQLite (чтение)',storage:'/data (запись)'};
function createIoAlertTracker({record,notify,now=Date.now}){
  const states=new Map();
  let incident=null,capacityUnavailable=false;
  function observeBatch(observations,{capacity=null,context='',incidentContext=null,at=now()}={}){
    // statfs is auxiliary: an unavailable reading is not evidence that the
    // disk is full, and never opens a Telegram incident by itself.
    if(capacity&&!capacity.skipped&&!capacity.cached){
      if(capacity.timed_out===true&&!capacityUnavailable){
        capacityUnavailable=true;
        record('storage_capacity','warning','Таймаут statfs: свободное место не определено. '+context);
      }else if(Number.isFinite(capacity.free)&&capacityUnavailable){
        capacityUnavailable=false;
        record('recovered','info','Восстановлено измерение свободного места.');
      }
    }
    let confirmedNow=false,hardError=false,newHardError=false;
    for(const o of observations){
      const {type,status,timedOut=false,probeAt,attempted=false,detail}=o;
      if(!Object.hasOwn(LABELS,type)||!['ok','error'].includes(status)||
          !Number.isFinite(probeAt)||probeAt<=0)continue;
      const prev=states.get(type)||{probeAt:null,affected:false,healthy:0,
        firstBadAt:null,status:null,timedOut:false,detail:''};
      // Reject older observations; only a newer success can advance recovery.
      if(prev.probeAt!==null&&probeAt<prev.probeAt)continue;
      const fresh=prev.probeAt!==probeAt;
      if(!fresh&&!(status==='error'&&timedOut&&attempted&&prev.affected))continue;
      const state={...prev,probeAt,status,timedOut,detail};
      if(status==='ok'){
        // Repeated reads of one cached success cannot close an incident.
        if(prev.affected&&fresh){
          state.healthy=prev.healthy+1;
          state.firstBadAt=null;
          if(state.healthy>=IO_RECOVERY_SAMPLES){
            state.affected=false;
            record('recovered','info','Восстановлено: '+LABELS[type]+'. Две успешные проверки.');
          }
        }
      }else{
        state.affected=true;
        state.healthy=0;
        state.firstBadAt=prev.status==='error'&&prev.firstBadAt!==null?prev.firstBadAt:at;
        if(!prev.affected||prev.status!=='error'||prev.timedOut!==timedOut)
          record(type,timedOut?'warning':'critical',detail+' '+context);
        if(!incident)incident={startedAt:at,notification:null,affected:new Set(),hardReported:false};
        incident.affected.add(type);
        // A genuine I/O error (not a timeout) is never delayed. A repeated
        // active lookup of an unresolved timed-out operation confirms that
        // it remains outstanding, without creating another native worker.
        if(!timedOut){
          hardError=true;confirmedNow=true;
          newHardError=newHardError||prev.status!=='error'||prev.timedOut;
        }else if(at-state.firstBadAt>=IO_ALERT_AFTER_MS&&(fresh||attempted)){
          confirmedNow=true;
        }
      }
      states.set(type,state);
    }
    if(!incident)return;
    const affected=[...states.entries()].filter(([,state])=>state.affected);
    const hardErrorWasAnnounced=hardError&&!incident.notification;
    // Evaluate the known backup window against the whole observed incident,
    // not only the idle phase when the five-minute alarm finally fires.
    const extraContext=()=>{
      const extra=typeof incidentContext==='function'?incidentContext({startedAt:incident.startedAt,at}):'';
      return [context,extra].filter(Boolean).join('\n');
    };
    if(confirmedNow&&!incident.notification){
      incident.hardReported=hardError;
      const details=affected.map(([type,state])=>LABELS[type]+': '+
        (state.status==='ok'?'ожидается подтверждение восстановления':
          state.timedOut?'таймаут диагностики':'ошибка ввода-вывода'));
      if(capacityUnavailable)details.push('Свободное место: не удалось проверить');
      const detailsContext=extraContext();
      const message='Задержки хранилища. '+(hardError?'Обнаружена явная ошибка ввода-вывода.':
        'Повторные проверки подтверждают таймаут спустя не менее 5 минут после первого сбоя.')+
        '\n'+details.join('\n')+(detailsContext?'\n'+detailsContext:'')+
        '\nЭто результаты диагностики, не подтверждение остановки всех покупок.';
      record('storage_incident','critical',message);
      incident.notification=Promise.resolve().then(()=>notify('storage_incident','critical',message)).catch(()=>false);
    }
    if(newHardError&&incident.notification&&!incident.hardReported&&!hardErrorWasAnnounced){
      // Escalate once if a previously reported timeout becomes an explicit
      // error, rather than silently hiding a new, more serious failure.
      incident.hardReported=true;
      const detailsContext=extraContext();
      const message='Задержки хранилища: обнаружена явная ошибка ввода-вывода.\n'+
        affected.filter(([,state])=>state.status==='error'&&!state.timedOut)
          .map(([type])=>LABELS[type]).join(', ')+(detailsContext?'\n'+detailsContext:'');
      record('storage_incident','critical',message);
      incident.notification=incident.notification.then(async sent=>{
        const delivered=await notify('storage_incident','critical',message).catch(()=>false);
        return sent||delivered;
      });
    }
    if(affected.length===0){
      const completed=incident;incident=null;
      const duration=Math.max(0,Math.round((at-completed.startedAt)/60000));
      const message='Хранилище восстановлено. '+[...completed.affected].map(type=>LABELS[type]).join(', ')+
        ': по две успешные проверки. Интервал наблюдения: '+duration+' мин.'+
        (capacityUnavailable?' Свободное место пока не подтверждено.':'');
      record('recovered','info',message);
      if(completed.notification)void completed.notification.then(sent=>{
        if(sent)return notify('storage_incident','info',message,{recovery:true});
      }).catch(()=>{});
    }
  }
  function needsConfirmation(type){
    // Continue active rechecks until two distinct successes, even after
    // notification. Routine probe periods only apply to healthy components.
    return states.get(type)?.affected===true;
  }
  return {observeBatch,needsConfirmation};
}
// Construct detailed messages only when a new warning needs recording.
// The transition and recovery policy is unchanged.
function createHealthTransitions({record,notify}){
  const states=new Map();
  return function transition(type,bad,severity,detail){
    const previous=states.get(type);
    if(bad&&previous!==true){
      const message=typeof detail==='function'?detail():detail;
      record(type,severity,message);
      void notify(type,severity,message);
    }
    if(!bad&&previous===true)record('recovered','info','Восстановлено: '+type);
    states.set(type,!!bad);
  };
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
module.exports={createIoAlertTracker,createDelayedSampler,createHealthTransitions,IO_CONFIRM_INTERVAL_MS,IO_ALERT_AFTER_MS,IO_RECOVERY_SAMPLES,HEALTH_STARTUP_DELAY_MS};
