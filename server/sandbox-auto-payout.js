'use strict';
// A single explicitly armed pending order in this process. No scheduler,
// startup read, persistent arming state, production payout or new secret.
// Restart/expiry disarms. The existing sandbox journal is durable.
const TTL=15*60*1000;
const positiveId=x=>/^[1-9]\d{0,19}$/.test(String(x||''));
function createAutoPilot({now=Date.now,authorize,findPending,execute,notify}){
  let armed=null,running=null;
  function active(){
    if(armed&&now()>=armed.expiresAt)armed=null;
    return armed;
  }
  function allowed(chatId,senderId,chatType){
    return chatType==='private'&&positiveId(chatId)&&String(chatId)===String(senderId)&&
      authorize(String(chatId),String(senderId))===true;
  }
  function command({action,selector,chatId,senderId,chatType}){
    if(!allowed(chatId,senderId,chatType))return {status:'forbidden'};
    const chat=String(chatId),current=active();
    if(running){
      return {status:'running',message:running.chat===chat?
        'Тест уже запущен по заказу '+running.display+'. Отменить отправленный запрос нельзя.':
        'Другой личный тест выполняется.'};
    }
    if(current&&current.chat!==chat)return {status:'busy',message:'Другой личный тест уже разрешён.'};
    if(action==='status'){
      return current?{status:'armed',message:'🧪 Автотест ожидает оплату заказа '+current.display+
        '. Осталось '+Math.ceil((current.expiresAt-now())/60000)+' мин. Только тестовый кошелёк.'}:
        {status:'off',message:'Автотест выключен. Для запуска: /payoutauto номер неоплаченного заказа.'};
    }
    if(action==='off'){
      armed=null;
      return {status:'off',message:'Автотест выключен. Уже созданные тестовые выплаты не изменяются.'};
    }
    if(action!=='arm')return {status:'forbidden'};
    if(!selector)return {status:'help',message:'Создайте свой заказ, пока не оплачивайте. Укажите его номер: /payoutauto ХМ-00000. Разрешение на один заказ на 15 минут.'};
    if(current)return {status:'armed',message:'Уже ожидается оплата заказа '+current.display+
      '. Для замены сначала /payoutautooff.'};
    const o=findPending(selector);
    if(!o||o.status!=='pending'||!Number.isSafeInteger(o.id)||o.id<1||
      typeof o.order_code!=='string'||!o.order_code||!o.yookassa_payment_id)
      return {status:'not_pending',message:'Нужен существующий неоплаченный заказ с созданным платежом ЮKassa. Откройте оплату, но не подтверждайте её. Проверьте номер.'};
    const display=String(o.display_number||o.id);
    // Keep only identifiers required to match the one authorized order.
    armed={id:o.id,code:o.order_code,display,chat,expiresAt:now()+TTL};
    return {status:'armed',message:'🧪 Автотест разрешён только для заказа '+display+
      ' на 15 минут. Теперь оплатите его обычным способом. После подтверждения оплаты бот проверит только роли, выбравшие ЮKassa в своём кабинете, и пришлёт результат. Остальные — накопление. Реальные вознаграждения не перечисляются. /payoutautooff — отмена.'};
  }
  async function onPaid(order){
    // Fast path for every unrelated sale: memory only, no DB/network/formatting.
    const a=active();
    if(!a||running||order?.id!==a.id||order?.order_code!==a.code||
      order?.status!=='paid'||!order.yookassa_payment_id)return {status:'ignored'};
    // Consume permission synchronously before any await. Durable duplicate
    // prevention for each role remains the sandbox_order_payouts journal.
    armed=null;running=a;
    try{
      if(!authorize(a.chat,a.chat))return {status:'forbidden'};
      let result;
      try{result=await execute(a.id,a.chat);}
      catch(_){result={status:'error',message:'Автотест не подтверждён. Проверьте /payoutorderstatus '+a.display+'. Не повторяйте неизвестную операцию.'};}
      if(!authorize(a.chat,a.chat))return {status:'forbidden'};
      const message='🧪 Автоматический тест после подтверждения оплаты\n\n'+
        (result?.message||('Тест не завершён. Проверьте /payoutorderstatus '+a.display+'.'));
      try{
        const sent=await notify(a.chat,message);
        return {status:result?.status||'error',notified:sent?.ok===true};
      }catch(_){return {status:result?.status||'error',notified:false};}
    }finally{running=null;}
  }
  return {command,onPaid};
}
const authorize=(chat,sender)=>require('./report-access').mayReadOwnerReport(chat,sender);
const singleton=createAutoPilot({
  authorize,
  findPending(selector){
    const db=require('./db'),{selectOrder}=require('./sandbox-order-payouts');
    const order=selectOrder(db,selector);
    if(!order||order.status!=='pending')return null;
    return db.prepare('SELECT id,display_number,order_code,status,yookassa_payment_id FROM orders WHERE id=? AND status=\'pending\'').get(order.id);
  },
  execute(orderId,chat){
    return require('./sandbox-order-payouts').handleOrderCommand({
      action:'order',selector:String(orderId),chatId:chat,senderId:chat,chatType:'private',isSuperAdmin:authorize,onlyOptedIn:true});
  },
  notify(chat,message){
    const {escapeTelegramHtml}=require('./telegram-formatting');
    return require('./telegram').sendToChat(chat,escapeTelegramHtml(message),{noRetry:true});
  }
});
module.exports={TTL,createAutoPilot,command:singleton.command,onPaid:singleton.onPaid};
