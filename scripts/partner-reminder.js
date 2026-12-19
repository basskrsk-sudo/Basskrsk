'use strict';
const {telegram,telegramFailureCode}=require('./site-uptime-monitor');
const MESSAGE=[
  '🔔 ХвостМаркет — пора подготовить рассылку партнёрам.',
  '/partner10 — запросить итоги за последние 10 суток, включая сегодня (после подтверждения).',
  'Добавьте новости, новинки и планы. /clubpost — подготовить публикацию.',
  'Расчёты и отправка партнёрам автоматически не выполняются.'
].join('\n');

function isReminderDay(ms=Date.now()){
  const d=new Date(ms+7*3600000);
  const day=d.getUTCDate(),month=d.getUTCMonth();
  return day===10||day===20||day===30||
    (month===1&&day===new Date(Date.UTC(d.getUTCFullYear(),2,0)).getUTCDate());
}
async function runPartnerReminder({
  now=Date.now,notify=telegram,
  token=process.env.HM_MONITOR_TELEGRAM_TOKEN,
  chatId=process.env.HM_PARTNER_REMINDER_CHAT_ID||process.env.HM_MONITOR_CHAT_ID,
  manual=false,logger=console
}={}){
  if(!manual&&!isReminderDay(now()))return {status:'skipped'};
  // Never send an owner reminder to a channel or group.
  if(!token||!/^[1-9]\d*$/.test(String(chatId||''))){
    logger.error('Private Telegram reminder chat or token is not configured');
    return {status:'failed'};
  }
  const result=await notify(MESSAGE,{token,chatId:String(chatId)});
  if(!result.sent){
    logger.error('Reminder not delivered: '+telegramFailureCode(result));
    return {status:'failed'};
  }
  logger.log('Partner reminder sent');
  return {status:'sent'};
}
if(require.main===module){
  runPartnerReminder({manual:process.env.HM_REMINDER_MANUAL==='true'})
    .then(r=>{if(r.status==='failed')process.exitCode=1;})
    .catch(()=>{console.error('Partner reminder failed');process.exitCode=1;});
}
module.exports={MESSAGE,isReminderDay,runPartnerReminder};
