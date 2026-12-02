// Personal task PDF in Telegram, generated only on request.
// Snapshot and ownership are taken directly from SQLite for each send.
'use strict';
const db = require('./db');
const { renderTaskDailyDigestPdf } = require('./task-daily-digest-pdf');
const { taskListMarkup } = require('./task-bot-actions');

const TZ = 'Asia/Krasnoyarsk';
const TG_TOKEN = process.env.TG_TOKEN || '';

function localParts(now=new Date()){
  const pieces=new Intl.DateTimeFormat('en-CA',{
    timeZone:TZ,year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',hourCycle:'h23',
  }).formatToParts(now);
  return Object.fromEntries(pieces.map(piece=>[piece.type,piece.value]));
}
function localDate(now=new Date()){
  const p=localParts(now);
  return p.year+'-'+p.month+'-'+p.day;
}
function groupTask(task,today){
  if(task.due_date&&task.due_date<today)return 'overdue';
  if(task.status==='in_progress'||task.status==='blocked'||!task.due_date||task.due_date===today)return 'work';
  return 'later';
}
function buildTaskDigest(assignee,tasks,now=new Date()){
  const today=localDate(now);
  const sections={overdue:[],work:[],later:[]};
  for(const task of tasks){
    if(['done','cancelled'].includes(task.status))continue;
    sections[groupTask(task,today)].push(task);
  }
  const priority={critical:0,high:1,normal:2,low:3};
  const sort=(a,b)=>(a.due_date||'9999-12-31').localeCompare(b.due_date||'9999-12-31')||
    (priority[a.priority]??2)-(priority[b.priority]??2) || a.id-b.id;
  for(const key of Object.keys(sections))sections[key].sort(sort);
  return{
    assignee:{id:assignee.id,full_name:assignee.full_name},
    local_date:today,generated_at:now.toISOString(),sections,
    totals:{
      overdue:sections.overdue.length,work:sections.work.length,later:sections.later.length,
      total:sections.overdue.length+sections.work.length+sections.later.length,
    },
  };
}
function tasksForAssignee(assigneeId){
  return db.prepare([
    "SELECT id,title,description,status,due_date,priority,recurrence_rule,reminder_enabled",
    "FROM meeting_tasks WHERE assignee_id=? AND status NOT IN ('done','cancelled')",
    "ORDER BY due_date,id",
  ].filter(Boolean).join(' ')).all(assigneeId);
}
function assigneeByTelegram(chatId){
  if(!chatId)return null;
  return db.prepare(
    'SELECT id,full_name,telegram_chat_id,max_chat_id FROM task_assignees '+
    'WHERE active=1 AND telegram_chat_id=? LIMIT 1'
  ).get(String(chatId));
}
async function sendTelegramTaskPdf(chatId,report,bytes){
  if(!TG_TOKEN)throw Error('Telegram token is not configured');
  const blob=new Blob([bytes],{type:'application/pdf'});
  for(let attempt=0;attempt<3;attempt++){
    const form=new FormData();
    form.append('chat_id',String(chatId));
    form.append('caption','📋 Поручения ХвостМаркета · '+report.local_date+
      '\n🔴 Просрочено: '+report.totals.overdue+
      ' · 🟢 В работе: '+report.totals.work+
      ' · 📅 Позже: '+report.totals.later+
      '\nДля управления откройте список кнопкой ниже.');
    form.append('reply_markup',JSON.stringify(taskListMarkup()));
    form.append('document',blob,
      'HvostMarket_tasks_'+report.local_date+'_'+report.assignee.id+'.pdf');
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),30000);
    let response,result;
    try{
      response=await fetch('https://api.telegram.org/bot'+TG_TOKEN+'/sendDocument',{
        method:'POST',body:form,signal:controller.signal,
      });
      result=await response.json().catch(()=>({}));
    }finally{clearTimeout(timeout);}
    if(response.ok&&result.ok)
      return {ok:true,message_id:result.result?.message_id||null};
    // HTTP 429 means Telegram explicitly REJECTED this upload. Retry is safe.
    // Never retry an ambiguous network timeout, which might have been delivered.
    const status=Number(result.error_code||response.status);
    const seconds=Number(result.parameters?.retry_after);
    if(status===429&&attempt<2){
      const wait=Number.isFinite(seconds)&&seconds>0?Math.ceil(seconds):2;
      if(wait<=60){
        await new Promise(resolve=>setTimeout(resolve,wait*1000+300));
        continue;
      }
    }
    const error=new Error(result.description||'Telegram HTTP '+response.status);
    error.status=response.status;
    error.retryAfter=Number.isFinite(seconds)&&seconds>0?seconds:null;
    throw error;
  }
  throw Error('Telegram PDF upload failed');
}

async function sendManualTaskPdf(chatId,now=new Date(),deps={}){
  const assignee=assigneeByTelegram(chatId);
  if(!assignee)return {ok:false,message:'Telegram не подключён к ответственному за поручения.'};
  try{
    const report=buildTaskDigest(assignee,tasksForAssignee(assignee.id),now);
    const render=deps.renderPdf||renderTaskDailyDigestPdf;
    const send=deps.sendTelegram||sendTelegramTaskPdf;
    const pdf=await render(report);
    const delivery=await send(assignee.telegram_chat_id,report,pdf);
    if(!delivery||delivery.ok===false||delivery.error)throw Error('Messaging API did not confirm delivery');
    return {ok:true,message:'PDF отправлен'};
  }catch(error){
    console.error('[task-digest] Ошибка отправки',assignee.id,error.code||'unknown');
    return {ok:false,message:'Не удалось отправить PDF поручений. Проверьте журнал сервера.'};
  }
}
module.exports={TZ,localDate,groupTask,buildTaskDigest,sendTelegramTaskPdf,
  sendManualTaskPdf,assigneeByTelegram};
