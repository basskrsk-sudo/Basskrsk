'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-catalog-perf-'));
process.env.TOKEN_SECRET='catalog-perf-test-secret';
const db=require('./db');
const {buildCatalog,buildProductDirectory,buildPublicMediaInventory}=require('./product-catalog');
const {registerProductRoutes}=require('./routes-products');
const {Router}=require('./http-utils');
const {signToken}=require('./auth');

const productId=Number(db.prepare(
  "INSERT INTO products(slug,name,category,icon,desc,comp,active) VALUES(?,?,?,?,?,?,1)"
).run('perf-test-active','Test Liver','treats','🐶','Unit test',JSON.stringify(['liver'])).lastInsertRowid);
const hiddenId=Number(db.prepare(
  "INSERT INTO products(slug,name,category,icon,desc,comp,active) VALUES(?,?,?,?,?,?,0)"
).run('perf-test-hidden','Hidden Product','treats','🐕','Hidden test','[]').lastInsertRowid);
const variantId=Number(db.prepare(
  "INSERT INTO product_variants(product_id,weight,price,cost_price,active,sort_order) VALUES(?,?,?,?,1,1)"
).run(productId,'50 г',250,90).lastInsertRowid);
const inactiveVariantId=Number(db.prepare(
  "INSERT INTO product_variants(product_id,weight,price,cost_price,active,sort_order) VALUES(?,?,?,?,0,2)"
).run(productId,'100 г',420,140).lastInsertRowid);
db.prepare("INSERT INTO points(id,name,addr,icon,city_id) VALUES(?,?,?,?,?)")
  .run('perf-stock-point','Test Point','Test Street','🏪','krsk');
db.prepare("INSERT INTO stock(variant_id,point_id,qty) VALUES(?,?,?)")
  .run(variantId,'perf-stock-point',8);
db.prepare("INSERT INTO stock(variant_id,point_id,qty) VALUES(?,?,?)")
  .run(inactiveVariantId,'perf-stock-point',3);
db.prepare(
  "INSERT INTO guest_product_reviews(product_id,author_name,rating,text,visitor_hash,status) VALUES(?,?,?,?,?,'approved')"
).run(productId,'Guest A',5,'Great liver snacks','perf-visitor-1');
db.prepare(
  "INSERT INTO guest_product_reviews(product_id,author_name,rating,text,visitor_hash,status) VALUES(?,?,?,?,?,'approved')"
).run(productId,'Guest B',2,'Another evaluation','perf-visitor-2');
db.prepare(
  "INSERT INTO guest_product_reviews(product_id,author_name,rating,text,visitor_hash,status) VALUES(?,?,?,?,?,'pending')"
).run(productId,'Guest C',1,'Pending must stay private','perf-visitor-3');
const router=new Router();registerProductRoutes(router);
function query(all,token,view){
  const matched=router.match('GET','/api/products');
  assert.ok(matched);
  const res={
    status:null,body:null,
    writeHead(status){this.status=status;},
    end(raw){this.body=JSON.parse(raw);}
  };
  matched.handler({headers:token?{authorization:'Bearer '+token}:{}},res,
    {query:{...(all?{all:'1'}:{}),...(view?{view}:{})}});
  assert.equal(res.status,200);
  return res.body.products;
}
test('public catalog remains live, hides cost and inactive variants, and aggregates approved reviews',()=>{
  const products=query(false);
  const p=products.find(p=>p.id===productId);
  assert.ok(p);
  assert.deepEqual(p.comp,['liver']);
  assert.deepEqual(p.variants.map(v=>v.weight),['50 г']);
  assert.equal(p.variants[0].price,250);
  assert.deepEqual(p.variants[0].stock,{'perf-stock-point':8});
  assert.equal(Object.hasOwn(p.variants[0],'cost_price'),false);
  assert.equal(p.review_count,2);
  assert.equal(p.review_avg,3.5);
  assert.equal(p.sales_count,0);
  assert.equal(products.some(item=>item.id===hiddenId),false);
  db.prepare('UPDATE stock SET qty=? WHERE variant_id=? AND point_id=?').run(6,variantId,'perf-stock-point');
  assert.equal(query(false).find(p=>p.id===productId).variants[0].stock['perf-stock-point'],6,
    'inventory must never be stale when buyers reload the catalog');
});
test('authenticated admin catalog retains inactive variants and purchase prices',()=>{
  const token=signToken({role:'admin',id:98765,adminRole:'super'});
  const products=query(true,token),p=products.find(p=>p.id===productId);
  assert.ok(p);
  assert.equal(p.variants.length,2);
  assert.equal(p.variants[0].cost_price,90);
  assert.equal(p.variants[1].active,false);
  assert.equal(p.variants[1].cost_price,140);
  assert.equal(products.some(item=>item.id===hiddenId),true);
});
test('SQL read count is constant regardless of number of products',()=>{
  let prepares=0;
  const connection={prepare(sql){prepares++;return db.prepare(sql);}};
  const rows=db.prepare("SELECT * FROM products WHERE id IN (?,?)").all(productId,hiddenId);
  const result=buildCatalog(rows,true,true,new Map([[productId,4]]),connection);
  assert.equal(prepares,3,'one read each for variants, stock, and review summaries');
  assert.equal(result.find(p=>p.id===productId).sales_count,4);
  assert.equal(result.length,2);
});

