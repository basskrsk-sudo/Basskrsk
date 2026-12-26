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
 assert.match(panel,/startTransfer\('repayment'\)/);
 assert.match(panel,/action:'transfer_prepare'/);
 assert.match(panel,/action:'transfer_commit',token:t.token/);
 assert.match(panel,/action:'transfer_ack',token:t.token/);
 assert.doesNotMatch(panel,/depTransfer|Уникальный ID перевода/);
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
 assert.match(html,/miniapp-work\.js\?v=manager-sale-qr-20261225/);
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


// Drive the real settlement panel with a minimal DOM and an isolated API.
// No browser dialogs, provider calls, or production payout operations.
function settlementHarness(withDeposit=false,withPeople=false,personReport=null,delayReport=false,withTransferPhone=false){
 class Element{
  constructor(tag,id=''){this.tag=tag;this.id=id;this.children=[];this.parent=null;this.dataset={};this.style={};this.events={};this.disabled=false;this.checked=false;this.value='';this._text='';}
  get isConnected(){return this.tag==='root'||!!this.parent?.isConnected;}
  get textContent(){return this._text+this.children.map(c=>c.textContent).join('');}
  set textContent(v){this.replaceChildren();this._text=String(v);}
  set innerHTML(v){
   this.replaceChildren();this._text='';
   // The initial static shell uses literal IDs. All cards and action
   // panels are built by createElement, just as on the real device.
   for(const m of v.matchAll(/<([a-z]+)\b[^>]*\bid="([^"]+)"[^>]*>/g)){
    const el=new Element(m[1],m[2]);
    if(el.id==='scState')el.value=v.match(/<select[^>]*id="scState"[^>]*>\s*<option value="([^"]+)"/)?.[1]||'';
    this.append(el);
   }
  }
  append(...items){for(const x of items){x.parent=this;this.children.push(x);if(this.tag==='select'&&this.children.length===1)this.value=x.value;}}
  replaceChildren(...items){for(const x of this.children)x.parent=null;this.children=[];this._text='';if(this.tag==='select')this.value='';this.append(...items);}
  remove(){if(this.parent){this.parent.children=this.parent.children.filter(x=>x!==this);this.parent=null;}}
  setAttribute(k,v){this[k]=v;}
  addEventListener(name,fn){(this.events[name]??=[]).push(fn);}
  async fire(name){if(name==='click'&&this.disabled)return;for(const fn of this.events[name]||[])await fn({target:this});}
  contains(el){return this===el||this.children.some(x=>x.contains(el));}
  querySelectorAll(s){
   const parts=s.split(',');
   const matches=el=>parts.some(p=>p.startsWith('#')?el.id===p.slice(1):p==='[data-sc-release]'?Object.hasOwn(el.dataset,'scRelease'):el.tag===p);
   const visit=el=>el.children.flatMap(x=>[...(matches(x)?[x]:[]),...visit(x)]);
   return visit(this);
  }
  querySelector(s){return this.querySelectorAll(s)[0]||null;}
  scrollIntoView(){this.scrolled=true;}
 }
 const root=new Element('root'),calls=[],window={},copied=[];
 let releaseReport;
 const reportGate=delayReport?new Promise(resolve=>{releaseReport=resolve;}):null;
 const rows=[
  {id:11,role:'partner',name:'Первый',point:'Салон А',key:'first',method:'sbp',ordinary_payment:{method:'sbp',label:'СБП',phone:'+79990000001'},total:300,commission:300,referral:0,manual:0,launch:0,hours:0,review:0,blocked:false},
  {id:22,role:'owner',name:'Второй',point:'Салон Б',key:'second',method:'cash',ordinary_payment:{method:'cash',label:'Наличные',phone:null},total:200,commission:200,referral:0,manual:0,launch:0,hours:0,review:0,blocked:false},
 ];
 const accounts=[...rows,{id:33,role:'manager',name:'Без долга',point:'',active:1}];
 if(withDeposit)accounts.push({id:44,role:'partner',name:'Депозит без долга',point:'Салон В',active:1,deposits:[{key:'shared-1',point_id:'salon-v',point_name:'Салон В',shared:true,enabled:true,auto:true,balance_kopecks:275000,advanced_kopecks:300000,offset_kopecks:25000,repaid_kopecks:0,can_open:true}]});
 if(withPeople&&withDeposit){
  const pool=accounts.find(a=>a.id===44).deposits[0];
  pool.enabled=false;pool.auto=false;
  accounts.push({id:55,role:'owner',name:'Депозит без долга',point:'Салон В',active:0,deposits:[{...pool}]});
  accounts.push({id:66,role:'partner',name:'Закрытый партнёр',point:'Салон Г',active:0,deposits:[{...pool,key:'empty-pool',point_id:'salon-g',point_name:'Салон Г',shared:false,balance_kopecks:0,advanced_kopecks:0,offset_kopecks:0}]});
 }
 const people=withPeople?[{key:'combined-key',name:'Один человек',members:[{role:'partner',id:11},{role:'owner',id:22}],current:{pending:500,cash:500,deposit_balance_kopecks:0,deposit_settled_kopecks:0}},{key:'zero-key',name:'Без долга',members:[{role:'manager',id:33}],current:{pending:0,cash:0}}]:null;
 if(withPeople&&withDeposit)people.push({key:'deposit-key',name:'Депозит без долга',members:[{role:'partner',id:44},{role:'owner',id:55}],current:{pending:0,cash:0,deposit_balance_kopecks:275000,deposit_settled_kopecks:25000}},{key:'inactive-key',name:'Закрытый партнёр',members:[{role:'partner',id:66}],current:{pending:0,cash:0,deposit_balance_kopecks:0}});
 let failures=1,combined=false;
 let transferPhone={number:'+79990000001',custom:false,conflict:false,role_count:2,members:[{role:'partner',id:11},{role:'owner',id:22}],scope:'test-scope',revision:'original'};
 const identity={settlements:async body=>{
  calls.push({...body});
  if(body.action==='list')return {rows,accounts,...(people?{people}:{}),managers:[],methods:{sbp:'СБП',cash:'Наличные'},today:'2026-12-25',rate:250,total:500,cash_total:500,deposits:{balance_kopecks:withDeposit?275000:0,people:withDeposit?1:0}};
  if(body.action==='preview')return {token:'same-quote',name:'Первый',amount:300,sections:[],hours:[],ordinary_payment:{method:'cash',label:'Наличные',phone:null}};
  if(body.action==='person_preview'){
   combined=true;
   return {token:'same-person-quote',name:'Один человек',amount:500,members:[{role:'partner',id:11},{role:'owner',id:22}],parts:[{role:'partner',amount:300,point:'Салон А'},{role:'owner',amount:200,point:'Салон Б'}],sections:[],hours:[],ordinary_payment:{method:null,phone:null},payment_preferences_differ:true,...(withTransferPhone?{transfer_phone:transferPhone}:{})};
  }
  if(body.action==='set_transfer_phone'){
   transferPhone={...transferPhone,number:body.phone===null?'+79990000001':'+79995550001',custom:body.phone!==null,revision:body.phone===null?'reset':'saved'};
   return {ok:true,transfer_phone:transferPhone,profiles:[{role:'partner',id:11,ordinary_payment:{method:'sbp',phone:transferPhone.number},transfer_phone_custom:transferPhone.custom},{role:'owner',id:22,ordinary_payment:{method:'cash',phone:null},transfer_phone_custom:transferPhone.custom}]};
  }
  if(body.action==='history')return {rows:[]};
  if(body.action==='confirm'){
   if(failures-->0)throw Error('Ответ потерян');
   if(combined){rows.splice(0,2);people[0].current.cash=people[0].current.pending=0;return {ok:true,already:true,amount:500};}
   rows.shift();return {ok:true,already:true,amount:300};
  }
  if(body.action==='person_pdf')return {ok:true,delivery:'private_max',start:'2026-11-25',end:'2026-12-24'};
  if(body.action==='person_report'){if(reportGate)await reportGate;return personReport||{recipient:{name:'Один человек',role_label:'Грумер + владелец'},period:{start:'2026-11-25',end:'2026-12-24'},totals:{accrued:1411,commission:411,bonuses:1000,hours:0,cash_paid:702},current:{cash:94,pending:94,deposit_balance_kopecks:258400,blocked:0},sections:[{role_label:'Грумер / рекомендатель',point:'Салон А',totals:{accrued:1317,commission:317,bonuses:1000,hours:0}},{role_label:'Владелец',point:'Салон А',totals:{accrued:94,commission:94,bonuses:0,hours:0}}],accruals:[{date:'2026-12-24',kind:'manual_bonus',label:'Бонус компании',amount:1000,status:'Не закрыто',role_label:'Грумер / рекомендатель'},{date:'2026-12-24',order_time:'14:32',kind:'commission',label:'Заказ ХМ-00207',products:[{name:'Сердце говяжье',weight:'50 г',qty:2},{name:'Лёгкое говяжье',weight:'30 г',qty:1}],amount:94,status:'Не закрыто',role_label:'Владелец'}],operations:[],notes:[]};}
  if(body.action==='monthly_report')return {recipient:{name:accounts.find(x=>x.id===body.id).name,role_label:'Роль'},period:{start:'2026-11-25',end:'2026-12-24'},totals:{},accruals:[],operations:[],notes:[]};
  throw Error('Unexpected request: '+body.action);
 }};
 const context={window,document:{createElement:tag=>new Element(tag)},navigator:{clipboard:{writeText:async value=>copied.push(value)}},setTimeout,clearTimeout,console};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../public/max-admin-reward-reports.js'),'utf8'),context);
 window.HvostMaxRewardReports.openSettlements({root,identity,token:'admin-token',isValid:()=>true,onBack(){}});
 return {root,calls,copied,releaseReport,flush:()=>new Promise(resolve=>setImmediate(resolve)),findButton:(el,part)=>el.querySelectorAll('button').find(x=>x.textContent.includes(part))};
}
test('MAX recipient cards keep the selected account and retry the same confirmed payment token',async()=>{
 const h=settlementHarness();await h.flush();
 const cards=h.root.querySelector('#scRows').querySelectorAll('article');
 assert.equal(cards.length,3);
 assert.match(cards[0].textContent,/Обычный способ расчёта · из профиляСБП/);
 assert.match(cards[0].textContent,/\+79990000001/);
 assert.ok(h.findButton(cards[0],'Скопировать номер'));
 assert.doesNotMatch(cards[1].textContent,/\+79990000001/);
 assert.match(cards[1].textContent,/Наличные/);
 await h.findButton(cards[0],'Рассчитать выплату').fire('click');
 assert.deepEqual(h.calls.at(-1),{action:'preview',role:'partner',id:11,key:'first',kind:'all'});
 const quote=cards[0].querySelector('#scQuote');
 assert.ok(quote);
 assert.equal(quote.querySelector('select').value,'cash','Fresh server preference wins over the previous list');
 assert.doesNotMatch(quote.textContent,/\+79990000001/);
 quote.querySelector('select').value='sbp';await quote.querySelector('select').fire('change');
 const confirm=h.findButton(quote,'Зафиксировать выплату');
 assert.equal(confirm.disabled,true);
 const ack=quote.querySelector('input');ack.checked=true;await ack.fire('change');
 assert.equal(confirm.disabled,false);
 await confirm.fire('click');
 assert.equal(h.calls.at(-1).action,'confirm');assert.equal(h.calls.at(-1).token,'same-quote');assert.equal(h.calls.at(-1).method,'sbp');
 assert.match(quote.textContent,/Ответ не подтверждён/);
 assert.equal(h.findButton(cards[1],'Рассчитать выплату').disabled,true);
 assert.equal(confirm.disabled,false);
 await confirm.fire('click');
 const confirms=h.calls.filter(x=>x.action==='confirm');
 assert.equal(confirms.length,2);assert.deepEqual(confirms[0],confirms[1]);
 assert.match(h.root.querySelector('#scStatus').textContent,/Выплата уже зафиксирована/);
 const second=h.root.querySelector('#scRows').querySelectorAll('article')[0];
 assert.match(second.textContent,/Второй/);
 const paid=h.root.querySelector('#scRows').querySelectorAll('article').find(x=>x.textContent.includes('Первый'));
 assert.ok(paid,'recipient remains visible after full settlement');
 assert.match(paid.textContent,/Нет незакрытых начислений/);
 assert.equal(h.findButton(paid,'Рассчитать выплату'),undefined);
 await h.findButton(second,'Отчёт за прошедший месяц').fire('click');
 assert.deepEqual(h.calls.at(-1),{action:'monthly_report',role:'owner',id:22,period:'cycle'});
 const state=h.root.querySelector('#scState');assert.equal(state.value,'all');state.value='closed';await state.fire('change');
 const zero=h.root.querySelector('#scRows').querySelectorAll('article').find(x=>x.textContent.includes('Без долга'));
 assert.ok(zero);assert.match(zero.textContent,/Не указан/);await h.findButton(zero,'Отчёт за прошедший месяц').fire('click');
 assert.deepEqual(h.calls.at(-1),{action:'monthly_report',role:'manager',id:33,period:'cycle'});
});


