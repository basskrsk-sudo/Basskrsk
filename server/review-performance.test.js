'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-review-perf-'));
process.env.TOKEN_SECRET='review-performance-test-secret';
const db=require('./db');
const {Router}=require('./http-utils');
const {signToken}=require('./auth');
const {registerReviewRoutes,createReviewPhotoSaver,loadRegisteredReviews}=require('./routes-reviews');
const png='data:image/png;base64,'+Buffer.from([137,80,78,71,13,10,26,10,1]).toString('base64');
const productId=Number(db.prepare("INSERT INTO products(slug,name,category,icon,desc,comp,active) VALUES(?,?,?,?,?,?,1)")
  .run('review-perf-item','Review test product','treats','P','Test','[]').lastInsertRowid);
const productName='Review test product';
const customerIds=['79131234501','79131234502','79131234503','79131234504'].map((phone,i)=>Number(
  db.prepare('INSERT INTO customers(phone,name) VALUES(?,?)').run(phone,'Buyer '+i).lastInsertRowid));
for(const [i,id] of customerIds.entries()){
  db.prepare("INSERT INTO product_reviews(product_id,customer_id,rating,text,status,created_at) VALUES(?,?,?,?,?,?)")
    .run(productId,id,5,'Review '+i,i===3?'pending':'approved','2026-01-0'+(i+1)+' 10:00:00');
}
function order(phone,name,status,code){
  const id=Number(db.prepare('INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,subtotal,total,payment_method,status) VALUES(?,?,?,?,?,?,?,?)')
    .run(code,'Buyer',phone,'Test',100,100,'sbp',status).lastInsertRowid);
  db.prepare('INSERT INTO order_items(order_id,name,weight,price,qty) VALUES(?,?,?,?,?)').run(id,name,'50 g',100,1);
}
order('79131234501',productName,'paid','review-verified');
order('+7 913 123 45 02',productName,'paid','review-legacy-format');
order('79131234502',productName,'pending','review-unpaid');
order('79131234503','Other product','paid','review-other-product');
function makeRouter(opts){const r=new Router();registerReviewRoutes(r,opts);return r;}
async function call(router,method,url,{body={},token,ip='192.0.2.1',query={}}={}){
  const m=router.match(method,url);assert.ok(m);
  const req={headers:token?{authorization:'Bearer '+token}:{},socket:{remoteAddress:ip}};
  const res={status:0,data:null,setHeader(){},writeHead(s){this.status=s;return this;},end(raw){this.data=JSON.parse(raw);}};
  await m.handler(req,res,{params:m.params,query,body});
  return res;
}
test('verified purchase badges use one SQL statement, preserve exact phone and paid product rules',async()=>{
  let reads=0;
  const rows=loadRegisteredReviews({prepare(sql){reads++;return db.prepare(sql);}},productId,productName);
  assert.equal(reads,1);
  assert.deepEqual(rows.map(x=>[x.customer_id,!!x.verified_purchase]),[[customerIds[2],false],[customerIds[1],false],[customerIds[0],true]]);
  assert.ok(rows.every(x=>!Object.hasOwn(x,'customer_phone')));
  const result=await call(makeRouter(),'GET','/api/products/'+productId+'/reviews',{token:signToken({role:'customer',id:customerIds[0]})});
  assert.equal(result.status,200);
  assert.deepEqual(result.data.reviews.map(x=>[x.author,x.verified_purchase,x.is_own]),[['Buyer 2',false,false],['Buyer 1',false,false],['Buyer 0',true,true]]);
  assert.equal(result.data.summary.review_count,3);
  assert.equal(result.data.summary.review_avg,5);
});
test('photo conversion does not block unrelated timers and overlapping review batches receive 503',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'review-photo-queue-'));
  let entered,release;
  const started=new Promise(resolve=>{entered=resolve;});
  const hold=new Promise(resolve=>{release=resolve;});
  const save=createReviewPhotoSaver(async args=>{
    entered();await hold;await fs.promises.writeFile(args.at(-1),'webp');
  },{directory,diskCap:100});
  try{
    const first=save([png]);
    await started;
    assert.deepEqual(fs.readdirSync(directory),[],
      'review source and partial WebP must not be written to persistent storage');
    await new Promise(resolve=>setImmediate(resolve));
    await assert.rejects(save([png]),e=>e.statusCode===503);
    release();
    const [name]=await first;
    assert.deepEqual(fs.readdirSync(directory),[name]);
    assert.match(name,/^review-[a-f0-9]{32}\.webp$/);
  }finally{release();fs.rmSync(directory,{recursive:true,force:true});}
});
test('failed or over-cap review batches clean up every new file and release the lock',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'review-photo-cleanup-'));
  let calls=0;
  const save=createReviewPhotoSaver(async args=>{
    await fs.promises.writeFile(args.at(-1),'webp');
    if(++calls===2)throw Object.assign(new Error('busy'),{statusCode:503});
  },{directory,diskCap:5});
  try{
    await assert.rejects(save([png,png]),e=>e.statusCode===503);
    assert.deepEqual(fs.readdirSync(directory),[]);
    const [name]=await save([png]);
    assert.deepEqual(fs.readdirSync(directory),[name]);
    await assert.rejects(save([png]),e=>e.statusCode===507);
    assert.deepEqual(fs.readdirSync(directory),[name]);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
test('a guest upload rechecks rate limits after awaiting image conversion and removes rejected files',async()=>{
  const directory=path.join(process.env.DATA_DIR,'review-photos');
  const name='review-'+ 'a'.repeat(32)+'.webp';
  let entered,release;
  const started=new Promise(resolve=>{entered=resolve;});
  const hold=new Promise(resolve=>{release=resolve;});
  const router=makeRouter({savePhotos:async()=>{
    entered();await hold;
    await fs.promises.mkdir(directory,{recursive:true});
    await fs.promises.writeFile(path.join(directory,name),'webp');
    return [name];
  }});
  const url='/api/products/'+productId+'/guest-reviews';
  const body={author_name:'Guest',rating:5,text:'This is a sufficiently long review.'};
  const first=call(router,'POST',url,{body:{...body,photos:[png]},ip:'192.0.2.42'});
  await started;
  try{
    const second=await call(router,'POST',url,{body,ip:'192.0.2.42'});
    assert.equal(second.status,201);
  }finally{release();}
  const late=await first;
  assert.equal(late.status,429);
  assert.equal(fs.existsSync(path.join(directory,name)),false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM guest_product_reviews WHERE product_id=?').get(productId).n,1);
});
test('registered review edits use the fresh row and remove the current replaced photos',async()=>{
  const directory=path.join(process.env.DATA_DIR,'review-photos');
  const oldName='review-'+'b'.repeat(32)+'.webp',newName='review-'+'c'.repeat(32)+'.webp';
  await fs.promises.mkdir(directory,{recursive:true});
  await fs.promises.writeFile(path.join(directory,oldName),'old');
  const token=signToken({role:'customer',id:customerIds[0]});
  let entered,release;
  const started=new Promise(resolve=>{entered=resolve;});
  const hold=new Promise(resolve=>{release=resolve;});
  const router=makeRouter({savePhotos:async()=>{
    entered();await hold;await fs.promises.writeFile(path.join(directory,newName),'new');return [newName];
  }});
  const url='/api/products/'+productId+'/reviews';
  const first=call(router,'POST',url,{token,body:{rating:4,text:'Updated review',photos:[png]}});
  await started;
  try{
    db.prepare('UPDATE product_reviews SET photos_json=? WHERE customer_id=? AND product_id=?')
      .run(JSON.stringify([oldName]),customerIds[0],productId);
  }finally{release();}
  const result=await first;
  assert.equal(result.status,200);
  const row=db.prepare('SELECT photos_json,status,rating FROM product_reviews WHERE customer_id=? AND product_id=?')
    .get(customerIds[0],productId);
  assert.equal(row.photos_json,JSON.stringify([newName]));
  assert.equal(row.status,'pending');
  assert.equal(row.rating,4);
  assert.equal(fs.existsSync(path.join(directory,oldName)),false);
  assert.equal(fs.existsSync(path.join(directory,newName)),true);
});

test('review deletion commits before waiting for slow storage and only removes its own photo',async()=>{
  const directory=path.join(process.env.DATA_DIR,'review-photos');
  await fs.promises.mkdir(directory,{recursive:true});
  const photo='review-'+'d'.repeat(32)+'.webp',other='review-'+'e'.repeat(32)+'.webp';
  const file=path.join(directory,photo);
  await fs.promises.writeFile(file,'own');
  await fs.promises.writeFile(path.join(directory,other),'other');
  db.prepare('UPDATE product_reviews SET photos_json=? WHERE customer_id=? AND product_id=?')
    .run(JSON.stringify([photo]),customerIds[1],productId);
  const original=fs.promises.unlink;
  let entered,release,task;
  const started=new Promise(resolve=>{entered=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  fs.promises.unlink=async function(p,...args){
    if(p===file){entered();await gate;}
    return original.call(this,p,...args);
  };
  try{
    const token=signToken({role:'customer',id:customerIds[1]});
    const url='/api/products/'+productId+'/reviews/me';
    const router=makeRouter();
    task=call(router,'DELETE',url,{token});
    await started;
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(db.prepare('SELECT id FROM product_reviews WHERE customer_id=? AND product_id=?').get(customerIds[1],productId),undefined);
    assert.equal(fs.existsSync(file),true);
    release();
    assert.equal((await task).status,200);
    assert.equal(fs.existsSync(file),false);
    assert.equal(fs.existsSync(path.join(directory,other)),true);
    assert.equal((await call(router,'DELETE',url,{token})).status,200);
  }finally{release();if(task)await task.catch(()=>{});fs.promises.unlink=original;}
});
test('review runtime has no synchronous filesystem calls',()=>{
  const source=fs.readFileSync(path.join(__dirname,'routes-reviews.js'),'utf8');
  assert.doesNotMatch(source,/fs\.\w+Sync\(/);
});

test('review storage cap rejects the converted image before any new persistent file is written',async()=>{
  const directory=fs.mkdtempSync(path.join(process.env.DATA_DIR,'review-quota-'));
  const original=fs.promises.copyFile;
  let copies=0;
  fs.promises.copyFile=async function(source,target,...rest){
    if(path.dirname(target)===directory)copies++;
    return original.call(this,source,target,...rest);
  };
  try{
    const save=createReviewPhotoSaver(async args=>{
      assert.ok(args.includes('-strip'));
      const input=args[6];
      assert.equal(path.basename(path.dirname(input)).startsWith('hm-image-'),true);
      assert.equal(path.dirname(input),path.dirname(args.at(-1)));
      assert.ok(!input.startsWith(process.env.DATA_DIR+path.sep));
      assert.deepEqual(fs.readdirSync(directory),[]);
      await fs.promises.writeFile(args.at(-1),'too large');
    },{directory,diskCap:4});
    await assert.rejects(save([png]),error=>error.statusCode===507);
    assert.equal(copies,0,'quota must be verified before touching the persistent volume');
    assert.deepEqual(fs.readdirSync(directory),[]);
  }finally{fs.promises.copyFile=original;fs.rmSync(directory,{recursive:true,force:true});}
});