test('product popularity is cached for one minute while new stock remains live',()=>{
  const {createSalesCountCache}=require('./product-sales-cache');
  let now=1000, queries=0, sales=4;
  const cache=createSalesCountCache(()=>{queries++;return [{product_id:productId,sales_count:sales}];},
    {ttlMs:60000,clock:()=>now});
  assert.equal(cache.get().get(productId),4);
  sales=5;
  now+=30000;
  assert.equal(cache.get().get(productId),4);
  assert.equal(queries,1,'repeated requests must not re-aggregate paid history');
  now+=30001;
  assert.equal(cache.get().get(productId),5);
  assert.equal(queries,2);
  cache.invalidate();
  assert.equal(cache.get().get(productId),5);
  assert.equal(queries,3);
});


test('lightweight directory matches public active identities, prices and variant order using one SQL read',()=>{
  let reads=0;
  const connection={prepare(sql){
    reads++;
    assert.doesNotMatch(sql,/\bstock\b|\borders\b|\border_items\b|reviews|cost_price/i);
    return db.prepare(sql);
  }};
  const project=products=>products.map(p=>({id:p.id,slug:p.slug,name:p.name,icon:p.icon,
    variants:p.variants.map(v=>({id:v.id,weight:v.weight,price:v.price}))}));
  const full=query(false);
  const compact=buildProductDirectory(connection);
  assert.equal(reads,1);
  assert.deepEqual(compact,project(full));
  assert.ok(JSON.stringify(compact).length<JSON.stringify(full).length);
  assert.equal(compact.some(p=>p.id===hiddenId),false);
  assert.deepEqual(compact.find(p=>p.id===productId).variants.map(v=>v.id),[variantId]);
  const second=Number(db.prepare(
    'INSERT INTO product_variants(product_id,weight,price,cost_price,active,sort_order) VALUES(?,?,?,?,1,0)'
  ).run(productId,'20 г',120,40).lastInsertRowid);
  try{
    assert.deepEqual(buildProductDirectory().find(p=>p.id===productId).variants.map(v=>v.id),[second,variantId]);
    db.prepare('UPDATE product_variants SET price=? WHERE id=?').run(130,second);
    assert.equal(buildProductDirectory().find(p=>p.id===productId).variants[0].price,130);
    db.prepare('UPDATE products SET archived_at=CURRENT_TIMESTAMP WHERE id=?').run(productId);
    assert.equal(buildProductDirectory().some(p=>p.id===productId),false);
  }finally{
    db.prepare('UPDATE products SET archived_at=NULL WHERE id=?').run(productId);
    db.prepare('DELETE FROM product_variants WHERE id=?').run(second);
  }
});
test('directory route never exposes costs or inactive variants, even with an admin token',()=>{
  const matched=router.match('GET','/api/products/directory');
  assert.ok(matched);
  const res={status:0,body:null,writeHead(status){this.status=status;},end(raw){this.body=JSON.parse(raw);}};
  const token=signToken({role:'admin',id:98765,adminRole:'super'});
  matched.handler({headers:{authorization:'Bearer '+token}},res,{query:{all:'1'}});
  assert.equal(res.status,200);
  assert.deepEqual(res.body.products,buildProductDirectory());
  const p=res.body.products.find(p=>p.id===productId);
  assert.deepEqual(Object.keys(p).sort(),['icon','id','name','slug','variants']);
  assert.deepEqual(Object.keys(p.variants[0]).sort(),['id','price','weight']);
  assert.equal(res.body.products.some(p=>p.id===hiddenId),false);
});
test('QR generators and manager restock use the lightweight directory but storefront keeps live inventory',()=>{
  const read=file=>fs.readFileSync(path.join(__dirname,'..','public',file),'utf8');
  assert.match(read('admin-qr.js'),/fetch\('\/api\/products\/directory'\)/);
  assert.match(read('taiga-manager.html'),/fetch\('\/api\/products\/directory'\)/);
  assert.match(read('taiga-manager.html'),/HvostPointReceipts\.open/);
  const receipts=fs.readFileSync(path.join(__dirname,'routes-point-receipts.js'),'utf8');
  assert.match(receipts,/products:buildProductDirectory\(db\)/);
  assert.doesNotMatch(receipts,/warehouse_stock|\/api\/warehouse\/stock/);
  assert.match(read('point-receipts.js'),/\/api\/point-receipts/);
  assert.doesNotMatch(read('point-receipts.js'),/\/api\/warehouse\/stock/);
  assert.match(read('index.html'),/\/api\/products/);
});


