'use strict';
// GitHub Actions only: public directory metadata and one private Telegram report.
// No SQLite, Amvera request, archive download, decryption or persistent writes.
const {telegram,telegramFailureCode}=require('./site-uptime-monitor');
const OFFSET=7*3600000;
const DIRECTORY='context-backups/snapshots';
const BRANCH='hvostmarket-context-backups';
const ROOT='https://github.com/basskrsk-sudo/Basskrsk';
const API='https://api.github.com/repos/basskrsk-sudo/Basskrsk/contents/'+DIRECTORY+'?ref='+BRANCH;
const LIMIT=2*1024*1024;

function krasnoyarskDay(ms=Date.now()){
  return new Date(ms+OFFSET).toISOString().slice(0,10);
}
async function lookupArchive(day,{fetchImpl=globalThis.fetch}={}){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day))return {state:'unavailable'};
  try{
    const response=await fetchImpl(API,{
      headers:{'Accept':'application/vnd.github+json','User-Agent':'HvostMarket-context-backup-monitor'},
      signal:AbortSignal.timeout(8000),redirect:'error'
    });
    if(!response.ok){await response.body?.cancel().catch(()=>{});return {state:'unavailable'};}
    // Only list metadata, with a hard memory cap; never request a snapshot body.
    const chunks=[];let size=0;
    for await(const part of response.body){
      size+=part.byteLength;
      if(size>LIMIT)return {state:'unavailable'};
      chunks.push(Buffer.from(part));
    }
    const rows=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(!Array.isArray(rows))return {state:'unavailable'};
    const filename=day+'.json';
    const item=rows.find(x=>x?.name===filename&&x.path===DIRECTORY+'/'+filename);
    if(item){
      if(item.type!=='file'||!Number.isSafeInteger(item.size)||item.size<=0||
         !/^[a-f0-9]{40}$/i.test(item.sha||''))return {state:'unavailable'};
      return {state:'found',bytes:item.size,sha:item.sha};
    }
    // GitHub's Contents API caps directory listings at 1,000 entries.
    return {state:rows.length>=1000?'unavailable':'missing'};
  }catch{return {state:'unavailable'};}
}

function formatReport(day,result){
  const date=day.split('-').reverse().join('.');
  const head=(result.state==='found'?'✅':'⚠️')+' ХвостМаркет — бэкап контекста\nДата: '+date+' (Красноярск)';
  if(result.state==='found'){
    return head+'\nАрхив за эту дату найден в GitHub.\nРазмер: '+Math.ceil(result.bytes/1024)+' КБ\n'+
      ROOT+'/blob/'+BRANCH+'/'+DIRECTORY+'/'+day+'.json\n\n'+
      'Подтверждено наличие файла, не расшифровка и не полнота контекста.';
  }
  return head+'\n'+(result.state==='missing'
    ?'На момент проверки архив за эту дату в GitHub не найден. Проверьте выполнение задачи ChatGPT.'
    :'Не удалось проверить GitHub. Наличие новой копии не подтверждено.')+
    '\n'+ROOT+'/tree/'+BRANCH+'/'+DIRECTORY;
}

async function runContextBackupMonitor({
  now=Date.now, lookup=lookupArchive, notify=telegram,
  token=process.env.HM_MONITOR_TELEGRAM_TOKEN,
  chatId=process.env.HM_MONITOR_CHAT_ID,
  logger=console,
}={}){
  const day=krasnoyarskDay(now());
  const result=await lookup(day);
  // Only metadata (no archive content) and fixed status codes in public CI logs.
  logger.log('Context backup '+day+': '+result.state);
  const delivery=await notify(formatReport(day,result),{token,chatId});
  if(!delivery?.sent){
    logger.error('Context backup Telegram notification: '+telegramFailureCode(delivery));
  } else logger.log('Context backup Telegram notification accepted');
  // A missing archive or unconfirmed notification must not look like a green run.
  return {day,state:result.state,delivered:delivery?.sent===true,
    ok:result.state==='found'&&delivery?.sent===true};
}
if(require.main===module){
  // Do not retry an ambiguous Telegram response: one send per workflow run.
  runContextBackupMonitor().then(result=>{
    if(!result.ok)process.exitCode=1;
  }).catch(()=>{
    console.error('Context backup monitor: unexpected error (details suppressed)');
    process.exitCode=1;
  });
}
module.exports={krasnoyarskDay,lookupArchive,formatReport,runContextBackupMonitor};
