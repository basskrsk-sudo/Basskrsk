'use strict';

// Record is based on paid CUSTOMER orders grouped by their UTC-created date
// converted to the Krasnoyarsk calendar day (UTC+07:00).
// No synchronous historical scan runs on each checkout: compute a completed
// day only on explicit request, plus on-demand admin analytics.
const DAY_MS=86400000;
const OFFSET_MS=7*3600000;
const toSql=ms=>new Date(ms).toISOString().slice(0,19).replace('T',' ');
function bounds(now=new Date()){
  const today=new Date(now.getTime()+OFFSET_MS).toISOString().slice(0,10);
  const start=Date.parse(today+'T00:00:00Z')-OFFSET_MS;
  return {
    today,
    yesterday:new Date(Date.parse(today+'T00:00:00Z')-DAY_MS).toISOString().slice(0,10),
    yesterdayStart:toSql(start-DAY_MS),
    todayStart:toSql(start),
    tomorrowStart:toSql(start+DAY_MS),
  };
}
// Preserve the two existing eligibility definitions: receipt drafts use
// the refund status; daily sales/analytics also require a positive net total.
function validReceipt(alias=''){
  const a=alias?alias+'.':'';
  return [
    a+"status='paid'",
    a+"yookassa_payment_id IS NOT NULL",
    "COALESCE("+a+"is_partner_self_order,0)=0",
    "COALESCE("+a+"refund_status,'')!='refunded'",
  ].join(' AND ');
}
function validSales(alias=''){
  const a=alias?alias+'.':'';
  return validReceipt(alias)+" AND "+a+"total>COALESCE("+a+"refunded_amount,0)";
}
// A small partial index of real paid customer receipts, maintained by SQLite
// on actual mutations, not by scheduled jobs or denormalized counters.
const RECORD_AMOUNT_INDEX='idx_orders_club_record_amount';
function previousReceiptSql(deferred=false){
  return 'SELECT total AS previous_max FROM orders INDEXED BY '+RECORD_AMOUNT_INDEX+
    ' WHERE '+validReceipt()+' AND id<>?'+
    (deferred?' AND NOT EXISTS (SELECT 1 FROM partner_club_sale_jobs j WHERE j.order_id=orders.id)':'')+
    ' ORDER BY total DESC LIMIT 1';
}
const MAX_CHECK_SQL='SELECT total AS amount FROM orders INDEXED BY '+RECORD_AMOUNT_INDEX+
  ' WHERE '+validSales()+' ORDER BY total DESC LIMIT 1';