test('MAX shows a shared deposit in the default view even when there is no payable balance',async()=>{
 const h=settlementHarness(true);await h.flush();
 const getCards=()=>h.root.querySelector('#scRows').querySelectorAll('article');
 assert.equal(getCards().length,4);
 const deposit=getCards().find(x=>x.textContent.includes('Депозит без долга'));
 assert.match(deposit.textContent,/Общий депозит · грумер \+ владелец/);
 assert.match(deposit.textContent,/Остаток: 2[\s\u00a0]750 ₽/);
 assert.match(deposit.textContent,/Внесено 3[\s\u00a0]000 ₽/);
 assert.match(deposit.textContent,/Автозачёт включён/);
 assert.ok(h.findButton(deposit,'Открыть депозит / зачёт'));
 assert.equal(h.findButton(deposit,'Рассчитать выплату'),undefined);
 const state=h.root.querySelector('#scState');state.value='deposit';await state.fire('change');
 assert.equal(getCards().length,1);assert.match(getCards()[0].textContent,/Депозит без долга/);
 assert.match(h.root.querySelector('#scTotal').textContent,/Остаток депозитов по сети2[\s\u00a0]750 ₽/);
});

test('MAX grouped person cards display a single recipient and request one all-role statement',async()=>{
 const h=settlementHarness(false,true);await h.flush();
 const getCards=()=>h.root.querySelector('#scRows').querySelectorAll('article');
 assert.equal(getCards().length,2);
 const card=getCards()[0];assert.match(card.textContent,/Один человек/);assert.match(card.textContent,/К отдельной выплате500 ₽/);
 assert.equal(card.querySelectorAll('button').filter(x=>x.textContent.includes('Рассчитать выплату')).length,1);
 await h.findButton(card,'Общий отчёт за период').fire('click');
 assert.deepEqual(h.calls.at(-1),{action:'person_report',role:'partner',id:11,person_key:'combined-key',period:'cycle'});
 const report=card.textContent.replace(/[\u00a0\u202f]/g,' ');
 const expected=['Вознаграждение за продажи · Грумер · Салон А317 ₽','Дополнительные бонусы · Грумер · Салон А1 000 ₽','Вознаграждение за продажи · Владелец · Салон А94 ₽','Итого начислено1 411 ₽','Выплачено за период (по учёту)702 ₽','К выплате сейчас94 ₽','Остаток аванса сейчас2 584 ₽'];
 const positions=expected.map(x=>report.indexOf(x));assert.ok(positions.every(x=>x>=0),report);assert.deepEqual(positions,[...positions].sort((a,b)=>a-b));
 assert.doesNotMatch(report,/Оплата рабочих часов|Требует отдельной сверки|Зачтено из аванса за период|Недоступно к денежной выплате сейчас/);
 assert.match(report,/Бонус компании · 1 000 ₽.*Грумер/);
 assert.match(report,/24\.12\.2026, 14:32/);
 assert.match(report,/Продано: Сердце говяжье \(50 г\) × 2; Лёгкое говяжье \(30 г\) × 1/);
 await h.findButton(card,'Скопировать полный отчёт').fire('click');
 const copied=h.copied[0].replace(/[\u00a0\u202f]/g,' ');
 assert.match(copied,/Вознаграждение за продажи · Грумер · Салон А: 317 ₽\nДополнительные бонусы · Грумер · Салон А: 1 000 ₽\nВознаграждение за продажи · Владелец · Салон А: 94 ₽\nИтого начислено: 1 411 ₽/);
 assert.match(copied,/ВЫПЛАТЫ И ДВИЖЕНИЯ АВАНСОВ ЗА ПЕРИОД\nВыплачено за период \(по учёту\): 702 ₽/);
 assert.doesNotMatch(copied,/Оплата рабочих часов|Требует сверки|Зачтено из аванса за период/);
 assert.match(copied,/Продано: Сердце говяжье \(50 г\) × 2; Лёгкое говяжье \(30 г\) × 1/);
 assert.ok(h.calls.every(x=>!['confirm','preview'].includes(x.action)));
 const filter=h.root.querySelector('#scFilter');filter.value='owner';await filter.fire('change');assert.equal(getCards().length,1);
 assert.match(getCards()[0].textContent,/Один человек/);
 filter.value='';await filter.fire('change');
 const state=h.root.querySelector('#scState');state.value='all';await state.fire('change');assert.equal(getCards().length,2);
});

