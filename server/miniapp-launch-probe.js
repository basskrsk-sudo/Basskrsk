'use strict';

// Temporary, opt-in launch probe. No database, logs, personal data or timers.
// Only random short-lived codes issued from the linked administrator's bot chat
// can be used. The HTTP endpoints disclose no stored status.
const {randomBytes}=require('node:crypto');
const ORIGIN=new URL('https://хвостмаркет.рф').origin;
const TTL=20*60*1000;
const LIMIT=32;
const STAGES=Object.freeze({
  minimal_request:'Тестовый HTML: запрос дошёл',
  minimal_response:'Тестовый HTML: сервер отправил ответ',
  minimal_inline:'Тестовый HTML: JavaScript выполнился',
  minimal_native_ready:'Тестовый HTML: нативный ready вызван',
  minimal_native_missing:'Тестовый HTML: нативного моста нет',
  minimal_native_error:'Тестовый HTML: ошибка нативного моста',
  main_request:'Основной HTML: запрос дошёл',
  main_response:'Основной HTML: сервер отправил ответ',
  main_http_error:'Основной HTML: ошибка HTTP',
  main_inline:'Основной HTML: первый JavaScript выполнился',
  main_native_ready:'Основной HTML: нативный ready вызван',
  main_native_missing:'Основной HTML: нативного моста нет',
  main_native_error:'Основной HTML: ошибка нативного моста',
  main_sdk_ready:'Основной HTML: SDK ready вызван',
  main_dom:'Основной HTML: DOM загружен'
});
const CLIENT_STAGES=new Set(['minimal_inline','minimal_native_ready','minimal_native_missing','minimal_native_error','main_inline','main_native_ready','main_native_missing','main_native_error','main_sdk_ready','main_dom']);
function createLaunchProbe({now=Date.now,generate=()=>randomBytes(12).toString('hex')}={}){
  const entries=new Map();
  function prune(){
    const at=now();
    for(const [code,e] of entries)if(at>=e.expires)entries.delete(code);
  }
  function lookup(code){prune();return typeof code==='string'&&/^[a-f0-9]{24}$/.test(code)?entries.get(code):undefined;}
  function mark(code,stage){
    const e=lookup(code);
    if(!e||!Object.hasOwn(STAGES,stage))return false;
    e.events.add(stage);return true;
  }
  function issue(){
    prune();while(entries.size>=LIMIT)entries.delete(entries.keys().next().value);
    const code=generate();
    if(!/^[a-f0-9]{24}$/.test(code)||entries.has(code))throw new Error('Invalid probe code');
    entries.set(code,{expires:now()+TTL,events:new Set()});
    const minimal=ORIGIN+'/miniapp-probe/'+code;
    const main=ORIGIN+'/miniapp.html?launch='+code+'&probe='+code;
    return {
      message:'🔎 Диагностика запуска на телефоне (20 минут).\n1. Откройте «Тест A», подождите 10 секунд и закройте окно.\n2. Откройте «Тест B», подождите 10 секунд и закройте окно.\n3. Отправьте команду ниже, чтобы увидеть этапы, которые прошли.\n\n/appdiag '+code,
      reply_markup:{inline_keyboard:[
        [{text:'A — минимальный экран',web_app:{url:minimal}}],
        [{text:'B — обычное приложение',web_app:{url:main}}]
      ]}
    };
  }
  function status(code){
    const e=lookup(code);
    if(!e)return 'Диагностика не найдена или истекла. Отправьте /appdiag заново.';
    return '🔎 Диагностика запуска\n\n'+Object.keys(STAGES).map(stage=>
      (e.events.has(stage)?'✅ ':'▫️ ')+STAGES[stage]).join('\n')+
      '\n\n▫️ — событие ещё не получено сервером. Вызов ready не гарантирует, что Telegram убрал заставку.';
  }
  function html(code){
    const endpoint=JSON.stringify('/miniapp-probe/'+code+'/event/');
    return '<!doctype html><html lang="ru"><head><meta charset="utf-8">'+
      '<meta name="viewport" content="width=device-width,initial-scale=1">'+
      '<title>ХвостМаркет — тест запуска</title></head>'+
      '<body style="font:18px system-ui,sans-serif;padding:24px;color:#0b4b39;background:#fff">'+
      '<h1>Тест A: HTML загружен</h1><p id="state">Проверяем мост Telegram…</p>'+
      '<p>Закройте окно и откройте тест B из сообщения бота.</p><script>'+
      '(function(){var base='+endpoint+';function mark(s){try{fetch(base+s,{cache:"no-store",keepalive:true}).catch(function(){});}catch(_){};}'+
      'mark("minimal_inline");var label=document.getElementById("state");try{var p=window.TelegramWebviewProxy;'+
      'if(p&&typeof p.postEvent==="function"){p.postEvent("web_app_ready",JSON.stringify(""));mark("minimal_native_ready");label.textContent="Сигнал готовности отправлен.";}'+
      'else{mark("minimal_native_missing");label.textContent="Нативный мост Telegram не обнаружен.";}}'+
      'catch(_){mark("minimal_native_error");label.textContent="Ошибка отправки сигнала Telegram.";}})();'+
      '</script></body></html>';
  }
  function handleHttp(req,res,url){
    if(!url.pathname.startsWith('/miniapp-probe/'))return false;
    const route=url.pathname.match(/^\/miniapp-probe\/([a-f0-9]{24})(?:\/event\/([a-z_]+))?$/);
    const headers={'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'};
    if(!route||!['GET','HEAD'].includes(req.method)||!lookup(route[1])||(route[2]&&!CLIENT_STAGES.has(route[2]))){
      res.writeHead(404,headers);res.end();return true;
    }
    const code=route[1];
    if(route[2]){
      if(req.method==='GET')mark(code,route[2]);
      res.writeHead(204,headers);res.end();return true;
    }
    if(req.method==='GET'){
      mark(code,'minimal_request');
      res.once('finish',()=>mark(code,'minimal_response'));
    }
    res.writeHead(200,{...headers,'Content-Type':'text/html; charset=utf-8',
      'Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'"});
    res.end(req.method==='GET'?html(code):undefined);return true;
  }
  function observeMain(req,res,url){
    if(req.method!=='GET'||url.pathname!=='/miniapp.html')return;
    const code=url.searchParams.get('probe');
    if(!mark(code,'main_request'))return;
    res.once('finish',()=>mark(code,res.statusCode===200?'main_response':'main_http_error'));
  }
  return {issue,status,handleHttp,observeMain};
}
module.exports={createLaunchProbe,launchProbe:createLaunchProbe()};
