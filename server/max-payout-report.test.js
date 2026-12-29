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

test('MAX payout read rechecks current owner access before sending a financial report',async()=>{
 const message={recipient:{chat_id:'123',chat_type:'dialog'},sender:{user_id:'456'}};
 let allowed=true,reads=0;
 const readAccess={identify:async()=>({chatId:'123',userId:'456',adminId:'1'}),
  recheck:async()=>allowed};
 const sent=[];
 await handle(message,'/payouts',async(id,text)=>sent.push(text),{readAccess,
  collect:()=>{reads++;allowed=false;return report;}});
 assert.equal(reads,1);
 assert.deepEqual(sent,[]);
});
