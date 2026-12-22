'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const read=name=>fs.readFileSync(path.join(__dirname,'../public',name),'utf8');

test('public partner agreement is static and states real payout status',()=>{
  const html=read('partner-agreement.html');
  assert.match(html,/<html lang="ru">/);
  assert.match(html,/<h1>Партнёрское соглашение<\/h1>/);
  assert.match(html,/не является публичной офертой/);
  assert.match(html,/автоматические выплаты находятся в тестовом режиме/);
  assert.match(html,/Ранее накопленные суммы не отправляются автоматически/);
  assert.match(html,/суммы оплаты, оставшейся после возврата/);
  assert.match(html,/href="\/privacy-policy\.html"/);
  assert.doesNotMatch(html,/<script\b|<form\b|<iframe\b/i);
  assert.equal((html.match(/<h2>/g)||[]).length,11);
});

test('registration, footer, partner and owner cabinets link to the agreement',()=>{
  for(const name of ['index.html','taiga-register.html','taiga-groomer.html','taiga-owner.html'])
    assert.match(read(name),/href="\/partner-agreement\.html"/,name);
  assert.match(read('taiga-register.html'),/id="chk-agree"/);
  assert.match(read('taiga-register.html'),/id="chk-pd"/);
  assert.match(read('sitemap.xml'),/<loc>https:\/\/xn--80adktilqfjfx\.xn--p1ai\/partner-agreement\.html<\/loc>/);
  assert.match(read('privacy-policy.html'),/номер кошелька ЮMoney/);
});
