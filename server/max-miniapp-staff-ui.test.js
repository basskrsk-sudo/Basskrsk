'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.join(__dirname,'..');
const html=fs.readFileSync(path.join(root,'public/max-miniapp.html'),'utf8');
const mini=fs.readFileSync(path.join(root,'public/max-miniapp.js'),'utf8');
const identity=fs.readFileSync(path.join(root,'public/max-miniapp-identity.js'),'utf8');
const work=fs.readFileSync(path.join(root,'public/miniapp-work.js'),'utf8');

test('MAX Mini App includes real shared staff panels, and catalog stays read-only',()=>{
  for(const anchor of ['id="max-tab-work"','id="max-tab-shop"','id="workPage"']){
    assert.ok(html.includes(anchor),anchor);
  }
  for(const file of ['max-miniapp-identity.js','miniapp-work.js','miniapp-tasks.js',
                     'miniapp-admin-warehouse.js','miniapp-admin-product-create.js',
                     'max-miniapp.js','manager-leads.js']){
    assert.ok(html.includes(file),file);
  }
  assert.match(html,/window\.HvostMiniAppPlatform='max'/);
  assert.match(html,/Покупки через MAX пока отключены|Покупки в MAX пока отключены/);
  assert.match(mini,/\/api\/max\/miniapp\/verify/);
  assert.match(mini,/HvostMiniAppIdentity\.init\(data\.user,initData\)/);
  assert.match(mini,/HvostMiniAppWork\.render\(\)/);
  assert.doesNotMatch(html,/telegram-web-app\.js/);
  assert.doesNotMatch(mini,/\/api\/create-payment|\/api\/miniapp\/session/);
});
function harness(initialStorage={},contactGranted=true,role='partner'){
  const storage={...initialStorage};
  const sent=[],on=[],listeners=[];
  const max={
    requestContact:async()=>{
      if(!contactGranted)throw {error:{code:'client.request_phone.user_refused_provide_phone_number'}};
      return {phone:'+79135550001',authDate:'1771000000',hash:'a'.repeat(64)};
    },
  };
  const global={
    WebApp:max,
  };
  const fetch=async(pathname,options={})=>{
    sent.push({pathname,options});
    if(pathname==='/api/max/miniapp/accounts'){
      return {ok:true,json:async()=>({verified:false,accounts:[],ambiguous_roles:[]})};
    }
    if(pathname==='/api/max/miniapp/verify-phone'){
      return {ok:true,json:async()=>({
        verified:true,phone_masked:'+7 (***) ***-**-01',
        accounts:[{role,name:role==='founder'?'Собственник':'Грумер'}],ambiguous_roles:[],
      })};
    }
    if(pathname==='/api/max/miniapp/session'){
      return {ok:true,json:async()=>({
        role,token:'max-session-token',account:{name:role==='founder'?'Собственник':'Грумер'},
      })};
    }
    throw new Error('Unexpected request '+pathname);
  };
  const context={
    window:global,fetch,console,Promise,
    localStorage:{
      getItem:k=>storage[k]||null,
      setItem:(k,v)=>{storage[k]=v;},
      removeItem:k=>{delete storage[k];},
    },
  };
  vm.runInNewContext(identity,context,{filename:'max-miniapp-identity.js'});
  return {api:global.HvostMiniAppIdentity,storage,sent,on,global};
}
test('MAX own native contact triggers server validation and role-specific token',async()=>{
  const h=harness();
  let r=await h.api.init({id:'812345'},'signed-max-initData');
  assert.equal(r.verified,false);
  assert.equal(h.sent[0].pathname,'/api/max/miniapp/accounts');
  const status=await h.api.requestContact();
  assert.equal(status.verified,true);
  assert.deepEqual(Array.from(status.accounts,x=>x.role),['partner']);
  const verify=h.sent.find(x=>x.pathname==='/api/max/miniapp/verify-phone');
  assert.ok(verify);
  const form=JSON.parse(verify.options.body);
  assert.equal(form.init_data,'signed-max-initData');
  assert.equal(form.contact.phone,'+79135550001');
  const result=await h.api.session('partner');
  assert.equal(result.token,'max-session-token');
  assert.equal(h.storage['hm_max_taiga_partner_token'],'max-session-token');
  assert.equal(h.storage.taiga_partner_token,undefined);
  assert.equal(h.storage.taiga_admin_token,undefined);
  await assert.rejects(()=>h.api.session('admin'),/не связан/);
});
test('refused phone grant never opens a privileged panel',async()=>{
  const h=harness({},false);
  await h.api.init({id:'812345'},'signed-max-initData');
  const status=await h.api.requestContact();
  assert.equal(status.verified,false);
  assert.match(status.error,/Не удалось получить номер/);
  assert.equal(h.sent.some(x=>x.pathname==='/api/max/miniapp/session'),false);
});
test('MAX user switch revokes ONLY MAX previous sessions, never Telegram role storage',async()=>{
  const h=harness({
    hm_max_miniapp_last_user:'123',
    hm_max_taiga_partner_token:'previous-max-token',
    hm_max_taiga_admin_token:'previous-max-admin',
    taiga_partner_token:'telegram-partner-remains',
    taiga_admin_token:'telegram-admin-remains',
    hm_max_miniapp_preferred_role:'admin',
  });
  await h.api.init({id:'456'},'signed-max-initData');
  assert.equal(h.storage.hm_max_taiga_partner_token,undefined);
  assert.equal(h.storage.hm_max_taiga_admin_token,undefined);
  assert.equal(h.storage.hm_max_miniapp_preferred_role,undefined);
  assert.equal(h.storage.taiga_partner_token,'telegram-partner-remains');
  assert.equal(h.storage.taiga_admin_token,'telegram-admin-remains');
  assert.equal(h.storage.hm_max_miniapp_last_user,'456');
});
test('shared work module scopes MAX role keys; Telegram keeps original storage keys',()=>{
  assert.match(work,/isMaxMiniApp = window\.HvostMiniAppPlatform === 'max'/);
  assert.match(work,/platformTokenKey\(role\)/);
  assert.match(work,/hm_max_miniapp_work_role/);
  assert.match(work,/role === 'founder'/);
  assert.match(work,/if \(isMaxMiniApp\) return;/);
});

