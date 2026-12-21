'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises');
const {periods}=require('./owner-operational-contract.cjs');
const {createSender,handleMaxOwnerOperational,readWithLease}=require('./max-owner-operational-report.cjs');
const now=new Date('2026-12-21T06:00:00.000Z');
const pdf=Buffer.concat([Buffer.from('%PDF-1.4\n'),Buffer.alloc(1200,120)]);
const message={recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}};
const identity={chatId:'88111',userId:'99111',adminId:'7'};
function fixture(){
  const m={revenue:100,orders:1,active_points:1},w={...m,profit_with_point:43,unassigned_orders:0},p=periods(now);
  return {as_of:now.toISOString(),week:{...p.week,current:w,previous:w},decade:{...p.decade,current:m,previous:m},coverage:{threshold_rub:2000,total:1,covered:0,below:1,zero:0}};
}
function db(){return {rows:[{id:7,role:'super'}],prepare(){return {all:id=>id==='88111'?this.rows:[]};}};}
test('only active private super-admin may receive operational PDF; checks before cloud and delivery',async()=>{
  for(const mode of ['ok','limit','revoked-read','revoked-render','remote-error']){
    const database=db(),calls=[],sender=createSender({database,now:()=>now,env:{MAX_BOT_TOKEN:'test'},
      acquire:()=>{calls.push('gate');return ()=>calls.push('release');},
      cloud:()=>({reserve:async()=>{calls.push('reserve');if(mode==='limit')throw Error('limit');},
        render:async(r,file)=>{calls.push('cloud');assert.deepEqual(r,fixture());if(mode==='remote-error')throw Error('remote');
          if(mode==='revoked-render')database.rows=[];await fs.writeFile(file,pdf);}}),
      read:async()=>{calls.push('read');if(mode==='revoked-read')database.rows=[];return fixture();},
      upload:async args=>{calls.push('upload');assert.equal(args.userId,'99111');args.authorize();assert.deepEqual(args.pdf,pdf);return {messageId:'sent'};}
    });
    const result=await sender(identity);
    assert.equal(result.ok,mode==='ok');
    assert.deepEqual(calls,mode==='ok'?['gate','reserve','read','release','cloud','upload']:
      mode==='limit'?['gate','reserve','release']:mode==='revoked-read'?['gate','reserve','read','release']:
      ['gate','reserve','read','release','cloud']);
    if(mode==='ok'){assert.equal((await sender(identity)).ok,true);assert.equal(calls.length,6);}
  }
});
test('timeout retains maintenance lease until native read actually settles',async()=>{
  let finish,released=0;
  const result=readWithLease(()=>new Promise(r=>{finish=r;}),()=>released++,5);
  await assert.rejects(result,/15 секунд/);assert.equal(released,0);
  finish('late');await new Promise(r=>setImmediate(r));assert.equal(released,1);
});
test('private handler rejects groups, non-super or revoked identity; no automatic publication',async()=>{
  const database=db(),calls=[],reply=async(...args)=>calls.push(args),send=async()=>({ok:true,message:'ok'});
  assert.equal((await handleMaxOwnerOperational({...message,recipient:{chat_id:'88111',chat_type:'chat'}},'/ownerops',reply,{database,send})).denied,true);
  assert.equal((await handleMaxOwnerOperational(message,'/ownerops',reply,{database,send})).ok,true);
  assert.deepEqual(calls,[['88111','ok']]);
  database.rows=[{id:7,role:'admin'}];
  assert.equal((await handleMaxOwnerOperational(message,'/ownerops',reply,{database,send})).denied,true);
  assert.equal(calls.length,1);
});
