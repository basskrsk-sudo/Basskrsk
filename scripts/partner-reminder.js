'use strict';
const {telegram,telegramFailureCode}=require('./site-uptime-monitor');
const MESSAGE=[
  '🔔 ХвостМаркет — пора подвести итоги завершившегося отчётного дня и подготовить рассылку партнёрам.',
  '/partner10 — запросить статистику за последние 240 часов до момента запроса (после подтверждения).',
  'Добавьте новости, новинки и планы. /clubpost — подготовить публикацию.',
  'Расчёты и отправка партнёрам автоматически не выполняются.'
].join('\n');

function isReminderDay(ms=Date.now()){
  // Calendar in Moscow, matching the 09:00 MSK workflow schedule.
  const previous=new Date(ms+3*3600000-86400000);
  const day=previous.getUTCDate(),month=previous.getUTCMonth();
  return day===10||day===20||day===30||
    (month===1&&day===new Date(Date.UTC(previous.getUTCFullYear(),2,0)).getUTCDate());
}
async function runPartnerReminder({
  now=Date.now,notify=telegram,
  token=process.env.HM_PARTNER_REMINDER_TELEGRAM_TOKEN||process.env.HM_MONITOR_TELEGRAM_TOKEN,
  chatId=process.env.HM_PARTNER_REMINDER_CHAT_ID||process.env.HM_MONITOR_CHAT_ID,
  manual=false,logger=console
}={}){
  if(!manual&&!isReminderDay(now()))return {status:'skipped'};
  // Never send an owner reminder to a channel or group. Do not log secrets.
  const id=String(chatId||'');
  if(!token||!id||!/^[1-9]\d*$/.test(id)){
    const code=!token&&!id?'missing_both_secrets':!token?'missing_bot_token':!id?'missing_chat_id':'invalid_private_chat_id';
    logger.error('Private Telegram reminder not delivered: '+code+'. Configure the dedicated reminder secrets or existing monitor secrets in GitHub Actions.');
    return {status:'failed',code};
  }
  const message=manual?'🧪 Тест личного напоминания (рассылка не запускается).\n'+MESSAGE:MESSAGE;
  const result=await notify(message,{token,chatId:id});
  if(!result.sent){
    const code=telegramFailureCode(result);
    logger.error('Reminder not delivered: '+code);
    return {status:'failed',code};
  }
  logger.log('Partner reminder sent to private chat');
  return {status:'sent'};
}
if(require.main===module){
  runPartnerReminder({manual:process.env.HM_REMINDER_MANUAL==='true'})
    .then(r=>{if(r.status==='failed')process.exitCode=1;})
    .catch(()=>{console.error('Partner reminder failed');process.exitCode=1;});
}
module.exports={MESSAGE,isReminderDay,runPartnerReminder};