test('MAX grouped payment actions stay outside collapsed role history and report closes back to recipient',async()=>{
 const h=settlementHarness(false,true);await h.flush();
 const card=h.root.querySelector('#scRows').querySelectorAll('article')[0];
 const direct=card.querySelectorAll('button').filter(x=>x.textContent.includes('Рассчитать выплату'));
 assert.equal(direct.length,1);assert.equal(direct[0].textContent,'Рассчитать выплату · 500 ₽');
 const roleDetails=card.querySelector('details');
 assert.equal(roleDetails.open,false);assert.ok(direct.every(x=>!roleDetails.contains(x)));
 await h.findButton(card,'Общий отчёт за период').fire('click');
 const report=card.querySelector('#scReport');assert.ok(report);
 assert.equal(report.querySelectorAll('button').filter(x=>x.textContent==='Закрыть отчёт').length,2);
 card.scrolled=false;
 await h.findButton(report,'Закрыть отчёт').fire('click');
 assert.equal(card.querySelector('#scReport'),null);assert.equal(card.scrolled,true);
 assert.ok(h.calls.every(x=>!['preview','confirm'].includes(x.action)));
 await h.findButton(card,'Общий отчёт за период').fire('click');
 const reopened=card.querySelector('#scReport');
 await h.findButton(reopened,'Рассчитать выплату · 500 ₽').fire('click');
 assert.equal(card.querySelector('#scReport'),null);
 assert.deepEqual(h.calls.at(-1),{action:'person_preview',role:'partner',id:11,person_key:'combined-key'});
 const quote=card.querySelector('#scQuote');assert.ok(quote);
 assert.equal(h.findButton(quote,'Зафиксировать выплату').disabled,true);
 assert.ok(h.calls.every(x=>x.action!=='confirm'));
});
test('MAX can leave a slow read-only report and open a payment without losing the quote to a late response',async()=>{
 const h=settlementHarness(false,true,null,true);await h.flush();
 const card=h.root.querySelector('#scRows').querySelectorAll('article')[0];
 const pending=h.findButton(card,'Общий отчёт за период').fire('click');
 await h.flush();
 const report=card.querySelector('#scReport');assert.ok(report);
 const close=h.findButton(report,'Закрыть отчёт');assert.equal(close.disabled,false);
 await close.fire('click');assert.equal(card.querySelector('#scReport'),null);
 await h.findButton(card,'Рассчитать выплату · 500 ₽').fire('click');
 const quote=card.querySelector('#scQuote');assert.ok(quote);
 h.releaseReport();await pending;
 assert.equal(card.querySelector('#scQuote'),quote);
 assert.equal(card.querySelector('#scReport'),null);
 assert.equal(h.findButton(quote,'Зафиксировать выплату').disabled,true);
 assert.ok(h.calls.every(x=>x.action!=='confirm'));
});

