'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const root=path.join(__dirname,'..','public');
function gitBlob(data){
  const bytes=Buffer.isBuffer(data)?data:Buffer.from(data);
  return crypto.createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
}
test('Telegram uses November 27 pre-optimization shell with isolated scripts and the manual bonus addition',()=>{
  const html=fs.readFileSync(path.join(root,'miniapp.html'),'utf8');
  assert.match(html,/src="\/telegram-20261127\/miniapp-work\.js\?v=manual-bonus-20261205"/);
  assert.match(html,/src="\/telegram-20261127\/partner-network-map\.js\?v=10"/);
  assert.match(html,/src="\/telegram-20261127\/miniapp-network-map\.js\?v=1"/);
  assert.doesNotMatch(html,/data-hm-lazy=|miniapp-module-loader\.js/);
  assert.match(html,/src="\/manual-bonus-admin\.js\?v=20261205"/);
  // Allow only the four exact checkout changes; preserve every other byte.
  let vpnBaseline=html;
  for(const [after,before] of [["/android-payment.js?v=20261214-hosted","/android-payment.js?v=20261124-5"],["<details class=\"hint\" style=\"margin-top:8px\"><summary style=\"cursor:pointer;min-height:44px;padding:12px 0\">Экстренная оплата при сбое</summary><p>Только если прежний платёж не начат или точно отменён. Скидки и бонусы могут не учитываться.</p><a href=\"https://pay.хвостмаркет.рф/\" rel=\"noreferrer\" onclick=\"return allowMiniEmergency(event)\" style=\"display:block;width:fit-content;margin:10px auto 0;padding:10px 8px;min-height:44px;font-size:13px;font-weight:500;color:#76511f;text-decoration:underline;text-align:center\">Открыть резервный магазин</a></details>",""],["function allowMiniEmergency(event){if(miniPayRunning||state.paymentUncertain){event.preventDefault();return false;}return window.HvostAndroidPayment?.allowEmergency(event,false)!==false;}\n",""],["<a class=\"btn btn-light\" style=\"width:88%;margin:10px auto;font-size:14px;padding:11px\" href=\"'+esc(window.HvostAndroidPayment.url(code))+'\">Открыть здесь, если браузер не открылся</a>","<a class=\"btn btn-light\" href=\"'+esc(window.HvostAndroidPayment.url(code))+'\">Открыть здесь, если браузер не открылся</a>"]]){
    assert.equal(vpnBaseline.split(after).length,2,'Exactly one reviewed checkout change expected');
    vpnBaseline=vpnBaseline.replace(after,()=>before);
  }
  // Allow only the four exact VPN presentation changes.
  for(const [after,before] of [
  [
    "<script src=\"/miniapp-reliability.js?v=20261212-vpn\"></script>",
    "<script src=\"/miniapp-reliability.js\"></script>"
  ],
  [
    "<p class=\"hint\" style=\"text-align:center\">При сбое оплаты проверьте интернет. Если включён VPN, попробуйте временно отключить его, если это безопасно, или сменить сеть. Если оплата уже начата, сначала проверьте статус этого же заказа. Если Telegram без VPN недоступен, продолжите оплату в обычном браузере.</p>",
    ""
  ],
  [
    "Если создание платежа прервалось, не нажимайте оплату повторно: сначала проверьте статус этого заказа. Если включён VPN, попробуйте временно отключить его, если это безопасно, или сменить сеть. Если Telegram без VPN недоступен, используйте ссылку на этот заказ в обычном браузере.",
    "Если создание платежа прервалось, не нажимайте оплату повторно: сначала проверьте статус этого заказа."
  ],
  [
    "Связь прервалась. Проверьте статус заказа перед новой оплатой. Если включён VPN, попробуйте временно отключить его, если это безопасно, или сменить сеть.",
    "Связь прервалась. Проверьте статус заказа перед новой оплатой."
  ]
]){
    assert.equal(vpnBaseline.split(after).length,2,'Exactly one approved VPN change expected');
    vpnBaseline=vpnBaseline.replace(after,before);
  }
  const old=vpnBaseline.replace('<script src="/manual-bonus-admin.js?v=20261205"></script>\n','').replace('manual-bonus-20261205','mobile-balance-20261127').replaceAll('/telegram-20261127/','/');
  assert.equal(gitBlob(old),'7777c2317edb0244e00f18f0696d6057156ed4bb');
  for(const [name,sha] of Object.entries({
    'miniapp-work.js':'a5aedc2179e7d7b26c06c8d376a41d0d330f1994',
    'miniapp-network-map.js':'b39d05c2a75f207c2e73a0d658cd9ff0e49018c5',
    'partner-network-map.js':'dc91d09e8d7aff95c5548affaba56d10e5620b77'
  }))assert.equal(gitBlob(fs.readFileSync(path.join(root,'telegram-20261127',name))),sha);
});
test('MAX continues loading current modules and lazy key stock; manual bonuses remain lazy',()=>{
  const html=fs.readFileSync(path.join(root,'max-miniapp.html'),'utf8');
  assert.doesNotMatch(html,/telegram-20261127|telegram-20261203/);
  assert.match(html,/miniapp-work\.js\?v=manual-bonus-20261205-perf-20261209-summary/);
  assert.equal(html.split('/max-miniapp.js?v=20261212-vpn').length,2);
  assert.equal(gitBlob(html.replace('/max-miniapp.js?v=20261212-vpn','/max-miniapp.js?v=2').replace('manual-bonus-20261205-perf-20261209-summary','manual-bonus-20261205')),'cf97750b0c4d29675dda196687e29f10f19f5be3');
  assert.match(html,/data-hm-lazy="key-stock"/);
  assert.match(html,/data-hm-lazy="manual-bonuses"/);
  assert.match(html,/src="\/miniapp-work\.js/);
  // Only explicitly tested MAX optimizations may differ from the baseline.
  const work=fs.readFileSync(path.join(root,'miniapp-work.js'),'utf8');
  const guard="      // A verified referrer has no salon or sales commission. Their dashboard\n      // already uses currentUser.referrals from the authenticated profile.\n      var urls=role==='partner'&&currentUser&&currentUser.partner_type==='referrer'?[]:endpoints[role];\n      var normalCalls=urls.map(function(url) { return fetchJSON(url, token); });";
  assert.ok(work.includes(guard));
  const stockNew="        // The server returns only the six requested pack types and authorized\n        // live points, with the same shared replenishment calculation.\n        var summary=await fetchJSON('/api/staff/key-treat-stock',token);\n        if(!current())return;\n        if(!Array.isArray(summary.rows)||!Array.isArray(summary.missing)||\n          !['need','needsPoints','outPoints'].every(function(key){return Number.isFinite(summary[key])&&summary[key]>=0;}))\n          throw new Error('Данные остатков пока недоступны. Обновите приложение.');\n";
  const stockOld="        var summary;\n        if(role==='manager'){\n          var stock=await fetchJSON('/api/managers/me/stock',token);\n          if(!current())return;\n          if(!Array.isArray(stock.points)||!Array.isArray(stock.key_catalog))\n            throw new Error('Данные остатков пока недоступны. Обновите приложение.');\n          summary=window.HvostKeyStock.fromManager(stock);\n        }else{\n          // Active public catalog and point directory contain the same live\n          // stock quantities used in the full admin cabinet. No cost prices\n          // are displayed, no writes or inventory jobs are started.\n          var data=await Promise.all([\n            fetchJSON('/api/points',token),\n            fetchJSON('/api/products',token),\n            fetchJSON('/api/cities',token)\n          ]);\n          if(!current())return;\n          if(!Array.isArray(data[0].points)||!Array.isArray(data[1].products)||!Array.isArray(data[2].cities))\n            throw new Error('Данные остатков пока недоступны.');\n          summary=window.HvostKeyStock.fromAdmin(data[0].points,data[1].products,data[2].cities);\n        }\n";
  assert.ok(work.includes(stockNew));
  const changes=[["      admin: ['/api/admin/miniapp-summary'].concat(currentUser && currentUser.role === 'super' ? ['/api/business-founders'] : []),","      admin: ['/api/points', '/api/orders?limit=100'].concat(currentUser && currentUser.role === 'super' ? ['/api/business-founders'] : []),"],["    var summary = data[0] || null;\n    var valid = !!summary && Array.isArray(summary.orders) &&\n      ['active_points_count','paid_orders_count','revenue'].every(function(key){\n        return Number.isFinite(summary[key]) && summary[key]>=0;\n      });\n    var allOrders = valid ? summary.orders : [];\n    var html = '<div class=\"work-stats\">' +\n      stat('Активных точек', valid ? number(summary.active_points_count) : '—', 'По всей сети') +\n      stat('Последние покупки', valid ? number(summary.paid_orders_count) : '—', 'Оплаченных среди 100 последних заказов') +\n      stat('Выручка последних заказов', valid ? rub(summary.revenue) : '—', 'Оплаченные среди 100 последних') +\n","    var allPoints = data[0] && data[0].points || [];\n    // Match the founder network counter: only current, non-hub minimarkets.\n    var points = allPoints.filter(function(p) {\n      return Number(p.active) !== 0 && Number(p.is_hub) !== 1;\n    });\n    var allOrders = data[1] && data[1].orders || [];\n    var paidOrders = allOrders.filter(function(o) {\n      return netPaidAmount(o) > 0;\n    });\n    var revenue = paidOrders.reduce(function(s, o) { return s + netPaidAmount(o); }, 0);\n    var html = '<div class=\"work-stats\">' +\n      stat('Активных точек', data[0] ? number(points.length) : '—', 'По всей сети') +\n      stat('Последние покупки', data[1] ? number(paidOrders.length) : '—', 'Оплаченных среди 100 последних заказов') +\n      stat('Выручка последних заказов', data[1] ? rub(revenue) : '—', 'Оплаченные среди 100 последних') +\n"],["      html += window.HvostBusinessFounderAdmin.render(data[1]);","      html += window.HvostBusinessFounderAdmin.render(data[2]);"],["    html += surface('Последние заказы сети', valid ? rows(allOrders.slice(0, 8).map(function(o) {","    html += surface('Последние заказы сети', rows(allOrders.slice(0, 8).map(function(o) {"],["    })) : '<p class=\"work-note\">Не удалось загрузить заказы. Обновите кабинет.</p>');\n    html += surface('Операционный контроль',","    })));\n    html += surface('Операционный контроль',"]];
  let baseline=work;
  for(const [after,before] of changes){assert.ok(baseline.includes(after));baseline=baseline.replace(after,before);}
  assert.equal(gitBlob(baseline.replace(stockNew,stockOld).replace(guard,"      var normalCalls=endpoints[role].map(function(url) { return fetchJSON(url, token); });")),'4c44fceda3149c3530b9978f057d6bec88a95c5a');
  const loader=fs.readFileSync(path.join(root,'miniapp-module-loader.js'),'utf8');
  assert.match(loader, /'manual-bonuses':\['manual-bonus-admin\.js','HvostManualBonuses'\]/);
  assert.equal(gitBlob(loader.replace(",\n    'manual-bonuses':['manual-bonus-admin.js','HvostManualBonuses']",'')),'b97110f5d59680d4cfcc42aa21c97aed0f503589');
});
