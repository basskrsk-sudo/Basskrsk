'use strict';
// On-demand superadmin financial workspace. No payment provider calls.
const {randomBytes,createHash}=require('node:crypto');
const {MANAGER_HOURLY_RATE_RUB:RATE}=require('./manager-compensation-policy');
const {PAYOUT_METHODS,parsePayoutMethod,payoutMethodCode,payoutMethodLabel}=require('./payout-methods');
const fail=(message,statusCode=409)=>Object.assign(new Error(message),{statusCode,publicMessage:true});
const roles=['partner','owner','manager'],kinds=['all','commission','referral_bonus','manual_bonus','launch_bonus','hours'];
function init(db){
 db.exec("CREATE TABLE IF NOT EXISTS max_settlement_quotes(id TEXT PRIMARY KEY,admin_id INTEGER NOT NULL,snapshot TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,used_at TEXT,result TEXT);"+
 "CREATE TABLE IF NOT EXISTS manager_hour_entries(id INTEGER PRIMARY KEY AUTOINCREMENT,manager_id INTEGER NOT NULL,work_day TEXT NOT NULL,minutes INTEGER NOT NULL CHECK(minutes BETWEEN 1 AND 1440),rate INTEGER NOT NULL,amount INTEGER NOT NULL CHECK(amount>0),actor_id INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,payout_id INTEGER,UNIQUE(manager_id,work_day));"+
 "CREATE TABLE IF NOT EXISTS manager_hour_corrections(id INTEGER PRIMARY KEY AUTOINCREMENT,entry_id INTEGER NOT NULL,old_minutes INTEGER NOT NULL,new_minutes INTEGER NOT NULL,old_amount INTEGER NOT NULL,new_amount INTEGER NOT NULL,reason TEXT NOT NULL,actor_id INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);"+
 "CREATE TABLE IF NOT EXISTS manager_hour_payouts(id INTEGER PRIMARY KEY AUTOINCREMENT,manager_id INTEGER NOT NULL,amount INTEGER NOT NULL,minutes INTEGER NOT NULL,payout_method TEXT NOT NULL,admin_id INTEGER NOT NULL,paid_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);"+
 "CREATE INDEX IF NOT EXISTS manager_hour_pending_idx ON manager_hour_entries(manager_id,payout_id,work_day);"+
 "CREATE TABLE IF NOT EXISTS max_settlement_transfer_phones(role TEXT NOT NULL CHECK(role IN ('partner','owner','manager')),recipient_id INTEGER NOT NULL,phone TEXT NOT NULL,admin_id INTEGER NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(role,recipient_id));");
}
function today(){return new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Krasnoyarsk',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());}
function admin(db,id){const a=db.prepare("SELECT id,login FROM admins WHERE id=? AND active=1 AND role='super'").get(id);if(!a)throw fail('Требуется суперадминистратор',403);return a;}
function held(db,role,id){if(role==='manager')return false;try{require('./partner-deposit-ledger').assertNoOutstandingAdvance(db,role,id);return false;}catch(e){if(e.code==='DEPOSIT_SETTLEMENT_REQUIRED')return true;throw e;}}
function hours(db,id){return db.prepare('SELECT id,work_day,minutes,rate,amount FROM manager_hour_entries WHERE manager_id=? AND payout_id IS NULL ORDER BY work_day,id').all(id);}
const sum=(a,k='amount')=>a.reduce((n,r)=>n+Number(r[k]||0),0);
// The ordinary payout method is a preference saved in the web admin/account.
// Do not derive it from a past transfer, deposit, or automatic payout mode.
// Only expose the profile phone for phone-based preferences; no bank details.
function normalizeTransferPhone(value){
 const raw=typeof value==='string'?value.trim():'';
 if(raw.length>40||!/^\+?[\d()\s-]+$/.test(raw))return null;
 const digits=raw.replace(/\D/g,'');
 return /^9\d{9}$/.test(digits)?'+7'+digits:/^[78]9\d{9}$/.test(digits)?'+7'+digits.slice(1):null;
}
function ordinaryPayment(profile){
 const method=payoutMethodCode(profile.payout_method);
 const phone=['sbp','mobile_balance'].includes(method)?normalizeTransferPhone(profile.transfer_phone??profile.phone):null;
 return {method,label:payoutMethodLabel(method),phone};
}
function paymentProfile(db,role,id){
 const table={partner:'partners',owner:'salon_owners',manager:'managers'}[role];
 const row=db.prepare('SELECT phone,'+(role==='manager'?'NULL AS payout_method':'payout_method')+' FROM '+table+' WHERE id=?').get(id);
 const transfer=db.prepare('SELECT phone FROM max_settlement_transfer_phones WHERE role=? AND recipient_id=?').get(role,id);
 return ordinaryPayment({...row,transfer_phone:transfer?.phone});
}
function list(db,now=new Date()){
 const report=require('./payout-brief').collectPayoutBrief(now,{summaryOnly:true});
 const rows=[];
 for(const p of report.people)for(const s of p.statements){
  const blocked=held(db,s.role,s.account_id);
  rows.push({key:p.selection_key,role:s.role,id:s.account_id,name:s.name,point:s.point,commission:s.commission,blocked,review:s.held_orders,bonus:s.bonus,referral:sum(s.bonuses.filter(b=>b.type==='referral_bonus')),manual:sum(s.bonuses.filter(b=>b.type==='manual_bonus')),launch:sum(s.bonuses.filter(b=>b.type==='launch_bonus')),hours:0,total:s.total,method:s.payout_method});
 }
 const managers=db.prepare('SELECT id,full_name,active FROM managers ORDER BY full_name,id').all();
 const byId=new Map(db.prepare('SELECT manager_id,SUM(amount) amount,SUM(minutes) minutes FROM manager_hour_entries WHERE payout_id IS NULL GROUP BY manager_id').all().map(r=>[r.manager_id,r]));
 for(const m of managers){
  const h=byId.get(m.id);if(!h)continue;
  let row=rows.find(x=>x.role==='manager'&&x.id===m.id);
  if(!row){row={key:null,role:'manager',id:m.id,name:m.full_name,point:'',commission:0,bonus:0,referral:0,manual:0,launch:0,total:0,review:0,blocked:false,method:null};rows.push(row);}
  row.hours=h.amount;row.minutes=h.minutes;row.total+=h.amount;
 }
 rows.sort((a,b)=>b.total-a.total||a.name.localeCompare(b.name,'ru'));
 const transferPhones=new Map(db.prepare('SELECT role,recipient_id,phone FROM max_settlement_transfer_phones').all().map(r=>[r.role+':'+r.recipient_id,r.phone]));
 const accounts=[],identities=[];for(const [role,table] of [['partner','partners'],['owner','salon_owners'],['manager','managers']]){
  const projection=role==='manager'?"r.id,r.full_name name,r.active,'' point,NULL point_id,NULL partner_type,r.phone,NULL payout_method":
   "r.id,r.full_name name,r.active,r.point_id,"+(role==='partner'?"COALESCE(p.name,r.point_name,'') point,r.partner_type":"COALESCE(p.name,'') point,NULL partner_type")+",r.phone,r.payout_method";
  const identityProjection=',r.telegram_chat_id,'+(role==='owner'?'NULL AS inn':'r.inn');
  for(const {phone,payout_method,telegram_chat_id,inn,...a} of db.prepare('SELECT '+projection+identityProjection+' FROM '+table+' r '+(role==='manager'?'':'LEFT JOIN points p ON p.id=r.point_id')+' ORDER BY r.full_name,r.id').all()){
   const transfer_phone=transferPhones.get(role+':'+a.id);
   accounts.push({...a,role,ordinary_payment:ordinaryPayment({phone,payout_method,transfer_phone}),transfer_phone_custom:!!transfer_phone});
   identities.push({role,id:a.id,full_name:a.name,phone,telegram_chat_id,inn});
  }
 }
 const deposits=require('./settlement-deposit-summary').readSettlementDeposits(db,accounts);
 const people=require('./max-settlement-people').groupPeople(accounts,identities,rows);
 return {rows,accounts,people,managers,deposits,methods:PAYOUT_METHODS,rate:RATE,today:today(),total:sum(rows,'total'),cash_total:sum(rows,'total')-sum(rows.filter(r=>r.blocked||r.review),'commission')};
}
function selection(body){if(!roles.includes(body.role)||!Number.isSafeInteger(body.id)||body.id<=0||!kinds.includes(body.kind))throw fail('Выберите получателя и вид расчёта',400);return {role:body.role,id:body.id,kind:body.kind,key:body.key||null};}
function snapshot(db,sel,cache=null){
 if(sel.person_key)return personSnapshot(db,sel);
 const {role,id,kind,key}=sel;
 const table={partner:'partners',owner:'salon_owners',manager:'managers'}[role];
 const person=db.prepare('SELECT full_name FROM '+table+' WHERE id=?').get(id);if(!person)throw fail('Получатель не найден',404);
 let statement=null;
 if(key&&/^[a-f0-9]{16}$/.test(key)&&kind!=='hours'){
  let p=cache?.get(key);
  if(!cache?.has(key)){
   p=require('./payout-brief').collectPayoutBrief(new Date(),{recipientKey:key}).people.find(x=>x.selection_key===key);
   if(cache)cache.set(key,p);
  }
  const s=p?.statements.find(x=>x.role===role&&x.account_id===id);
  if(s){
   const includeCommission=(kind==='all'||kind==='commission')&&!held(db,role,id)&&!s.held_orders;
   const bonuses=kind==='all'?s.bonuses:s.bonuses.filter(b=>b.type===kind);
   const commission=includeCommission?s.commission:0,bonus=sum(bonuses);
   if(commission+bonus>0)statement=require('./payout-brief-confirmation').snapshotPerson({total:commission+bonus,statements:[{...s,commission,bonus,total:commission+bonus,sales:commission?s.sales:[],refund_adjustments:commission?s.refund_adjustments:[],refund_carried:commission?s.refund_carried:0,bonuses}]});
  }
 }
 const work=role==='manager'&&['all','hours'].includes(kind)?hours(db,id):[];
 const amount=(statement?.amount||0)+sum(work);
 if(!Number.isSafeInteger(amount)||amount<=0)throw fail('Нет доступных начислений. При наличии депозита сначала выполните зачёт.');
 return {sel,name:person.full_name,statement,work,amount};
}
// A reporting key is only a selector, never authority to pay. Rebuild
// the group from current identities and explicit shared-deposit links on
// BOTH preview and confirmation. Each underlying account must independently
// satisfy the existing payout/refund/deposit rules; the client supplies no
// membership list or amounts. Retain the single-role snapshot schema.
function personSelection(body){
 const {role,id}=selection({...body,kind:'all'});
 if(typeof body.person_key!=='string'||!/^[a-f0-9]{16}$/.test(body.person_key))throw fail('Обновите список получателей',400);
 return {role,id,kind:'all',person_key:body.person_key};
}
function personSnapshot(db,sel){
 const data=list(db),person=data.people.find(p=>p.members.some(m=>m.role===sel.role&&m.id===sel.id));
 if(!person||person.key!==sel.person_key)throw fail('Состав ролей изменился. Обновите список получателей.');
 const accountKey=r=>r.role+':'+r.id;
 const members=person.members.slice().sort((a,b)=>a.role.localeCompare(b.role)||a.id-b.id);
 const pending=new Map(data.rows.map(r=>[accountKey(r),r])),accounts=new Map(data.accounts.map(r=>[accountKey(r),r])),cache=new Map();
 const parts=[];
 for(const m of members){
  const r=pending.get(accountKey(m));
  const cash=r?Number(r.total)-((r.blocked||r.review)?Number(r.commission):0):0;
  if(!Number.isSafeInteger(cash)||cash<0)throw fail('Суммы требуют сверки. Обновите список.');
  if(!cash)continue;
  const part=snapshot(db,{role:m.role,id:m.id,kind:'all',key:r.key||null},cache);
  if(part.amount!==cash)throw fail('Состав начислений изменился. Получите новый расчёт.');
  parts.push({...part,point:accounts.get(accountKey(m))?.point||''});
 }
 const amount=sum(parts);
 if(!Number.isSafeInteger(amount)||amount<=0)throw fail('Нет доступных начислений. При наличии депозита сначала выполните зачёт.');
 if(amount!==person.current.cash)throw fail('Суммы требуют сверки. Обновите список.');
 return {sel,name:person.name,members,parts,amount};
}
function view(s){
 if(s.parts)return {name:s.name,amount:s.amount,members:s.members,parts:s.parts.map(p=>({role:p.sel.role,name:p.name,point:p.point,amount:p.amount})),sections:s.parts.flatMap(p=>view(p).sections),hours:s.parts.flatMap(p=>p.work),blocked:false};
 return {name:s.name,amount:s.amount,sections:(s.statement?.statements||[]).map(x=>({role:x.role,commission:x.commission,bonus:x.bonus,orders:x.sales.length,bonuses:x.bonuses,adjustments:x.adjustments})),hours:s.work,blocked:false};
}
// A transfer destination is not an identity credential. Use the same
// verified person grouping as settlement, never the saved payout phone.
function transferScope(db,sel){
 const person=list(db).people.find(p=>p.members.some(m=>m.role===sel.role&&m.id===sel.id));
 if(!person||sel.person_key&&person.key!==sel.person_key)throw fail('Состав ролей изменился. Обновите список получателей.');
 return person.members.slice().sort((a,b)=>a.role.localeCompare(b.role)||a.id-b.id);
}
function transferState(db,members){
 const records=members.map(m=>{
  const table={partner:'partners',owner:'salon_owners',manager:'managers'}[m.role];
  const account=db.prepare('SELECT phone FROM '+table+' WHERE id=?').get(m.id);
  if(!account)throw fail('Получатель не найден',404);
  const saved=db.prepare('SELECT phone FROM max_settlement_transfer_phones WHERE role=? AND recipient_id=?').get(m.role,m.id);
  return {role:m.role,id:m.id,primary:normalizeTransferPhone(account.phone),custom:saved?.phone||null};
 });
 const numbers=records.map(r=>normalizeTransferPhone(r.custom??r.primary));
 const consensus=numbers.length>0&&numbers.every(n=>n===numbers[0]);
 const profile={number:consensus?numbers[0]:null,custom:records.some(r=>r.custom!==null),conflict:!consensus,role_count:members.length,members:members.map(({role,id})=>({role,id})),
  scope:createHash('sha256').update(JSON.stringify(records.map(({role,id})=>({role,id})))).digest('hex'),
  revision:createHash('sha256').update(JSON.stringify(records)).digest('hex')};
 return {profile,records};
}
function setTransferPhone(db,body,adminId){
 if(typeof body.token!=='string'||!/^[a-f0-9]{32}$/.test(body.token)||typeof body.expected_revision!=='string'||!/^[a-f0-9]{64}$/.test(body.expected_revision)||typeof body.scope!=='string'||!/^[a-f0-9]{64}$/.test(body.scope)||!Object.hasOwn(body,'phone'))throw fail('Обновите форму расчёта',400);
 const phone=body.phone===null?null:normalizeTransferPhone(body.phone);
 if(body.phone!==null&&!phone)throw fail('Укажите российский мобильный номер, например +7 900 000-00-00',400);
 db.exec('BEGIN IMMEDIATE');
 try{
  admin(db,adminId);
  const row=db.prepare("SELECT snapshot FROM max_settlement_quotes WHERE id=? AND admin_id=? AND used_at IS NULL AND created_at>=datetime('now','-30 minutes')").get(body.token,adminId);
  if(!row)throw fail('Расчёт закрыт или устарел. Откройте его заново.');
  const old=JSON.parse(row.snapshot),members=transferScope(db,old.sel);
  const {profile,records}=transferState(db,members);
  if(profile.scope!==body.scope)throw fail('Состав ролей изменился. Откройте расчёт заново.');
  if(profile.revision!==body.expected_revision&&!records.every(r=>r.custom===phone))throw fail('Реквизиты изменились. Откройте расчёт заново.');
  const upsert=db.prepare('INSERT INTO max_settlement_transfer_phones(role,recipient_id,phone,admin_id) VALUES(?,?,?,?) ON CONFLICT(role,recipient_id) DO UPDATE SET phone=excluded.phone,admin_id=excluded.admin_id,updated_at=CURRENT_TIMESTAMP');
  const remove=db.prepare('DELETE FROM max_settlement_transfer_phones WHERE role=? AND recipient_id=?');
  for(const m of records){
   if(m.custom===phone)continue;
   if(phone)upsert.run(m.role,m.id,phone,adminId);
   else remove.run(m.role,m.id);
  }
  const next=transferState(db,members).profile;
  const profiles=members.map(m=>({...m,ordinary_payment:paymentProfile(db,m.role,m.id),transfer_phone_custom:phone!==null}));
  db.exec('COMMIT');return {ok:true,transfer_phone:next,profiles};
 }catch(e){try{db.exec('ROLLBACK')}catch(_){}throw e;}
}
function quotePaymentProfile(db,s){
 const transfer_phone=transferState(db,s.members||transferScope(db,s.sel)).profile;
 if(!s.parts)return {ordinary_payment:paymentProfile(db,s.sel.role,s.sel.id),transfer_phone};
 const profiles=s.parts.map(p=>paymentProfile(db,p.sel.role,p.sel.id)),first=profiles[0];
 const common=first?.method&&profiles.every(p=>p.method===first.method&&p.phone===first.phone)&&(!['sbp','mobile_balance'].includes(first.method)||first.phone);
 // Never default to one role's phone or method if the saved preferences
 // differ. The admin must verify the actual transfer destination.
 return {ordinary_payment:common?first:ordinaryPayment({}),payment_preferences_differ:!common,transfer_phone};
}
function applyPart(db,s,a,method,adminId){
 const results=s.statement?require('./payout-brief-confirmation').applyStatement(s.statement,a,method):[];
 if(s.work.length){
  const amount=sum(s.work),minutes=sum(s.work,'minutes');
  const id=Number(db.prepare('INSERT INTO manager_hour_payouts(manager_id,amount,minutes,payout_method,admin_id) VALUES(?,?,?,?,?)').run(s.sel.id,amount,minutes,method,adminId).lastInsertRowid);
  const mark=db.prepare('UPDATE manager_hour_entries SET payout_id=? WHERE id=? AND payout_id IS NULL');
  for(const w of s.work)if(mark.run(id,w.id).changes!==1)throw fail('Часы уже оплачены');
  results.push({role:'manager',type:'hours',amount,payout_id:id});
 }
 if(sum(results)!==s.amount)throw fail('Сумма выплаты изменилась');
 return results;
}
function execute(db,body,adminId){
 body=body||{};admin(db,adminId);init(db);
 if(db!==require('./db'))throw fail('Недоступная база расчётов');
 if(['point_names','rename_point'].includes(body.action))return require('./max-point-names').execute(db,body,adminId);
 if(body.action==='list')return list(db);
 if(body.action==='person_report'){
  const {role,id}=selection({...body,kind:'all'});
  if(typeof body.person_key!=='string'||!/^[a-f0-9]{16}$/.test(body.person_key))throw fail('Обновите список получателей',400);
  const now=new Date();
  const report=require('./max-settlement-people').buildReport(db,list(db,now),{...body,role,id},now);
  return {...report,compact_accruals:require('./settlement-pdf-contract.cjs').compactAccrualView(report)};
 }
 if(body.action==='monthly_report'){
  const {role,id}=selection({...body,kind:'all'});
  const report=require('./max-settlement-monthly').build(db,role,id,body.period||'cycle');
  return {...report,compact_accruals:require('./settlement-pdf-contract.cjs').compactAccrualView(report)};
 }
 if(body.action==='record_hours'){
  const {id,day,minutes}=body;
  if(body.confirmed!==true||!Number.isSafeInteger(id)||!Number.isSafeInteger(minutes)||minutes<1||minutes>1440||typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day)||day<'2026-12-19'||day>today()||!Number.isFinite(Date.parse(day))||new Date(day).toISOString().slice(0,10)!==day)throw fail('Укажите подтверждённые часы работы с 19 декабря 2026 года',400);
  if(!db.prepare('SELECT id FROM managers WHERE id=?').get(id))throw fail('Менеджер не найден',404);
  const amount=Math.round(minutes*RATE/60);
  const existing=db.prepare('SELECT * FROM manager_hour_entries WHERE manager_id=? AND work_day=?').get(id,day);
  if(existing){if(existing.minutes===minutes)return {ok:true,inserted:false,amount:existing.amount};throw fail('За эту дату уже внесены часы. Повторное начисление заблокировано.');}
  db.prepare('INSERT INTO manager_hour_entries(manager_id,work_day,minutes,rate,amount,actor_id) VALUES(?,?,?,?,?,?)').run(id,day,minutes,RATE,amount,adminId);
  return {ok:true,inserted:true,amount};
 }
 if(body.action==='correct_hours'){
  const {entry_id,minutes,expected_minutes,reason}=body;
  if(body.confirmed!==true||!Number.isSafeInteger(entry_id)||entry_id<=0||!Number.isSafeInteger(minutes)||minutes<1||minutes>1440||!Number.isSafeInteger(expected_minutes)||typeof reason!=='string'||reason.trim().length<3||reason.length>300)throw fail('Укажите корректные часы и причину изменения',400);
  db.exec('BEGIN IMMEDIATE');
  try{
   const row=db.prepare('SELECT * FROM manager_hour_entries WHERE id=?').get(entry_id);
   if(!row||row.payout_id!==null||row.minutes!==expected_minutes)throw fail('Запись уже оплачена или изменена. Обновите список.');
   const amount=Math.round(minutes*row.rate/60);
   if(row.minutes!==minutes){
    db.prepare('INSERT INTO manager_hour_corrections(entry_id,old_minutes,new_minutes,old_amount,new_amount,reason,actor_id) VALUES(?,?,?,?,?,?,?)').run(entry_id,row.minutes,minutes,row.amount,amount,reason.trim(),adminId);
    db.prepare('UPDATE manager_hour_entries SET minutes=?,amount=? WHERE id=? AND payout_id IS NULL').run(minutes,amount,entry_id);
   }
   db.exec('COMMIT');return {ok:true,amount};
  }catch(e){db.exec('ROLLBACK');throw e;}
 }
 if(body.action==='preview'||body.action==='person_preview'){
  const s=snapshot(db,body.action==='person_preview'?personSelection(body):selection(body)),token=randomBytes(16).toString('hex');
  db.prepare("DELETE FROM max_settlement_quotes WHERE used_at IS NULL AND created_at<datetime('now','-1 day')").run();
  db.prepare('INSERT INTO max_settlement_quotes(id,admin_id,snapshot) VALUES(?,?,?)').run(token,adminId,JSON.stringify(s));
  return {...view(s),token,...quotePaymentProfile(db,s)};
 }
 if(body.action==='set_transfer_phone')return setTransferPhone(db,body,adminId);
 if(body.action==='confirm'){
  if(body.confirmed!==true||typeof body.token!=='string'||!/^[a-f0-9]{32}$/.test(body.token))throw fail('Подтвердите фактически выполненный перевод',400);
  let method;try{method=parsePayoutMethod(body.method,{required:true});}catch(e){throw fail(e.message,400);}
  db.exec('BEGIN IMMEDIATE');
  try{
   const a=admin(db,adminId);
   const row=db.prepare('SELECT * FROM max_settlement_quotes WHERE id=? AND admin_id=?').get(body.token,adminId);
   if(!row)throw fail('Расчёт не найден');
   if(row.used_at){const result=JSON.parse(row.result);if(result.method&&result.method!==method)throw fail('Выплата уже зафиксирована другим способом');db.exec('COMMIT');return {ok:true,already:true,...result};}
   if(!db.prepare("SELECT 1 FROM max_settlement_quotes WHERE id=? AND created_at>=datetime('now','-30 minutes')").get(body.token))throw fail('Расчёт устарел');
   const old=JSON.parse(row.snapshot),s=snapshot(db,old.sel);
   if(JSON.stringify(s)!==row.snapshot)throw fail('Состав начислений изменился. Получите новый расчёт.');
   // All role-specific writes and consumption of the ONE quote share
   // the outer transaction. A failure in any role rolls back all others.
   const results=(s.parts||[s]).flatMap(part=>applyPart(db,part,a,method,adminId));
   if(sum(results)!==s.amount)throw fail('Сумма выплаты изменилась');
   const result={amount:s.amount,method,results};
   db.prepare('UPDATE max_settlement_quotes SET used_at=CURRENT_TIMESTAMP,result=? WHERE id=?').run(JSON.stringify(result),body.token);
   db.exec('COMMIT');return {ok:true,...result};
  }catch(e){try{db.exec('ROLLBACK')}catch(_){}throw e;}
 }
 if(body.action==='hour_entries'){
  const id=body.id;if(!Number.isSafeInteger(id)||id<=0)throw fail('Выберите менеджера',400);
  return {rows:db.prepare('SELECT id,work_day,minutes,rate,amount,payout_id FROM manager_hour_entries WHERE manager_id=? ORDER BY work_day DESC,id DESC LIMIT 60').all(id)};
 }
 if(body.action==='history'){
  const {role,id}=selection({...body,kind:'all'});
  const reports=db.prepare("SELECT r.id,r.snapshot_json,r.created_at,EXISTS(SELECT 1 FROM payout_cancelled_reports c WHERE c.report_id=r.id) cancelled FROM payout_reports r WHERE r.role=? AND r.recipient_id=? AND json_extract(r.snapshot_json,'$.kind')='payout' ORDER BY r.id DESC LIMIT 50").all(role,id).map(r=>{const s=JSON.parse(r.snapshot_json);return {id:r.id,amount:s.payout_amount,method:s.payout_method,paid_at:s.paid_at||r.created_at,type:s.payout_type||'commission',cancelled:!!r.cancelled};});
  const hourly=role==='manager'?db.prepare("SELECT id,amount,payout_method method,paid_at,'hours' type FROM manager_hour_payouts WHERE manager_id=? ORDER BY id DESC LIMIT 50").all(id):[];
  return {rows:[...reports,...hourly].sort((a,b)=>String(b.paid_at).localeCompare(String(a.paid_at))).slice(0,50)};
 }
 throw fail('Неизвестная операция',400);
}
module.exports={execute};