test('MAX single person confirmation covers both roles and retries only the same token',async()=>{
 const h=settlementHarness(false,true);await h.flush();
 const card=h.root.querySelector('#scRows').querySelectorAll('article')[0];
 await h.findButton(card,'Рассчитать выплату · 500 ₽').fire('click');
 const quote=card.querySelector('#scQuote');
 assert.match(quote.textContent,/Проверка выплаты · Один человек/);
 assert.match(quote.textContent,/Грумер \/ рекомендатель · Салон А — 300 ₽/);
 assert.match(quote.textContent,/Владелец · Салон Б — 200 ₽/);
 assert.match(quote.textContent,/Сверьте получателя в банке/);
 const select=quote.querySelector('select'),ack=quote.querySelector('input'),confirm=h.findButton(quote,'Зафиксировать выплату');
 assert.equal(select.value,'');assert.equal(confirm.disabled,true);
 ack.checked=true;await ack.fire('change');assert.equal(confirm.disabled,true);
 select.value='sbp';await select.fire('change');assert.equal(confirm.disabled,false);
 await confirm.fire('click');assert.match(quote.textContent,/Ответ не подтверждён/);
 await h.findButton(quote,'Проверить историю / обновить список').fire('click');
 assert.deepEqual(h.calls.filter(x=>x.action==='history'),[{action:'history',role:'partner',id:11},{action:'history',role:'owner',id:22}]);
 await confirm.fire('click');
 const attempts=h.calls.filter(x=>x.action==='confirm');
 assert.equal(attempts.length,2);assert.deepEqual(attempts[0],attempts[1]);assert.equal(attempts[0].token,'same-person-quote');
 assert.equal(h.calls.filter(x=>x.action==='person_preview').length,1);
 assert.match(h.root.querySelector('#scStatus').textContent,/Выплата уже зафиксирована: 500 ₽ · Один человек/);
 const closed=h.root.querySelector('#scRows').querySelectorAll('article').find(x=>x.textContent.includes('Один человек'));
 assert.ok(closed);assert.equal(h.findButton(closed,'Рассчитать выплату'),undefined);
});

