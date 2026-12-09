'use strict';
// Reuse the UI's exact normalization and replenishment rules. Only the six
// matching active pack types (including legacy name aliases) reach stock SQL.
const {matchingVariantIds,buildSummary}=require('../public/key-treat-stock');

function loadKeyTreatSummary(db,{managerId=null}={}){
  const catalog=db.prepare(
    "SELECT v.id AS variant_id,v.weight,p.slug,p.name "+
    "FROM product_variants v JOIN products p ON p.id=v.product_id "+
    "WHERE p.category='treats' AND p.active=1 AND p.archived_at IS NULL AND v.active=1"
  ).all();
  const ids=[...new Set(matchingVariantIds(catalog).flat())].map(Number);
  const scope=managerId===null?'':' AND p.manager_id=?';
  const args=managerId===null?[]:[managerId];
  const points=db.prepare(
    "SELECT p.id,p.name,p.city_id,c.name AS city_name FROM points p "+
    "LEFT JOIN cities c ON c.id=p.city_id AND c.active=1 "+
    "WHERE p.active=1 AND COALESCE(p.is_hub,0)=0"+scope+" ORDER BY p.id"
  ).all(...args).map(p=>({id:p.id,name:p.name,
    city:managerId===null?(p.city_name||p.city_id||''):'',stock:Object.create(null)}));
  const byId=new Map(points.map(p=>[p.id,p]));
  // Chunk only if historical aliases produce an unusually large number of
  // matching variants; SQL parameters never grow with the number of stores.
  for(let offset=0;points.length&&offset<ids.length;offset+=100){
    const batch=ids.slice(offset,offset+100);
    const rows=db.prepare(
      "SELECT s.point_id,s.variant_id,s.qty FROM stock s JOIN points p ON p.id=s.point_id "+
      "WHERE s.variant_id IN ("+batch.map(()=>'?').join(',')+") "+
      "AND p.active=1 AND COALESCE(p.is_hub,0)=0"+scope
    ).all(...batch,...args);
    for(const row of rows){
      const point=byId.get(row.point_id);
      if(point)point.stock[row.variant_id]=row.qty;
    }
  }
  return buildSummary(points,catalog);
}
module.exports={loadKeyTreatSummary};
