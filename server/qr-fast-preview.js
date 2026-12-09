'use strict';
const {readPublicGroomerChoices}=require('./groomer-choices');
function loadQrPreview(database, pointId, productKey) {
  const point = database.prepare("SELECT id,name,addr,city_id FROM points WHERE id=? AND active=1 AND COALESCE(is_hub,0)=0").get(String(pointId || ''));
  if (!point) return null;
  const key = String(productKey || '');
  if (!key || key.length > 200) return null;
  const product = database.prepare(
    'SELECT id,slug,name,category,icon,badge,img,"desc" AS "desc",comp,active FROM products ' +
    'WHERE (slug=? OR CAST(id AS TEXT)=?) AND active=1 AND archived_at IS NULL LIMIT 1'
  ).get(key, key);
  if (!product) return null;
  const variants = database.prepare(
    "SELECT v.id,v.weight,v.price,COALESCE(s.qty,0) AS qty " +
    "FROM product_variants v LEFT JOIN stock s ON s.variant_id=v.id AND s.point_id=? " +
    "WHERE v.product_id=? AND v.active=1 ORDER BY v.sort_order,v.id"
  ).all(point.id, product.id);
  if (!variants.length) return null;
  const choices = readPublicGroomerChoices(database,point.id);
  return {
    point,
    product: { ...product, active: true, variants: variants.map(v => ({
      ...v, active: true, stock: { [point.id]: v.qty },
    })) },
    ...choices,
  };
}
// Quote only requested basket lines; bounded indexed reads, no entire catalog.
function loadQrCartPreview(database,pointId,variantIds,{includeGroomers=true}={}){
  if(!Array.isArray(variantIds)||!variantIds.length||variantIds.length>50||
    variantIds.some(id=>!Number.isSafeInteger(id)||id<1)||new Set(variantIds).size!==variantIds.length)
    return null;
  const point=database.prepare('SELECT id,name,addr,city_id FROM points WHERE id=? AND active=1 AND COALESCE(is_hub,0)=0').get(String(pointId||''));
  if(!point)return null;
  const marks=variantIds.map(()=>'?').join(',');
  const items=database.prepare(
    'SELECT v.id AS variantId,p.id AS productId,p.slug,p.name,v.weight,v.price,COALESCE(s.qty,0) AS available '+
    'FROM product_variants v JOIN products p ON p.id=v.product_id '+
    'LEFT JOIN stock s ON s.variant_id=v.id AND s.point_id=? '+
    'WHERE v.id IN ('+marks+') AND v.active=1 AND p.active=1 AND p.archived_at IS NULL'
  ).all(point.id,...variantIds);
  // The read-only health probe tests stock and pricing, not identities.
  const {partners,default_partner_id}=includeGroomers
    ? readPublicGroomerChoices(database,point.id)
    : {partners:[],default_partner_id:null};
  return {point,items,partners,default_partner_id};
}
module.exports = { loadQrPreview, loadQrCartPreview };