test('targeted staff key stock rejects unauthorized and inactive staff and ignores caller supplied scope',()=>{
  const matched=router.match('GET','/api/staff/key-treat-stock');
  assert.ok(matched);
  const adminId=Number(db.prepare("INSERT INTO admins(login,password_hash,role,active) VALUES(?,?,?,1)")
    .run('key-stock-test-admin','hash','admin').lastInsertRowid);
  const mgrId=Number(db.prepare("INSERT INTO managers(mgr_code,login,password_hash,full_name,phone) VALUES(?,?,?,?,?)")
    .run('key-stock-test-mgr','key-stock-test-mgr','hash','Manager','79130000123').lastInsertRowid);
  db.prepare('UPDATE points SET manager_id=? WHERE id=?').run(mgrId,'perf-stock-point');
  db.prepare('INSERT INTO points(id,name,addr,icon,city_id) VALUES(?,?,?,?,?)')
    .run('key-stock-other','Other','Address','P','krsk');
  function call(role,id){
    const res={status:0,body:null,setHeader(){},writeHead(s){this.status=s;},end(raw){this.body=JSON.parse(raw);}};
    matched.handler({headers:role?{authorization:'Bearer '+signToken({role,id})}:{}},res,{query:{manager_id:'999999',all:'1'}});
    return res;
  }
  try{
    assert.equal(call().status,401);
    assert.equal(call('partner',mgrId).status,401);
    const admin=call('admin',adminId);
    assert.equal(admin.status,200);
    assert.ok(admin.body.rows.some(p=>p.id==='perf-stock-point'));
    assert.ok(admin.body.rows.some(p=>p.id==='key-stock-other'));
    const mgr=call('manager',mgrId);
    assert.equal(mgr.status,200);
    assert.deepEqual(mgr.body.rows.map(p=>p.id),['perf-stock-point']);
    db.prepare('UPDATE managers SET active=0 WHERE id=?').run(mgrId);
    db.prepare('UPDATE admins SET active=0 WHERE id=?').run(adminId);
    assert.equal(call('manager',mgrId).status,401);
    assert.equal(call('admin',adminId).status,401);
  }finally{
    db.prepare('UPDATE points SET manager_id=NULL WHERE id=?').run('perf-stock-point');
    db.prepare('DELETE FROM points WHERE id=?').run('key-stock-other');
    db.prepare('DELETE FROM managers WHERE id=?').run(mgrId);
    db.prepare('DELETE FROM admins WHERE id=?').run(adminId);
  }
});

