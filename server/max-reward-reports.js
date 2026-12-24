'use strict';

// This is an on-demand, read-only export. The existing payout/confirmation
// ledgers remain authoritative. No new payout, snapshot, or partner message.
function fail(message,statusCode=400){return Object.assign(new Error(message),{statusCode,publicMessage:true});}
const {payoutMethodLabel}=require('./payout-methods');
function depositHeld(db,person){
  if(typeof db?.prepare!=='function')return false;
  for(const s of person.statements||[]){
    if(!['partner','owner'].includes(s.role)||!s.commission)continue;
    try{require('./partner-deposit-ledger').assertNoOutstandingAdvance(db,s.role,s.account_id);}
    catch(error){if(error.code==='DEPOSIT_SETTLEMENT_REQUIRED')return true;throw error;}
  }
  return false;
}
const LABELS={partner:'Грумер / рекомендатель',owner:'Владелец салона',manager:'Менеджер'};
function listRewardReports(db,kind,collect,now=new Date()){
  if(kind==='unpaid'){
    const report=(collect||require('./payout-brief').collectPayoutBrief)(now,{summaryOnly:true,monthly:true});
    return {kind,period:report.period,payout_method_groups:(report.payout_method_groups||[]).map(g=>({label:g.label,amount:g.amount})),recipients:report.people.map(p=>({key:p.selection_key,name:p.name,roles:p.roles_label,
      points:[...new Set(p.statements.map(s=>s.point).filter(Boolean))].join(', '),amount:p.total,
      payout_method_label:depositHeld(db,p)?'Есть аванс — сначала сверка в MAX':require('./payout-brief').payoutMethodDescription(p)}))};
  }
  if(kind!=='period')throw fail('Выберите вид отчёта');
  const recipients=[];
  for(const role of Object.keys(LABELS)){
    const config=require('./payout-reports').roleConfig(role);
    const point=role==='manager'?"''":'COALESCE(p.name,\'\')';
    const join=role==='manager'?'':' LEFT JOIN points p ON p.id=r.point_id';
    const method=role==='manager'?'NULL':'r.payout_method';
    const rows=db.prepare('SELECT r.id,r.full_name AS name,'+point+' AS point,'+method+' AS payout_method FROM '+config.table+' r'+join+' ORDER BY r.full_name,r.id').all();
    for(const row of rows)recipients.push({role,id:row.id,name:row.name,point:row.point,roles:LABELS[role],payout_method_label:payoutMethodLabel(row.payout_method)});
  }
  return {kind,recipients};
}
function createMaxRewardReports(db,{collect,generatePeriod,sendText,now=()=>new Date()}={}){
  let busy=false;
  const readBrief=collect||((...args)=>require('./payout-brief').collectPayoutBrief(...args));
  const readPeriod=generatePeriod||((...args)=>require('./payout-reports').generatePeriodReport(...args));
  const money=n=>Number(n||0).toLocaleString('ru-RU')+' ₽';
  function options(body){return listRewardReports(db,body?.kind,readBrief,now());}
  async function send(body,{userId,token,authorize}){
    if(busy)throw fail('Другой отчёт MAX ещё формируется. Повторите запрос после его завершения.',503);
    busy=true;
    try{
      authorize();
      let caption;
      if(body?.kind==='unpaid'){
        if(typeof body.key!=='string'||!/^[a-f0-9]{16}$/.test(body.key)||!Number.isSafeInteger(body.expected_total)||body.expected_total<0)
          throw fail('Выберите получателя справки из списка');
        const report=readBrief(now(),{recipientKey:body.key,monthly:true});
        const person=report.people.find(p=>p.selection_key===body.key);
        if(!person||person.total!==body.expected_total||(body.expected_period&&report.period.key!==body.expected_period))throw fail('Начисления изменились. Обновите список получателей.',409);
        const rows=person.statements.reduce((n,s)=>n+(s.sales||[]).length+(s.bonuses||[]).length+(s.refund_adjustments||[]).length+(s.refund_outstanding||[]).length+(s.refund_orders||[]).length+(s.refund_review||[]).length,0);
        if(rows>500)throw fail('Справка слишком объёмна. Используйте отчёт за более короткий период.',413);
        const {formatSaleDateTime,monthlyBreakdownLines,payoutMethodDescription}=require('./payout-brief');
        const held=depositHeld(db,person);
        caption=['ХвостМаркет — справка к выплате','Получатель: '+person.name,'Роли: '+person.roles_label,
          'Период: '+person.period.label,
          'Способ выплаты: '+payoutMethodDescription(person),
          'Срез начислений: '+formatSaleDateTime(report.generated_at)+' (Красноярск)',
          ...((person.prior_accrued||person.undated_accrued||person.adjustments_applied||person.deferred_commission)?monthlyBreakdownLines(person):[]),
          ...(held?['Внимание: есть незачтённый депозит. Не переводите указанную сумму без сверки аванса в MAX.']:[]),
          (held?'Начислено до зачёта: ':'К выплате: ')+money(person.total)].join('\n');
      }else if(body?.kind==='period'){
        if(!Object.hasOwn(LABELS,body.role)||!Number.isSafeInteger(body.recipient_id)||body.recipient_id<=0)throw fail('Выберите получателя отчёта');
        const report=readPeriod(db,body.role,body.recipient_id,body.start,body.end);
        if((report.items||[]).length+(report.bonuses||[]).length>500)throw fail('Отчёт слишком объёмный. Сократите период.',413);
        caption=['ХвостМаркет — расчёт вознаграждения','Получатель: '+report.recipient.name,
          'Роль: '+LABELS[body.role],'Период: '+body.start+' — '+body.end,
          'Способ выплаты: '+payoutMethodLabel(report.preferred_payout_method),
          'Начислено за период: '+money(report.accrued)].join('\n');
      }else throw fail('Выберите вид отчёта');
      authorize();
      const result=await (sendText||require('./max-reward-report-text').sendMaxRewardText)({userId,token,caption,authorize});
      if(!result?.messageId)throw fail('MAX не подтвердил отправку сводки',502);
      return {ok:true,message:'Текстовая сводка отправлена в ваш личный чат с ботом MAX. Партнёру отчёт не отправлялся.'};
    }finally{busy=false;}
  }
  return {options,send};
}
module.exports={createMaxRewardReports,listRewardReports};
