'use strict';
// A person group is an identity view, not an authorization or payout token.
// The settlement center independently rebuilds and validates the group
// and each underlying ledger before an atomic, explicitly confirmed payout.
// Never modify recipient identities or silently link deposit pools here.
const {groupRecipientEntries,recipientKeyForAccounts}=require('./payout-brief');
const monthly=require('./max-settlement-monthly');
const labels={partner:'Грумер',owner:'Владелец',manager:'Менеджер'};
const key=a=>a.role+':'+a.id;
const n=x=>Number(x)||0;
const sum=(rows,k)=>rows.reduce((s,x)=>s+n(x[k]),0);
const sorted=(a,b)=>a.date.localeCompare(b.date)||a.kind.localeCompare(b.kind)||a.role_label.localeCompare(b.role_label,'ru');
const isReferral=row=>row.kind==='referral_bonus'||String(row.label||'').startsWith('Бонус за рекомендацию · выплата #')||row.kind==='cancelled_payment'&&String(row.label||'').startsWith('Бонус за рекомендацию #');
// Keep role and account_id for the actual ledger; only change display labels.
function displayRow(row,meta){
 const result={...row,...meta};
 if(isReferral(row)){result.role_label='Рекомендатель';result.point=row.referral_point||'';}
 return result;
}
function groupPeople(accounts,identities,rows){
 const byKey=new Map(accounts.map(a=>[key(a),a])),pending=new Map(rows.map(a=>[key(a),a]));
 const parent=new Map(accounts.map(a=>[key(a),key(a)]));
 function root(k){let r=k;while(parent.get(r)!==r)r=parent.get(r);while(k!==r){const next=parent.get(k);parent.set(k,r);k=next;}return r;}
 function join(a,b){if(parent.has(a)&&parent.has(b))parent.set(root(b),root(a));}
 // Use the established identity predicate for ALL accounts, not just
 // accounts with unpaid accruals. It does not merge by name alone.
 for(const group of groupRecipientEntries(identities.filter(a=>byKey.has(key(a))).map(account=>({account,statement:null})))){
  const first=key(group.accounts[0]);for(const a of group.accounts.slice(1))join(first,key(a));
 }
 // Explicit superadmin-confirmed links are authoritative even if contacts
 // differ. A shared point alone is never an identity link.
 for(const a of accounts)for(const d of a.deposits||[])if(d.shared)
  for(const m of d.members||[])join(key(a),key(m));
 const groups=new Map();
 for(const a of accounts){const k=root(key(a));if(!groups.has(k))groups.set(k,[]);groups.get(k).push(a);}
 return [...groups.values()].map(members=>{
  const rs=members.map(a=>pending.get(key(a))||{}),pools=new Map();
  for(const a of members)for(const d of a.deposits||[])if(!pools.has(d.key))pools.set(d.key,d);
  const deposits=[...pools.values()],pendingAmount=sum(rs,'total'),blocked=sum(rs.filter(r=>r.blocked||r.review),'commission');
  return {key:recipientKeyForAccounts(members),name:members[0].name,
   members:members.map(({role,id})=>({role,id})),
   current:{pending:pendingAmount,cash:pendingAmount-blocked,blocked,commission:sum(rs,'commission'),
    bonuses:sum(rs,'bonus'),hours:sum(rs,'hours'),
    deposit_balance_kopecks:sum(deposits,'balance_kopecks'),deposit_advanced_kopecks:sum(deposits,'advanced_kopecks'),
    deposit_settled_kopecks:sum(deposits,'offset_kopecks'),deposit_repaid_kopecks:sum(deposits,'repaid_kopecks'),deposit_voided_kopecks:sum(deposits,'voided_kopecks')}};
 }).sort((a,b)=>b.current.cash-a.current.cash||b.current.pending-a.current.pending||a.name.localeCompare(b.name,'ru'));
}
function buildReport(db,list,body,now){
 const person=list.people.find(p=>p.members.some(m=>m.role===body.role&&m.id===body.id));
 if(!person)throw Object.assign(Error('Получатель не найден'),{statusCode:404,publicMessage:true});
 if(person.key!==body.person_key)throw Object.assign(Error('Состав ролей изменился. Обновите список получателей.'),{statusCode:409,publicMessage:true});
 const byKey=new Map(list.accounts.map(a=>[key(a),a]));
 const reports=person.members.map(m=>({account:byKey.get(key(m)),report:monthly.build(db,m.role,m.id,body.period||'cycle',now)}));
 const totals={},accruals=[],operations=[],sections=[],notes=new Set();
 const informationalReturns=new Map();
 for(const {account,report} of reports){
  const role_label=account.role==='partner'&&account.partner_type==='referrer'?'Рекомендатель':labels[account.role];
  const meta={role:account.role,account_id:account.id,role_label,point:account.point||''};
  sections.push({...meta,name:account.name,totals:report.totals});
  for(const [k,v] of Object.entries(report.totals))totals[k]=(totals[k]||0)+n(v);
  for(const row of report.accruals)accruals.push(displayRow(row,meta));
  for(const row of report.operations){
   // A refund to the buyer is informational, not partner remuneration.
   // Show one retail event even when both roles saw the same order. Never
   // deduplicate actual monetary ledger entries by label or amount.
   if(row.kind==='return'){
    const k=JSON.stringify([row.date,row.label,row.amount]);
    const old=informationalReturns.get(k);
    if(old){old.role_label=[...new Set([...old.role_label.split(' + '),role_label])].join(' + ');continue;}
    const item={...row,...meta};informationalReturns.set(k,item);operations.push(item);
   }else operations.push(displayRow(row,meta));
  }
  for(const note of report.notes||[])if(!note.startsWith('Депозитные движения показаны по данной роли.'))notes.add(note);
 }
 notes.add('Роли объединены только для просмотра. Каждое начисление и выплата остаются в своём реестре. Бонус учитывается по исходной записи, а общий аванс — один раз.');
 notes.add('Остаток аванса и доступная денежная выплата — на дату просмотра по всем незакрытым начислениям, а не только по выбранному месяцу. Зачёт аванса и движение того же аванса не складываются повторно.');
 const roles=new Set(sections.map(s=>s.role_label));
 if(accruals.some(isReferral)||operations.some(isReferral))roles.add('Рекомендатель');
 return {recipient:{name:person.name,role_label:[...roles].join(' + '),person_key:person.key},
  period:reports[0].report.period,totals,current:person.current,sections,
  accruals:accruals.sort(sorted),operations:operations.sort(sorted),notes:[...notes]};
}
module.exports={groupPeople,buildReport};
