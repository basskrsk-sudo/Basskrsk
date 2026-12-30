'use strict';
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {classify,route,run,STAGE,MAIN,GATEWAY,LIVE_GATEWAY_ENABLED}=require('./router.js');
const product=GATEWAY+'/q/p/TEST/TEST';
const cases=[
 ['/?ref=TEST&product=TEST','product',product],
 ['/?product=TEST&ref=TEST&utm_campaign=qr','product',product],
 ['/p/TEST/TEST','product',product],
 ['/p/TEST/TEST/','product',product],
 ['/p/TEST/TEST?utm_source=qr_test','product',product],
 ['/p/P_1/a-b.2~','product',GATEWAY+'/q/p/P_1/a-b.2~'],
 ['/?ref=P_1&product=%D0%BA%D0%BE%D1%80%D0%BC','product',GATEWAY+'/q/p/P_1/%D0%BA%D0%BE%D1%80%D0%BC'],
 ['/','home',MAIN+'/'],
 ['/?utm_source=qr','home',MAIN+'/?utm_source=qr'],
 ['/p/TEST/TEST?payment_return=TEST','primary_only',MAIN+'/p/TEST/TEST?payment_return=TEST'],
 ['/?ref=TEST&product=TEST&payment_return=TEST','primary_only',MAIN+'/?ref=TEST&product=TEST&payment_return=TEST'],
 ['/miniapp.html?payment_return=TEST','primary_only',MAIN+'/miniapp.html?payment_return=TEST'],
 ['/p/TEST/TEST#order','primary_only',MAIN+'/p/TEST/TEST#order'],
 ['/p/TEST/TEST?unknown=1','primary_only',MAIN+'/p/TEST/TEST?unknown=1'],
 ['/?ref=TEST','primary_only',MAIN+'/?ref=TEST'],
 ['/?ref=TEST&product=TEST&next=https://evil.example','primary_only',MAIN+'/?ref=TEST&product=TEST&next=https://evil.example'],
 ['/admin.html','primary_only',MAIN+'/admin.html'],
 ['/gift/TEST','primary_only',MAIN+'/gift/TEST'],
 ['/point/TEST','primary_only',MAIN+'/point/TEST'],
 ['/login.html#auth','primary_only',MAIN+'/login.html#auth'],
 ['/api/yookassa-webhook','server_required',null],
 ['/api/max/webhook','server_required',null],
 ['/api/backup/restore','server_required',null],
 ['/%61pi/max/webhook','server_required',null],
 ['/?ref=TEST&ref=OTHER&product=TEST','invalid',null],
 ['/?ref=TEST&product=TEST&product=OTHER','invalid',null],
 ['/?payment_return=A&payment_return=B','invalid',null],
 ['/?ref=bad%2Fpoint&product=TEST','invalid',null],
 ['/?ref=TEST&product=','invalid',null],
 ['/?ref=TEST&product=%252F','invalid',null],
 ['/?ref=TEST&product=%FF','invalid',null],
 ['/p/TEST/a%2Fb','invalid',null],
 ['/p/TEST/a%5Cb','invalid',null],
 ['/p/TEST/a%20b','invalid',null],
 ['/p/TEST/%ZZ','invalid',null],
 ['/p/TEST/a/b','invalid',null],
 ['/p/TEST/','invalid',null],
 ['/p/TEST/%00','invalid',null],
 ['/?utm_source=%00','invalid',null],
 ['/p/TEST/TEST?utm_source=a&utm_source=b','invalid',null],
 ['//evil.example/x','invalid',null],
 ['/%2Fevil.example/x','invalid',null]
];
for(const [p,kind,destination] of cases)test('route '+p,()=>{
 const plan=classify(STAGE+p);a.deepEqual(plan,{kind,destination});
 a.equal(route(STAGE+p).navigate,false);
 a.equal(route(STAGE+p,true).navigate,Boolean(destination));
 if(kind==='product'){a.equal(new URL(destination).origin,GATEWAY);a.equal(new URL(destination).search,'');a.equal(new URL(destination).hash,'');}
 if(kind==='primary_only'||kind==='home')a.equal(new URL(destination).origin,MAIN);
});
for(const host of [MAIN,GATEWAY,'https://pay.xn--80adktilqfjfx.xn--p1ai','http://hvostmarket-edge.host67.net','https://hvostmarket-edge.host67.net.evil.example','https://user@hvostmarket-edge.host67.net']){
 test('never navigate on unapproved host '+host,()=>a.deepEqual(route(host+'/p/TEST/TEST',true),{kind:'source_blocked',destination:null,navigate:false}));
}
test('tracking bounds and invalid source',()=>{
 a.equal(classify(STAGE+'/p/TEST/TEST?utm_source='+'a'.repeat(513)).kind,'invalid');
 a.equal(classify('not a url').kind,'invalid');
 a.equal(classify(STAGE+'/p/TEST/%FF').kind,'invalid');
});
function browser(href){
 const nodes=Object.fromEntries(['kind','target','mode','status','continue'].map(id=>[id,{hidden:false,href:'stale',textContent:'',removeAttribute(k){delete this[k];}}]));
 const nav=[];
 return {nodes,nav,win:{location:{href,replace:url=>nav.push(url)},document:{getElementById:id=>nodes[id]},fetch:()=>a.fail('No fetch allowed')}};
}
test('shipped mode has no automatic or clickable network transition',()=>{
 a.equal(LIVE_GATEWAY_ENABLED,false);
 for(const [p] of cases){
  const b=browser(STAGE+p);run(b.win);a.deepEqual(b.nav,[]);a.equal(b.nodes.continue.hidden,true);a.equal(b.nodes.continue.href,undefined);
 }
 const b=browser(STAGE+'/p/TEST/TEST?live=1');run(b.win);a.deepEqual(b.nav,[]);
});
test('future live mode makes only one top-level navigation, not a CORS request',()=>{
 const b=browser(STAGE+'/?ref=TEST&product=TEST');run(b.win,true);a.deepEqual(b.nav,[product]);a.equal(b.nodes.continue.href,product);
 const c=browser(STAGE+'/p/TEST/TEST?payment_return=TEST');run(c.win,true);a.deepEqual(c.nav,[MAIN+'/p/TEST/TEST?payment_return=TEST']);
 const d=browser(MAIN+'/p/TEST/TEST');run(d.win,true);a.deepEqual(d.nav,[]);
 const e=browser(STAGE+'/api/yookassa-webhook');run(e.win,true);a.deepEqual(e.nav,[]);
});
test('static page has no external assets, forms or connections',()=>{
 const h=fs.readFileSync(path.join(__dirname,'index.html'),'utf8');
 a.match(h,/connect-src 'none'/);a.match(h,/form-action 'none'/);a.match(h,/no-referrer/);
 a.doesNotMatch(h,/<form\b|<iframe\b|<script[^>]+src="https?:|<link[^>]+href="https?:/i);
});
