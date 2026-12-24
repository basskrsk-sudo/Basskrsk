'use strict';
// Read-only paginated registry for the future MAX settlement screen.
// No schema initialization, no writes, no background jobs.
const {readUnpaidSummaries}=require('./payout-read-batches');
function registry(db,{actor,role='all',search='',page=1}={}){
 if(!db.prepare("SELECT id FROM admins WHERE id=? AND active=1 AND role='super'").get(actor))throw Error('forbidden');
 if(!['all','partner','owner'].includes(role)||!Number.isSafeInteger(page)||page<1||page>100000||typeof search!=='string'||search.length>100)throw Error('invalid_filter');
 const exists=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='partner_advance_accounts'").get();
 const base="SELECT 'partner' AS role,p.id,p.full_name,p.partner_code AS code,COALESCE(pt.name,p.point_name,'') AS point FROM partners p LEFT JOIN points pt ON pt.id=p.point_id UNION ALL SELECT 'owner',o.id,o.full_name,'OWN-' || printf('%03d',o.id),COALESCE(pt.name,'') FROM salon_owners o LEFT JOIN points pt ON pt.id=o.point_id";
 const filter=" WHERE (?='all' OR r.role=?) AND (instr(r.full_name,?)>0 OR instr(r.point,?)>0 OR instr(COALESCE(r.code,''),?)>0)";
 const args=[role,role,search,search,search];
 const total=db.prepare('SELECT COUNT(*) AS n FROM ('+base+') r'+filter).get(...args).n;
 const join=exists?' LEFT JOIN partner_advance_accounts a ON a.role=r.role AND a.recipient_id=r.id':'';
 const fields=exists?',COALESCE(a.enabled,0) AS enabled,COALESCE(a.balance,0) AS balance':',0 AS enabled,0 AS balance';
 const rows=db.prepare('SELECT r.*'+fields+' FROM ('+base+') r'+join+filter+' ORDER BY r.full_name,r.role,r.id LIMIT 30 OFFSET ?').all(...args,(page-1)*30);
 for(const type of ['partner','owner']){
  const selected=rows.filter(r=>r.role===type);
  if(!selected.length)continue;
  const sums=readUnpaidSummaries(db,type,selected.map(r=>r.id));
  for(const row of selected)row.legacy_commission_due=sums.get(row.id).amount;
 }
 // Legacy due is explicitly labelled until advance-aware payout integration.
 return {page,total,rows,settlement_ready:false};
}
module.exports={registry};
