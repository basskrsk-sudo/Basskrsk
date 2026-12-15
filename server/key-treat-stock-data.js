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

// Full catalog for on-demand staff Mini App inventory. Return a sparse stock
// payload, not a dense matrix or product photos, prices or order history.
const FULL_STOCK_FILTER="p.archived_at IS NULL AND ("+
  "(p.slug <> 'strizhka-so-vkusom-gift-lung-30g' AND p.active=1 AND v.active=1) OR "+
  "(p.slug = 'strizhka-so-vkusom-gift-lung-30g' AND v.weight='30 г' AND v.price=0))";
function loadFullPointStock(db,{managerId=null}={}){
  const catalog=db.prepare(
    "SELECT v.id AS variant_id,v.weight,p.slug,p.name,"+
    "CASE WHEN p.slug='strizhka-so-vkusom-gift-lung-30g' THEN 'gifts' ELSE p.category END AS category "+
    "FROM product_variants v JOIN products p ON p.id=v.product_id WHERE "+FULL_STOCK_FILTER+
    " ORDER BY p.category,p.name,v.sort_order,v.id"
  ).all();
  const scope=managerId===null?'':' AND pt.manager_id=?';
  const args=managerId===null?[]:[managerId];
  const points=db.prepare(
    "SELECT pt.id AS point_id,pt.name AS point_name,pt.active,pt.is_hub,"+
    "COALESCE(c.name,pt.city_id,'') AS city_name FROM points pt "+
    "LEFT JOIN cities c ON c.id=pt.city_id AND c.active=1 "+
    "WHERE pt.active=1 AND COALESCE(pt.is_hub,0)=0"+scope+" ORDER BY pt.name,pt.id"
  ).all(...args).map(p=>({...p,items:[]}));
  if(points.length&&catalog.length){
    const byId=new Map(points.map(p=>[p.point_id,p]));
    const rows=db.prepare(
      "SELECT s.point_id,s.variant_id,s.qty FROM stock s "+
      "JOIN points pt ON pt.id=s.point_id "+
      "JOIN product_variants v ON v.id=s.variant_id JOIN products p ON p.id=v.product_id "+
      "WHERE pt.active=1 AND COALESCE(pt.is_hub,0)=0 AND s.qty<>0 AND "+FULL_STOCK_FILTER+scope
    ).all(...args);
    for(const row of rows){
      const point=byId.get(row.point_id);
      if(point)point.items.push({variant_id:row.variant_id,qty:row.qty});
    }
  }
  return {points,stock_catalog:catalog};
}

module.exports={loadKeyTreatSummary,loadFullPointStock};