function message(day,count,previous,leader){
  const date=day.split('-').reverse().join('.');
  const point=String(leader?.point_name||'').replace(/[<>\u0000-\u001f]/g,'').trim().slice(0,90);
  return [
    '🏆 Новый рекорд ХвостМаркета по количеству продаж за день!',
    '',
    '📅 '+date+' · время Красноярска',
    '',
    '🐾 Продаж за день: '+count,
    '🥈 Предыдущий рекорд: '+previous,
    '🚀 Превышение: +'+(count-previous),
    point?'🏪 Лидер дня: «'+point+'» — '+leader.sales+' '+
      ((n)=>n%10===1 && n%100!==11?'продажа':
        n%10>=2 && n%10<=4 && (n%100<12||n%100>14)?'продажи':'продаж')(Number(leader.sales)):'',
    '',
    '🎉 Поздравляем партнёров! Кто поможет сети побить этот рекорд? 💚',
  ].filter(BooleanOrBlank).join('\n');
}
function BooleanOrBlank(line){return line!==null&&line!==undefined;}
function ensureDailyRecordSchema(db){
  db.exec("CREATE TABLE IF NOT EXISTS partner_club_daily_record_checks("+
    "local_day TEXT PRIMARY KEY, checked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  db.exec('CREATE INDEX IF NOT EXISTS '+RECORD_AMOUNT_INDEX+' ON orders(total DESC) WHERE '+validReceipt());
}
function createDailySalesRecords(db,{readOnly=false}={}){
  if(!readOnly)ensureDailyRecordSchema(db);
  const countDay=db.prepare(
    'SELECT COUNT(*) AS sales FROM orders WHERE '+validSales()+
    ' AND created_at>=? AND created_at<?');
  const highestBefore=db.prepare(
    "SELECT date(created_at,'+7 hours') AS day, COUNT(*) AS sales FROM orders WHERE "+
    validSales()+" AND created_at<? GROUP BY day ORDER BY sales DESC,day ASC LIMIT 1");
  const topPoint=db.prepare(
    "SELECT o.point_id,COALESCE(p.name,'Точка') AS point_name,"+
    "date(o.created_at,'+7 hours') AS day,COUNT(*) AS sales "+
    'FROM orders o JOIN points p ON p.id=o.point_id WHERE '+validSales('o')+
    ' AND o.created_at>=? AND o.created_at<? GROUP BY o.point_id,day '+
    'ORDER BY sales DESC,o.point_id LIMIT 1');
  const maxPointEver=db.prepare(
    "SELECT o.point_id,COALESCE(p.name,'Точка') AS point_name,"+
    "date(o.created_at,'+7 hours') AS day,COUNT(*) AS sales "+
    'FROM orders o JOIN points p ON p.id=o.point_id WHERE '+validSales('o')+
    ' AND o.created_at<? GROUP BY o.point_id,day '+
    'ORDER BY sales DESC,day ASC,o.point_id LIMIT 1');
  const maxCheck=db.prepare(MAX_CHECK_SQL);
  // One historical grouping instead of two. Count rows before the candidate
  // day using the exact same created_at boundary as highestBefore; NULLIF
  // preserves the "no previous completed day" condition.
  const validationMaxima=db.prepare(
    "WITH days AS (SELECT date(created_at,'+7 hours') AS day,COUNT(*) AS sales,"+
    "COUNT(CASE WHEN created_at<? THEN 1 END) AS earlier_sales FROM orders WHERE "+
    validSales()+" AND created_at<? GROUP BY day) "+
    "SELECT MAX(NULLIF(earlier_sales,0)) AS previous_sales,MAX(sales) AS highest_sales FROM days");
  const seen=db.prepare('SELECT 1 FROM partner_club_daily_record_checks WHERE local_day=?');
  const mark=readOnly?null:db.prepare('INSERT OR IGNORE INTO partner_club_daily_record_checks(local_day) VALUES(?)');
  const total=(from,to)=>Number(countDay.get(from,to).sales||0);
  function metrics(now=new Date()){
    const b=bounds(now);
    const best=highestBefore.get(b.todayStart);
    const point=maxPointEver.get(b.todayStart);
    const check=maxCheck.get();
    return {
      timezone:'Asia/Krasnoyarsk',
      definition:'Оплаченные заказы по дате создания; без тестовых, самозаказов и полных возвратов',
      max_check:check?.amount==null?null:Number(check.amount),
      max_daily_sales:best?{day:best.day,sales:Number(best.sales)}:null,
      max_point_daily_sales:point?{
        day:point.day,sales:Number(point.sales),point_id:point.point_id,
        point_name:point.point_name,
      }:null,
      today_sales:total(b.todayStart,b.tomorrowStart),
      yesterday_sales:total(b.yesterdayStart,b.todayStart),
    };
  }
  // The persisted marker is authoritative across restarts. During this
  // process lifetime a confirmed marker needs no repeated reads per sale.
  let lastCheckedDay=null;
  function planYesterday(now=new Date(),config={}){
    if(!config.record_day||!config.enabled||!config.chat_id||!config.club_started_at)
      return null;
    const b=bounds(now);
    if(lastCheckedDay===b.yesterday)return null;
    if(seen.get(b.yesterday)){
      lastCheckedDay=b.yesterday;
      return null;
    }
    // A club started today should not generate news from before activation.
    const activeSince=String(config.club_started_at).replace('T',' ').slice(0,19);
    let candidate=null;
    if(activeSince<=b.yesterdayStart){
      const count=total(b.yesterdayStart,b.todayStart);
      // A record must strictly beat an existing day with at least one sale.
      // Empty and one-sale days cannot qualify, so skip the history scan.
      if(count>1){
        const before=highestBefore.get(b.yesterdayStart);
        if(before&&count>Number(before.sales)){
          const top=topPoint.get(b.yesterdayStart,b.todayStart);
          candidate={key:'record-day:'+b.yesterday+':'+count,type:'record_day',
            message:message(b.yesterday,count,Number(before.sales),top)};
        }
      }
    }
    return {day:b.yesterday,candidate};
  }
  function checkYesterday(now=new Date(),config={},queue=()=>false){
    if(readOnly)throw new Error('Read-only daily record reader');
    const plan=planYesterday(now,config);
    if(!plan)return false;
    const {day,candidate}=plan;
    const queued=candidate?queue(candidate.key,candidate.type,candidate.message):false;
    mark.run(day);
    // Never cache a day when either calculation or durable marking failed.
    lastCheckedDay=day;
    return queued;
  }
  function validate(eventKey,now=new Date()){
    const m=String(eventKey||'').match(/^record-day:(\d{4}-\d{2}-\d{2}):([1-9]\d*)$/);
    if(!m)return false;
    const start=Date.parse(m[1]+'T00:00:00Z')-OFFSET_MS;
    if(!Number.isFinite(start)||toSql(start+DAY_MS)>toSql(now.getTime()))return false;
    const begin=toSql(start),end=toSql(start+DAY_MS);
    const current=total(begin,end);
    // Refunds, deletes and recovered payments can change the candidate day.
    // Avoid even one historical grouping if its count is already obsolete.
    if(current!==Number(m[2])||current<=1)return false;
    const history=validationMaxima.get(begin,bounds(now).todayStart);
    return history?.previous_sales!=null&&current>Number(history.previous_sales)&&
      Number(history.highest_sales||0)<=current;
  }
  return {metrics,checkYesterday,planYesterday,validate};
}
module.exports={ensureDailyRecordSchema,createDailySalesRecords,bounds,validSales,message,previousReceiptSql,MAX_CHECK_SQL,RECORD_AMOUNT_INDEX};
