'use strict';
// Event-driven, fixed-cardinality counters. No storage, timer, queue,
// customer identifiers, URLs, credentials or provider error text.
const COOLDOWN_MS=15*60*1000;
const CODES=Object.freeze({
  provider_not_configured:'ЮKassa не настроена',
  provider_unavailable:'Не удалось подтвердить статус существующего платежа',
  payment_mismatch:'Платёж не соответствует заказу',
  confirmation_missing:'ЮKassa не вернула пригодную ссылку для ожидающего платежа',
});
function createHostedPaymentDiagnostics({now=Date.now,notify=message=>require('./telegram').sendTelegram(message),log=console.warn}={}){
  const counts=Object.fromEntries(Object.keys(CODES).map(key=>[key,0]));
  let lastAlertAt=null,lastIssueAt=null,inFlight=false,alertAttempts=0,alertsDelivered=0;
  function record(code){
    if(!Object.hasOwn(CODES,code))return false;
    counts[code]++;
    const t=now();lastIssueAt=t;
    if(inFlight||lastAlertAt!==null&&t-lastAlertAt<COOLDOWN_MS)return true;
    lastAlertAt=t;alertAttempts++;inFlight=true;
    const message='🔴 <b>ХвостМаркет · Проблема перехода к оплате</b>\n'+CODES[code]+
      '\nОбнаружено при проверке действующего заказа. Проверьте ЮKassa и состояние магазина. Повторные уведомления ограничены.';
    try{log('[hosted-payment] '+code);}catch(_){}
    // Notification is detached from the payment response; at most one
    // pending delivery and no retries beyond the existing Telegram sender.
    Promise.resolve().then(()=>notify(message)).then(result=>{if(result?.ok)alertsDelivered++;},()=>{}).finally(()=>{inFlight=false;});
    return true;
  }
  function snapshot(){return {counts:{...counts},last_issue_at:lastIssueAt===null?null:new Date(lastIssueAt).toISOString(),
    alert_attempts:alertAttempts,alerts_delivered:alertsDelivered,alert_cooldown_ms:COOLDOWN_MS,retention:'process'};}
  return {record,snapshot};
}
const hostedPaymentDiagnostics=createHostedPaymentDiagnostics();
module.exports={createHostedPaymentDiagnostics,hostedPaymentDiagnostics,COOLDOWN_MS};
