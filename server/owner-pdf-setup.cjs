'use strict';
// On-demand local preview only. Never approve labels or the monthly budget,
// issue a token, reserve a cloud invocation or contact Yandex from here.
const {projectReport,parseApproved}=require('./owner-pdf-contract.cjs');
const {diagnoseConnection}=require('./owner-pdf-cloud.cjs');
const {normalizeCloudExpenses}=require('./owner-pdf-expenses.cjs');
const escapeHtml=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
function publicError(code,message){return Object.assign(new Error(message),{code,publicMessage:true});}
function proposeLabels(report){
  try{
    report=normalizeCloudExpenses(report);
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
  // Validate connection parameters independently of the unapproved list and
  // budget month; no modification to process.env or external call.
  const issues=diagnoseConnection(env);
  const message=[
    'Предлагаемый список для HM_OWNER_PDF_APPROVED_LABELS ('+report.period.key+').',
    'Расходы объединены в обезличенные категории. Исходные записи и суммы в базе не изменены.',
    'Проверьте названия точек и товаров. Не подтверждайте список, если в нём есть персональные сведения.',
    display,
    issues.length?['Формат ключа или параметры подключения ещё не подтверждены:',
      ...issues.map(({name,reason})=>name+' — '+reason)].join('\n'):
      'Локальная проверка формата ключа и настроек пройдена.',
    'Яндекс не вызывался; IAM, доступ к функции и бесплатный бюджет не проверены. Этот список не является автоматическим разрешением.'
  ].join('\n');
  if(message.length>3900)throw publicError('OWNER_PDF_SETUP_SIZE',
    'Список слишком велик для одного сообщения '+(max?'MAX':'Telegram')+'. Ничего не отправлено на Яндекс; требуется отдельная проверка названий.');
  return {ok:true,...(max?{}:{parseMode:'HTML'}),message};
}
module.exports={proposeLabels,prepareOwnerPdfSetup};
