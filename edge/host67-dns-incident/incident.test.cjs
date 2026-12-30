'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {MAIN,STAGE,RESERVE,ROOT_INCIDENT_ARMED,classify,route,run}=require('./incident.js');
const product=RESERVE+'/p/TEST/TEST';
const cases=[
 ['/?ref=TEST&product=TEST','product',product],
 ['/?product=TEST&ref=TEST&utm_source=qr','product',product],
 ['/p/TEST/TEST','product',product],
 ['/p/TEST/TEST/','product',product],
 ['/p/TEST/TEST?utm_campaign=x','product',product],
 ['/?ref=TEST&product=%D0%BA%D0%BE%D1%80%D0%BC','product',RESERVE+'/p/TEST/%D0%BA%D0%BE%D1%80%D0%BC'],
 ['/','home',RESERVE+'/'],
 ['/?utm_source=x','home',RESERVE+'/'],
 ['/p/TEST/TEST?payment_return=TEST','payment_return',null],
 ['/?ref=TEST&product=TEST&payment_return=TEST','payment_return',null],
 ['/pay.html?order=TEST','payment_return',null],
 ['/miniapp.html?payment_return=TEST','payment_return',null],
 ['/p/TEST/TEST#old-order','hold',null],
 ['/p/TEST/TEST?token=TEST','hold',null],
 ['/p/TEST/TEST?next=https://evil.example','hold',null],
 ['/?ref=TEST&product=TEST&extra=TEST','hold',null],
 ['/api/yookassa-webhook','api',null],
 ['/api/max/webhook','api',null],
 ['/%61pi/max/webhook','api',null],
 ['/admin.html','hold',null],
 ['/gift/TEST','hold',null],
 ['/point/TEST','hold',null],
 ['/?ref=TEST&ref=OTHER&product=TEST','invalid',null],
 ['/?ref=TEST&product=TEST&product=OTHER','invalid',null],
 ['/?ref=bad%2Fpoint&product=TEST','invalid',null],
 ['/?ref=TEST&product=','invalid',null],
 ['/?ref=TEST&product=%252F','invalid',null],
 ['/?ref=TEST&product=%FF','invalid',null],
 ['/p/TEST/a%2Fb','hold',null],
 ['/p/TEST/a%5Cb','hold',null],
 ['/p/TEST/a%20b','invalid',null],
 ['/p/TEST/%ZZ','invalid',null],
 ['/p/TEST/a/b','invalid',null],
 ['/p/TEST/%00','invalid',null],
 ['/p/TEST/TEST?utm_source=a&utm_source=b','invalid',null],
 ['/p/TEST/TEST?live=1','hold',null],
 ['//evil.example/x','hold',null]
];
for(const [path,kind,target] of cases)test(path,()=>{
 for(const src of [MAIN,STAGE]){
   a.deepEqual(classify(src+path),{kind,target});
   a.equal(route(src+path).navigate,false);
   a.equal(route(src+path).showScanner,false);
   a.equal(route(src+path,true).navigate,src===MAIN&&kind==='product');
   a.equal(route(src+path,true).showScanner,src===MAIN&&kind==='home');
 }
 if(target){const u=new URL(target);a.equal(u.origin,RESERVE);a.equal(u.search,'');a.equal(u.hash,'');}
});
for(const host of [RESERVE,'https://qr.xn--80adktilqfjfx.xn--p1ai','https://evil.example','http://xn--80adktilqfjfx.xn--p1ai','https://xn--80adktilqfjfx.xn--p1ai.evil.example'])
 test('blocked source '+host,()=>a.deepEqual(route(host+'/p/TEST/TEST',true),{kind:'source',target:null,navigate:false,showScanner:false}));
function mock(href){
 const nodes=Object.fromEntries(['open','stage','status'].map(k=>[k,{hidden:false,href:'stale',textContent:'',removeAttribute(key){delete this[key];}}]));
 const nav=[];return {nodes,nav,win:{document:{getElementById:k=>nodes[k]},location:{href,replace:u=>nav.push(u)},fetch:()=>a.fail('No fetch')}};
}
test('candidate has no live links or navigation on any input',()=>{
 a.equal(ROOT_INCIDENT_ARMED,false);
 for(const [path] of cases){const b=mock(MAIN+path);run(b.win);a.deepEqual(b.nav,[]);a.equal(b.nodes.open.hidden,true);a.equal(b.nodes.open.href,undefined);}
});
test('armed root product makes exactly one direct reserve navigation, no gateway/status call',()=>{
 const b=mock(MAIN+'/?ref=TEST&product=TEST');run(b.win,true);a.deepEqual(b.nav,[product]);
 const c=mock(MAIN+'/p/TEST/TEST?payment_return=TEST');run(c.win,true);a.deepEqual(c.nav,[]);a.equal(c.nodes.open.hidden,true);
 const d=mock(STAGE+'/p/TEST/TEST');run(d.win,true);a.deepEqual(d.nav,[]);a.equal(d.nodes.open.hidden,true);
 const e=mock(MAIN+'/');run(e.win,true);a.deepEqual(e.nav,[]);a.equal(e.nodes.open.href,RESERVE+'/');
});
