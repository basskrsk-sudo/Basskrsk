'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {format,handle}=require('./max-payout-report');
const report={generated_at:'2026-12-24T00:00:00Z',total:90,bonus:10,role_totals:{partner:90,owner:0,manager:0},people:[{name:'Test',statements:[{role_label:'Грумер',total:90,points:[{point:'A',amount:100}],bonuses:[{point:'B',amount:10}]}]}]};
test('point totals preserve adjustments separately',()=>{const t=format(report).join('\n');assert.match(t,/A — 100 ₽/);assert.match(t,/B — 10 ₽/);assert.match(t,/Корректировки \/ без распределения — -20 ₽/);});
test('only linked private super admin can request reports',async()=>{
 const database={prepare:()=>({all:()=>[{id:1,role:'super'}]})},sent=[],calls=[];
 const message={recipient:{chat_id:'123',chat_type:'dialog'},sender:{user_id:'456'}};
 const options={database,collect:(n,o)=>{calls.push(o.monthly);return report;}};
 const send=async(id,t)=>sent.push([id,t]);
 await handle({...message,recipient:{chat_id:'123',chat_type:'chat'}},'/payouts',send,options);
 assert.equal(calls.length,0);
 await handle(message,'/payouts',send,options);await handle(message,'/debts',send,options);
 assert.deepEqual(calls,[true,false]);assert.equal(sent.length,2);
});

test('MAX point report refuses closed storage and rechecks access after asynchronous calculation',async()=>{
 const message={recipient:{chat_id:'123',chat_type:'dialog'},sender:{user_id:'456'}};
 let authorized=true,calls=0;
 const database={prepare:()=>({all:()=>authorized?[{id:1,role:'super'}]:[]})},sent=[];
 const send=async(id,t)=>sent.push(t);
 await handle(message,'/payouts',send,{database,allow:()=>false,read:async()=>{calls++;return {status:'ok',text:'not allowed'};}});
 assert.equal(calls,0);assert.match(sent[0],/допуск.*закрыт/);
 await handle(message,'/debts',send,{database,read:async()=>{calls++;authorized=false;return {status:'ok',text:'private amounts'};}});
 assert.equal(calls,1);assert.equal(sent.length,1);
 authorized=true;
 await handle(message,'/debts',send,{database,read:async()=>({status:'timeout'})});
 assert.match(sent[1],/слишком долго/);assert.doesNotMatch(sent[1],/Всего:/);
});
test('payout worker keeps its slot until actual exit, rejects late and malformed results',async()=>{
 const {EventEmitter}=require('node:events');
 const {createMaxPayoutReader}=require('./max-payout-reader.cjs');
 const workers=[],metrics=[];
 class FakeWorker extends EventEmitter{constructor(file,options){super();this.options=options;workers.push(this);}}
 const read=createMaxPayoutReader({WorkerClass:FakeWorker,timeoutMs:30,record:(name,ms)=>metrics.push([name,ms])});
 const source=require('node:path').resolve('fixture.db'),now=new Date();
 const first=read(source,now,{monthly:true,page:2});
 assert.deepEqual(workers[0].options.env,{});
 assert.equal(workers[0].options.workerData.monthly,true);
 assert.equal(workers[0].options.workerData.page,2);
 assert.deepEqual(await read(source,now),{status:'busy'});
 assert.deepEqual(await first,{status:'timeout'});
 workers[0].emit('message',{text:'late'});
 assert.deepEqual(await read(source,now),{status:'busy'});
 assert.equal(workers.length,1);
 workers[0].emit('exit',0);
 const next=read(source,now);
 workers[1].emit('message',{text:'valid page'});workers[1].emit('exit',0);
 assert.deepEqual(await next,{status:'ok',text:'valid page'});
 const invalid=read(source,now);
 workers[2].emit('message',{text:'extra',amount:10});workers[2].emit('exit',0);
 assert.deepEqual(await invalid,{status:'error'});
 assert.deepEqual(metrics.map(x=>x[0]),['max_payout_read','max_payout_read_timeout','max_payout_read','max_payout_read_ok','max_payout_read','max_payout_read_error']);
 assert.ok(metrics.every(x=>Number.isFinite(x[1])&&x[1]>=0));
});

test('deposit read shares the same single-flight slot with payout reports',async()=>{
 const {EventEmitter}=require('node:events');
 const {createMaxPayoutReader}=require('./max-payout-reader.cjs');
 const workers=[],metrics=[];
 class FakeWorker extends EventEmitter{constructor(file,options){super();this.options=options;workers.push(this);}}
 const read=createMaxPayoutReader({WorkerClass:FakeWorker,timeoutMs:30,record:(name,ms)=>metrics.push(name)});
 const source=require('node:path').resolve('fixture.db'),now=new Date(),deposit={kind:'history',point:'salon-one',page:2};
 const first=read(source,now,{deposit});
 assert.deepEqual(workers[0].options.workerData.deposit,deposit);
 assert.deepEqual(await read(source,now),{status:'busy'});
 assert.deepEqual(await first,{status:'timeout'});
 assert.deepEqual(await read(source,now,{deposit}),{status:'busy'});
 workers[0].emit('exit',0);
 const next=read(source,now);
 assert.deepEqual(await read(source,now,{deposit}),{status:'busy'});
 workers[1].emit('message',{text:'ok'});workers[1].emit('exit',0);
 assert.deepEqual(await next,{status:'ok',text:'ok'});
 assert.deepEqual(await read(source,now,{deposit:{...deposit,page:0}}),{status:'error'});
 assert.deepEqual(metrics,['max_deposit_read','max_deposit_read_timeout','max_payout_read','max_payout_read_ok']);
});

test('stock reports share the payout and deposit worker slot',async()=>{
 const {EventEmitter}=require('node:events');
 const {createMaxPayoutReader}=require('./max-payout-reader.cjs');
 const workers=[],metrics=[];
 class FakeWorker extends EventEmitter{constructor(file,options){super();this.options=options;workers.push(this);}}
 const read=createMaxPayoutReader({WorkerClass:FakeWorker,timeoutMs:30,record:name=>metrics.push(name)});
 const source=require('node:path').resolve('fixture.db'),now=new Date();
 const stock={kind:'report',chatId:'123',selection:{kind:'summary',page:1}};
 const first=read(source,now,{stock});
 assert.deepEqual(workers[0].options.workerData.stock,stock);
 assert.deepEqual(await read(source,now,{deposit:{kind:'status',point:'a',page:1}}),{status:'busy'});
 assert.deepEqual(await first,{status:'timeout'});
 assert.deepEqual(await read(source,now),{status:'busy'});
 workers[0].emit('exit',0);
 const next=read(source,now,{stock});
 workers[1].emit('message',{text:'ok'});workers[1].emit('exit',0);
 assert.deepEqual(await next,{status:'ok',text:'ok'});
 assert.deepEqual(await read(source,now,{stock:{...stock,chatId:'bad'}}),{status:'error'});
 assert.deepEqual(metrics,['max_stock_read','max_stock_read_timeout','max_stock_read','max_stock_read_ok']);
});
