'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createLaunchProbe}=require('./miniapp-launch-probe');
const code='0123456789abcdef01234567';
function response(){
  const res=new EventEmitter();
  res.writeHead=(status,headers)=>{res.statusCode=status;res.headers=headers;};
  res.end=body=>{res.body=body;res.emit('finish');};
  return res;
}
function request(p,path,method='GET'){
  const res=response();
  assert.equal(p.handleHttp({method},res,new URL(path,'https://example.test')),true);
  return res;
}
test('opt-in probe serves a tiny no-store document and reports actual stages',()=>{
  let t=1000;
  const p=createLaunchProbe({now:()=>t,generate:()=>code});
  const issued=p.issue();
  const a=issued.reply_markup.inline_keyboard[0][0].web_app.url;
  const b=issued.reply_markup.inline_keyboard[1][0].web_app.url;
  assert.equal(new URL(a).origin,new URL('https://хвостмаркет.рф').origin);
  assert.equal(new URL(b).searchParams.get('probe'),code);
  const doc=request(p,a);
  assert.equal(doc.statusCode,200);
  assert.equal(doc.headers['Cache-Control'],'no-store');
  assert.match(doc.body,/web_app_ready/);
  assert.doesNotMatch(doc.body,/<script[^>]+src=|<link\b/);
  assert.match(p.status(code),/✅ Тестовый HTML: запрос дошёл/);
  assert.match(p.status(code),/✅ Тестовый HTML: сервер отправил ответ/);
  assert.match(p.status(code),/▫️ Тестовый HTML: JavaScript выполнился/);
  assert.equal(request(p,a+'/event/minimal_inline').statusCode,204);
  assert.match(p.status(code),/✅ Тестовый HTML: JavaScript выполнился/);
  assert.equal(request(p,a+'/event/main_response').statusCode,404);
  assert.equal(request(p,a+'/event/main_inline','POST').statusCode,404);
  assert.equal(request(p,a+'/event/main_inline','HEAD').statusCode,204);
  assert.match(p.status(code),/▫️ Основной HTML: первый JavaScript выполнился/);
  const res=response();
  p.observeMain({method:'GET'},res,new URL(b));
  assert.match(p.status(code),/✅ Основной HTML: запрос дошёл/);
  res.writeHead(200,{});res.end();
  assert.match(p.status(code),/✅ Основной HTML: сервер отправил ответ/);
  t+=20*60*1000;
  assert.equal(request(p,a).statusCode,404);
  assert.match(p.status(code),/истекла/);
});
test('unknown probes cannot create state; entries are bounded',()=>{
  let n=0;
  const p=createLaunchProbe({generate:()=>String(++n).padStart(24,'0')});
  const first=new URL(p.issue().reply_markup.inline_keyboard[0][0].web_app.url);
  for(let i=0;i<32;i++)p.issue();
  assert.equal(request(p,first.href).statusCode,404);
  assert.match(p.status(first.pathname.split('/').pop()),/истекла/);
  assert.equal(request(p,'/miniapp-probe/'+code+'/event/main_inline').statusCode,404);
  const res=response();
  p.observeMain({method:'GET'},res,new URL('https://example.test/miniapp.html?probe='+code));
  assert.equal(res.listenerCount('finish'),0);
});

test('alternate Amvera probe uses the same isolated page but records independent stages',()=>{
  const p=createLaunchProbe({generate:()=>code});
  const buttons=p.issue().reply_markup.inline_keyboard;
  assert.equal(buttons.length,5);
  const a=new URL(buttons[0][0].web_app.url),c=new URL(buttons[2][0].web_app.url);
  assert.equal(c.origin,'https://tajga-basskrsk.msk1.amvera.tech');
  assert.equal(c.pathname,a.pathname+'/alternate');
  const doc=request(p,c.href);
  assert.equal(doc.statusCode,200);
  assert.equal(doc.headers['Cache-Control'],'no-store');
  assert.match(doc.body,/Тест C \(Amvera\): HTML загружен/);
  assert.match(doc.body,/prefix="alternate"/);
  assert.doesNotMatch(doc.body,/<script[^>]+src=|<link\b/);
  assert.match(p.status(code),/✅ Amvera HTML: запрос дошёл/);
  assert.match(p.status(code),/✅ Amvera HTML: сервер отправил ответ/);
  assert.match(p.status(code),/▫️ Тестовый HTML: запрос дошёл/);
  assert.equal(request(p,c.origin+a.pathname+'/event/alternate_inline').statusCode,204);
  assert.match(p.status(code),/✅ Amvera HTML: JavaScript выполнился/);
  assert.match(p.status(code),/▫️ Тестовый HTML: JavaScript выполнился/);
  assert.equal(request(p,c.origin+a.pathname+'/event/alternate_response').statusCode,404);
});

test('independent GitHub Pages control uses identical fixed URLs for Mini App and normal navigation, without passing probe state',()=>{
  const p=createLaunchProbe({generate:()=>code});
  const issued=p.issue();
  const buttons=issued.reply_markup.inline_keyboard;
  const d=buttons[3][0],normal=buttons[4][0];
  const target='https://basskrsk-sudo.github.io/Basskrsk/';
  assert.equal(d.web_app.url,target);
  assert.equal(normal.url,target);
  assert.equal(normal.web_app,undefined);
  assert.equal(new URL(d.web_app.url).search,'');
  assert.equal(new URL(d.web_app.url).hash,'');
  assert.doesNotMatch(d.web_app.url,new RegExp(code));
  assert.match(issued.message,/D не отправляет отчёт на сервер/);
  assert.match(p.status(code),/D проверяется по экрану/);
});