test('MAX report separates referral earnings from both underlying recipient roles',async()=>{
 const data={recipient:{name:'Один человек',role_label:'Грумер + Владелец + Рекомендатель'},period:{start:'2026-11-25',end:'2026-12-24'},totals:{accrued:1351,commission:351,bonuses:1000,referral_bonuses:1000},current:{cash:394,pending:394},sections:[{role_label:'Грумер',point:'Салон А',totals:{accrued:552,commission:252,bonuses:300,referral_bonuses:300}},{role_label:'Владелец',point:'Салон А',totals:{accrued:799,commission:99,bonuses:700,referral_bonuses:700}}],accruals:[],operations:[],notes:[]};
 const h=settlementHarness(false,true,data);await h.flush();
 const card=h.root.querySelector('#scRows').querySelectorAll('article')[0];
 await h.findButton(card,'Общий отчёт за период').fire('click');
 const shown=card.textContent.replace(/[\u00a0\u202f]/g,' ');
 assert.match(shown,/Вознаграждение за продажи · Грумер · Салон А252 ₽Вознаграждение за продажи · Владелец · Салон А99 ₽Бонусы за рекомендации1 000 ₽Итого начислено1 351 ₽/);
 assert.doesNotMatch(shown,/Дополнительные бонусы · Владелец|Дополнительные бонусы · Грумер/);
 await h.findButton(card,'Скопировать полный отчёт').fire('click');
 assert.match(h.copied[0].replace(/[\u00a0\u202f]/g,' '),/Бонусы за рекомендации: 1 000 ₽\nИтого начислено: 1 351 ₽/);
 assert.ok(h.calls.every(x=>!['confirm','preview'].includes(x.action)));
});

