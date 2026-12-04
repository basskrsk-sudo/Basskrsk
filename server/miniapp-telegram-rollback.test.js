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
test('Telegram uses November 27 pre-optimization shell and byte-identical isolated scripts',()=>{
  const html=fs.readFileSync(path.join(root,'miniapp.html'),'utf8');
  assert.match(html,/src="\/telegram-20261127\/miniapp-work\.js\?v=mobile-balance-20261127"/);
  assert.match(html,/src="\/telegram-20261127\/partner-network-map\.js\?v=10"/);
  assert.match(html,/src="\/telegram-20261127\/miniapp-network-map\.js\?v=1"/);
  assert.doesNotMatch(html,/data-hm-lazy=|miniapp-module-loader\.js/);
  const old=html.replaceAll('/telegram-20261127/','/');
  assert.equal(gitBlob(old),'7777c2317edb0244e00f18f0696d6057156ed4bb');
  for(const [name,sha] of Object.entries({
    'miniapp-work.js':'22300adae7b5e2cb3d53e3587a9991d0881a44d0',
    'miniapp-network-map.js':'b39d05c2a75f207c2e73a0d658cd9ff0e49018c5',
    'partner-network-map.js':'dc91d09e8d7aff95c5548affaba56d10e5620b77'
  }))assert.equal(gitBlob(fs.readFileSync(path.join(root,'telegram-20261127',name))),sha);
});
test('MAX continues loading current modules and lazy key stock; its files are unchanged',()=>{
  const html=fs.readFileSync(path.join(root,'max-miniapp.html'),'utf8');
  assert.doesNotMatch(html,/telegram-20261127|telegram-20261203/);
  assert.equal(gitBlob(html),'356bf302fade7939c0b84f6bfc551a14eea853c8');
  assert.match(html,/data-hm-lazy="key-stock"/);
  assert.match(html,/src="\/miniapp-work\.js/);
  assert.equal(gitBlob(fs.readFileSync(path.join(root,'miniapp-work.js'))),'22aefa5ebe0edcfdcd48d6f44adb5e8ab2ba24e5');
  assert.equal(gitBlob(fs.readFileSync(path.join(root,'miniapp-module-loader.js'))),'b97110f5d59680d4cfcc42aa21c97aed0f503589');
});
