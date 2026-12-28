'use strict';
// Preserve historical records. Old approval actions never change rates.
const RETIRED='Автоматическое изменение ставок отключено. Действующий процент сохраняется.';
function retired(){return {ok:false,message:RETIRED};}
function activeSuperAdmin(chatId){
 const id=String(chatId||'');
 if(!/^\d{1,20}$/.test(id))return null;
 return require('./db').prepare("SELECT id,login,full_name,telegram_chat_id FROM admins WHERE role='super' AND active=1 AND telegram_chat_id=? ORDER BY id LIMIT 1").get(id)||null;
}
function sameRate(a,b){return Math.abs(Number(a)-Number(b))<0.000001;}
function markPendingStale(){return 0;}
function requestTierDowngrade(){return null;}
function pendingApprovals(){return [];}
async function notifyPendingTierApprovals(){return {delivered:0,failed:0};}
async function decideTierDowngrade(){return retired();}
function noop(){}
function createTierApprovalScheduler(){return {start:noop,wake:noop,stop:noop};}
module.exports={sameRate,activeSuperAdmin,markPendingStale,requestTierDowngrade,pendingApprovals,
 notifyPendingTierApprovals,requestCardList:retired,decideTierDowngrade,
 startTierApprovalNotifications:noop,stopTierApprovalNotifications:noop,wakeTierApprovalNotifications:noop,
 createTierApprovalScheduler,TIER_APPROVAL_RETRY_MS:600000,TIER_APPROVAL_IDLE_MS:1800000};
