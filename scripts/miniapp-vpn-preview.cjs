'use strict';
// Offline specification generator only. No cloud API, credentials, DNS, bot
// settings, payment routes or deployment side effects. This first diagnostic
// deliberately cannot forward auth/session/checkout or arbitrary paths.
const MAIN_HOST='xn--80adktilqfjfx.xn--p1ai';
const AMVERA_HOST='tajga-basskrsk.msk1.amvera.tech';
const EXT='x-yc-apigateway-integration';
const PAGE='<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>ХвостМаркет — проверка связи</title></head><body style="font:18px system-ui;margin:24px;line-height:1.55"><h1>Проверка связи ХвостМаркет</h1><p>Если видна эта страница, независимый вход Яндекс Облака доступен. Это не личный кабинет. Не вводите номера телефонов, пароли или данные оплаты.</p><ol><li><a href="/check/gateway">Проверить Яндекс</a></li><li><a href="/check/amvera">Проверить Amvera через Яндекс</a></li><li><a href="/check/main">Проверить основной домен через Яндекс</a></li><li><a rel="noreferrer" href="https://'+MAIN_HOST+'/api/live">Основной домен напрямую</a></li><li><a rel="noreferrer" href="https://'+AMVERA_HOST+'/api/live">Amvera напрямую</a></li></ol><p>Сравните результаты с включённым и выключенным VPN только если это безопасно. Успешная проверка API возвращает status: ok. Не отправляйте снимки с данными аккаунта.</p></body></html>';
const responses={200:{description:'Read-only connectivity response'},503:{description:'Upstream unavailable'}};
function dummy(content,type){
 return {get:{responses,[EXT]:{type:'dummy',http_code:200,http_headers:{'Content-Type':type,'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"},content:{'*':content}}}};
}
function live(host){
 if(![MAIN_HOST,AMVERA_HOST].includes(host))throw Error('Fixed upstream required');
 return {get:{responses,[EXT]:{type:'http',url:'https://'+host+'/api/live',method:'GET',headers:{Host:host,Accept:'application/json','Cache-Control':'no-cache'},query:{},timeouts:{connect:2,read:6},omitEmptyHeaders:true,omitEmptyQueryParameters:true}}};
}
function preview(){
 return {openapi:'3.0.0',info:{title:'HvostMarket Mini App connectivity preview (read-only)',version:'1.0.0'},paths:{'/':dummy(PAGE,'text/html; charset=utf-8'),'/check/gateway':dummy('HM-GATEWAY-OK','text/plain; charset=utf-8'),'/check/amvera':live(AMVERA_HOST),'/check/main':live(MAIN_HOST)}};
}
if(require.main===module)process.stdout.write(JSON.stringify(preview(),null,2)+'\n');
module.exports={preview,MAIN_HOST,AMVERA_HOST,EXT};
