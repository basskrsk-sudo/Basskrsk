'use strict';
// Context backup is produced by ChatGPT, not by Amvera. This worker only
// checks public GitHub directory metadata and reports to the existing private
// service chat. It never downloads/decrypts the archive or accesses SQLite.
const fs=require('node:fs/promises');
const path=require('node:path');
const {sendTelegram}=require('./telegram');
const {writeNotificationMarker}=require('./deployment-notification');

const DAY=86400000, OFFSET=7*3600000, MINUTE=60000;
const DIRECTORY='context-backups/snapshots';
const BRANCH='hvostmarket-context-backups';
const ROOT='https://github.com/basskrsk-sudo/Basskrsk';
const API='https://api.github.com/repos/basskrsk-sudo/Basskrsk/contents/'+DIRECTORY+'?ref='+BRANCH;
const MARKER=path.join(process.env.DATA_DIR||path.join(__dirname,'..','data'),'last-context-backup-report.json');
const LIMIT=2*1024*1024;

// 05:15 first check, 05:45 final check, Krasnoyarsk (UTC+7 all year).
function reportWindow(ms){
  const local=new Date(ms+OFFSET);
  const day=local.toISOString().slice(0,10);
  const midnight=Date.parse(day+'T00:00:00.000Z')-OFFSET;
  const first=midnight+315*MINUTE;
  return {day,first,final:midnight+345*MINUTE,next:first+DAY};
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
  const head=(result.state==='found'?'✅':'⚠️')+' <b>ХвостМаркет — бэкап контекста</b>\nДата: '+date+' (Красноярск)';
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
async function readMarker(){
  try{return JSON.parse(await fs.readFile(MARKER,'utf8'));}
  catch(e){if(e.code==='ENOENT')return null;throw e;}
}
function createContextBackupReportScheduler({
  now=Date.now, lookup=lookupArchive, readState=readMarker,
  writeState=record=>writeNotificationMarker(MARKER,record),
  send=sendTelegram, setTimer=setTimeout, clearTimer=clearTimeout,
  enabled=Boolean(process.env.TG_TOKEN&&process.env.TG_CHAT_ID),
  warn=()=>console.warn('[context-backup] Report check or delivery not confirmed')
}={}){
  let active=false,timer=null,inFlight=false;
  function arm(at){
    if(!active)return;
    timer=setTimer(()=>{timer=null;return tick();},Math.max(1000,at-now()));
    timer?.unref?.();
  }
  async function tick(){
    if(!active||inFlight)return;
    inFlight=true;
    const w=reportWindow(now());
    let next=w.next;
    try{
      if(now()<w.first){next=w.first;return;}
      if((await readState())?.day===w.day)return;
      if(!active)return;
      const result=await lookup(w.day);
      if(!active)return;
      if(result.state!=='found'&&now()<w.final){next=w.final;return;}
      // Record one attempt before sending. Telegram can accept a message and
      // lose its reply, so a restart must not blindly send the same report twice.
      const record={day:w.day,status:'attempted',checked_at:new Date(now()).toISOString()};
      await writeState(record);
      const sent=await send(formatReport(w.day,result));
      if(sent?.ok&&sent.data?.ok===true)
        await writeState({...record,status:'sent',sent_at:new Date(now()).toISOString()});
      else warn();
    }catch{
      warn();
      if(now()<w.final)next=w.final;
    }finally{
      inFlight=false;
      arm(next);
    }
  }
  return {
    start(){if(active||!enabled)return;active=true;arm(now()+1000);},
    stop(){active=false;if(timer!==null)clearTimer(timer);timer=null;}
  };
}
const scheduler=createContextBackupReportScheduler();
module.exports={reportWindow,lookupArchive,formatReport,createContextBackupReportScheduler,
  startContextBackupReports:()=>scheduler.start(),stopContextBackupReports:()=>scheduler.stop()};
