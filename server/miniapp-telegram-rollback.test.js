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
  const old=html.replace('<script src="/manual-bonus-admin.js?v=20261205"></script>\n','').replace('manual-bonus-20261205','mobile-balance-20261127').replaceAll('/telegram-20261127/','/');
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
  assert.match(html,/miniapp-work\.js\?v=manual-bonus-20261205-perf-20261209-stock/);
  assert.equal(gitBlob(html.replace('manual-bonus-20261205-perf-20261209-stock','manual-bonus-20261205')),'cf97750b0c4d29675dda196687e29f10f19f5be3');
  assert.match(html,/data-hm-lazy="key-stock"/);
  assert.match(html,/data-hm-lazy="manual-bonuses"/);
  assert.match(html,/src="\/miniapp-work\.js/);
  // Only the explicit referral request guard and targeted key stock fetch may differ from the MAX baseline.
  const work=fs.readFileSync(path.join(root,'miniapp-work.js'),'utf8');
  const guard="      // A verified referrer has no salon or sales commission. Their dashboard\n      // already uses currentUser.referrals from the authenticated profile.\n      var urls=role==='partner'&&currentUser&&currentUser.partner_type==='referrer'?[]:endpoints[role];\n      var normalCalls=urls.map(function(url) { return fetchJSON(url, token); });";
  assert.ok(work.includes(guard));
  const stockNew="        // The server returns only the six requested pack types and authorized\n        // live points, with the same shared replenishment calculation.\n        var summary=await fetchJSON('/api/staff/key-treat-stock',token);\n        if(!current())return;\n        if(!Array.isArray(summary.rows)||!Array.isArray(summary.missing)||\n          !['need','needsPoints','outPoints'].every(function(key){return Number.isFinite(summary[key])&&summary[key]>=0;}))\n          throw new Error('Данные остатков пока недоступны. Обновите приложение.');\n";
  const stockOld="        var summary;\n        if(role==='manager'){\n          var stock=await fetchJSON('/api/managers/me/stock',token);\n          if(!current())return;\n          if(!Array.isArray(stock.points)||!Array.isArray(stock.key_catalog))\n            throw new Error('Данные остатков пока недоступны. Обновите приложение.');\n          summary=window.HvostKeyStock.fromManager(stock);\n        }else{\n          // Active public catalog and point directory contain the same live\n          // stock quantities used in the full admin cabinet. No cost prices\n          // are displayed, no writes or inventory jobs are started.\n          var data=await Promise.all([\n            fetchJSON('/api/points',token),\n            fetchJSON('/api/products',token),\n            fetchJSON('/api/cities',token)\n          ]);\n          if(!current())return;\n          if(!Array.isArray(data[0].points)||!Array.isArray(data[1].products)||!Array.isArray(data[2].cities))\n            throw new Error('Данные остатков пока недоступны.');\n          summary=window.HvostKeyStock.fromAdmin(data[0].points,data[1].products,data[2].cities);\n        }\n";
  assert.ok(work.includes(stockNew));
  assert.equal(gitBlob(work.replace(stockNew,stockOld).replace(guard,"      var normalCalls=endpoints[role].map(function(url) { return fetchJSON(url, token); });")),'4c44fceda3149c3530b9978f057d6bec88a95c5a');
  const loader=fs.readFileSync(path.join(root,'miniapp-module-loader.js'),'utf8');
  assert.match(loader, /'manual-bonuses':\['manual-bonus-admin\.js','HvostManualBonuses'\]/);
  assert.equal(gitBlob(loader.replace(",\n    'manual-bonuses':['manual-bonus-admin.js','HvostManualBonuses']",'')),'b97110f5d59680d4cfcc42aa21c97aed0f503589');
});
