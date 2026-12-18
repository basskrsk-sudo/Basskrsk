'use strict';
// Reproducible scale smoke benchmark, isolated from production and providers.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {performance}=require('node:perf_hooks'),{DatabaseSync}=require('node:sqlite');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-network-scale-'));
process.env.DATA_DIR=dir;
const db=require('./db');
const {collectCurrentFounderSales}=require('./founder-sales-summary');
const {buildPointEquipmentEconomics}=require('./point-equipment');
const {getUnitEconomicsSettings,calculateUnitEconomics}=require('./unit-economics');
const {readUnpaidSummaries}=require('./payout-read-batches');
const {buildCatalog}=require('./product-catalog');
const {createDatabaseSnapshot}=require('./database-snapshot');
const sizes=[30,100,500,1000],salesPerPoint=20;
const period={key:'month',from:'2040-01-01 00:00:00',to:'2040-02-01 00:00:00'};
const mib=n=>Math.round(n/1048576*100)/100;
function io(){
  try{
    const text=fs.readFileSync('/proc/self/io','utf8');
    const value=key=>Number(text.match(new RegExp('^'+key+': (\\d+)$','m'))?.[1]||0);
    return {read:value('read_bytes'),write:value('write_bytes')};
  }catch(_){return null;}
}
function measurement(points,operation,fn){
  const counts={prepared:0,executed:0,rows:0};
  const source={prepare(sql){
    counts.prepared++;
    const stmt=db.prepare(sql);
    return {
      get(...args){counts.executed++;const row=stmt.get(...args);counts.rows+=row?1:0;return row;},
      all(...args){counts.executed++;const rows=stmt.all(...args);counts.rows+=rows.length;return rows;},
      *iterate(...args){counts.executed++;for(const row of stmt.iterate(...args)){counts.rows++;yield row;}},
    };
  }};
  const before=io(),start=performance.now(),cpu=process.cpuUsage();
  const result=fn(source),elapsed=performance.now()-start,used=process.cpuUsage(cpu),after=io();
  console.log('NETWORK_SCALE '+JSON.stringify({points,orders:points*salesPerPoint,operation,
    elapsed_ms:Math.round(elapsed*100)/100,cpu_ms:Math.round((used.user+used.system)/10)/100,
    rss_mib:mib(process.memoryUsage().rss),heap_mib:mib(process.memoryUsage().heapUsed),
    sqlite_mib:mib(fs.statSync(db.DB_PATH).size),sql:counts,
    storage_read_bytes:before&&after?after.read-before.read:null,storage_write_bytes:before&&after?after.write-before.write:null}));
  return result;
}
test('isolated 30/100/500/1000 point scale and consistent backups',{timeout:120000},async()=>{
  const managerId=Number(db.prepare('INSERT INTO managers(mgr_code,login,password_hash,full_name,phone) VALUES(?,?,?,?,?)').run('SCALE-M','scale-manager','hash','Scale manager','79139999000').lastInsertRowid);
  const productId=Number(db.prepare('INSERT INTO products(slug,name,category,icon,desc,comp,active) VALUES(?,?,?,?,?,?,1)').run('scale-product','Scale treat','treats','P','Test','[]').lastInsertRowid);
  const addVariant=db.prepare('INSERT INTO product_variants(product_id,weight,price,cost_price) VALUES(?,?,?,?)');
  const variants=Array.from({length:12},(_,i)=>Number(addVariant.run(productId,(i+1)+' g',250,100).lastInsertRowid));
  const addPoint=db.prepare('INSERT INTO points(id,name,addr,icon,city_id,manager_id,active,is_hub) VALUES(?,?,?,?,?,?,1,0)');
  const addPartner=db.prepare('INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_id,point_name,commission_rate) VALUES(?,?,?,?,?,?,?,?)');
  const addOwner=db.prepare('INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id,commission_rate) VALUES(?,?,?,?,?,?)');
  const addManagerPoint=db.prepare('INSERT INTO manager_points(manager_id,point_id,point_name,point_type,commission_rate) VALUES(?,?,?,?,?)');
  const addStock=db.prepare('INSERT INTO stock(variant_id,point_id,qty) VALUES(?,?,?)');
  const addMovement=db.prepare("INSERT INTO stock_movements(manager_id,point_id,city_id,status,reported_at) VALUES(?,?,?,'approved',?)");
  const addMovementItem=db.prepare('INSERT INTO stock_movement_items(movement_id,variant_id,qty) VALUES(?,?,?)');
  const addOrder=db.prepare('INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate,refund_status,refunded_amount,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const addItem=db.prepare('INSERT INTO order_items(order_id,variant_id,name,weight,price,qty,is_custom) VALUES(?,?,?,?,?,?,0)');
  const assumptions=getUnitEconomicsSettings().assumptions,contribution=calculateUnitEconomics(assumptions);
  const rates={manager:new Map(),owner:new Map()},partners=[],owners=[];
  let seeded=0;
  for(const size of sizes){
    db.exec('BEGIN IMMEDIATE');
    try{
      for(let i=seeded;i<size;i++){
        const point='scale-point-'+i;
        addPoint.run(point,point,'Synthetic address','P','krsk',managerId);
        const partner=Number(addPartner.run('SCALE-G-'+i,'scale-g-'+i,'hash','Groomer '+i,String(79130000000+i),point,point,.15).lastInsertRowid);
        const owner=Number(addOwner.run('scale-o-'+i,'hash','Owner '+i,String(79230000000+i),point,.05).lastInsertRowid);
        partners.push(partner);owners.push(owner);
        addManagerPoint.run(managerId,point,point,'Test',.07);
        rates.manager.set(point,.07);rates.owner.set(point,.05);
        const movement=Number(addMovement.run(managerId,point,'krsk','2040-01-01 09:00:00').lastInsertRowid);
        for(const v of variants){addStock.run(v,point,10);addMovementItem.run(movement,v,10);}
        for(let j=0;j<salesPerPoint;j++){
          const refund=j===0?50:j===1?500:0;
          const order=Number(addOrder.run('SCALE-O-'+i+'-'+j,'Buyer','79330000000',point,point,partner,500,500,'sbp','paid',.15,refund?'refunded':'none',refund,'2040-01-10 09:00:00').lastInsertRowid);
          addItem.run(order,variants[j%12],'Scale treat',(j%12+1)+' g',250,1);
          addItem.run(order,variants[(j+1)%12],'Scale treat',((j+1)%12+1)+' g',250,1);
        }
      }
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    seeded=size;
    const before=db.prepare('SELECT total_changes() AS n').get().n;
    const result=measurement(size,'founder_sales_and_point_economics',source=>{
      const sales=collectCurrentFounderSales(source,period,assumptions,rates);
      return {sales,economics:buildPointEquipmentEconomics(source,assumptions,contribution,[],period,{salesByPoint:sales.pointSales,financeByPoint:sales.pointFinance})};
    });
    assert.equal(result.sales.sales.orders,size*19);
    assert.equal(result.sales.sales.revenue,size*9450);
    const points=result.economics.points.filter(p=>p.point_id.startsWith('scale-point-'));
    assert.equal(points.length,size);
    assert.ok(points.every(p=>p.period_orders===19&&p.period_revenue===9450&&p.inventory_qty===120&&p.initial_goods_known_value===12000));
    const summary=measurement(size,'unpaid_commissions',source=>({
      partner:readUnpaidSummaries(source,'partner',partners),owner:readUnpaidSummaries(source,'owner',owners),manager:readUnpaidSummaries(source,'manager',[managerId]),
    }));
    assert.equal(summary.partner.size,size);assert.equal(summary.owner.size,size);
    assert.ok([...summary.partner.values()].every(s=>s.orders_count===19&&s.amount===18*Math.round(500*.15)+Math.round(450*.15)));
    assert.ok([...summary.owner.values()].every(s=>s.orders_count===19&&s.amount===18*Math.round(500*.05)+Math.round(450*.05)));
    // The synthetic 2040 sales are after the hourly transition. Keep the
    // old 7% assignment rows deliberately: they must not generate new debt.
    assert.deepEqual(summary.manager.get(managerId),{amount:0,revenue:0,orders_count:0});
    assert.equal(result.sales.financeTotals.manager,0);
    assert.ok(points.every(p=>p.profit_manager_est===0));
    const catalog=measurement(size,'public_storefront',source=>buildCatalog(source.prepare('SELECT * FROM products WHERE id=?').all(productId),false,false,new Map(),source,true));
    assert.equal(catalog.length,1);assert.equal(catalog[0].variants.length,12);
    assert.equal(Object.keys(catalog[0].variants[0].stock).filter(p=>p.startsWith('scale-point-')).length,size);
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n,before);
  }
  // Both journal modes only on this disposable database.
  for(const mode of ['DELETE','WAL']){
    assert.equal(String(db.prepare('PRAGMA journal_mode='+mode).get().journal_mode).toUpperCase(),mode);
    db.prepare('UPDATE stock SET qty=11 WHERE point_id=? AND variant_id=?').run('scale-point-0',variants[0]);
    const target=path.join(dir,'snapshot-'+mode+'.db'),start=performance.now(),cpu=process.cpuUsage(),before=io();
    let yielded=false;setTimeout(()=>{yielded=true;},0);
    await createDatabaseSnapshot(db.DB_PATH,target);
    const elapsed=performance.now()-start,used=process.cpuUsage(cpu),after=io();
    assert.equal(yielded,true);
    const check=new DatabaseSync(target,{readOnly:true});
    try{
      assert.equal(check.prepare("SELECT COUNT(*) AS n FROM orders WHERE order_code LIKE 'SCALE-O-%'").get().n,1000*salesPerPoint);
      assert.equal(check.prepare('SELECT qty FROM stock WHERE point_id=? AND variant_id=?').get('scale-point-0',variants[0]).qty,11);
      assert.equal(check.prepare('PRAGMA quick_check').get().quick_check,'ok');
    }finally{check.close();}
    console.log('NETWORK_SCALE '+JSON.stringify({points:1000,orders:1000*salesPerPoint,operation:'backup_'+mode.toLowerCase(),elapsed_ms:Math.round(elapsed*100)/100,cpu_ms:Math.round((used.user+used.system)/10)/100,rss_mib:mib(process.memoryUsage().rss),snapshot_mib:mib(fs.statSync(target).size),storage_read_bytes:before&&after?after.read-before.read:null,storage_write_bytes:before&&after?after.write-before.write:null}));
  }
});
test.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
