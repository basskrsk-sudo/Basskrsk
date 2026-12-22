'use strict';
// Build the catalog using fixed-count SQL reads instead of 3+ reads per product.
// Public stock data stays live on EVERY request; purchase/payment flows are
// unchanged. Cost prices are only serialized for authenticated administrators.
const db=require('./db');
function buildCatalog(rows,includeCost,includeInactive,salesByProduct=new Map(),connection=db,storefront=false) {
  if(!rows.length)return [];
  // The storefront is always public, regardless of any caller credentials.
  if(storefront){includeCost=false;includeInactive=false;}
  const selected=new Set(rows.map(r=>Number(r.id)));
  const activeWhere=includeInactive ? '' :
    'WHERE p.active=1 AND p.archived_at IS NULL AND v.active=1';
  const variants=connection.prepare(
    'SELECT v.id,v.product_id,v.weight,v.price,'+
    (includeCost?'v.cost_price,':'')+'v.active,v.sort_order '+
    'FROM product_variants v JOIN products p ON p.id=v.product_id '+
    activeWhere+' ORDER BY v.product_id,v.sort_order'
  ).all();
  const byProduct=new Map(), visibleVariants=new Set();
  for(const v of variants) {
    if(!selected.has(Number(v.product_id)))continue;
    if(!byProduct.has(v.product_id))byProduct.set(v.product_id,[]);
    byProduct.get(v.product_id).push(v);
    visibleVariants.add(v.id);
  }

  const stockRows=connection.prepare(
    'SELECT s.variant_id,s.point_id,s.qty FROM stock s '+
    'JOIN product_variants v ON v.id=s.variant_id '+
    'JOIN products p ON p.id=v.product_id '+
    (storefront?'JOIN points pt ON pt.id=s.point_id ':'')+activeWhere+
    (storefront?' AND pt.active=1 AND COALESCE(pt.is_hub,0)=0 AND s.qty<>0':'')
  ).all();
  const stock=new Map();
  for(const r of stockRows){
    if(!visibleVariants.has(r.variant_id))continue;
    if(!stock.has(r.variant_id))stock.set(r.variant_id,{});
    stock.get(r.variant_id)[r.point_id]=r.qty;
  }

  const reviewRows=connection.prepare(
    "SELECT product_id,COUNT(*) AS cnt,AVG(rating) AS avg_rating FROM ("+
    "SELECT product_id,rating FROM product_reviews WHERE status='approved' UNION ALL "+
    "SELECT product_id,rating FROM guest_product_reviews WHERE status='approved') "+
    "GROUP BY product_id"
  ).all();
  const reviews=new Map(reviewRows.map(r=>[Number(r.product_id),{
    review_count:r.cnt||0,
    review_avg:r.cnt ? Math.round(r.avg_rating*10)/10 : null,
  }]));
  return rows.map(p=>{
    let comp=[];
    try {comp=JSON.parse(p.comp);}catch(_){}
    const vs=byProduct.get(p.id)||[];
    return {
      id:p.id,slug:p.slug,name:p.name,category:p.category,icon:p.icon,
      badge:p.badge,img:p.img,desc:p.desc,comp,
      pet_suitability:p.pet_suitability||'',purpose:p.purpose||'',
      restrictions:p.restrictions||'',
      ...(storefront?{}:{active:!!p.active,archived:!!p.archived_at,archived_at:p.archived_at||null}),
      ...(reviews.get(Number(p.id))||{review_count:0,review_avg:null}),
      variants:vs.map(v=>Object.assign({
        id:v.id,weight:v.weight,price:v.price,
        ...(storefront?{}:{active:!!v.active}),stock:stock.get(v.id)||{},
      },includeCost?{cost_price:v.cost_price}:{})),
      sales_count:salesByProduct.get(Number(p.id))||0,
    };
  }).filter(p=>includeInactive||p.variants.length>0);
}
// QR printing and warehouse forms only need the public product identity,
// active variants and prices. No stock, reviews or sales-history reads.
function buildProductDirectory(connection=db) {
  const rows=connection.prepare(
    'SELECT p.id AS product_id,p.slug,p.name,p.icon,v.id AS variant_id,v.weight,v.price '+
    'FROM products p JOIN product_variants v ON v.product_id=p.id '+
    'WHERE p.active=1 AND p.archived_at IS NULL AND v.active=1 '+
    'ORDER BY p.id,v.sort_order,v.id'
  ).all();
  const products=new Map();
  for(const row of rows){
    if(!products.has(row.product_id))products.set(row.product_id,{
      id:row.product_id,slug:row.slug,name:row.name,icon:row.icon,variants:[]
    });
    products.get(row.product_id).variants.push({id:row.variant_id,weight:row.weight,price:row.price});
  }
  return [...products.values()];
}
// One bounded metadata query for the off-site migration tool. Do not fetch
// prices, sales, stock, reviews, account details or read the image bytes.
function buildPublicMediaInventory(connection=db){
  const rows=connection.prepare(
    "SELECT DISTINCT p.img FROM products p WHERE p.active=1 AND p.archived_at IS NULL "+
    "AND p.img IS NOT NULL AND p.img<>'' AND EXISTS "+
    "(SELECT 1 FROM product_variants v WHERE v.product_id=p.id AND v.active=1) "+
    "ORDER BY p.img LIMIT 301"
  ).all();
  if(rows.length>300)return null; // No partial inventory masquerading as complete.
  const {publicMediaInventoryReference}=require('./public-media-redirect.cjs');
  return [...new Set(rows.map(r=>publicMediaInventoryReference(r.img)).filter(Boolean))].sort().map(img=>({img}));
}
module.exports={buildCatalog,buildProductDirectory,buildPublicMediaInventory};