test('MAX reward report UI is admin-only, explicit, and never exposes forwarding targets',async()=>{
 const panel=fs.readFileSync(path.join(root,'public/max-admin-reward-reports.js'),'utf8');
 assert.match(html,/max-admin-reward-reports\.js/);
 assert.match(work,/if\(isMaxMiniApp&&adminRegisterAuthorized\(\)\)html \+= surface\('💸 Отчёты вознаграждений'/);
 assert.match(work,/action==='max-reward-reports'&&isMaxMiniApp&&adminRegisterAuthorized\(\)/);
 assert.match(panel,/Текущая справка к выплате/);
 assert.match(panel,/Расчёт за выбранный период/);
 assert.match(panel,/Отправить сводку мне в MAX/);
 assert.match(panel,/sendRewardReport\(body,config.token\)/);
 assert.doesNotMatch(panel,/target_user_id|chat_id|confirm_transferred/);
 const h=harness();
 await h.api.init({id:123},'signed-max-initData');
 await h.api.requestContact();
 await assert.rejects(()=>h.api.rewardReportOptions({kind:'unpaid'},'max-session-token'),/администратора/);
 assert.equal(h.sent.some(x=>x.pathname.includes('reward-reports')),false);
});


test('MAX founder cabinet loads lazily and uses only the independent MAX role session',async()=>{
  assert.match(html,/data-hm-lazy="founder"\s+data-src="\/miniapp-founder\.js"/);
  assert.doesNotMatch(html,/<script\s+(?:defer\s+)?src="\/miniapp-founder\.js"/);
  assert.match(work,/if\(isMaxMiniApp&&role==='founder'\)/);
  assert.match(work,/identity\.session\('founder'\)/);
  assert.match(work,/ensureWorkModule\('founder','HvostBusinessFounder'\)/);
  const h=harness({hm_business_founder_token:'existing-telegram-token'},true,'founder');
  await h.api.init({id:'812345'},'signed-max-initData');
  await assert.rejects(()=>h.api.session('founder'),/не связан/);
  const status=await h.api.requestContact();
  assert.deepEqual(Array.from(status.accounts,x=>x.role),['founder']);
  assert.equal(status.preferredRole,'founder');
  const session=await h.api.session('founder');
  assert.equal(session.role,'founder');
  assert.equal(h.storage.hm_max_hm_business_founder_token,'max-session-token');
  assert.equal(h.storage.hm_business_founder_token,'existing-telegram-token');
  assert.equal(h.storage.hm_max_taiga_admin_token,undefined);
  await assert.rejects(()=>h.api.session('admin'),/не связан/);
  await h.api.init({id:'812346'},'different-signed-launch');
  assert.equal(h.storage.hm_max_hm_business_founder_token,undefined);
  assert.equal(h.storage.hm_business_founder_token,'existing-telegram-token');
});

test('deposit panel is lazy, does not initiate transfers and requires an administrator session',async()=>{
 const panel=fs.readFileSync(path.join(root,'public/max-admin-reward-reports.js'),'utf8');
 for(const name of ['depPoint','depAccount','depCredit','depRepay','depPreview','depSettle','depHistory'])assert.ok(panel.includes(name),name);
 assert.match(panel,/action:'person_settle'.*token:q.token/);
 assert.match(panel,/action:'repayment'/);
 assert.doesNotMatch(panel,/\/api\/create-payment/);
 const h=harness();
 await h.api.init({id:123},'signed-max-initData');
 await h.api.requestContact();
 await assert.rejects(()=>h.api.deposits({action:'overview'},'max-session-token'),/администратора/);
 assert.equal(h.sent.some(x=>x.pathname.includes('/deposits')),false);
});

test('superadmin opens deposits directly from MAX rewards without the reports panel',()=>{
 const panel=fs.readFileSync(path.join(root,'public/max-admin-reward-reports.js'),'utf8');
 assert.match(work,/isMaxMiniApp&&currentUser&&currentUser.role==='super'\?'<button[^>]+data-work-action="max-settlements"/);
 assert.match(work,/action==='max-deposits'&&isMaxMiniApp&&adminRegisterAuthorized\(\)&&currentUser.role==='super'/);
 assert.match(work,/HvostMaxRewardReports.openDeposits/);
 assert.match(panel,/openDeposits:openDeposits/);
 assert.match(panel,/if\(!busy\)config.onBack\(\)/);
 assert.match(work,/Получить текстовую сводку в MAX/);
 assert.doesNotMatch(work,/Получить PDF в MAX/);
 assert.match(html,/miniapp-work\.js\?v=personal-discounts-20261225/);
});

test('unified MAX settlements have explicit actual payment confirmation and isolated admin session',async()=>{
 const panel=fs.readFileSync(path.join(root,'public/max-admin-reward-reports.js'),'utf8');
 assert.match(work,/action==='max-settlements'&&isMaxMiniApp&&adminRegisterAuthorized\(\)&&currentUser.role==='super'/);
 for(const name of ['scTotal','scFilter','scRecord','scHistory','scDeposits','scReports'])assert.ok(panel.includes(name));
 assert.match(panel,/action:'confirm',token:p.token,method:q.method,confirmed:true/);
 const center=panel.slice(panel.indexOf('function openSettlements'));
 assert.doesNotMatch(center,/window\.(confirm|prompt)\(/);
 assert.match(center,/action:'monthly_report',role:r.role,id:r.id/);
 assert.match(center,/Подтверждаю: деньги уже переданы/);
 assert.match(center,/Проверить \/ повторить фиксацию/);
 assert.match(panel,/action:'record_hours'/);
 const h=harness();await h.api.init({id:123},'signed-max-initData');await h.api.requestContact();
 await assert.rejects(()=>h.api.settlements({action:'list'},'max-session-token'),/администратора/);
});

test('MAX deposit panel offers explicit shared person link and one multi-role settlement',()=>{
 const panel=fs.readFileSync(path.join(root,'public/max-admin-reward-reports.js'),'utf8');
 assert.match(panel,/action:'link_person'/);
 assert.match(panel,/action:'person_preview'/);
 assert.match(panel,/action:'person_settle'/);
 assert.match(panel,/Грумер \+ владелец/);
});

test('deposit operations never use native WebView dialogs',()=>{
 const source=require('node:fs').readFileSync(require('node:path').join(__dirname,'../public/max-admin-reward-reports.js'),'utf8');
 const panel=source.slice(source.indexOf('function openDeposits'),source.indexOf('function openSettlements'));
 assert.ok(panel.length>1000);
 assert.doesNotMatch(panel,/window\.(confirm|prompt)\(/);
 assert.match(panel,/await confirmInline\(/);
 assert.match(panel,/await reasonInline\(/);
});
