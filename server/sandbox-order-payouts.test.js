'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {initializeRefundOffsets}=require('./commission-refunds');
const {selectOrder,planFor,readJournal,runOrderTest,refreshOrderTest,handleOrderCommand}=require('./sandbox-order-payouts');
const {createPilot}=require('./yookassa-payout-pilot');
function fixture(){
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE orders(id INTEGER PRIMARY KEY,display_number TEXT,status TEXT,total INTEGER,
    refund_status TEXT,refunded_amount INTEGER,partner_id INTEGER,point_id TEXT,commission_rate REAL);
    CREATE TABLE partners(id INTEGER PRIMARY KEY,active INTEGER,commission_rate REAL);
    CREATE TABLE salon_owners(id INTEGER PRIMARY KEY,point_id TEXT,active INTEGER,commission_rate REAL);
    CREATE TABLE partner_payouts(id INTEGER PRIMARY KEY,partner_id INTEGER);
    CREATE TABLE owner_payouts(id INTEGER PRIMARY KEY,owner_id INTEGER);
    CREATE TABLE partner_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER,order_code TEXT,commission_amount INTEGER);
    CREATE TABLE owner_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER,order_code TEXT,commission_amount INTEGER);
    CREATE TABLE payout_reports(role TEXT,payout_id INTEGER,snapshot_json TEXT);
    INSERT INTO partners VALUES(1,1,0.2);
    INSERT INTO salon_owners VALUES(1,'p',1,0.05);
    INSERT INTO orders VALUES(10,'ХМ-00010','paid',350,'none',NULL,1,'p',0.15);
    INSERT INTO orders VALUES(11,'ХМ-00011','paid',100,'none',NULL,1,'p',0);
    INSERT INTO orders VALUES(12,'ХМ-00012','pending',100,'none',NULL,1,'p',0.15);
    INSERT INTO orders VALUES(13,'ХМ-00013','paid',200,'refunded',100,1,'p',0.15);`);
  initializeRefundOffsets(db);
  return db;
}
const order10=db=>selectOrder(db,'ХМ-00010');
const id=n=>'po-12345678-0000-0000-0000-'+String(n).padStart(12,'0');
function pilot({failFirst=false,pending=false,gatewayId='521005'}={}){
  const calls=[],checks=[],statusCalls=[];
  return {calls,checks,statusCalls,gatewayId,check:async()=>{checks.push(true);},
    runOrder:async args=>{
      calls.push(args);
      if(failFirst&&calls.length===1)throw Object.assign(Error('raw secret'),{code:'network_or_response_error'});
      return {id:id(calls.length),status:pending?'pending':'succeeded'};
    },
    orderStatus:async args=>{statusCalls.push(args);return {id:args.id,status:'succeeded'};}};
}
test('real order preview uses frozen zero/rate, rounded commissions, current unique active owner; no writes',()=>{
  const db=fixture();
  const plan=planFor(db,order10(db));
  assert.deepEqual(plan.roles.map(r=>[r.role,r.amount,r.state]),[['partner',53,'eligible'],['owner',18,'eligible']]);
  assert.equal(planFor(db,selectOrder(db,'11')).roles[0].state,'zero');
  assert.equal(planFor(db,selectOrder(db,'12')).roles[0].state,'not_paid');
  assert.equal(planFor(db,selectOrder(db,'13')).net,100);
  assert.equal(planFor(db,selectOrder(db,'13')).roles[0].state,'refund_review');
  assert.equal(selectOrder(db,'XM-10').id,10);
  assert.equal(selectOrder(db,'../me'),null);
  assert.deepEqual(readJournal(db,10),[]);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='sandbox_order_payouts'").get().n,0);
  db.exec("INSERT INTO salon_owners VALUES(2,'p',1,0.05); INSERT INTO partner_payout_items VALUES(1,1,10,'x',53)");
  const next=planFor(db,order10(db));
  assert.equal(next.roles[0].state,'already_paid');
  assert.equal(next.roles[1].state,'multiple_owners');db.close();
});
test('existing refund debt is held, not consumed by a sandbox test',()=>{
  const db=fixture();
  db.exec("INSERT INTO orders VALUES(14,'ХМ-00014','paid',100,'refunded',100,1,'p',0.15); INSERT INTO partner_payouts VALUES(1,1); INSERT INTO partner_payout_items VALUES(1,1,14,'old',15)");
  assert.equal(planFor(db,order10(db)).roles[0].state,'refund_debt_review');db.close();
});
test('two actual commission amounts sent once; durable journal prevents duplicate POST after restart',async()=>{
  const db=fixture(),p=pilot();
  const rows=await runOrderTest(db,order10(db),p);
  assert.equal(rows.length,2);
  assert.deepEqual(p.calls.map(c=>c.amount),[53,18]);
  assert.ok(p.calls.every(c=>/^[a-f0-9]{32}$/.test(c.operationId)));
  assert.ok(rows.every(r=>r.state==='succeeded'));
  const restarted=pilot();
  await runOrderTest(db,order10(db),restarted);
  assert.equal(restarted.calls.length,0);
  for(const t of ['partner_payout_items','owner_payout_items','commission_refund_offsets'])
    assert.equal(db.prepare('SELECT count(*) n FROM '+t).get().n,0);
  db.close();
});
test('timeout preserves durable barrier; missing provider ID can be reconciled only via matching status',async()=>{
  const db=fixture(),p=pilot({failFirst:true});
  const rows=await runOrderTest(db,order10(db),p);
  const partner=rows.find(r=>r.role==='partner');
  assert.equal(partner.state,'unknown');assert.equal(partner.provider_id,null);
  assert.equal(p.calls.length,2);
  const restarted=pilot();
  await runOrderTest(db,order10(db),restarted);
  assert.equal(restarted.calls.length,0);
  await refreshOrderTest(db,order10(db),restarted);
  assert.equal(restarted.statusCalls.length,0);
  const {rows:updated}=await refreshOrderTest(db,order10(db),restarted,{role:'partner',providerId:id(88)});
  assert.equal(updated.find(r=>r.role==='partner').state,'succeeded');
  assert.equal(restarted.statusCalls[0].operationId,partner.operation_id);
  assert.equal(restarted.calls.length,0);db.close();
});
test('pending is checked via GET abstraction, gateway mismatch never calls provider',async()=>{
  const db=fixture(),p=pilot({pending:true});
  await runOrderTest(db,order10(db),p);
  const wrong=pilot({gatewayId:'999'});
  const result=await refreshOrderTest(db,order10(db),wrong);
  assert.equal(result.warnings.length,2);assert.equal(wrong.statusCalls.length,0);
  const {rows}=await refreshOrderTest(db,order10(db),p);
  assert.ok(rows.every(r=>r.state==='succeeded'));assert.equal(p.statusCalls.length,2);
  assert.equal(p.calls.length,2);db.close();
});
test('authorization before database/provider access; preview needs no provider',async()=>{
  const db=fixture(),p=pilot();
  const good={action:'preview',selector:'ХМ-00010',chatId:'123',senderId:'123',chatType:'private',
    isSuperAdmin:()=>true,dbFactory:()=>db,pilotFactory:()=>p};
  for(const bad of [{chatType:'group'},{senderId:'124'},{isSuperAdmin:()=>false}]){
    assert.equal((await handleOrderCommand({...good,...bad,dbFactory:()=>{throw Error('DB');}})).status,'forbidden');
  }
  const r=await handleOrderCommand(good);
  assert.match(r.message,/53 ₽/);assert.match(r.message,/18 ₽/);assert.equal(p.checks.length,0);
  assert.equal((await handleOrderCommand({...good,action:'order',selector:''})).status,'help');
  db.close();
});
test('actual sandbox HTTP contract: fixed test wallet, amount and opaque operation; no live POST',async()=>{
  const config={gatewayId:'521005',secret:'test-secret'},op='a'.repeat(32);
  const me={account_id:'521005',test:true,status:'enabled',payout_methods:['yoo_money']};
  const data={id:id(1),test:true,status:'succeeded',amount:{value:'53.00',currency:'RUB'},
    payout_destination:{type:'yoo_money',account_number:'4100116075156746'},
    metadata:{purpose:'hm_order_payout_sandbox_v1',operation:op}};
  function fake(queue){
    const calls=[];
    return {calls,p:createPilot({config,fetchImpl:async(url,options)=>{
      calls.push({url,options});const d=queue.shift();
      return {ok:true,status:200,json:async()=>d};
    }})};
  }
  let f=fake([me,data]);
  assert.equal((await f.p.runOrder({amount:53,operationId:op})).status,'succeeded');
  const req=f.calls[1].options,body=JSON.parse(req.body);
  assert.equal(req.method,'POST');assert.equal(req.headers['Idempotence-Key'],op);
  assert.deepEqual(body.amount,{value:'53.00',currency:'RUB'});
  assert.deepEqual(body.payout_destination_data,{type:'yoo_money',account_number:'4100116075156746'});
  assert.equal(body.metadata.operation,op);
  f=fake([{...me,test:false}]);
  await assert.rejects(f.p.runOrder({amount:53,operationId:op}),/not_test_gateway/);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.method,'GET');
  f=fake([me,{...data,metadata:{...data.metadata,operation:'b'.repeat(32)}}]);
  await assert.rejects(f.p.orderStatus({amount:53,operationId:op,id:data.id}),/unexpected_order_test_response/);
  assert.ok(f.calls.every(c=>c.options.method==='GET'));
  for(const amount of [0,0.5,10001]){
    f=fake([]);await assert.rejects(f.p.runOrder({amount,operationId:op}),/invalid_order_test/);
    assert.equal(f.calls.length,0);
  }
});


test('automatic pilot respects each role preference and never contacts the provider for accumulation',async()=>{
  const db=fixture(),p=pilot(),options={onlyOptedIn:true};
  assert.deepEqual(planFor(db,order10(db),options).roles.map(r=>r.state),['accumulate','accumulate']);
  assert.deepEqual(await runOrderTest(db,order10(db),p,options),[]);
  assert.equal(p.checks.length,0);assert.equal(p.calls.length,0);
  db.exec("CREATE TABLE payout_mode_preferences(role TEXT,recipient_id INTEGER,wallet TEXT,PRIMARY KEY(role,recipient_id)); INSERT INTO payout_mode_preferences VALUES('partner',1,'410011234567890')");
  const rows=await runOrderTest(db,order10(db),p,options);
  assert.deepEqual(p.calls.map(c=>c.amount),[53]);
  assert.equal(rows.length,1);assert.equal(rows[0].role,'partner');
  assert.ok(!JSON.stringify(p.calls).includes('410011234567890'));
  db.exec("DELETE FROM payout_mode_preferences; INSERT INTO payout_mode_preferences VALUES('owner',1,'410011234567891')");
  await runOrderTest(db,order10(db),p,options);
  assert.deepEqual(p.calls.map(c=>c.amount),[53,18]);
  assert.equal(readJournal(db,10).length,2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM partner_payout_items').get().n,0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM owner_payout_items').get().n,0);
  db.close();
});
test('automatic sandbox rechecks preference after the provider check, before claiming the role',async()=>{
  const db=fixture();
  db.exec("CREATE TABLE payout_mode_preferences(role TEXT,recipient_id INTEGER,wallet TEXT,PRIMARY KEY(role,recipient_id)); INSERT INTO payout_mode_preferences VALUES('partner',1,'410011234567890')");
  const p=pilot();p.check=async()=>db.exec('DELETE FROM payout_mode_preferences');
  assert.deepEqual(await runOrderTest(db,order10(db),p,{onlyOptedIn:true}),[]);
  assert.equal(p.calls.length,0);db.close();
});