test('MAX renders compact sales as one horizontally scrollable row and copies one line per order',async()=>{
 const sale={kind:'commission',label:'Заказ TG-private-fixture',date:'2026-11-27',order_time:'13:51',point:'Мистер Лапсик',sale_base:306,products:[{name:'Трахея говяжья (колечки)',weight:'100 г',qty:1}]};
 const data={recipient:{name:'Один человек',role_label:'Грумер + Владелец'},period:{start:'2026-11-25',end:'2026-12-24'},totals:{accrued:61,commission:61},current:{cash:61,pending:61},sections:[],accruals:[{...sale,role:'partner',sale_rate:.15,amount:46,status:'Не закрыто'},{...sale,role:'owner',sale_rate:.05,amount:15,status:'Не закрыто'}],operations:[],notes:[]};
 data.compact_accruals=require('./settlement-pdf-contract.cjs').compactAccrualView(data);
 const h=settlementHarness(false,true,data);await h.flush();
 const card=h.root.querySelector('#scRows').querySelectorAll('article')[0];
 await h.findButton(card,'Общий отчёт за период').fire('click');
 const table=card.querySelector('table');
 assert.ok(table);
 const rows=table.querySelectorAll('tr');assert.equal(rows.length,2);
 const cells=rows[1].querySelectorAll('td').map(x=>x.textContent);
 assert.deepEqual(cells,['27.11.2026, 13:51','№1 · Трахея говяжья (колечки) (100 г) × 1','306','15% + 5%','61 ₽','','']);
 assert.doesNotMatch(rows[1].textContent,/Мистер Лапсик|Не закрыто|Покупка|в отчёте/);
 await h.findButton(card,'Скопировать полный отчёт').fire('click');
 const copied=h.copied[0],sales=copied.split('\n').filter(l=>l.startsWith('27.11.2026, 13:51'));
 assert.equal(sales.length,1);assert.match(sales[0],/306 \| 15% \+ 5% \| 61 ₽$/);
 assert.doesNotMatch(copied,/TG-private-fixture|в отчёте/);
 assert.equal((copied.match(/Точка: Мистер Лапсик/g)||[]).length,1);
 assert.ok(h.calls.every(x=>!['confirm','preview'].includes(x.action)));
});

