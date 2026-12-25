'use strict';
// A read-only, batched view of the existing advance ledger. Explicit
// person links are the ONLY way two roles share a balance. No new ledger,
// automatic settlement, or historical mutation is introduced here.
function readSettlementDeposits(db,accounts){
 const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('partner_deposit_entries','partner_deposit_points','partner_deposit_auto','partner_deposit_links')").all().map(r=>r.name));
 const modes=new Map(tables.has('partner_deposit_points')?db.prepare('SELECT point_id,enabled FROM partner_deposit_points').all().map(r=>[r.point_id,r.enabled===1]):[]);
 const auto=new Set(tables.has('partner_deposit_auto')?db.prepare('SELECT point_id FROM partner_deposit_auto WHERE enabled=1').all().map(r=>r.point_id):[]);
 const names=new Map(db.prepare('SELECT id,name FROM points').all().map(r=>[r.id,r.name]));
 const key=(point,role,id)=>JSON.stringify([point,role,id]);
 const accountKey=(role,id)=>role+':'+id;
 const registered=new Map(accounts.filter(a=>['partner','owner'].includes(a.role)).map(a=>[accountKey(a.role,a.id),a]));
 const links=new Map(),pools=new Map();
 function ensure(point,role,id){
  const k=key(point,role,id),link=links.get(k);
  const poolKey=link?JSON.stringify([point,'link',link.id]):k;
  if(!pools.has(poolKey))pools.set(poolKey,{key:poolKey,point_id:point,point_name:names.get(point)||point,enabled:modes.get(point)===true,auto:modes.get(point)===true&&auto.has(point),shared:!!link,
   members:link?[{role:'partner',id:link.partner_id},{role:'owner',id:link.owner_id}]:[{role,id}],balance_kopecks:0,advanced_kopecks:0,offset_kopecks:0,repaid_kopecks:0,voided_kopecks:0});
  return pools.get(poolKey);
 }
 if(tables.has('partner_deposit_links')){
  const rows=db.prepare('SELECT id,point_id,partner_id,owner_id FROM partner_deposit_links').all();
  for(const l of rows){
   links.set(key(l.point_id,'partner',l.partner_id),l);
   links.set(key(l.point_id,'owner',l.owner_id),l);
  }
  for(const l of rows)ensure(l.point_id,'partner',l.partner_id);
 }
 if(tables.has('partner_deposit_entries')){
  const rows=db.prepare("SELECT point_id,role,account_id,SUM(amount_kopecks) balance,"+
    "SUM(CASE WHEN amount_kopecks>0 AND operation_id NOT LIKE 'reverse:%' THEN amount_kopecks ELSE 0 END) advanced,"+
    "SUM(CASE WHEN operation_id LIKE 'offset:%' OR operation_id LIKE 'reverse:%' THEN -amount_kopecks ELSE 0 END) offsets,"+
    "SUM(CASE WHEN amount_kopecks<0 AND operation_id NOT LIKE 'offset:%' AND operation_id NOT LIKE 'void:%' THEN -amount_kopecks ELSE 0 END) repaid,"+
    "SUM(CASE WHEN operation_id LIKE 'void:%' THEN -amount_kopecks ELSE 0 END) voided "+
    "FROM partner_deposit_entries GROUP BY point_id,role,account_id").all();
  for(const x of rows){
   const p=ensure(x.point_id,x.role,x.account_id);
   p.balance_kopecks+=Number(x.balance||0);p.advanced_kopecks+=Number(x.advanced||0);
   p.offset_kopecks+=Number(x.offsets||0);p.repaid_kopecks+=Number(x.repaid||0);p.voided_kopecks+=Number(x.voided||0);
  }
 }
 for(const a of registered.values())if(a.point_id&&modes.get(a.point_id)===true)ensure(a.point_id,a.role,a.id);
 const byAccount=new Map();let total=0,count=0;
 for(const p of pools.values()){
  const relevant=p.members.filter(m=>registered.has(accountKey(m.role,m.id)));
  // Sum each pool once, even if both roles have separate cards.
  if(p.balance_kopecks>0){total+=p.balance_kopecks;count++;}
  for(const m of relevant){
   const k=accountKey(m.role,m.id),a=registered.get(k);
   if(!byAccount.has(k))byAccount.set(k,[]);
   byAccount.get(k).push({...p,can_open:a.point_id===p.point_id});
  }
 }
 for(const a of registered.values()){
  const rows=byAccount.get(accountKey(a.role,a.id))||[];
  a.deposits=rows.sort((x,y)=>y.balance_kopecks-x.balance_kopecks||x.point_name.localeCompare(y.point_name,'ru'));
 }
 return {balance_kopecks:total,people:count};
}
module.exports={readSettlementDeposits};
