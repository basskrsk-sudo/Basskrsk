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
test('Telegram uses December 3 shell and byte-identical isolated scripts',()=>{
  const html=fs.readFileSync(path.join(root,'miniapp.html'),'utf8');
  assert.match(html,/src="\/telegram-20261203\/miniapp-module-loader\.js"/);
  assert.match(html,/src="\/telegram-20261203\/miniapp-work\.js\?v=mobile-balance-20261127"/);
  const old=html.replaceAll('/telegram-20261203/','/');
  assert.equal(gitBlob(old),'5c589308de672f3ad8a970ab4dea6a25f8af6c6e');
  assert.equal(gitBlob(fs.readFileSync(path.join(root,'telegram-20261203','miniapp-work.js'))),'cf557e9efbdb62dc61663b06e0b05cb022003e71');
  assert.equal(gitBlob(fs.readFileSync(path.join(root,'telegram-20261203','miniapp-module-loader.js'))),'6d97d5402a6207d3189dbf7556cedcbd435c3877');
});
test('MAX continues loading current modules and lazy key stock; its files are unchanged',()=>{
  const html=fs.readFileSync(path.join(root,'max-miniapp.html'),'utf8');
  assert.doesNotMatch(html,/telegram-20261203/);
  assert.match(html,/data-hm-lazy="key-stock"/);
  assert.match(html,/src="\/miniapp-work\.js/);
  assert.equal(gitBlob(fs.readFileSync(path.join(root,'miniapp-work.js'))),'22aefa5ebe0edcfdcd48d6f44adb5e8ab2ba24e5');
  assert.equal(gitBlob(fs.readFileSync(path.join(root,'miniapp-module-loader.js'))),'b97110f5d59680d4cfcc42aa21c97aed0f503589');
});
