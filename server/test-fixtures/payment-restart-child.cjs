'use strict';
// A separate disposable server process. No real network credentials and
// no provider HTTP; all gateway requests are sent to the test parent by IPC.
const assert=require('node:assert/strict');
const http=require('node:http');
const {randomUUID}=require('node:crypto');
assert.ok(process.env.HM_RESTART_FIXTURE==='1'&&process.env.DATA_DIR&&process.send);
assert.equal(process.env.YOOKASSA_SHOP_ID,'restart-fixture');
assert.equal(process.env.YOOKASSA_SECRET_KEY,'synthetic-only');
const replies=new Map();
process.on('message',message=>{
  if(message?.type!=='gateway-result')return;
  const resolve=replies.get(message.id);
  if(resolve){replies.delete(message.id);resolve(message);}
});
global.fetch=async(url,opt={})=>{
  const u=new URL(String(url));
  if(u.origin!=='https://api.yookassa.ru')throw Error('Network forbidden in restart fixture');
  const id=randomUUID();
  const result=await new Promise((resolve,reject)=>{
    replies.set(id,resolve);
    process.send({type:'gateway',id,method:opt.method||'GET',path:u.pathname,
      key:opt.headers?.['Idempotence-Key'],body:opt.body?JSON.parse(opt.body):null},error=>{
      if(error){replies.delete(id);reject(error);}
    });
  });
  return new Response(JSON.stringify(result.body),{status:result.status||200,headers:{'Content-Type':'application/json'}});
};
const db=require('../db');
const noSend=async()=>({ok:true});
const telegram=require('../telegram');telegram.sendTelegram=noSend;telegram.sendToChat=noSend;
require('../email').sendEmail=noSend;
require('../order-notifications').sendPaidOrderNotifications=noSend;
require('../superadmin-sale-profit').sendSuperadminSaleProfit=noSend;
const {registerPaymentRoutes}=require('../routes-payment');
const {Router,parseJsonBody,sendJson}=require('../http-utils');
const {installGracefulShutdown}=require('../graceful-shutdown');
const router=new Router();registerPaymentRoutes(router);
// An isolated IPC observation, never exposed by the HTTP router. Read only:
// do not call the payment provider, scheduler, webhook, or deposit worker.
process.on('message',message=>{
  if(message?.type!=='observe-accounting'||typeof message.code!=='string'||
    !/^TG-[0-9]+-[a-f0-9]{16}$/.test(message.code))return;
  let state=null;
  try{
    state=db.prepare('SELECT status,reservation_status FROM orders WHERE order_code=?').get(message.code)||null;
  }catch(error){
    if(!/database (?:table )?is locked|database is busy/i.test(error.message))throw error;
  }
  process.send({type:'accounting-observation',state});
});
if(process.env.HM_RESTART_SEED==='1'){
  db.prepare('INSERT INTO products(id,slug,name,category,icon,desc,comp,active) VALUES(1,?,?,?,?,?,?,1)').run('restart-lung','Test product 1','treats','test','Test','[]');
  db.prepare('INSERT INTO products(id,slug,name,category,icon,desc,comp,active) VALUES(2,?,?,?,?,?,?,1)').run('restart-toy','Test product 2','toys','test','Test','[]');
  db.prepare('INSERT INTO product_variants(id,product_id,weight,price) VALUES(1,1,?,250)').run('50 g');
  db.prepare('INSERT INTO product_variants(id,product_id,weight,price) VALUES(2,2,?,300)').run('1 pc');
  db.prepare('INSERT INTO points(id,name,addr,icon,active) VALUES(?,?,?,?,1)').run('restart-salon','Test salon','Test address','test');
  db.prepare('INSERT INTO stock(variant_id,point_id,qty) VALUES(1,?,20),(2,?,20)').run('restart-salon','restart-salon');
  db.prepare('INSERT INTO partners(id,partner_code,login,password_hash,full_name,phone,point_id,point_name,commission_rate,active) VALUES(1,?,?,?,?,?,?,?,?,1)').run('RESTART-1','restart','test-only','Test groomer',process.env.HM_RESTART_BENEFIT?'+79990001234':'+79880000000','restart-salon','Test salon',0.15);
  if(process.env.HM_RESTART_DEPOSIT==='1'){
    const admin=Number(db.prepare("INSERT INTO admins(login,password_hash,role,active) VALUES('restart-deposit','test-only','super',1)").run().lastInsertRowid);
    const owner=Number(db.prepare('INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id,commission_rate) VALUES(?,?,?,?,?,?)').run('restart-owner','test-only','Owner','+79880000000','restart-salon',0.05).lastInsertRowid);
    const ledger=require('../partner-deposit-ledger').openLedger(db);
    ledger.setEnabled('restart-salon',true);ledger.linkPerson('restart-salon',1,owner,admin);
    ledger.recordAdvance({operationId:'advance:restart-fixture',point:'restart-salon',role:'partner',recipient:1,kopecks:300000,actor:admin});
    db.prepare('INSERT INTO partner_deposit_auto(point_id,actor_id,enabled) VALUES(?,?,1)').run('restart-salon',admin);
  }
}
// Explicitly exercise the same persistent recovery step the production
// worker uses on startup, before the next process accepts HTTP.
if(process.env.HM_RESTART_DEPOSIT_RECOVER==='1'){
  const result=require('../automatic-deposit-queue').processOne(db);
  assert.ok(['settled','idle'].includes(result.status),JSON.stringify(result));
}
const server=http.createServer(async(req,res)=>{
  try{
    const u=new URL(req.url,'http://localhost'),match=router.match(req.method,u.pathname);
    if(!match)return sendJson(res,404,{error:'not found'});
    const body=req.method==='POST'?await parseJsonBody(req):{};
    // Only the isolated fixture can hold a successful webhook response.
    // The production route runs unchanged and commits before calling end().
    if(process.env.HM_RESTART_HOLD_PAID_ACK==='1'&&req.method==='POST'&&u.pathname==='/api/yookassa-webhook'){
      const end=res.end;
      res.end=function(...args){
        if(this.statusCode!==200)return end.apply(this,args);
        const row=db.prepare('SELECT status,reservation_status FROM orders WHERE yookassa_payment_id=?').get(body.object?.id);
        assert.equal(row?.status,'paid');
        assert.equal(row.reservation_status,'consumed');
        process.send({type:'paid-before-ack'});
        // Keep the connection unanswered until the parent kills the child.
        return this;
      };
    }
    await match.handler(req,res,{params:match.params,query:Object.fromEntries(u.searchParams),body});
  }catch(error){if(!res.headersSent)sendJson(res,error.statusCode||500,{error:error.message});else res.destroy();}
});
installGracefulShutdown(server,{onStop:()=>process.send({type:'draining'})});
server.listen(0,'127.0.0.1',()=>process.send({type:'ready',port:server.address().port}));
