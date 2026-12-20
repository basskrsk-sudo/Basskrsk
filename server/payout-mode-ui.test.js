'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.join(__dirname,'..');
const read=f=>fs.readFileSync(path.join(root,f),'utf8');
test('wallet preference UI defaults to accumulation, masks wallet and discloses sandbox',()=>{
  const context={window:{}};
  vm.runInNewContext(read('public/payout-mode.js'),context);
  const ui=context.window.HvostPayoutMode;
  const def=ui.markup('partner',{mode:'accumulate',available:true});
  assert.match(def,/value="accumulate" selected/);
  assert.match(def,/data-hm-wallet-fields hidden/);
  assert.match(def,/Реальные деньги продолжают накапливаться/);
  const selected=ui.markup('owner',{mode:'yookassa',available:true,wallet_masked:'•••• 7890'});
  assert.match(selected,/value="yookassa" selected/);
  assert.match(selected,/сохранён •••• 7890/);
  assert.doesNotMatch(ui.markup('owner',{mode:'yookassa',wallet_masked:'<script>bad</script>'}),/<script>/);
  assert.equal(ui.markup('partner',{available:false}),'');
});
test('all four cabinet variants load preference UI and automatic sandbox checks opt-in',()=>{
  for(const f of ['public/taiga-groomer.html','public/taiga-owner.html','public/miniapp.html','public/max-miniapp.html'])
    assert.match(read(f),/payout-mode\.js/);
  for(const f of ['public/miniapp-work.js','public/telegram-20261127/miniapp-work.js'])
    assert.match(read(f),/HvostPayoutMode\.submit/);
  assert.match(read('server/sandbox-auto-payout.js'),/onlyOptedIn:true/);
  assert.doesNotMatch(read('server/payout-mode-preferences.js'),/YOOKASSA_SECRET_KEY|\/payouts|setInterval|setTimeout/);
});


test('superadmin editor renders separate consent and never prechecks partner consent',()=>{
  const context={window:{}};
  vm.runInNewContext(read('public/payout-mode.js'),context);
  const ui=context.window.HvostPayoutMode;
  const admin=ui.markup('partner',{mode:'yookassa',wallet_masked:'•••• 7890'},{admin:true});
  assert.match(admin,/hm-admin-payout-mode-partner/);
  assert.match(admin,/Кошелёк ЮMoney получателя/);
  assert.match(admin,/Получено согласие партнёра/);
  assert.doesNotMatch(admin,/name="wallet_confirmed" type="checkbox" checked/);
  assert.doesNotMatch(admin,/принадлежит мне/);
  const self=ui.markup('partner',{mode:'yookassa',wallet_masked:'•••• 7890'});
  assert.match(self,/принадлежит мне/);
  assert.doesNotMatch(self,/Получено согласие партнёра/);
  const html=read('public/taiga-admin.html');
  assert.match(html,/id="ape-payout-mode"/);
  assert.match(html,/function mountAdminPayoutMode\(editor\)/);
  assert.match(html,/currentAdminRole!=='super'/);
  assert.match(html,/mountAdminPayoutMode\(accountProfileEditState\)/);
  assert.match(html,/valid,\{admin:true\}/);
});
