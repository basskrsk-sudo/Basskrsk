'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {makeRelay,sign,claimRun,ROUTE,registerAutoDevOpsRelay}=require('./autodevops-max-relay.cjs');
const secret='test-relay-secret-0123456789-abcdefghijk',now=1800000000000;
const p={version:1,runId:'123',sha:'a'.repeat(40),state:'ready',issuedAt:now,reviewer:{chatId:'-11',userId:'12',botId:'13'}};
const env={MAX_WEBHOOK_SECRET:secret,MAX_BOT_TOKEN:'test-token'};
function fixture(options={}){
 let sends=0,claims=0,checks=0;
 const handler=makeRelay({env,clock:()=>now,moderator:async chat=>{checks++;return chat==='-11';},
  claim:async()=>{claims++;return claims===1;},makeTransport:()=>({deliver:async body=>{
   sends++;a.match(body.text,/Версия на Amvera подтверждена/);a.equal(Object.keys(body).join(','),'text');return true;
  }}),...options});
 return {counts:()=>({sends,claims,checks}),request:async(body=p,sig=sign(body,secret))=>{
  const res={setHeader(){},writeHead(status){this.status=status;},end(raw){this.body=JSON.parse(raw);}};
  await handler({headers:{'x-hm-autodevops-signature':sig}},res,{body});return {status:res.status,...res.body};
 }};
}
test('route is separate and exact; signed private report is delivered at most once',async()=>{
 let registered;registerAutoDevOpsRelay({post:(route,handler)=>{registered={route,handler};}});
 a.equal(registered.route,ROUTE);a.equal(typeof registered.handler,'function');
 const f=fixture();
 a.deepEqual(await f.request(),{status:200,ok:true,delivery:'confirmed'});
 a.deepEqual(await f.request(),{status:409,ok:false,delivery:'duplicate_unconfirmed'});
 a.deepEqual(f.counts(),{sends:1,claims:2,checks:2});
});
test('unsigned, modified, expired or unrecognized bodies cannot reach storage or MAX',async()=>{
 const f=fixture();
 for(const [body,sig] of [[p,'0'.repeat(64)],[{...p,state:'unknown'},sign(p,secret)],
  [{...p,issuedAt:now-300001},undefined],[{...p,text:'arbitrary'},undefined],
  [{...p,reviewer:{...p.reviewer,botId:'12'}},undefined],[{...p,state:'constructor'},undefined]]){
  a.equal((await f.request(body,sig)).status,401);
 }
 a.deepEqual(f.counts(),{sends:0,claims:0,checks:0});
 const other={...p,reviewer:{...p.reviewer,chatId:'-99'}};
 a.equal((await f.request(other)).status,403);a.equal(f.counts().claims,0);
});
test('unconfirmed send consumes claim; disk failure fails closed',async()=>{
 let sends=0;
 const f=fixture({makeTransport:()=>({deliver:async()=>{sends++;throw Error('timeout');}})});
 a.equal((await f.request()).status,503);a.equal((await f.request()).status,409);a.equal(sends,1);
 const noDisk=fixture({claim:async()=>{throw Error('disk');}});
 a.equal((await noDisk.request()).status,503);a.equal(noDisk.counts().sends,0);
});
test('persistent exclusive marker survives concurrent calls and rejects path traversal',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'hm-relay-'));
 try{
  const results=await Promise.all(Array.from({length:4},()=>claimRun(dir,'123')));
  a.equal(results.filter(Boolean).length,1);a.equal(await claimRun(dir,'123'),false);
  await a.rejects(claimRun(dir,'../x'));
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('relay has a strict 2 KiB body limit and rejects malformed signatures before reading',async()=>{
 const {parseRequest}=require('./autodevops-max-relay.cjs');
 const req={headers:{'x-hm-autodevops-signature':sign(p,secret),'content-type':'application/json'}};
 a.deepEqual(await parseRequest(req,async(r,limit)=>{
  a.equal(r,req);a.equal(limit,2048);return Buffer.from(JSON.stringify(p));
 }),p);
 for(const [headers,status] of [[{},401],[{...req.headers,'content-type':'text/plain'},415]]){
  await a.rejects(parseRequest({headers},async()=>a.fail('body read forbidden')),e=>e.statusCode===status);
 }
 await a.rejects(parseRequest(req,async()=>Buffer.alloc(2049)),e=>e.statusCode===413);
 await a.rejects(parseRequest(req,async()=>Buffer.from('{')),e=>e.statusCode===400);
 const source=await fs.readFile(path.join(__dirname,'server.js'),'utf8');
 a.ok(source.includes("match.routePath === '/api/max/autodevops-notice'"));
 a.ok(source.includes("require('./autodevops-max-relay.cjs').parseRequest(req)"));
});


test('SSL alert uses distinct signature and fixed domains; deployment relay remains compatible',async()=>{
 const ssl={version:2,runId:'124',issuedAt:now,reviewer:p.reviewer,checks:[
  {domain:'legacy',status:'expiring',expiresAt:new Date(now+7*86400000).toISOString()},
  {domain:'main',status:'invalid',expiresAt:null}
 ]};
 let message='';
 const f=fixture({makeTransport:()=>({deliver:async body=>{message=body.text;return true;}})});
 for(const bad of [{...ssl,checks:[{...ssl.checks[0],domain:'other'}]},
   {...ssl,checks:[{...ssl.checks[0],expiresAt:new Date(now+31*86400000).toISOString()}]},
   {...ssl,checks:[{...ssl.checks[0],text:'arbitrary'}]},
   {...ssl,checks:[ssl.checks[0],ssl.checks[0]]},{...ssl,text:'arbitrary'}]){
   a.equal((await f.request(bad)).status,401);
 }
 a.equal((await f.request({...ssl,checks:[ssl.checks[1]]},sign(ssl,secret))).status,401);
 a.equal(f.counts().claims,0);
 a.equal((await f.request(ssl)).status,200);
 a.match(message,/тайга-корм\.рф: до окончания 7 дн/);
 a.match(message,/хвостмаркет\.рф: TLS-сертификат не прошёл проверку/);
 a.equal((await f.request(ssl)).status,409);
});