test('storefront sends only buyer fields, omits non-retail stock and explicit zeros, retains all active variants',()=>{
  const closed='storefront-closed',hub='storefront-hub',empty='storefront-empty';
  for(const [id,active,isHub] of [[closed,0,0],[hub,1,1],[empty,1,0]]){
    db.prepare('INSERT INTO points(id,name,addr,icon,city_id,active,is_hub) VALUES(?,?,?,?,?,?,?)')
      .run(id,id,'Test Street','P','krsk',active,isHub);
    db.prepare('INSERT INTO stock(variant_id,point_id,qty) VALUES(?,?,?)').run(variantId,id,id===empty?0:9);
  }
  const token=signToken({role:'admin',id:98765,adminRole:'super'});
  try{
    const full=query(false),compact=query(true,token,'storefront');
    const before=full.find(p=>p.id===productId),p=compact.find(p=>p.id===productId);
    assert.ok(p);
    for(const k of ['id','slug','name','category','icon','badge','img','desc','comp','pet_suitability','purpose','restrictions','review_count','review_avg','sales_count']){
      assert.deepEqual(p[k],before[k]);
    }
    assert.deepEqual(Object.keys(p.variants[0]).sort(),['id','price','stock','weight']);
    assert.equal(Object.hasOwn(p,'archived_at'),false);
    assert.equal(Object.hasOwn(p,'active'),false);
    assert.equal(compact.some(p=>p.id===hiddenId),false);
    assert.equal(p.variants.length,1);
    assert.equal(before.variants[0].stock[closed],9);
    assert.equal(before.variants[0].stock[hub],9);
    assert.equal(before.variants[0].stock[empty],0);
    assert.equal(p.variants[0].stock[closed],undefined);
    assert.equal(p.variants[0].stock[hub],undefined);
    assert.equal(p.variants[0].stock[empty],undefined);
    assert.equal(p.variants[0].stock['perf-stock-point'],before.variants[0].stock['perf-stock-point']);
    assert.ok(JSON.stringify(compact).length<JSON.stringify(full).length);
    db.prepare('UPDATE stock SET qty=5 WHERE variant_id=? AND point_id=?').run(variantId,empty);
    assert.equal(query(false,null,'storefront').find(p=>p.id===productId).variants[0].stock[empty],5);
    db.prepare('UPDATE stock SET qty=0 WHERE variant_id=? AND point_id=?').run(variantId,empty);
    assert.equal(query(false,null,'storefront').find(p=>p.id===productId).variants[0].stock[empty]||0,0);
    assert.equal(query(false,null,'storefront').find(p=>p.id===productId).variants.length,1);
    const matched=router.match('GET','/api/points');
    function points(query){
      const res={status:0,body:null,writeHead(status){this.status=status;},end(raw){this.body=JSON.parse(raw);}};
      matched.handler({headers:{authorization:'Bearer '+token}},res,{query});
      assert.equal(res.status,200);
      return res.body.points;
    }
    const retail=points({view:'storefront',all:'1',city:'krsk'});
    assert.deepEqual(Object.keys(retail.find(p=>p.id===empty)).sort(),['addr','city_id','icon','id','lat','lng','name']);
    assert.ok(retail.every(p=>p.city_id==='krsk'));
    assert.equal(retail.some(p=>p.id===closed||p.id===hub),false);
    assert.equal(points({all:'1'}).some(p=>p.id===closed),true);
  }finally{
    for(const id of [closed,hub,empty]){
      db.prepare('DELETE FROM stock WHERE point_id=?').run(id);
      db.prepare('DELETE FROM points WHERE id=?').run(id);
    }
  }
});
test('buyer page opts into compact storefront without changing legacy API defaults',()=>{
  const html=fs.readFileSync(path.join(__dirname,'..','public','index.html'),'utf8');
  assert.ok(html.includes("fetch('/api/products?view=storefront')"));
  assert.ok(html.includes("fetch('/api/points?view=storefront',"));
});

test('public media inventory makes one metadata query and refuses incomplete results',()=>{
  const calls=[];
  const image='/images/uploads/product-1234567890abcdef.webp';
  const fake={prepare(sql){calls.push(sql);return {all:()=>[{img:image},{img:image},{img:'/data/expense-documents/private.pdf'}]};}};
  assert.deepEqual(buildPublicMediaInventory(fake),[{img:image}]);
  assert.equal(calls.length,1);
  assert.match(calls[0],/LIMIT 301/);
  assert.doesNotMatch(calls[0],/\b(?:orders|stock|reviews|cost_price|sales_count)\b/i);
  assert.equal(buildPublicMediaInventory({prepare:()=>({all:()=>Array.from({length:301},()=>({img:image}))})}),null);
});
test('public media route omits hidden and archived products, inactive-only variants and foreign references',()=>{
  const refs=['/images/uploads/product-1234567890abcdef.webp','/images/uploads/product-abcdef1234567890.webp',
    '/images/uploads/product-0000000000000011.webp','/images/uploads/product-0000000000000022.webp',
    'https://foreign.invalid/images/uploads/product-0000000000000033.webp'];
  const ids=[];
  const insert=db.prepare("INSERT INTO products(slug,name,category,icon,desc,comp,active,img,archived_at) VALUES(?,?,?,?,?,?,?,?,?)");
  try{
    for(let i=0;i<refs.length;i++){
      const id=Number(insert.run('media-inventory-'+i,'Media '+i,'treats','P','Test','[]',i===1?0:1,refs[i],i===2?'2026-12-01':null).lastInsertRowid);
      ids.push(id);
      db.prepare('INSERT INTO product_variants(product_id,weight,price,active) VALUES(?,?,?,?)').run(id,'50 г',250,i===3?0:1);
    }
    const match=router.match('GET','/api/products/public-media');
    assert.ok(match);
    const res={status:0,body:null,setHeader(){},writeHead(s){this.status=s;},end(raw){this.body=JSON.parse(raw);}};
    match.handler({headers:{authorization:'Bearer '+signToken({role:'admin',id:98765,adminRole:'super'})}},res,{query:{all:'1'}});
    assert.equal(res.status,200);
    assert.ok(res.body.products.some(p=>p.img===refs[0]));
    for(const ref of refs.slice(1))assert.ok(!res.body.products.some(p=>p.img===ref));
    assert.ok(res.body.products.every(p=>Object.keys(p).join(',')==='img'));
  }finally{
    for(const id of ids){
      db.prepare('DELETE FROM product_variants WHERE product_id=?').run(id);
      db.prepare('DELETE FROM products WHERE id=?').run(id);
    }
  }
});
