'use strict';
// On-demand local preview only. Never approve labels or the monthly budget,
// issue a token, reserve a cloud invocation or contact Yandex from here.
const {projectReport,parseApproved}=require('./owner-pdf-contract.cjs');
const {readConfig,monthAt}=require('./owner-pdf-cloud.cjs');
const escapeHtml=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
function publicError(code,message){return Object.assign(new Error(message),{code,publicMessage:true});}
function proposeLabels(report){
  try{
    const unique=items=>Array.from(new Set(items)).sort();
    const raw=JSON.stringify({
      points:unique(report.points.map(p=>p.name)),
      products:unique(report.products.map(p=>p.name)),
      weights:unique(report.products.map(p=>p.weight).filter(v=>v!=null&&v!=='')),
      expenses:unique(report.expenses.map(e=>e.category).filter(v=>v!==null))
    });
    // Validate the same exact DTO used by the cloud path, including all
    // field limits. A suspected phone/email or an invalid field fails closed.
    projectReport(report,parseApproved(raw));
    return raw;
  }catch{
    throw publicError('OWNER_PDF_SETUP_DTO','Не удалось подготовить безопасный список: в отчёте есть неподходящие названия или данные вне поддерживаемого формата. Ничего не отправлено на Яндекс.');
  }
}
function prepareOwnerPdfSetup(report,env=process.env,at=Date.now(),{channel='telegram'}={}){
  const raw=proposeLabels(report);
  const max=channel==='max';
  const display=max?raw:'<pre>'+escapeHtml(raw)+'</pre>';
  if(display.length>3400)throw publicError('OWNER_PDF_SETUP_SIZE',
    'Список слишком велик для одного сообщения '+(max?'MAX':'Telegram')+'. Ничего не отправлено на Яндекс; требуется отдельная проверка названий.');
  let configReady=false;
  try{
    // This temporary object validates syntax and key identity only. It never
    // modifies process.env, approves a month or starts cloud computations.
    configReady=!!readConfig({...env,HM_OWNER_PDF_MODE:'cloud',
      HM_OWNER_PDF_APPROVED_MONTH:monthAt(at),HM_OWNER_PDF_APPROVED_LABELS:raw},at);
  }catch{}
  return {ok:true,...(max?{}:{parseMode:'HTML'}),message:[
    'Предлагаемый список для HM_OWNER_PDF_APPROVED_LABELS ('+report.period.key+').',
    'Проверьте все названия. Не подтверждайте список, если в нём есть персональные сведения.',
    display,
    configReady?'Локальная проверка формата ключа и настроек пройдена.':
      'Формат ключа или параметры подключения ещё не подтверждены. Проверьте переменные Amvera.',
    'Яндекс не вызывался; IAM, доступ к функции и бесплатный бюджет не проверены. Этот список не является автоматическим разрешением.'
  ].join('\n')};
}
module.exports={proposeLabels,prepareOwnerPdfSetup};
