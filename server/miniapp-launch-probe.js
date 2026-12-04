'use strict';

// Temporary, opt-in launch probe. No database, logs, personal data or timers.
// Only random short-lived codes issued from the linked administrator's bot chat
// can be used. The HTTP endpoints disclose no stored status.
const {randomBytes}=require('node:crypto');
const ORIGIN=new URL('https://хвостмаркет.рф').origin;
// Fixed HTTPS address of the existing Amvera project, for an isolated diagnostic only.
const ALT_ORIGIN='https://tajga-basskrsk.msk1.amvera.tech';
// Static control page on a separate provider. Never put probe codes, auth tokens or user identifiers in this URL.
const INDEPENDENT_URL='https://basskrsk-sudo.github.io/Basskrsk/';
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
  main_dom:'Основной HTML: DOM загружен',
  alternate_request:'Amvera HTML: запрос дошёл',
  alternate_response:'Amvera HTML: сервер отправил ответ',
  alternate_inline:'Amvera HTML: JavaScript выполнился',
  alternate_native_ready:'Amvera HTML: нативный ready вызван',
  alternate_native_missing:'Amvera HTML: нативного моста нет',
  alternate_native_error:'Amvera HTML: ошибка нативного моста'
});
const CLIENT_STAGES=new Set(['minimal_inline','minimal_native_ready','minimal_native_missing','minimal_native_error','main_inline','main_native_ready','main_native_missing','main_native_error','main_sdk_ready','main_dom','alternate_inline','alternate_native_ready','alternate_native_missing','alternate_native_error']);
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
    const alternate=ALT_ORIGIN+'/miniapp-probe/'+code+'/alternate';
    return {
      message:'🔎 Диагностика запуска на телефоне (20 минут).\n1. Сначала откройте D — независимый мини-экран на GitHub Pages. Подождите 10 секунд, сделайте скриншот и закройте окно.\n2. Откройте D — обычная ссылка. Сравните, загружается ли тот же экран вне режима Mini App.\n3. При необходимости повторите A (основной домен), C (Amvera) и B (обычное приложение).\n4. Для A/B/C отправьте команду ниже. D не отправляет отчёт на сервер: нужен скриншот экрана.\n\n/appdiag '+code,
      reply_markup:{inline_keyboard:[
        [{text:'A — минимальный экран',web_app:{url:minimal}}],
        [{text:'B — обычное приложение',web_app:{url:main}}],
        [{text:'C — тест через домен Amvera',web_app:{url:alternate}}],
        [{text:'D — независимый Mini App (GitHub)',web_app:{url:INDEPENDENT_URL}}],
        [{text:'D — обычная ссылка (GitHub)',url:INDEPENDENT_URL}]
      ]}
    };
  }
  function status(code){
    const e=lookup(code);
    if(!e)return 'Диагностика не найдена или истекла. Отправьте /appdiag заново.';
    return '🔎 Диагностика запуска\n\n'+Object.keys(STAGES).map(stage=>
      (e.events.has(stage)?'✅ ':'▫️ ')+STAGES[stage]).join('\n')+
      '\n\n▫️ — событие ещё не получено сервером. Вызов ready не гарантирует, что Telegram убрал заставку.\nПосле отката Telegram до версии 27.11 тест B фиксирует только HTTP-запрос и ответ; JavaScript/ready/DOM в B временно не отслеживаются. Тесты A и C без изменений. D проверяется по экрану: его события не поступают в этот отчёт.';
  }
  function html(code,alternate=false){
    const endpoint=JSON.stringify('/miniapp-probe/'+code+'/event/');
    const prefix=alternate?'alternate':'minimal';
    const title=alternate?'Тест C (Amvera)':'Тест A';
    return '<!doctype html><html lang="ru"><head><meta charset="utf-8">'+
      '<meta name="viewport" content="width=device-width,initial-scale=1">'+
      '<title>ХвостМаркет — тест запуска</title></head>'+
      '<body style="font:18px system-ui,sans-serif;padding:24px;color:#0b4b39;background:#fff">'+
      '<h1>'+title+': HTML загружен</h1><p id="state">Проверяем мост Telegram…</p>'+
      '<p>Закройте окно и вернитесь к сообщению бота с диагностикой.</p><script>'+
      '(function(){var base='+endpoint+',prefix='+JSON.stringify(prefix)+';function mark(s){try{fetch(base+prefix+"_"+s,{cache:"no-store",keepalive:true}).catch(function(){});}catch(_){};}'+
      'mark("inline");var label=document.getElementById("state");try{var p=window.TelegramWebviewProxy;'+
      'if(p&&typeof p.postEvent==="function"){p.postEvent("web_app_ready",JSON.stringify(""));mark("native_ready");label.textContent="Сигнал готовности отправлен.";}'+
      'else{mark("native_missing");label.textContent="Нативный мост Telegram не обнаружен.";}}'+
      'catch(_){mark("native_error");label.textContent="Ошибка отправки сигнала Telegram.";}})();'+
      '</script></body></html>';
  }
  function handleHttp(req,res,url){
    if(!url.pathname.startsWith('/miniapp-probe/'))return false;
    const route=url.pathname.match(/^\/miniapp-probe\/([a-f0-9]{24})(?:\/(alternate)|\/event\/([a-z_]+))?$/);
    const headers={'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'};
    if(!route||!['GET','HEAD'].includes(req.method)||!lookup(route[1])||(route[3]&&!CLIENT_STAGES.has(route[3]))){
      res.writeHead(404,headers);res.end();return true;
    }
    const code=route[1];
    if(route[3]){
      if(req.method==='GET')mark(code,route[3]);
      res.writeHead(204,headers);res.end();return true;
    }
    const alternate=route[2]==='alternate';
    const prefix=alternate?'alternate':'minimal';
    if(req.method==='GET'){
      mark(code,prefix+'_request');
      res.once('finish',()=>mark(code,prefix+'_response'));
    }
    res.writeHead(200,{...headers,'Content-Type':'text/html; charset=utf-8',
      'Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'"});
    res.end(req.method==='GET'?html(code,alternate):undefined);return true;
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
