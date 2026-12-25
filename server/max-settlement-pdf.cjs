'use strict';
// Only a single explicitly requested export is in flight. All financial
// calculations are the existing on-demand read-only statement.
const {project,MAX_ROWS}=require('./settlement-pdf-contract.cjs');
const {renderSettlementPdf}=require('./settlement-pdf-cloud.cjs');
const {sendPdfToPrivateMax}=require('./settlement-pdf-delivery.cjs');
const fail=(message,statusCode=400)=>Object.assign(Error(message),{statusCode,publicMessage:true});
function createSettlementPdfService({build,render=renderSettlementPdf,deliver=sendPdfToPrivateMax,now=()=>new Date()}={}){
 let busy=false;
 return async function send(db,body,access){
  const authorize=()=>{access.authorize();if(!db.prepare("SELECT id FROM admins WHERE id=? AND active=1 AND role='super'").get(access.adminId))throw fail('Требуется суперадминистратор.',403);};
  authorize();
  if(body?.action!=='person_pdf'||!['partner','owner','manager'].includes(body.role)||!Number.isSafeInteger(body.id)||body.id<=0||!['cycle','calendar'].includes(body.period)||Object.keys(body).some(k=>!['action','role','id','period','person_key','init_data'].includes(k))||
     (Object.hasOwn(body,'person_key')&&(typeof body.person_key!=='string'||!/^[a-f0-9]{16}$/.test(body.person_key))))throw fail('Выберите получателя и закрытый период.');
  if(busy)throw fail('Другой PDF ещё формируется. Повторите запрос после завершения.',409);
  busy=true;
  try{
   const at=now();
   let data;
   if(build)data=await build(db,body,access.adminId,at);
   else {
    const center=require('./max-settlement-center');
    const list=center.execute(db,{action:'list'},access.adminId);
    const person=list.people.find(p=>p.members.some(m=>m.role===body.role&&m.id===body.id));
    if(!person)throw fail('Получатель не найден.',404);
    if(body.person_key&&body.person_key!==person.key)throw fail('Состав ролей изменился. Обновите центр расчётов.',409);
    data=require('./max-settlement-people').buildReport(db,list,{...body,person_key:person.key},at);
   }
   if((data.accruals?.length||0)+(data.operations?.length||0)>MAX_ROWS)throw fail('В отчёте больше 500 строк. PDF не сформирован; полная детализация доступна в центре расчётов.',413);
   let dto;try{dto=project(data,at);}catch{throw fail('Отчёт превышает безопасный формат облачного PDF. Данные не отправлены.',413);}
   authorize();
   const pdf=await render(dto,{authorize});
   authorize();
   const caption='ХвостМаркет — отчёт по расчётам\n'+dto.recipient+'\n'+dto.period.start+' — '+dto.period.end+' (Красноярск)\nТолько для суперадминистратора. Сформировано по запросу.\nС уважением, команда ХвостМаркет';
   const sent=await deliver({userId:access.userId,token:access.token,pdf,filename:'hvostmarket-settlement-'+dto.period.start+'-'+dto.period.end+'.pdf',caption,authorize});
   if(!sent?.messageId)throw fail('MAX не подтвердил отправку PDF. Проверьте личный чат.',502);
   return {ok:true,delivery:'private_max',start:dto.period.start,end:dto.period.end};
  }finally{busy=false;}
 };
}
const sendSettlementPdf=createSettlementPdfService();
module.exports={createSettlementPdfService,sendSettlementPdf};