test('MAX report uses authoritative aggregate if role totals disagree and flags an unreconciled sum',async()=>{
 const h=settlementHarness(false,true,{recipient:{name:'Один человек',role_label:'Грумер + владелец'},period:{start:'2026-11-25',end:'2026-12-24'},totals:{accrued:100,commission:70,bonuses:20},current:{cash:0,pending:0},sections:[{role_label:'Грумер',totals:{commission:1}},{role_label:'Владелец',totals:{commission:2}}],accruals:[],operations:[],notes:[]});
 await h.flush();const card=h.root.querySelector('#scRows').querySelectorAll('article')[0];
 await h.findButton(card,'Общий отчёт за период').fire('click');
 assert.match(card.textContent,/Вознаграждение за продажи70 ₽Дополнительные бонусы20 ₽Итого начислено100 ₽/);
 assert.match(card.textContent,/Сумма слагаемых отличается от итога в учёте/);
 assert.doesNotMatch(card.textContent,/Вознаграждение за продажи · Грумер|Выплаты и движения авансов за период/);
 assert.match(card.textContent,/На сегодня нет незакрытых начислений и авансовых остатков/);
});

test('manager sale QR uses canonical product routing and MAX-only lazy entry',async()=>{
 const script=fs.readFileSync(path.join(root,'public/manager-sale-qr.js'),'utf8');
 const config=fs.readFileSync(path.join(root,'public/config.js'),'utf8');
 let independent=true;
 const context={window:{},URL,fetch:async()=>({ok:true,json:async()=>({independent})}),AbortSignal};
 vm.runInNewContext(config,context);
 vm.runInNewContext(script,context);
 assert.match(html,/data-hm-lazy="manager-sale-qr" data-src="\/manager-sale-qr\.js\?v=1"/);
 assert.doesNotMatch(fs.readFileSync(path.join(root,'public/miniapp.html'),'utf8'),/manager-sale-qr/);
 assert.match(work,/action === 'manager-sale-qr' && isMaxMiniApp && activeRole === 'manager' && phoneRoleAvailable/);
 assert.match(script,/window\.TAIGA_QR\.load\(\)/);
 assert.match(script,/new QRCode\(qr,\{text:url/);
 assert.match(script,/script\.src='\/qrcode\.min\.js'/);
 assert.doesNotMatch(script,/method:\s*['"]POST|\/api\/orders|\/api\/payment|https:\/\/cdnjs/);
 await context.window.TAIGA_QR.load();
 const build=()=>new URL(context.window.HvostManagerSaleQr.purchaseURL(context.window.TAIGA_QR,'point-a','lung'));
 assert.equal(build().pathname,'/q/p/point-a/lung');
 assert.equal(build().hostname,new URL('https://qr.хвостмаркет.рф').hostname);
 independent=false;await context.window.TAIGA_QR.load();
 assert.equal(build().pathname,'/p/point-a/lung');
 assert.equal(build().hostname,new URL('https://хвостмаркет.рф').hostname);
 assert.throws(()=>context.window.HvostManagerSaleQr.purchaseURL({product:()=> 'http://example.test'},'a','b'));
});

test('MAX defaults to all people, keeps inactive recipients, and filters positive remaining deposits once across roles',async()=>{
 const h=settlementHarness(true,true);await h.flush();
 const getCards=()=>h.root.querySelector('#scRows').querySelectorAll('article');
 const state=h.root.querySelector('#scState');assert.equal(state.value,'all');
 assert.equal(getCards().length,4);
 assert.match(h.root.querySelector('#scCount').textContent,/Показано 4 из 4/);
 const deposit=getCards().find(x=>x.textContent.includes('Депозит без долга'));
 assert.match(deposit.textContent,/Остаток депозита2[\s\u00a0]750 ₽/);
 assert.match(deposit.textContent,/Нет незакрытых начислений/);
 assert.match(deposit.textContent,/Режим выключен, остаток сохранён/);
 assert.equal(deposit.querySelectorAll('button').filter(x=>x.textContent.includes('Открыть депозит / зачёт')).length,1);
 assert.equal(h.findButton(deposit,'Рассчитать выплату'),undefined);
 const inactive=getCards().find(x=>x.textContent.includes('Закрытый партнёр'));
 assert.match(inactive.textContent,/Все роли неактивны/);
 assert.ok(h.findButton(inactive,'Общий отчёт за период'));
 assert.match(h.root.querySelector('#scTotal').textContent,/Всего получателей4/);
 assert.match(h.root.querySelector('#scTotal').textContent,/Получателей к выплате1/);
 state.value='deposit';await state.fire('change');
 assert.equal(getCards().length,1);assert.match(getCards()[0].textContent,/Депозит без долга/);
 state.value='closed';await state.fire('change');assert.equal(getCards().length,3);
 state.value='cash';await state.fire('change');assert.equal(getCards().length,1);
 state.value='all';await state.fire('change');assert.equal(getCards().length,4);
 assert.deepEqual(h.calls,[{action:'list'}],'filters and display must not write or fetch more data');
});

test('MAX PDF is available on every person card, including inactive and no-due, and runs only on explicit request',async()=>{
 const h=settlementHarness(true,true);await h.flush();
 const cards=h.root.querySelector('#scRows').querySelectorAll('article');
 assert.equal(cards.length,4);
 for(const card of cards)assert.ok(h.findButton(card,'PDF за прошедший период'));
 assert.deepEqual(h.calls,[{action:'list'}]);
 const card=cards.find(x=>x.textContent.includes('Депозит без долга'));
 await h.findButton(card,'PDF за прошедший период').fire('click');
 assert.deepEqual(h.calls,[{action:'list'}],'opening the PDF panel never generates a document');
 const select=card.querySelector('select');select.value='calendar';await select.fire('change');
 assert.equal(h.calls.length,1);
 await h.findButton(card,'Сформировать и получить PDF').fire('click');
 assert.deepEqual(h.calls.at(-1),{action:'person_pdf',role:'partner',id:44,period:'calendar',person_key:'deposit-key'});
 assert.match(card.textContent,/отправлен в ваш личный чат/);
 assert.equal(h.calls.filter(x=>x.action==='person_pdf').length,1);
 const inactive=cards.find(x=>x.textContent.includes('Закрытый партнёр'));
 await h.findButton(inactive,'PDF за прошедший период').fire('click');
 await h.findButton(inactive,'Сформировать и получить PDF').fire('click');
 assert.deepEqual(h.calls.at(-1),{action:'person_pdf',role:'partner',id:66,period:'cycle',person_key:'inactive-key'});
});

test('MAX transfer phone editor saves or resets without confirming payment and copies only saved number',async()=>{
 const h=settlementHarness(false,true,null,false,true);await h.flush();
 const card=h.root.querySelector('#scRows').querySelectorAll('article')[0];
 await h.findButton(card,'Рассчитать выплату · 500 ₽').fire('click');
 const quote=card.querySelector('#scQuote'),field=quote.querySelector('#scTransferPhone'),ack=quote.querySelector('input'),select=quote.querySelector('select');
 const confirm=h.findButton(quote,'Зафиксировать выплату');
 assert.equal(field.value,'+79990000001');
 select.value='sbp';await select.fire('change');ack.checked=true;await ack.fire('change');assert.equal(confirm.disabled,false);
 field.value='8 (999) 555-00-01';await field.fire('input');
 assert.equal(confirm.disabled,true);assert.equal(ack.checked,false);
 await h.findButton(quote,'Скопировать номер для перевода').fire('click');assert.equal(h.copied.length,0);
 await h.findButton(quote,'Сохранить номер для переводов').fire('click');
 assert.deepEqual(h.calls.at(-1),{action:'set_transfer_phone',token:'same-person-quote',phone:'8 (999) 555-00-01',expected_revision:'original',scope:'test-scope'});
 assert.equal(field.value,'+79995550001');assert.equal(confirm.disabled,true);
 await h.findButton(quote,'Скопировать номер для перевода').fire('click');assert.equal(h.copied.at(-1),'+79995550001');
 await h.findButton(quote,'Использовать основной номер').fire('click');
 assert.equal(h.calls.at(-1).phone,null);assert.equal(h.calls.at(-1).expected_revision,'saved');assert.equal(field.value,'+79990000001');
 assert.ok(h.calls.every(x=>x.action!=='confirm'));
});
