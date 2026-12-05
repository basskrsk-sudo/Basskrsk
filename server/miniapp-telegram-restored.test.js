'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..','public');
const read=name=>fs.readFileSync(path.join(root,name),'utf8');

test('Telegram and MAX use current shared assets, without obsolete rollback copies',()=>{
  for(const name of ['miniapp.html','max-miniapp.html']){
    const html=read(name);
    assert.doesNotMatch(html,/telegram-20261127|telegram-20261203/);
    assert.match(html,/src="\/miniapp-work\.js(?:\?[^"]*)?"/);
    assert.match(html,/src="\/miniapp-module-loader\.js"/);
    assert.match(html,/data-hm-lazy="key-stock"[^>]+data-src="\/key-treat-stock\.js[^"]*"[^>]+data-css="\/key-treat-stock\.css[^"]*"/);
    assert.match(html,/data-hm-lazy="network-map"[^>]+data-src="\/partner-network-map\.js[^"]*"/);
    assert.doesNotMatch(html,/<link[^>]+href="\/key-treat-stock\.css/);
  }
  for(const dir of ['telegram-20261127','telegram-20261203']){
    assert.equal(fs.existsSync(path.join(root,dir)),false);
  }
});

test('Telegram retains opt-in launch probe and early native readiness',()=>{
  const html=read('miniapp.html');
  assert.match(html,/<script data-hm-launch-probe>/);
  assert.match(html,/<script data-hm-native-ready>/);
  assert.ok(html.indexOf('<script data-hm-launch-probe>')<html.indexOf('<script data-hm-native-ready>'));
  assert.ok(html.indexOf('<script data-hm-native-ready>')<html.indexOf('https://telegram.org/js/telegram-web-app.js'));
  assert.match(html,/if\(!match\)return;/);
  assert.match(html,/proxy\.postEvent\('web_app_ready'/);
});
