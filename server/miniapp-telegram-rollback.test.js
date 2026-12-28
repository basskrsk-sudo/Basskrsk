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

// Permit only the reviewed payout-mode hunks. Preserve the existing rollback hashes.
const PAYOUT_MODE_TG_SHELL=[
  [
    "<script src=\"/telegram-20261127/miniapp-network-map.js?v=1\"></script>\n<script src=\"/miniapp-leads.js?v=3\"></script>\n<script src=\"/manual-bonus-admin.js?v=20261205\"></script>\n<script src=\"/payout-mode.js?v=20261220\"></script>\n<script src=\"/telegram-20261127/miniapp-work.js?v=payout-mode-20261220\"></script>\n<script src=\"/miniapp-customer.js\"></script>\n<script>\n(function(){",
    "<script src=\"/telegram-20261127/miniapp-network-map.js?v=1\"></script>\n<script src=\"/miniapp-leads.js?v=3\"></script>\n<script src=\"/manual-bonus-admin.js?v=20261205\"></script>\n<script src=\"/telegram-20261127/miniapp-work.js?v=manual-bonus-20261205-stock-20261215\"></script>\n<script src=\"/miniapp-customer.js\"></script>\n<script>\n(function(){"
  ]
];
const PAYOUT_MODE_MAX_SHELL=[
  [
    "<script defer src=\"/config.js\"></script>\n<script type=\"application/json\" data-hm-lazy=\"network-map\" data-src=\"/partner-network-map.js?v=10\"></script>\n<script defer src=\"/miniapp-module-loader.js\"></script>\n <script defer src=\"/payout-mode.js?v=20261220\"></script>\n<script defer src=\"/miniapp-work.js?v=payout-mode-20261220\"></script>\n<script defer src=\"/max-miniapp.js?v=20261212-vpn\"></script>\n</head>\n<body>",
    "<script defer src=\"/config.js\"></script>\n<script type=\"application/json\" data-hm-lazy=\"network-map\" data-src=\"/partner-network-map.js?v=10\"></script>\n<script defer src=\"/miniapp-module-loader.js\"></script>\n <script defer src=\"/miniapp-work.js?v=max-founder-20261217\"></script>\n<script defer src=\"/max-miniapp.js?v=20261212-vpn\"></script>\n</head>\n<body>"
  ]
];
const PAYOUT_MODE_WORK=[
  [
    "    var id = 'workPayout-' + role;\n    var label = role === 'partner' ? 'грумера' : 'владельца';\n    return surface('💳 Способ получения выплат ' + label,\n      (window.HvostPayoutMode&&user.partner_type!=='referrer'?window.HvostPayoutMode.markup(role,user.payout_preference):'')+\n      '<form data-payout-role=\"' + role + '\" id=\"workPayoutForm-' + role + '\">' +\n      '<label class=\"work-register-label\" for=\"' + id + '\">Способ выплаты накопленного вознаграждения</label>' +\n      '<select class=\"work-register-input\" id=\"' + id + '\" name=\"payout_method\" required>' +\n      payoutOptionsMarkup(user.payout_method || '') + '</select>' +\n      '<p class=\"work-note\">Выберите способ. Реквизиты согласуем отдельно; полные номера банковских карт не нужны.</p>' +",
    "    var id = 'workPayout-' + role;\n    var label = role === 'partner' ? 'грумера' : 'владельца';\n    return surface('💳 Способ получения выплат ' + label,\n      '<form data-payout-role=\"' + role + '\" id=\"workPayoutForm-' + role + '\">' +\n      '<label class=\"work-register-label\" for=\"' + id + '\">Способ получения вознаграждения</label>' +\n      '<select class=\"work-register-input\" id=\"' + id + '\" name=\"payout_method\" required>' +\n      payoutOptionsMarkup(user.payout_method || '') + '</select>' +\n      '<p class=\"work-note\">Выберите способ. Реквизиты согласуем отдельно; полные номера банковских карт не нужны.</p>' +"
  ],
  [
    "    if (action === 'full') return openFullCabinet(activeRole);\n  });\n  root.addEventListener('submit', function(e) {\n    if(e.target&&e.target.dataset&&e.target.dataset.hmPayoutMode&&window.HvostPayoutMode){\n      e.preventDefault();\n      var form=e.target,role=form.dataset.hmPayoutMode,token=getToken(role),requestSerial=serial;\n      var valid=function(){return ['partner','owner'].includes(role)&&!!token&&getToken(role)===token&&serial===requestSerial&&(activeRole===role||activeRole==='salon')&&root.contains(form);};\n      return window.HvostPayoutMode.submit(form,function(url,body){\n        return fetchJSON(url,token,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});\n      },valid,function(pref){if(activeRole===role&&currentUser)currentUser.payout_preference=pref;});\n    }\n    if (e.target && e.target.dataset && e.target.dataset.payoutRole) { e.preventDefault(); return saveWorkPayoutMethod(e.target); }\n    if (e.target.id === 'workLoginForm') { e.preventDefault(); login(); }\n    if (e.target.id === 'workRestockForm') { e.preventDefault(); sendRestock(); }",
    "    if (action === 'full') return openFullCabinet(activeRole);\n  });\n  root.addEventListener('submit', function(e) {\n    if (e.target && e.target.dataset && e.target.dataset.payoutRole) { e.preventDefault(); return saveWorkPayoutMethod(e.target); }\n    if (e.target.id === 'workLoginForm') { e.preventDefault(); login(); }\n    if (e.target.id === 'workRestockForm') { e.preventDefault(); sendRestock(); }"
  ],
  [
    "    }\n  });\n  root.addEventListener('change', function(e) {\n    if(e.target&&e.target.closest&&window.HvostPayoutMode){var modeForm=e.target.closest('form[data-hm-payout-mode]');if(modeForm)window.HvostPayoutMode.change(modeForm);}\n    if (e.target && e.target.id === 'workAdminPointReferralLead' && activeRole === 'admin') {\n      var opt=(adminRegistrationOptions&&adminRegistrationOptions.referral_leads||[]).find(function(x){\n        return String(x.id)===String(e.target.value);",
    "    }\n  });\n  root.addEventListener('change', function(e) {\n    if (e.target && e.target.id === 'workAdminPointReferralLead' && activeRole === 'admin') {\n      var opt=(adminRegistrationOptions&&adminRegistrationOptions.referral_leads||[]).find(function(x){\n        return String(x.id)===String(e.target.value);"
  ]
];
function undoPayoutMode(source,changes){
  for(const [after,before] of changes){
    assert.equal(source.split(after).length,2,'Exactly one reviewed payout-mode hunk: '+after.slice(0,100));
    source=source.replace(after,()=>before);
  }
  return source;
}


// Exact reviewed direct receipt hunks; reversing these must restore the prior
// protected source, leaving all historical hash checks unchanged.
const RECEIPT_MAX_WORK=[
  [
    "    html += surface('📦 Пополнение моих точек',\n      '<button class=\"work-primary\" type=\"button\" data-work-action=\"manager-receipt-open\">➕ Оприходовать товар</button>'+\n      '<p class=\"work-note\">Новый товар сразу зачисляется на выбранную точку. Без центрального склада и согласования.</p>');\n",
    ""
  ],
  [
    "      'Менеджеры оприходуют новые товары непосредственно на своих точках.</p>');\n    html += surface('📦 Центральный склад — старые остатки',\n",
    "      'Приход на центральный склад оформляется отдельно.</p>');\n    html += surface('📦 Центральный склад',\n"
  ],
  [
    "    if (action === 'manager-receipt-open' && activeRole === 'manager' && phoneRoleAvailable('manager')) {\n      var receiptToken=getToken('manager'),receiptSerial=++serial;\n      if(!receiptToken||!window.HvostPointReceipts)return;\n      root.innerHTML='<div id=\"workPointReceiptPanel\"></div>';\n      var receiptRoot=document.getElementById('workPointReceiptPanel');\n      if(!receiptRoot)return;\n      return window.HvostPointReceipts.open({root:receiptRoot,token:receiptToken,\n        isValid:function(){return serial===receiptSerial&&activeRole==='manager'&&phoneRoleAvailable('manager')&&getToken('manager')===receiptToken&&document.getElementById('workPointReceiptPanel')===receiptRoot&&workStillVisible();},\n        onBack:function(){return chooseRole('manager');}});\n    }\n",
    ""
  ]
];
const RECEIPT_TG_WORK=[
  [
    "    html += surface('📦 Пополнение моих точек',\n      '<button class=\"work-primary\" type=\"button\" data-work-action=\"manager-receipt-open\">➕ Оприходовать товар</button>'+\n      '<p class=\"work-note\">Новый товар сразу зачисляется на выбранную точку. Без центрального склада и согласования.</p>');\n",
    ""
  ],
  [
    "      'Менеджеры оприходуют новые товары непосредственно на своих точках.</p>');\n    html += surface('📦 Центральный склад — старые остатки',\n",
    "      'Приход на центральный склад оформляется отдельно.</p>');\n    html += surface('📦 Центральный склад',\n"
  ],
  [
    "    if (action === 'manager-receipt-open' && activeRole === 'manager' && phoneRoleAvailable('manager')) {\n      var receiptToken=getToken('manager'),receiptSerial=++serial;\n      if(!receiptToken||!window.HvostPointReceipts)return;\n      root.innerHTML='<div id=\"workPointReceiptPanel\"></div>';\n      var receiptRoot=document.getElementById('workPointReceiptPanel');\n      if(!receiptRoot)return;\n      return window.HvostPointReceipts.open({root:receiptRoot,token:receiptToken,\n        isValid:function(){return serial===receiptSerial&&activeRole==='manager'&&phoneRoleAvailable('manager')&&getToken('manager')===receiptToken&&document.getElementById('workPointReceiptPanel')===receiptRoot;},\n        onBack:function(){return chooseRole('manager');}});\n    }\n",
    ""
  ]
];
const RECEIPT_MAX_SHELL=[
  [
    "<script defer src=\"/point-receipts.js?v=1\"></script>\n<script defer src=\"/miniapp-work.js?v=point-receipts-20261225\"></script>\n",
    "<script defer src=\"/miniapp-work.js?v=settlement-20261224\"></script>\n"
  ]
];
const RECEIPT_TG_SHELL=[
  [
    "<script src=\"/point-receipts.js?v=1\"></script>\n<script src=\"/telegram-20261127/miniapp-work.js?v=point-receipts-20261225\"></script>\n",
    "<script src=\"/telegram-20261127/miniapp-work.js?v=payout-mode-20261220\"></script>\n"
  ]
];
function undoReceiptChanges(source,changes){
  for(const [after,before] of changes){
    assert.equal(source.split(after).length,2,'Exactly one reviewed receipt hunk: '+after.slice(0,100));
    source=source.replace(after,()=>before);
  }
  return source;
}

function undoFullStock(work,telegram){
  // Allow exactly the two reviewed central warehouse reconciliation captions.
  for(const [after,before] of [
    ['📦 Сверить старые остатки','📦 Добавить или удалить товар'],
    ['Новые приходы закрыты. Списание и удаление старых позиций фиксируются в журнале; остатки салонов не изменяются.','Приход, списание и удаление складской позиции с записью в журнал. Остатки в салонах не изменяются.']
  ]){
    assert.equal(work.split(after).length,2,'Exactly one reviewed warehouse caption');
    work=work.replace(after,before);
  }
  function exact(after,before){
    assert.equal(work.split(after).length,2,'Exactly one reviewed stock change: '+after.slice(0,80));
    work=work.replace(after,()=>before);
  }
  const block=/  \/\/ BEGIN full stock on-demand staff panel \(2026-12-15\)\.\n[\s\S]*?  \/\/ END full stock on-demand staff panel \(2026-12-15\)\.\n/;
  const found=work.match(block);assert.ok(found,'Full stock panel must be present');
  exact(found[0],telegram?'':"  // One shared, read-only key assortment view for Telegram and MAX.\n  // Load on demand, using the current role's authenticated session only.\n  function keyStockSurface(role) {\n    return surface('📦 Ключевые лакомства',\n      '<button type=\"button\" class=\"work-primary\" data-work-action=\"key-stock-open\">Открыть остатки →</button>' +\n      '<p class=\"work-note\">6 фасовок · что закончилось, сколько довезти до 5 упаковок. ' +\n      (role==='manager'?'Ваши точки.':'Все активные точки сети.')+'</p>');\n  }\n  async function openKeyStock() {\n    var role=activeRole,token=getToken(role);\n    if(!['manager','admin'].includes(role)||!token||!currentUser||\n      !phoneStatus().verified||!phoneRoleAvailable(role)||!workStillVisible())return;\n    var request=serial;\n    root.innerHTML=dashboardHeader(role)+\n      '<button type=\"button\" class=\"work-back\" data-work-action=\"key-stock-back\">← В кабинет</button>'+\n      '<div id=\"workKeyStock\" aria-live=\"polite\"></div>';\n    var node=document.getElementById('workKeyStock');\n    function current(){\n      return request===serial&&activeRole===role&&!!currentUser&&\n        phoneStatus().verified&&phoneRoleAvailable(role)&&getToken(role)===token&&workStillVisible()&&\n        root.innerHTML.includes('id=\"workKeyStock\"')&&document.getElementById('workKeyStock')===node;\n    }\n    function failed(error){\n      if(!current())return;\n      if(error.status===401||error.status===403){\n        clearToken(role);currentUser=null;serial++;\n        renderLogin('Сессия истекла. Войдите ещё раз.');\n        return;\n      }\n      node.innerHTML=problem(error.message||'Не удалось получить остатки.')+\n        '<button type=\"button\" class=\"work-secondary\" data-work-action=\"key-stock-open\">↻ Повторить</button>';\n    }\n    async function refresh(){\n      if(!current())return;\n      try{\n        // The server returns only the six requested pack types and authorized\n        // live points, with the same shared replenishment calculation.\n        var summary=await fetchJSON('/api/staff/key-treat-stock',token);\n        if(!current())return;\n        if(!Array.isArray(summary.rows)||!Array.isArray(summary.missing)||\n          !['need','needsPoints','outPoints'].every(function(key){return Number.isFinite(summary[key])&&summary[key]>=0;}))\n          throw new Error('Данные остатков пока недоступны. Обновите приложение.');\n        if(current())window.HvostKeyStock.mount(node,summary,refresh);\n      }catch(error){failed(error);}\n    }\n    node.innerHTML=note('Загружаем ключевые остатки…');\n    try{\n      await ensureWorkModule('key-stock','HvostKeyStock');\n      if(current())await refresh();\n    }catch(error){failed(error);}\n  }\n");
  if(telegram){
    const loader=/  \/\/ BEGIN Telegram-only stock lazy loader \(2026-12-15\)\.\n[\s\S]*?  \/\/ END Telegram-only stock lazy loader \(2026-12-15\)\.\n/;
    const foundLoader=work.match(loader);assert.ok(foundLoader);exact(foundLoader[0],'');
    exact("    html += keyStockSurface('manager');\n",'');exact("    html += keyStockSurface('admin');\n",'');exact("    if (action === 'key-stock-open' && (activeRole === 'manager' || activeRole === 'admin')) return openKeyStock();\n    if (action === 'key-stock-back' && (activeRole === 'manager' || activeRole === 'admin')) return chooseRole(activeRole);\n",'');
  }
  exact("      manager: ['/api/managers/me/orders?days=30&limit=200', '/api/managers/me/compensation?days=30'],","      manager: ['/api/managers/me/orders?days=30&limit=200', '/api/managers/me/stock', '/api/managers/me/compensation?days=30'],");
  exact("    var compensation = data[1] || null;","    var stockPoints = data[1] && data[1].points || [];\n    var compensation = data[2] || null;");
  exact("    var compensation = data[2] || null;\n    var paid = orders.filter(function(o) { return netPaidAmount(o) > 0; });\n    var revenue = paid.reduce(function(s, o) { return s + netPaidAmount(o); }, 0);\n","    var compensation = data[2] || null;\n    var paid = orders.filter(function(o) { return netPaidAmount(o) > 0; });\n    var revenue = paid.reduce(function(s, o) { return s + netPaidAmount(o); }, 0);\n"+"    var low = stockPoints.reduce(function(s, p) {\n      return s + (p.items || []).filter(function(i) { return Number(i.qty) <= 2; }).length;\n    }, 0);\n");
  exact("    return html;\n  }\n  function ownerDashboard","    if (data[1]) {\n      html += surface('📦 Контроль остатков', '<p class=\"work-note\">' + (low ? 'Позиций с остатком 2 шт. и меньше: ' + low + '. Проверьте пополнение.' : 'Критически низких остатков среди учтённых позиций нет.') + '</p>' +\n        rows(stockPoints.slice(0, 12).map(function(p) {\n          var items = p.items || [];\n          return line(p.point_name, 'Низкие остатки: ' + items.filter(function(i) { return Number(i.qty) <= 2; }).length, number(items.length) + ' поз.');\n        })));\n    }\n"+"    return html;\n  }\n  function ownerDashboard");
  return work;
}

// Undo the exact phone-only checkout and MAX admin changes before the older
// reviewed reversals. The previous historical blob hashes remain unchanged.
const PHONE_DISCOUNT_HUNKS={
  "public/miniapp.html": [
    [
      "document.addEventListener('focusout',function(e){if(e.target.id==='buyerPhone'&&!miniPayRunning&&cleanPhone(e.target.value))void applyPromo(false)});\ndocument.addEventListener('change',function(e){if(e.target.id==='advisorSelect')state.advisor=e.target.value});",
      "document.addEventListener('change',function(e){if(e.target.id==='advisorSelect')state.advisor=e.target.value});"
    ],
    [
      "promoCode:state.promoValid&&!state.promoInfo?.personal?state.promo.trim().toUpperCase():null",
      "promoCode:state.promoValid?state.promo.trim().toUpperCase():null"
    ],
    [
      "var previousTotal=checkoutTotal();var previousPersonal=!!(state.promoValid&&state.promoInfo?.personal);if(!await applyPromo(false)){showCheckoutError('Не удалось проверить скидку. Повторите попытку.');return}if(previousTotal!==checkoutTotal()||previousPersonal!==!!(state.promoValid&&state.promoInfo?.personal)){showCheckoutError('Скидка обновилась. Проверьте сумму и подтвердите оплату повторно.');return}",
      "if(state.promo){if(!state.promoValid||state.promoKey!==promoKey()||window.HvostFirstPurchasePromo.isPersonalCode?.(state.promo)){var ok=await applyPromo();if(!ok){showCheckoutError('Промокод нужно проверить перед оплатой');return}}}else{state.promoValid=false;state.promoKey=''}"
    ],
    [
      "var miniPromoSequence=0;\nasync function applyPromo(showEmptyError=true){\n  var input=el('promoInput'),phoneInput=el('buyerPhone');if(!input||!phoneInput)return false;\n  state.promo=input.value.trim();state.phone=phoneInput.value;state.name=el('buyerName').value;state.advisor=el('advisorSelect').value;\n  var code=state.promo,phone=cleanPhone(state.phone),pointId=state.pointId,sequence=++miniPromoSequence;\n  if(!phone){if(code||showEmptyError)el('promoMessage').textContent='Сначала укажите корректный номер телефона';return !code&&!showEmptyError;}\n  function current(){return sequence===miniPromoSequence&&state.view==='checkout'&&state.pointId===pointId&&\n    el('promoInput')===input&&el('buyerPhone')===phoneInput&&input.value.trim()===code&&cleanPhone(phoneInput.value)===phone;}\n  try{\n    var result=await api('/api/personal-promo/validate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code,phone,point_id:pointId})});\n    if(!current())return false;\n    var previous=!!state.promoValid,previousPersonal=!!state.promoInfo?.personal;\n    state.promoValid=!!result.valid;state.promoInfo=result.valid?result:null;state.promoKey=result.valid?promoKey():'';\n    if(previous||result.valid||previousPersonal)renderCheckout();\n    if(!result.valid&&(code||showEmptyError)){el('promoMessage').textContent=result.error||'Введите промокод';return false;}\n    if(result.valid&&showEmptyError)toast(result.personal?'Скидка «Для своих» применена':'Промокод применён');\n    return true;\n  }catch(e){if(current()){state.promoValid=false;state.promoInfo=null;state.promoKey='';renderCheckout();el('promoMessage').textContent=e.message;}return false;}\n}\n",
      "async function applyPromo(){state.promo=el('promoInput').value.trim();state.phone=el('buyerPhone').value;state.name=el('buyerName').value;state.advisor=el('advisorSelect').value;state.promoValid=false;state.promoKey='';if(!state.promo){renderCheckout();return false}var phone=cleanPhone(state.phone);if(!phone){el('promoMessage').innerHTML='<div class=\"error\">Сначала укажите корректный номер телефона</div>';return false}try{var result=window.HvostFirstPurchasePromo.isPersonalCode?.(state.promo)?await api('/api/personal-promo/validate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:state.promo,phone:phone})}):await api('/api/first-purchase-promo/validate?code='+encodeURIComponent(state.promo)+'&phone='+encodeURIComponent(phone)+'&point_id='+encodeURIComponent(state.pointId));if(!result.valid){el('promoMessage').innerHTML='<div class=\"error\">'+esc(result.error||'Промокод не подходит для этой покупки')+'</div>';return false}state.promoValid=true;state.promoInfo=result;state.promoKey=promoKey();renderCheckout();toast('Промокод применён');return true}catch(e){el('promoMessage').innerHTML='<div class=\"error\">'+esc(e.message)+'</div>';return false}}\n"
    ],
    [
      "<span>'+(state.promoInfo?.personal?'Для своих':'Промокод')+' −'+esc(state.promoInfo&&state.promoInfo.discount_percent",
      "<span>Промокод −'+esc(state.promoInfo&&state.promoInfo.discount_percent"
    ],
    [
      "state.promoValid?window.HvostFirstPurchasePromo.notice(state.promoInfo?.personal?'SVOI15':state.promo):window.HvostFirstPurchasePromo.checkoutNotice()",
      "state.promoValid?window.HvostFirstPurchasePromo.notice(state.promo):window.HvostFirstPurchasePromo.checkoutNotice()"
    ],
    [
      "<div class=\"ok\">'+(state.promoInfo?.personal?'Скидка «Для своих» применена автоматически: ':'Промокод применён: скидка ')+esc(state.promoInfo&&state.promoInfo.discount_percent||window.HvostFirstPurchasePromo.percent(undefined,state.promo))+'% на товары. '+esc(window.HvostFirstPurchasePromo.notice(state.promoInfo?.personal?'SVOI15':state.promo))",
      "<div class=\"ok\">Промокод применён: скидка '+esc(state.promoInfo&&state.promoInfo.discount_percent||window.HvostFirstPurchasePromo.percent(undefined,state.promo))+'% на товары. '+esc(window.HvostFirstPurchasePromo.notice(state.promo))"
    ],
    [
      "/first-purchase-promo-display.js?v=20261225-phone",
      "/first-purchase-promo-display.js?v=20261225-svoi15"
    ]
  ],
  "public/miniapp-work.js": [
    [
      "    if(action==='personal-discounts'&&isMaxMiniApp&&adminRegisterAuthorized()&&currentUser.role==='super')\n      return openLazyAdminPanel(button,'personal-discounts','HvostPersonalDiscountAdmin',function(token){\n        if(!currentUser||currentUser.role!=='super')return;\n        var request=++serial;\n        return window.HvostPersonalDiscountAdmin.open({root,isValid:function(){return request===serial&&adminRegisterAuthorized()&&currentUser.role==='super'&&getToken('admin')===token&&workStillVisible();},\n          request:function(method,body){return fetchJSON('/api/admin/personal-promos',token,{method,headers:{'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});},\n          onBack:function(){return chooseRole('admin');}});\n      });\n    if(action==='max-settlements'&&isMaxMiniApp&&adminRegisterAuthorized()&&currentUser.role==='super')",
      "    if(action==='max-settlements'&&isMaxMiniApp&&adminRegisterAuthorized()&&currentUser.role==='super')"
    ],
    [
      "    if(isMaxMiniApp&&adminRegisterAuthorized()&&currentUser.role==='super')html += surface('🐾 Для своих −15%',\n      '<button class=\"work-primary\" type=\"button\" data-work-action=\"personal-discounts\">Управление номерами →</button>'+\n      '<p class=\"work-note\">Скидка автоматически по телефону, без промокода.</p>');\n    html += keyStockSurface('admin');",
      "    html += keyStockSurface('admin');"
    ]
  ],
  "public/max-miniapp.html": [
    [
      "/miniapp-work.js?v=personal-discounts-20261225",
      "/miniapp-work.js?v=point-receipts-20261225"
    ],
    [
      "<script type=\"application/json\" data-hm-lazy=\"manual-bonuses\" data-src=\"/manual-bonus-admin.js?v=20261205\"></script>\n<script type=\"application/json\" data-hm-lazy=\"personal-discounts\" data-src=\"/personal-promo-admin.js?v=1\"></script>",
      "<script type=\"application/json\" data-hm-lazy=\"manual-bonuses\" data-src=\"/manual-bonus-admin.js?v=20261205\"></script>"
    ]
  ],
  "public/miniapp-module-loader.js": [
    [
      "    'manual-bonuses':['manual-bonus-admin.js','HvostManualBonuses'],\n    'personal-discounts':['personal-promo-admin.js','HvostPersonalDiscountAdmin']",
      "    'manual-bonuses':['manual-bonus-admin.js','HvostManualBonuses']"
    ]
  ]
};
const PHONE_QUOTE_FIX_HUNKS=[
  [
    "document.addEventListener('input',function(e){if(e.target.id==='buyerName')state.name=e.target.value;if(e.target.id==='buyerPhone'||e.target.id==='promoInput'){if(e.target.id==='buyerPhone')state.phone=e.target.value;else state.promo=e.target.value;miniPromoSequence++;state.promoValid=false;state.promoInfo=null;state.promoKey='';updateMiniDiscount();}});",
    "document.addEventListener('input',function(e){if(e.target.id==='buyerName')state.name=e.target.value;if(e.target.id==='buyerPhone'){state.phone=e.target.value;state.promoValid=false;state.promoKey=''}if(e.target.id==='promoInput'){state.promo=e.target.value;state.promoValid=false;state.promoKey=''}});"
  ],
  [
    "state.promoKey='';updateMiniDiscount();el('promoMessage').textContent=e.message;",
    "state.promoKey='';renderCheckout();el('promoMessage').textContent=e.message;"
  ],
  [
    "    updateMiniDiscount();",
    "    if(previous||result.valid||previousPersonal)renderCheckout();"
  ],
  [
    "    state.promoValid",
    "    var previous=!!state.promoValid,previousPersonal=!!state.promoInfo?.personal;\n    state.promoValid"
  ],
  [
    "function miniPromoTotalMarkup(){\n  if(!state.promoValid)return '';\n  var percent=Number(state.promoInfo?.discount_percent||window.HvostFirstPurchasePromo.percent(undefined,state.promo));\n  return '<div class=\"total-row\"><span>'+(state.promoInfo?.personal?'Для своих':'Промокод')+' −'+esc(percent)+'%</span><strong>−'+money(Math.round(subtotal()*percent/100))+'</strong></div>';\n}\nfunction updateMiniDiscount(){\n  var msg=el('promoMessage'),row=el('promoTotalRow'),total=el('checkoutAmount'),btn=el('payButton'),note=el('promoPolicyNote');\n  if(!msg||!row||!total||!btn||!note)return;\n  var display=window.HvostFirstPurchasePromo;\n  msg.textContent=state.promoValid?(state.promoInfo?.personal?'✓ Скидка «Для своих» применена автоматически −15%':'✓ Промокод применён: скидка '+state.promoInfo.discount_percent+'%'):'';\n  row.innerHTML=miniPromoTotalMarkup();total.textContent=money(checkoutTotal());\n  note.textContent=state.promoValid?display.notice(state.promoInfo?.personal?'SVOI15':state.promo):display.checkoutNotice();\n  if(!btn.disabled)btn.textContent='Оплатить '+money(checkoutTotal())+' →';\n}\nvar miniPromoSequence=0;",
    "var miniPromoSequence=0;"
  ],
  [
    "<b id=\"checkoutAmount\">'+money(checkoutTotal())+'</b></div><div id=\"checkoutError\"",
    "<b>'+money(checkoutTotal())+'</b></div><div id=\"checkoutError\""
  ],
  [
    "<div id=\"promoTotalRow\">'+miniPromoTotalMarkup()+'</div>'",
    "'+(state.promoValid?'<div class=\"total-row\"><span>'+(state.promoInfo?.personal?'Для своих':'Промокод')+' −'+esc(state.promoInfo&&state.promoInfo.discount_percent||window.HvostFirstPurchasePromo.percent(undefined,state.promo))+'%</span><strong>−'+money(Math.round(subtotal()*Number(state.promoInfo&&state.promoInfo.discount_percent||window.HvostFirstPurchasePromo.percent(undefined,state.promo))/100))+'</strong></div>':'')"
  ],
  [
    "<p id=\"promoPolicyNote\" class=\"hint\" style=\"color:#775000\">'+esc(state.promoValid?",
    "<p class=\"hint\" style=\"color:#775000\">'+esc(state.promoValid?"
  ],
  [
    "  if(view==='checkout'){renderCheckout();if(state.view==='checkout'&&cleanPhone(state.phone))void applyPromo(false);}",
    "  if(view==='checkout')renderCheckout();"
  ]
];
function undoPhoneDiscount(source,file){
  if(file==='public/miniapp.html')for(const [after,before] of PHONE_QUOTE_FIX_HUNKS){
    assert.equal(source.split(after).length,2,'Exactly one reviewed quote UI fix');
    source=source.replace(after,()=>before);
  }
  for(const [after,before] of PHONE_DISCOUNT_HUNKS[file]){
    assert.equal(source.split(after).length,2,'Exactly one reviewed phone discount hunk: '+file);
    source=source.replace(after,()=>before);
  }
  return source;
}
// Review receipt for the three-step checkout UI. These literal hunks must
// reconstruct the exact pre-feature shell; no historical hashes are changed.
const CHECKOUT_PROGRESS_TG_HUNKS=[
  [
    "/* hm-checkout-progress-v1: offline-safe presentation only */\n.hm-checkout-progress{box-sizing:border-box;margin:0 0 16px;padding:12px 8px;background:#f4f8f4;border:1px solid #d5e4d8;border-radius:12px;color:#0a4a38;text-align:center;min-width:0}\n.hm-checkout-caption{font-size:13px;font-weight:750;line-height:1.35;margin:0 0 10px}\n.hm-checkout-progress .hm-checkout-list{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:2px}\n.hm-checkout-progress .hm-checkout-list li{position:relative;display:flex;flex-direction:column;align-items:center;gap:5px;min-width:0;margin:0;padding:0;font-size:clamp(10px,2.9vw,13px);line-height:1.25;color:#51675c;overflow-wrap:anywhere}\n.hm-checkout-list li:not(:last-child)::after{content:\"\";position:absolute;top:14px;left:calc(50% + 17px);width:calc(100% - 32px);height:2px;background:#ccd9cf;border-radius:2px}\n.hm-checkout-progress .hm-checkout-dot{position:relative;z-index:1;display:grid;place-items:center;box-sizing:border-box;width:30px;height:30px;border:1px solid #91a99a;border-radius:50%;background:#fff;color:#345a48;font:700 14px/1 system-ui,sans-serif}\n.hm-checkout-list li.hm-step-done .hm-checkout-dot,.hm-checkout-list li.hm-step-current .hm-checkout-dot{background:#0a4a38;border-color:#0a4a38;color:#fff}\n.hm-checkout-list li.hm-step-done::after{background:#0a4a38}\n.hm-checkout-list li.hm-step-current .hm-checkout-dot{outline:2px solid #b8d5c1;outline-offset:2px}\n.hm-checkout-list li.hm-step-current,.hm-checkout-list li.hm-step-done{color:#0a4a38;font-weight:700}\n.hm-checkout-list li.hm-step-await .hm-checkout-dot{border:2px dashed #9b6b22;color:#754d14;background:#fff8e9}\n.hm-checkout-progress[data-hm-stage=\"failed\"] .hm-step-current .hm-checkout-dot{background:#895023;border-color:#895023;outline-color:#e4c6a9}\n.hm-checkout-progress[data-hm-stage=\"paid\"]{background:#e8f4eb}\n.hm-checkout-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}\n.hm-checkout-steps[data-hm-current]>.hm-checkout-progress{display:none}\n.hm-checkout-steps[data-hm-current=\"form\"]>.hm-checkout-progress[data-hm-stage=\"form\"],.hm-checkout-steps[data-hm-current=\"pay\"]>.hm-checkout-progress[data-hm-stage=\"pay\"],.hm-checkout-steps[data-hm-current=\"check\"]>.hm-checkout-progress[data-hm-stage=\"check\"],.hm-checkout-steps[data-hm-current=\"paid\"]>.hm-checkout-progress[data-hm-stage=\"paid\"],.hm-checkout-steps[data-hm-current=\"failed\"]>.hm-checkout-progress[data-hm-stage=\"failed\"],.hm-checkout-steps[data-hm-current=\"unknown\"]>.hm-checkout-progress[data-hm-stage=\"unknown\"],.hm-checkout-steps[data-hm-current=\"testpaid\"]>.hm-checkout-progress[data-hm-stage=\"testpaid\"],.hm-checkout-steps[data-hm-current=\"refunded\"]>.hm-checkout-progress[data-hm-stage=\"refunded\"]{display:block}\n.hm-checkout-steps[data-hm-current=\"hidden\"]{display:none}\n\n",
    ""
  ],
  [
    "function renderCheckout(){var point=currentPoint();if(!point||!state.cart.length){setView('cart');return}el('checkoutPage').innerHTML='<div class=\"hm-checkout-progress\" data-hm-stage=\"form\"><div class=\"hm-checkout-caption\">Шаг 1 из 3 · Оформление</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-current\" aria-current=\"step\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">1</span><span>Оформление</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>'+'<h1 class=\"page-title\">Оформление заказа</h1><div class=\"block\"><div class=\"checkout-point\">📍 '+esc(point.name)+'<small>'+esc(point.addr||'Самовывоз после оплаты')+'</small></div><label class=\"form-label\" for=\"buyerName\">Как к вам обращаться?</label><input id=\"buyerName\" class=\"form-field\" autocomplete=\"given-name\" placeholder=\"Ваше имя\" maxlength=\"100\" value=\"'+esc(state.name)+'\"><label class=\"form-label\" for=\"buyerPhone\">Номер телефона *</label><input id=\"buyerPhone\" class=\"form-field\" type=\"tel\" inputmode=\"tel\" autocomplete=\"tel\" placeholder=\"+7 999 123-45-67\" value=\"'+esc(state.phone)+'\"><p class=\"hint\">Телефон нужен для оформления покупки. Telegram не передаёт его автоматически.</p><label class=\"form-label\" for=\"advisorSelect\">Кто помог выбрать товар? *</label><select id=\"advisorSelect\" class=\"form-field\"><option value=\"\">— Выберите —</option>'+state.partners.map(function(p){return '<option value=\"'+esc(p.id)+'\" '+(String(p.id)===state.advisor?'selected':'')+'>'+esc(p.full_name)+'</option>'}).join('')+'<option value=\"self\" '+(state.advisor==='self'?'selected':'')+'>Выбрал всё сам</option></select><label class=\"form-label\" for=\"promoInput\">Промокод (если есть)</label><div style=\"display:flex;gap:8px\"><input id=\"promoInput\" class=\"form-field\" placeholder=\"Введите промокод\" value=\"'+esc(state.promo)+'\"><button type=\"button\" id=\"promoApply\" class=\"btn btn-light\" style=\"width:auto\">Применить</button></div><div id=\"promoMessage\">'+(state.promoValid?'<div class=\"ok\">'+(state.promoInfo?.personal?'Скидка «Для своих» применена автоматически: ':'Промокод применён: скидка ')+esc(state.promoInfo&&state.promoInfo.discount_percent||window.HvostFirstPurchasePromo.percent(undefined,state.promo))+'% на товары. '+esc(window.HvostFirstPurchasePromo.notice(state.promoInfo?.personal?'SVOI15':state.promo))+'</div>':'')+'</div><p id=\"promoPolicyNote\" class=\"hint\" style=\"color:#775000\">'+esc(state.promoValid?window.HvostFirstPurchasePromo.notice(state.promoInfo?.personal?'SVOI15':state.promo):window.HvostFirstPurchasePromo.checkoutNotice())+'</p></div><div class=\"block\"><div class=\"total-row\"><span>Товары</span><strong>'+money(subtotal())+'</strong></div><div id=\"promoTotalRow\">'+miniPromoTotalMarkup()+'</div>'+'<div class=\"total-row\" style=\"border-top:1px solid var(--line);padding-top:12px\"><span>К оплате</span><b id=\"checkoutAmount\">'+money(checkoutTotal())+'</b></div><div id=\"checkoutError\" class=\"error hide\"></div><p class=\"checkout-vpn-notice\" style=\"background:#FFF4D6;color:#704600;border:1px solid #E8C379;border-radius:12px;padding:12px 14px;margin:12px 0;font-size:18px;font-weight:750;line-height:1.4;text-align:center;\">⚠️ Если оплата не проходит, отключите VPN и попробуйте ещё раз.</p><button class=\"btn btn-gold\" type=\"button\" id=\"payButton\" '+(!state.verified?'disabled':'')+'>Оплатить '+money(checkoutTotal())+' →</button><p class=\"hint\" style=\"text-align:center\">Подтвердите платёж в банке и вернитесь к заказу, чтобы увидеть результат.</p><details class=\"hint\" style=\"margin-top:8px\"><summary style=\"cursor:pointer;min-height:44px;padding:12px 0\">Экстренная оплата при сбое</summary><p>Только если прежний платёж не начат или точно отменён. Скидки и бонусы могут не учитываться.</p><a href=\"https://pay.хвостмаркет.рф/\" rel=\"noreferrer\" onclick=\"return allowMiniEmergency(event)\" style=\"display:block;width:fit-content;margin:10px auto 0;padding:10px 8px;min-height:44px;font-size:13px;font-weight:500;color:#76511f;text-decoration:underline;text-align:center\">Открыть резервный магазин</a></details><div class=\"secure\">🔒 ЮKassa · СБП и банковские карты</div><p class=\"hint\" style=\"text-align:center\">Если оплата уже начата, сначала проверьте статус этого же заказа. Если Telegram без VPN недоступен, продолжите оплату в обычном браузере.</p>'+(!state.verified?'<p class=\"hint\" style=\"text-align:center\">Оплата доступна после запуска через подключённого Telegram-бота. Сейчас открыт режим просмотра.</p>':'')+'</div>'}\n",
    "function renderCheckout(){var point=currentPoint();if(!point||!state.cart.length){setView('cart');return}el('checkoutPage').innerHTML='<h1 class=\"page-title\">Оформление заказа</h1><div class=\"block\"><div class=\"checkout-point\">📍 '+esc(point.name)+'<small>'+esc(point.addr||'Самовывоз после оплаты')+'</small></div><label class=\"form-label\" for=\"buyerName\">Как к вам обращаться?</label><input id=\"buyerName\" class=\"form-field\" autocomplete=\"given-name\" placeholder=\"Ваше имя\" maxlength=\"100\" value=\"'+esc(state.name)+'\"><label class=\"form-label\" for=\"buyerPhone\">Номер телефона *</label><input id=\"buyerPhone\" class=\"form-field\" type=\"tel\" inputmode=\"tel\" autocomplete=\"tel\" placeholder=\"+7 999 123-45-67\" value=\"'+esc(state.phone)+'\"><p class=\"hint\">Телефон нужен для оформления покупки. Telegram не передаёт его автоматически.</p><label class=\"form-label\" for=\"advisorSelect\">Кто помог выбрать товар? *</label><select id=\"advisorSelect\" class=\"form-field\"><option value=\"\">— Выберите —</option>'+state.partners.map(function(p){return '<option value=\"'+esc(p.id)+'\" '+(String(p.id)===state.advisor?'selected':'')+'>'+esc(p.full_name)+'</option>'}).join('')+'<option value=\"self\" '+(state.advisor==='self'?'selected':'')+'>Выбрал всё сам</option></select><label class=\"form-label\" for=\"promoInput\">Промокод (если есть)</label><div style=\"display:flex;gap:8px\"><input id=\"promoInput\" class=\"form-field\" placeholder=\"Введите промокод\" value=\"'+esc(state.promo)+'\"><button type=\"button\" id=\"promoApply\" class=\"btn btn-light\" style=\"width:auto\">Применить</button></div><div id=\"promoMessage\">'+(state.promoValid?'<div class=\"ok\">'+(state.promoInfo?.personal?'Скидка «Для своих» применена автоматически: ':'Промокод применён: скидка ')+esc(state.promoInfo&&state.promoInfo.discount_percent||window.HvostFirstPurchasePromo.percent(undefined,state.promo))+'% на товары. '+esc(window.HvostFirstPurchasePromo.notice(state.promoInfo?.personal?'SVOI15':state.promo))+'</div>':'')+'</div><p id=\"promoPolicyNote\" class=\"hint\" style=\"color:#775000\">'+esc(state.promoValid?window.HvostFirstPurchasePromo.notice(state.promoInfo?.personal?'SVOI15':state.promo):window.HvostFirstPurchasePromo.checkoutNotice())+'</p></div><div class=\"block\"><div class=\"total-row\"><span>Товары</span><strong>'+money(subtotal())+'</strong></div><div id=\"promoTotalRow\">'+miniPromoTotalMarkup()+'</div>'+'<div class=\"total-row\" style=\"border-top:1px solid var(--line);padding-top:12px\"><span>К оплате</span><b id=\"checkoutAmount\">'+money(checkoutTotal())+'</b></div><div id=\"checkoutError\" class=\"error hide\"></div><p class=\"checkout-vpn-notice\" style=\"background:#FFF4D6;color:#704600;border:1px solid #E8C379;border-radius:12px;padding:12px 14px;margin:12px 0;font-size:18px;font-weight:750;line-height:1.4;text-align:center;\">⚠️ Если оплата не проходит, отключите VPN и попробуйте ещё раз.</p><button class=\"btn btn-gold\" type=\"button\" id=\"payButton\" '+(!state.verified?'disabled':'')+'>Оплатить '+money(checkoutTotal())+' →</button><details class=\"hint\" style=\"margin-top:8px\"><summary style=\"cursor:pointer;min-height:44px;padding:12px 0\">Экстренная оплата при сбое</summary><p>Только если прежний платёж не начат или точно отменён. Скидки и бонусы могут не учитываться.</p><a href=\"https://pay.хвостмаркет.рф/\" rel=\"noreferrer\" onclick=\"return allowMiniEmergency(event)\" style=\"display:block;width:fit-content;margin:10px auto 0;padding:10px 8px;min-height:44px;font-size:13px;font-weight:500;color:#76511f;text-decoration:underline;text-align:center\">Открыть резервный магазин</a></details><div class=\"secure\">🔒 ЮKassa · СБП и банковские карты</div><p class=\"hint\" style=\"text-align:center\">Если оплата уже начата, сначала проверьте статус этого же заказа. Если Telegram без VPN недоступен, продолжите оплату в обычном браузере.</p>'+(!state.verified?'<p class=\"hint\" style=\"text-align:center\">Оплата доступна после запуска через подключённого Telegram-бота. Сейчас открыт режим просмотра.</p>':'')+'</div>'}\n"
  ],
  [
    "try{if(!await reloadStock()){showCheckoutError('Цена или доступность товара в каталоге изменилась. Проверьте корзину.');button.disabled=false;button.textContent='Проверить заказ';return}button.textContent='Создаём платёж…';var orderCode=androidHosted?window.HvostAndroidPayment.newCode('TMA'):'TMA-'+Date.now()+'-'+Math.random().toString(36).slice(2,7);var point=currentPoint();var paymentBody={orderId:orderCode,amount:checkoutTotal(),method:'yookassa',customerPhone:phone,customerEmail:state.email||null,customerName:state.name||state.user&&state.user.first_name||'Клиент',customerLname:'',pickupPoint:point.name+(point.addr?' — '+point.addr:''),pointId:point.id,partnerId:state.advisor==='self'?null:Number(state.advisor),advisorSelection:state.advisor==='self'?'self':null,comment:null,bonesUsed:0,fulfillmentType:'pickup',deliveryAddress:null,cityId:null,referralCode:null,promoCode:state.promoValid&&!state.promoInfo?.personal?state.promo.trim().toUpperCase():null,confirmationMode:'redirect',returnPath:'/miniapp.html',cartItems:state.cart.map(function(i){return {variantId:i.variantId,qty:i.qty}})};if(androidHosted)window.HvostAndroidPayment.remember(orderCode,'miniapp',paymentBody);state.pendingCode=orderCode;state.pendingPublicNumber=null;paymentRequestStarted=true;var data;for(var round=0;round<4;round++){try{data=await api('/api/create-payment',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(paymentBody)});break}catch(error){if(error.code!=='STOCK_CONFIRMATION_REQUIRED'||round===3)throw error;var next=await window.HvostPhysicalStock.resolve({code:error.code,details:error.details},paymentBody);if(!next){if(androidHosted)window.HvostAndroidPayment.clear(orderCode);state.pendingCode='';state.paymentUncertain=false;setView('cart');return;}paymentBody=next;if(androidHosted)window.HvostAndroidPayment.remember(orderCode,'miniapp',paymentBody);}}if(androidHosted)window.HvostAndroidPayment.note?.(orderCode,data);state.pendingPublicNumber=data.display_number||null;state.paymentUncertain=false;if(data.demo){showResult('paid',orderCode,data.display_number,false,true);return}if(androidHosted){state.paymentUncertain=true;showResult('pending',orderCode,data.display_number,false,false,data.confirmation_url?'pay':'unknown');return;}if(data.status==='initializing'||data.paid===true){state.paymentUncertain=data.paid!==true;showResult(data.paid===true?'paid':'pending',orderCode,data.display_number);return;}if(!data.confirmation_url||!/^https:\\/\\//i.test(data.confirmation_url))throw new Error('Платёж создан, но ссылка ЮKassa отсутствует. Обратитесь в поддержку с номером '+orderCode);window.location.assign(data.confirmation_url)}catch(e){if(paymentRequestStarted&&e&&['timeout','network','offline','server'].includes(e.code)&&state.pendingCode){state.paymentUncertain=true;showResult('pending',state.pendingCode);toast('Связь прервалась. Проверьте статус заказа перед новой оплатой.');return}if(androidHosted&&state.pendingCode&&['PAYMENT_RETRY_MISMATCH','PAYMENT_RETRY_REQUIRED','RESERVATION_CLOSED'].includes(e.code)){state.paymentUncertain=true;showResult('pending',state.pendingCode);return;}if(androidHosted&&state.pendingCode)window.HvostAndroidPayment.clear(state.pendingCode);state.pendingCode='';showCheckoutError(e.message);button.disabled=false;button.textContent='Повторить оплату · '+money(checkoutTotal())}}\n",
    "try{if(!await reloadStock()){showCheckoutError('Цена или доступность товара в каталоге изменилась. Проверьте корзину.');button.disabled=false;button.textContent='Проверить заказ';return}button.textContent='Создаём платёж…';var orderCode=androidHosted?window.HvostAndroidPayment.newCode('TMA'):'TMA-'+Date.now()+'-'+Math.random().toString(36).slice(2,7);var point=currentPoint();var paymentBody={orderId:orderCode,amount:checkoutTotal(),method:'yookassa',customerPhone:phone,customerEmail:state.email||null,customerName:state.name||state.user&&state.user.first_name||'Клиент',customerLname:'',pickupPoint:point.name+(point.addr?' — '+point.addr:''),pointId:point.id,partnerId:state.advisor==='self'?null:Number(state.advisor),advisorSelection:state.advisor==='self'?'self':null,comment:null,bonesUsed:0,fulfillmentType:'pickup',deliveryAddress:null,cityId:null,referralCode:null,promoCode:state.promoValid&&!state.promoInfo?.personal?state.promo.trim().toUpperCase():null,confirmationMode:'redirect',returnPath:'/miniapp.html',cartItems:state.cart.map(function(i){return {variantId:i.variantId,qty:i.qty}})};if(androidHosted)window.HvostAndroidPayment.remember(orderCode,'miniapp',paymentBody);state.pendingCode=orderCode;state.pendingPublicNumber=null;paymentRequestStarted=true;var data;for(var round=0;round<4;round++){try{data=await api('/api/create-payment',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(paymentBody)});break}catch(error){if(error.code!=='STOCK_CONFIRMATION_REQUIRED'||round===3)throw error;var next=await window.HvostPhysicalStock.resolve({code:error.code,details:error.details},paymentBody);if(!next){if(androidHosted)window.HvostAndroidPayment.clear(orderCode);state.pendingCode='';state.paymentUncertain=false;setView('cart');return;}paymentBody=next;if(androidHosted)window.HvostAndroidPayment.remember(orderCode,'miniapp',paymentBody);}}if(androidHosted)window.HvostAndroidPayment.note?.(orderCode,data);state.pendingPublicNumber=data.display_number||null;state.paymentUncertain=false;if(data.demo){showResult('paid',orderCode,data.display_number);return}if(androidHosted){state.paymentUncertain=true;showResult('pending',orderCode,data.display_number);return;}if(data.status==='initializing'||data.paid===true){state.paymentUncertain=data.paid!==true;showResult(data.paid===true?'paid':'pending',orderCode,data.display_number);return;}if(!data.confirmation_url||!/^https:\\/\\//i.test(data.confirmation_url))throw new Error('Платёж создан, но ссылка ЮKassa отсутствует. Обратитесь в поддержку с номером '+orderCode);window.location.assign(data.confirmation_url)}catch(e){if(paymentRequestStarted&&e&&['timeout','network','offline','server'].includes(e.code)&&state.pendingCode){state.paymentUncertain=true;showResult('pending',state.pendingCode);toast('Связь прервалась. Проверьте статус заказа перед новой оплатой.');return}if(androidHosted&&state.pendingCode&&['PAYMENT_RETRY_MISMATCH','PAYMENT_RETRY_REQUIRED','RESERVATION_CLOSED'].includes(e.code)){state.paymentUncertain=true;showResult('pending',state.pendingCode);return;}if(androidHosted&&state.pendingCode)window.HvostAndroidPayment.clear(state.pendingCode);state.pendingCode='';showCheckoutError(e.message);button.disabled=false;button.textContent='Повторить оплату · '+money(checkoutTotal())}}\n"
  ],
  [
    "function showResult(status,code,displayNumber,retryAvailable,demo=false,progressStage='unknown'){\n",
    "function showResult(status,code,displayNumber,retryAvailable){\n"
  ],
  [
    " var title=demo?'Тестовый режим':paid?'Оплата прошла!':failed?'Платёж отменён':'Проверяем оплату';\n var msg=demo?'Это не подтверждение реальной покупки. Не забирайте товар.':paid?'Спасибо за покупку! Заберите товар с полки выбранного минимаркета.':\n",
    " var title=paid?'Оплата прошла!':failed?'Платёж отменён':'Проверяем оплату';\n var msg=paid?'Спасибо за покупку! Заберите товар с полки выбранного минимаркета.':\n"
  ],
  [
    " el('resultPage').innerHTML='<div class=\"block profile-hero\" style=\"margin-top:30px\">'+(demo?'<div class=\"hm-checkout-progress\" data-hm-stage=\"testpaid\"><div class=\"hm-checkout-caption\">Тестовый режим · не реальная покупка</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">1</span><span>Оформление</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>':paid?'<div class=\"hm-checkout-progress\" data-hm-stage=\"paid\"><div class=\"hm-checkout-caption\">Все 3 шага выполнены</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-done\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">✓</span><span>Оформление<span class=\"hm-checkout-sr\"> — выполнено</span></span></li><li class=\"hm-step-done\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">✓</span><span>Оплата<span class=\"hm-checkout-sr\"> — выполнено</span></span></li><li class=\"hm-step-done\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">✓</span><span>Подтверждение<span class=\"hm-checkout-sr\"> — выполнено</span></span></li></ol></div>':failed?'<div class=\"hm-checkout-progress\" data-hm-stage=\"failed\"><div class=\"hm-checkout-caption\">Шаг 2 из 3 · Оплата не завершена</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-done\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">✓</span><span>Оформление<span class=\"hm-checkout-sr\"> — выполнено</span></span></li><li class=\"hm-step-current\" aria-current=\"step\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>':progressStage==='pay'?'<div class=\"hm-checkout-progress\" data-hm-stage=\"pay\"><div class=\"hm-checkout-caption\">Шаг 2 из 3 · Оплата</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-done\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">✓</span><span>Оформление<span class=\"hm-checkout-sr\"> — выполнено</span></span></li><li class=\"hm-step-current\" aria-current=\"step\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>':progressStage==='check'?'<div class=\"hm-checkout-progress\" data-hm-stage=\"check\"><div class=\"hm-checkout-caption\">Шаг 3 из 3 · Проверяем оплату</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-done\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">✓</span><span>Оформление<span class=\"hm-checkout-sr\"> — выполнено</span></span></li><li class=\"hm-step-await\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата<span class=\"hm-checkout-sr\"> — ожидает подтверждения</span></span></li><li class=\"hm-step-current\" aria-current=\"step\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>':'<div class=\"hm-checkout-progress\" data-hm-stage=\"unknown\"><div class=\"hm-checkout-caption\">Проверяем заказ · оплата не подтверждена</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">1</span><span>Оформление</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>')+\n   '<div style=\"font-size:59px\">'+(demo?'🧪':paid?'✅':failed?'❌':'⏳')+'</div>'+\n",
    " el('resultPage').innerHTML='<div class=\"block profile-hero\" style=\"margin-top:30px\">'+\n   '<div style=\"font-size:59px\">'+(paid?'✅':failed?'❌':'⏳')+'</div>'+\n"
  ],
  [
    "async function checkPaymentReturn(code){if(!code||miniPaymentStatusRunning)return;miniPaymentStatusRunning=true;try{setView('result');el('resultPage').innerHTML='<div class=\"hm-checkout-progress\" data-hm-stage=\"unknown\"><div class=\"hm-checkout-caption\">Проверяем заказ · оплата не подтверждена</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">1</span><span>Оформление</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>'+'<div class=\"empty\" style=\"margin-top:40px\">⏳ Проверяем оплату…</div>';try{var d=await api('/api/order-payment-status/'+encodeURIComponent(code));if(d.retry_created&&window.HvostAndroidPayment?.codeValid(d.retry_order_code)){window.HvostAndroidPayment.followRetry(code,d.retry_order_code,d.return_path);return;}if(d.status==='canceled'||d.status==='cancelled')d.status='failed';state.paymentUncertain=!d.paid&&d.status!=='failed';state.pendingCode=state.paymentUncertain?code:'';showResult(d.paid?'paid':d.status==='failed'?'failed':'pending',code,d.display_number||null,!!window.HvostAndroidPayment?.codeValid(d.retry_order_code),false,d.status==='pending'?(d.confirmation_url&&!d.reservation_expired?'pay':'check'):'unknown')}catch(e){state.pendingCode=code;state.paymentUncertain=true;showResult('pending',code);toast(e.message)}}finally{miniPaymentStatusRunning=false;}}\n",
    "async function checkPaymentReturn(code){if(!code||miniPaymentStatusRunning)return;miniPaymentStatusRunning=true;try{setView('result');el('resultPage').innerHTML='<div class=\"empty\" style=\"margin-top:40px\">⏳ Проверяем оплату…</div>';try{var d=await api('/api/order-payment-status/'+encodeURIComponent(code));if(d.retry_created&&window.HvostAndroidPayment?.codeValid(d.retry_order_code)){window.HvostAndroidPayment.followRetry(code,d.retry_order_code,d.return_path);return;}if(d.status==='canceled'||d.status==='cancelled')d.status='failed';state.paymentUncertain=!d.paid&&d.status!=='failed';state.pendingCode=state.paymentUncertain?code:'';showResult(d.paid?'paid':d.status==='failed'?'failed':'pending',code,d.display_number||null,!!window.HvostAndroidPayment?.codeValid(d.retry_order_code))}catch(e){state.pendingCode=code;state.paymentUncertain=true;showResult('pending',code);toast(e.message)}}finally{miniPaymentStatusRunning=false;}}\n"
  ]
];
// Exact reviewed partner-benefit changes, reversed before the older receipts.
const PARTNER_BENEFIT_TG_HUNKS=[
  [
    "function renderCheckout(){var point=currentPoint();if(!point||!state.cart.length){setView('cart');return}el('checkoutPage').innerHTML='<div class=\"hm-checkout-progress\" data-hm-stage=\"form\"><div class=\"hm-checkout-caption\">Шаг 1 из 3 · Оформление</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-current\" aria-current=\"step\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">1</span><span>Оформление</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>'+'<h1 class=\"page-title\">Оформление заказа</h1><div class=\"block\"><div class=\"checkout-point\">📍 '+esc(point.name)+'<small>'+esc(point.addr||'Самовывоз после оплаты')+'</small></div><label class=\"form-label\" for=\"buyerName\">Как к вам обращаться?</label><input id=\"buyerName\" class=\"form-field\" autocomplete=\"given-name\" placeholder=\"Ваше имя\" maxlength=\"100\" value=\"'+esc(state.name)+'\"><label class=\"form-label\" for=\"buyerPhone\">Номер телефона *</label><input id=\"buyerPhone\" class=\"form-field\" type=\"tel\" inputmode=\"tel\" autocomplete=\"tel\" placeholder=\"+7 999 123-45-67\" value=\"'+esc(state.phone)+'\"><p class=\"hint\">Телефон нужен для оформления покупки. Telegram не передаёт его автоматически.</p><label class=\"form-label\" for=\"advisorSelect\">Кто помог выбрать товар? *</label><select id=\"advisorSelect\" class=\"form-field\"><option value=\"\">— Выберите —</option>'+state.partners.map(function(p){return '<option value=\"'+esc(p.id)+'\" '+(String(p.id)===state.advisor?'selected':'')+'>'+esc(p.full_name)+'</option>'}).join('')+'<option value=\"self\" '+(state.advisor==='self'?'selected':'')+'>Выбрал всё сам</option></select><div id=\"miniPartnerBenefitWrap\" hidden style=\"background:#edf5ee;border:1px solid #c5daca;border-radius:10px;padding:12px;margin:10px 0\"><label for=\"miniPartnerBenefit\" style=\"display:block;font-weight:700;margin-bottom:6px;color:#0a4a38\">Выберите выгоду для себя</label><select id=\"miniPartnerBenefit\" class=\"form-field\" style=\"width:100%;font-size:16px\"><option value=\"\">Скидка «Своим» 15%</option><option value=\"reward\">Вознаграждение по моему тарифу</option></select><p style=\"font-size:13px;margin:8px 0 0;color:#315244\">Скидка или вознаграждение грумера — только один вариант. Вознаграждение владельца по действующим правилам.</p></div><label class=\"form-label\" for=\"promoInput\">Промокод (если есть)</label><div style=\"display:flex;gap:8px\"><input id=\"promoInput\" class=\"form-field\" placeholder=\"Введите промокод\" value=\"'+esc(state.promo)+'\"><button type=\"button\" id=\"promoApply\" class=\"btn btn-light\" style=\"width:auto\">Применить</button></div><div id=\"promoMessage\">'+(state.promoValid?'<div class=\"ok\">'+(state.promoInfo?.personal?'Скидка «Для своих» применена автоматически: ':'Промокод применён: скидка ')+esc(state.promoInfo&&state.promoInfo.discount_percent||window.HvostFirstPurchasePromo.percent(undefined,state.promo))+'% на товары. '+esc(window.HvostFirstPurchasePromo.notice(state.promoInfo?.personal?'SVOI15':state.promo))+'</div>':'')+'</div><p id=\"promoPolicyNote\" class=\"hint\" style=\"color:#775000\">'+esc(state.promoValid?window.HvostFirstPurchasePromo.notice(state.promoInfo?.personal?'SVOI15':state.promo):window.HvostFirstPurchasePromo.checkoutNotice())+'</p></div><div class=\"block\"><div class=\"total-row\"><span>Товары</span><strong>'+money(subtotal())+'</strong></div><div id=\"promoTotalRow\">'+miniPromoTotalMarkup()+'</div>'+'<div class=\"total-row\" style=\"border-top:1px solid var(--line);padding-top:12px\"><span>К оплате</span><b id=\"checkoutAmount\">'+money(checkoutTotal())+'</b></div><div id=\"checkoutError\" class=\"error hide\"></div><p class=\"checkout-vpn-notice\" style=\"background:#FFF4D6;color:#704600;border:1px solid #E8C379;border-radius:12px;padding:12px 14px;margin:12px 0;font-size:18px;font-weight:750;line-height:1.4;text-align:center;\">⚠️ Если оплата не проходит, отключите VPN и попробуйте ещё раз.</p><button class=\"btn btn-gold\" type=\"button\" id=\"payButton\" '+(!state.verified?'disabled':'')+'>Оплатить '+money(checkoutTotal())+' →</button><p class=\"hint\" style=\"text-align:center\">Подтвердите платёж в банке и вернитесь к заказу, чтобы увидеть результат.</p><details class=\"hint\" style=\"margin-top:8px\"><summary style=\"cursor:pointer;min-height:44px;padding:12px 0\">Экстренная оплата при сбое</summary><p>Только если прежний платёж не начат или точно отменён. Скидки и бонусы могут не учитываться.</p><a href=\"https://pay.хвостмаркет.рф/\" rel=\"noreferrer\" onclick=\"return allowMiniEmergency(event)\" style=\"display:block;width:fit-content;margin:10px auto 0;padding:10px 8px;min-height:44px;font-size:13px;font-weight:500;color:#76511f;text-decoration:underline;text-align:center\">Открыть резервный магазин</a></details><div class=\"secure\">🔒 ЮKassa · СБП и банковские карты</div><p class=\"hint\" style=\"text-align:center\">Если оплата уже начата, сначала проверьте статус этого же заказа. Если Telegram без VPN недоступен, продолжите оплату в обычном браузере.</p>'+(!state.verified?'<p class=\"hint\" style=\"text-align:center\">Оплата доступна после запуска через подключённого Telegram-бота. Сейчас открыт режим просмотра.</p>':'')+'</div>'}\n",
    "function renderCheckout(){var point=currentPoint();if(!point||!state.cart.length){setView('cart');return}el('checkoutPage').innerHTML='<div class=\"hm-checkout-progress\" data-hm-stage=\"form\"><div class=\"hm-checkout-caption\">Шаг 1 из 3 · Оформление</div><ol class=\"hm-checkout-list\" role=\"list\" aria-label=\"Этапы покупки\"><li class=\"hm-step-current\" aria-current=\"step\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">1</span><span>Оформление</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">2</span><span>Оплата</span></li><li class=\"hm-step-future\"><span class=\"hm-checkout-dot\" aria-hidden=\"true\">3</span><span>Подтверждение</span></li></ol></div>'+'<h1 class=\"page-title\">Оформление заказа</h1><div class=\"block\"><div class=\"checkout-point\">📍 '+esc(point.name)+'<small>'+esc(point.addr||'Самовывоз после оплаты')+'</small></div><label class=\"form-label\" for=\"buyerName\">Как к вам обращаться?</label><input id=\"buyerName\" class=\"form-field\" autocomplete=\"given-name\" placeholder=\"Ваше имя\" maxlength=\"100\" value=\"'+esc(state.name)+'\"><label class=\"form-label\" for=\"buyerPhone\">Номер телефона *</label><input id=\"buyerPhone\" class=\"form-field\" type=\"tel\" inputmode=\"tel\" autocomplete=\"tel\" placeholder=\"+7 999 123-45-67\" value=\"'+esc(state.phone)+'\"><p class=\"hint\">Телефон нужен для оформления покупки. Telegram не передаёт его автоматически.</p><label class=\"form-label\" for=\"advisorSelect\">Кто помог выбрать товар? *</label><select id=\"advisorSelect\" class=\"form-field\"><option value=\"\">— Выберите —</option>'+state.partners.map(function(p){return '<option value=\"'+esc(p.id)+'\" '+(String(p.id)===state.advisor?'selected':'')+'>'+esc(p.full_name)+'</option>'}).join('')+'<option value=\"self\" '+(state.advisor==='self'?'selected':'')+'>Выбрал всё сам</option></select><label class=\"form-label\" for=\"promoInput\">Промокод (если есть)</label><div style=\"display:flex;gap:8px\"><input id=\"promoInput\" class=\"form-field\" placeholder=\"Введите промокод\" value=\"'+esc(state.promo)+'\"><button type=\"button\" id=\"promoApply\" class=\"btn btn-light\" style=\"width:auto\">Применить</button></div><div id=\"promoMessage\">'+(state.promoValid?'<div class=\"ok\">'+(state.promoInfo?.personal?'Скидка «Для своих» применена автоматически: ':'Промокод применён: скидка ')+esc(state.promoInfo&&state.promoInfo.discount_percent||window.HvostFirstPurchasePromo.percent(undefined,state.promo))+'% на товары. '+esc(window.HvostFirstPurchasePromo.notice(state.promoInfo?.personal?'SVOI15':state.promo))+'</div>':'')+'</div><p id=\"promoPolicyNote\" class=\"hint\" style=\"color:#775000\">'+esc(state.promoValid?window.HvostFirstPurchasePromo.notice(state.promoInfo?.personal?'SVOI15':state.promo):window.HvostFirstPurchasePromo.checkoutNotice())+'</p></div><div class=\"block\"><div class=\"total-row\"><span>Товары</span><strong>'+money(subtotal())+'</strong></div><div id=\"promoTotalRow\">'+miniPromoTotalMarkup()+'</div>'+'<div class=\"total-row\" style=\"border-top:1px solid var(--line);padding-top:12px\"><span>К оплате</span><b id=\"checkoutAmount\">'+money(checkoutTotal())+'</b></div><div id=\"checkoutError\" class=\"error hide\"></div><p class=\"checkout-vpn-notice\" style=\"background:#FFF4D6;color:#704600;border:1px solid #E8C379;border-radius:12px;padding:12px 14px;margin:12px 0;font-size:18px;font-weight:750;line-height:1.4;text-align:center;\">⚠️ Если оплата не проходит, отключите VPN и попробуйте ещё раз.</p><button class=\"btn btn-gold\" type=\"button\" id=\"payButton\" '+(!state.verified?'disabled':'')+'>Оплатить '+money(checkoutTotal())+' →</button><p class=\"hint\" style=\"text-align:center\">Подтвердите платёж в банке и вернитесь к заказу, чтобы увидеть результат.</p><details class=\"hint\" style=\"margin-top:8px\"><summary style=\"cursor:pointer;min-height:44px;padding:12px 0\">Экстренная оплата при сбое</summary><p>Только если прежний платёж не начат или точно отменён. Скидки и бонусы могут не учитываться.</p><a href=\"https://pay.хвостмаркет.рф/\" rel=\"noreferrer\" onclick=\"return allowMiniEmergency(event)\" style=\"display:block;width:fit-content;margin:10px auto 0;padding:10px 8px;min-height:44px;font-size:13px;font-weight:500;color:#76511f;text-decoration:underline;text-align:center\">Открыть резервный магазин</a></details><div class=\"secure\">🔒 ЮKassa · СБП и банковские карты</div><p class=\"hint\" style=\"text-align:center\">Если оплата уже начата, сначала проверьте статус этого же заказа. Если Telegram без VPN недоступен, продолжите оплату в обычном браузере.</p>'+(!state.verified?'<p class=\"hint\" style=\"text-align:center\">Оплата доступна после запуска через подключённого Telegram-бота. Сейчас открыт режим просмотра.</p>':'')+'</div>'}\n"
  ],
  [
    "  msg.textContent=state.promoInfo?.reward?'✓ Выбрано вознаграждение по тарифу, без скидки':state.promoValid?(state.promoInfo?.personal?'✓ Скидка «Для своих» применена автоматически −15%':'✓ Промокод применён: скидка '+state.promoInfo.discount_percent+'%'):'';\n",
    "  msg.textContent=state.promoValid?(state.promoInfo?.personal?'✓ Скидка «Для своих» применена автоматически −15%':'✓ Промокод применён: скидка '+state.promoInfo.discount_percent+'%'):'';\n"
  ],
  [
    "  note.textContent=state.promoInfo?.reward?state.promoInfo.notice:state.promoValid?display.notice(state.promoInfo?.personal?'SVOI15':state.promo):display.checkoutNotice();\n",
    "  note.textContent=state.promoValid?display.notice(state.promoInfo?.personal?'SVOI15':state.promo):display.checkoutNotice();\n"
  ],
  [
    "  var code=state.promo,phone=cleanPhone(state.phone),pointId=state.pointId,sequence=++miniPromoSequence,advisor=state.advisor,benefit=el('miniPartnerBenefit')?.value||'';\n",
    "  var code=state.promo,phone=cleanPhone(state.phone),pointId=state.pointId,sequence=++miniPromoSequence;\n"
  ],
  [
    "    el('promoInput')===input&&el('buyerPhone')===phoneInput&&input.value.trim()===code&&cleanPhone(phoneInput.value)===phone&&el('advisorSelect').value===advisor&&(el('miniPartnerBenefit')?.value||'')===benefit;}\n",
    "    el('promoInput')===input&&el('buyerPhone')===phoneInput&&input.value.trim()===code&&cleanPhone(phoneInput.value)===phone;}\n"
  ],
  [
    "    var result=await api('/api/personal-promo/validate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code,phone,point_id:pointId,...(/^\\d+$/.test(advisor)?{partner_id:Number(advisor)}:{}),...(benefit==='reward'?{benefit}:{})})});\n",
    "    var result=await api('/api/personal-promo/validate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code,phone,point_id:pointId})});\n"
  ],
  [
    "    var wrap=el('miniPartnerBenefitWrap');if(wrap)wrap.hidden=result.reward_available!==true;\n    var rewardConfirmed=benefit==='reward'&&result.valid===true&&result.reward===true&&result.reward_available===true;\n    if(benefit==='reward'&&!rewardConfirmed){state.promoValid=false;state.promoInfo=null;state.promoKey='';if(wrap)wrap.hidden=false;updateMiniDiscount();el('promoMessage').textContent=result.error||'Не удалось подтвердить выбор вознаграждения';return false;}\n    state.promoValid=!!result.valid&&!result.reward;state.promoInfo=result.valid?result:null;state.promoKey=result.valid?promoKey():'';\n",
    "    state.promoValid=!!result.valid;state.promoInfo=result.valid?result:null;state.promoKey=result.valid?promoKey():'';\n"
  ],
  [
    "    if(result.valid&&showEmptyError)toast(rewardConfirmed?'Выбрано вознаграждение':result.personal?'Скидка «Для своих» применена':'Промокод применён');\n",
    "    if(result.valid&&showEmptyError)toast(result.personal?'Скидка «Для своих» применена':'Промокод применён');\n"
  ],
  [
    "async function payImpl(){var androidHosted=window.HvostAndroidPayment?.hosted()===true;if(state.paymentUncertain&&state.pendingCode){showResult('pending',state.pendingCode);return}if(!state.verified){toast('Откройте приложение через Telegram-бота');return}if(!currentPoint()||!state.cart.length)return;state.name=el('buyerName').value.trim();state.phone=el('buyerPhone').value;state.advisor=el('advisorSelect').value;state.promo=el('promoInput').value.trim();var phone=cleanPhone(state.phone);if(!phone){showCheckoutError('Введите корректный номер мобильного телефона');return}if(!state.advisor){showCheckoutError('Укажите, кто помог выбрать товар, или «Выбрал всё сам»');return}if(state.promo&&state.promoValid&&state.promoInfo&&state.promoInfo.discount_percent!==window.HvostFirstPurchasePromo.percent(undefined,state.promo)){await applyPromo();showCheckoutError('Условия промокода изменились. Проверьте пересчитанную сумму и подтвердите оплату повторно.');return}var benefit=el('miniPartnerBenefit')?.value||'',benefitWasVisible=el('miniPartnerBenefitWrap')?.hidden===false,confirmedAdvisor=state.advisor,confirmedPoint=state.pointId,confirmedPhone=phone;var previousTotal=checkoutTotal();var previousPersonal=!!(state.promoValid&&state.promoInfo?.personal);if(!await applyPromo(false)){showCheckoutError('Не удалось проверить скидку. Повторите попытку.');return}if(!benefitWasVisible&&el('miniPartnerBenefitWrap')?.hidden===false){showCheckoutError('Выберите скидку или вознаграждение и подтвердите оплату.');return}if(previousTotal!==checkoutTotal()||previousPersonal!==!!(state.promoValid&&state.promoInfo?.personal)){showCheckoutError('Скидка обновилась. Проверьте сумму и подтвердите оплату повторно.');return}\n",
    "async function payImpl(){var androidHosted=window.HvostAndroidPayment?.hosted()===true;if(state.paymentUncertain&&state.pendingCode){showResult('pending',state.pendingCode);return}if(!state.verified){toast('Откройте приложение через Telegram-бота');return}if(!currentPoint()||!state.cart.length)return;state.name=el('buyerName').value.trim();state.phone=el('buyerPhone').value;state.advisor=el('advisorSelect').value;state.promo=el('promoInput').value.trim();var phone=cleanPhone(state.phone);if(!phone){showCheckoutError('Введите корректный номер мобильного телефона');return}if(!state.advisor){showCheckoutError('Укажите, кто помог выбрать товар, или «Выбрал всё сам»');return}if(state.promo&&state.promoValid&&state.promoInfo&&state.promoInfo.discount_percent!==window.HvostFirstPurchasePromo.percent(undefined,state.promo)){await applyPromo();showCheckoutError('Условия промокода изменились. Проверьте пересчитанную сумму и подтвердите оплату повторно.');return}var previousTotal=checkoutTotal();var previousPersonal=!!(state.promoValid&&state.promoInfo?.personal);if(!await applyPromo(false)){showCheckoutError('Не удалось проверить скидку. Повторите попытку.');return}if(previousTotal!==checkoutTotal()||previousPersonal!==!!(state.promoValid&&state.promoInfo?.personal)){showCheckoutError('Скидка обновилась. Проверьте сумму и подтвердите оплату повторно.');return}\n"
  ],
  [
    "try{if(!await reloadStock()){showCheckoutError('Цена или доступность товара в каталоге изменилась. Проверьте корзину.');button.disabled=false;button.textContent='Проверить заказ';return}if(state.view!=='checkout'||state.pointId!==confirmedPoint||el('advisorSelect').value!==confirmedAdvisor||cleanPhone(el('buyerPhone').value)!==confirmedPhone||(el('miniPartnerBenefit')?.value||'')!==benefit||checkoutTotal()!==previousTotal){showCheckoutError('Данные заказа изменились. Проверьте сумму и подтвердите оплату.');button.disabled=false;button.textContent='Проверить заказ';return}button.textContent='Создаём платёж…';var orderCode=androidHosted?window.HvostAndroidPayment.newCode('TMA'):'TMA-'+Date.now()+'-'+Math.random().toString(36).slice(2,7);var point=currentPoint();var paymentBody={orderId:orderCode,amount:checkoutTotal(),method:'yookassa',customerPhone:phone,customerEmail:state.email||null,customerName:state.name||state.user&&state.user.first_name||'Клиент',customerLname:'',pickupPoint:point.name+(point.addr?' — '+point.addr:''),pointId:point.id,partnerId:state.advisor==='self'?null:Number(state.advisor),advisorSelection:state.advisor==='self'?'self':null,comment:null,bonesUsed:0,fulfillmentType:'pickup',deliveryAddress:null,cityId:null,referralCode:null,promoCode:state.promoValid&&!state.promoInfo?.personal?state.promo.trim().toUpperCase():null,...(benefit==='reward'?{personalBenefit:'reward'}:{}),confirmationMode:'redirect',returnPath:'/miniapp.html',cartItems:state.cart.map(function(i){return {variantId:i.variantId,qty:i.qty}})};if(androidHosted)window.HvostAndroidPayment.remember(orderCode,'miniapp',paymentBody);state.pendingCode=orderCode;state.pendingPublicNumber=null;paymentRequestStarted=true;var data;for(var round=0;round<4;round++){try{data=await api('/api/create-payment',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(paymentBody)});break}catch(error){if(error.code!=='STOCK_CONFIRMATION_REQUIRED'||round===3)throw error;var next=await window.HvostPhysicalStock.resolve({code:error.code,details:error.details},paymentBody);if(!next){if(androidHosted)window.HvostAndroidPayment.clear(orderCode);state.pendingCode='';state.paymentUncertain=false;setView('cart');return;}paymentBody=next;if(androidHosted)window.HvostAndroidPayment.remember(orderCode,'miniapp',paymentBody);}}if(androidHosted)window.HvostAndroidPayment.note?.(orderCode,data);state.pendingPublicNumber=data.display_number||null;state.paymentUncertain=false;if(data.demo){showResult('paid',orderCode,data.display_number,false,true);return}if(androidHosted){state.paymentUncertain=true;showResult('pending',orderCode,data.display_number,false,false,data.confirmation_url?'pay':'unknown');return;}if(data.status==='initializing'||data.paid===true){state.paymentUncertain=data.paid!==true;showResult(data.paid===true?'paid':'pending',orderCode,data.display_number);return;}if(!data.confirmation_url||!/^https:\\/\\//i.test(data.confirmation_url))throw new Error('Платёж создан, но ссылка ЮKassa отсутствует. Обратитесь в поддержку с номером '+orderCode);window.location.assign(data.confirmation_url)}catch(e){if(paymentRequestStarted&&e&&['timeout','network','offline','server'].includes(e.code)&&state.pendingCode){state.paymentUncertain=true;showResult('pending',state.pendingCode);toast('Связь прервалась. Проверьте статус заказа перед новой оплатой.');return}if(androidHosted&&state.pendingCode&&['PAYMENT_RETRY_MISMATCH','PAYMENT_RETRY_REQUIRED','RESERVATION_CLOSED'].includes(e.code)){state.paymentUncertain=true;showResult('pending',state.pendingCode);return;}if(androidHosted&&state.pendingCode)window.HvostAndroidPayment.clear(state.pendingCode);state.pendingCode='';showCheckoutError(e.message);button.disabled=false;button.textContent='Повторить оплату · '+money(checkoutTotal())}}\n",
    "try{if(!await reloadStock()){showCheckoutError('Цена или доступность товара в каталоге изменилась. Проверьте корзину.');button.disabled=false;button.textContent='Проверить заказ';return}button.textContent='Создаём платёж…';var orderCode=androidHosted?window.HvostAndroidPayment.newCode('TMA'):'TMA-'+Date.now()+'-'+Math.random().toString(36).slice(2,7);var point=currentPoint();var paymentBody={orderId:orderCode,amount:checkoutTotal(),method:'yookassa',customerPhone:phone,customerEmail:state.email||null,customerName:state.name||state.user&&state.user.first_name||'Клиент',customerLname:'',pickupPoint:point.name+(point.addr?' — '+point.addr:''),pointId:point.id,partnerId:state.advisor==='self'?null:Number(state.advisor),advisorSelection:state.advisor==='self'?'self':null,comment:null,bonesUsed:0,fulfillmentType:'pickup',deliveryAddress:null,cityId:null,referralCode:null,promoCode:state.promoValid&&!state.promoInfo?.personal?state.promo.trim().toUpperCase():null,confirmationMode:'redirect',returnPath:'/miniapp.html',cartItems:state.cart.map(function(i){return {variantId:i.variantId,qty:i.qty}})};if(androidHosted)window.HvostAndroidPayment.remember(orderCode,'miniapp',paymentBody);state.pendingCode=orderCode;state.pendingPublicNumber=null;paymentRequestStarted=true;var data;for(var round=0;round<4;round++){try{data=await api('/api/create-payment',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(paymentBody)});break}catch(error){if(error.code!=='STOCK_CONFIRMATION_REQUIRED'||round===3)throw error;var next=await window.HvostPhysicalStock.resolve({code:error.code,details:error.details},paymentBody);if(!next){if(androidHosted)window.HvostAndroidPayment.clear(orderCode);state.pendingCode='';state.paymentUncertain=false;setView('cart');return;}paymentBody=next;if(androidHosted)window.HvostAndroidPayment.remember(orderCode,'miniapp',paymentBody);}}if(androidHosted)window.HvostAndroidPayment.note?.(orderCode,data);state.pendingPublicNumber=data.display_number||null;state.paymentUncertain=false;if(data.demo){showResult('paid',orderCode,data.display_number,false,true);return}if(androidHosted){state.paymentUncertain=true;showResult('pending',orderCode,data.display_number,false,false,data.confirmation_url?'pay':'unknown');return;}if(data.status==='initializing'||data.paid===true){state.paymentUncertain=data.paid!==true;showResult(data.paid===true?'paid':'pending',orderCode,data.display_number);return;}if(!data.confirmation_url||!/^https:\\/\\//i.test(data.confirmation_url))throw new Error('Платёж создан, но ссылка ЮKassa отсутствует. Обратитесь в поддержку с номером '+orderCode);window.location.assign(data.confirmation_url)}catch(e){if(paymentRequestStarted&&e&&['timeout','network','offline','server'].includes(e.code)&&state.pendingCode){state.paymentUncertain=true;showResult('pending',state.pendingCode);toast('Связь прервалась. Проверьте статус заказа перед новой оплатой.');return}if(androidHosted&&state.pendingCode&&['PAYMENT_RETRY_MISMATCH','PAYMENT_RETRY_REQUIRED','RESERVATION_CLOSED'].includes(e.code)){state.paymentUncertain=true;showResult('pending',state.pendingCode);return;}if(androidHosted&&state.pendingCode)window.HvostAndroidPayment.clear(state.pendingCode);state.pendingCode='';showCheckoutError(e.message);button.disabled=false;button.textContent='Повторить оплату · '+money(checkoutTotal())}}\n"
  ],
  [
    "document.addEventListener('input',function(e){if(e.target.id==='buyerName')state.name=e.target.value;if(e.target.id==='buyerPhone'||e.target.id==='promoInput'){if(e.target.id==='buyerPhone')state.phone=e.target.value;else state.promo=e.target.value;var benefit=el('miniPartnerBenefit'),wrap=el('miniPartnerBenefitWrap');if(benefit)benefit.value='';if(wrap)wrap.hidden=true;miniPromoSequence++;state.promoValid=false;state.promoInfo=null;state.promoKey='';updateMiniDiscount();}});\n",
    "document.addEventListener('input',function(e){if(e.target.id==='buyerName')state.name=e.target.value;if(e.target.id==='buyerPhone'||e.target.id==='promoInput'){if(e.target.id==='buyerPhone')state.phone=e.target.value;else state.promo=e.target.value;miniPromoSequence++;state.promoValid=false;state.promoInfo=null;state.promoKey='';updateMiniDiscount();}});\n"
  ],
  [
    "document.addEventListener('change',function(e){if(e.target.id==='advisorSelect'){state.advisor=e.target.value;var benefit=el('miniPartnerBenefit'),wrap=el('miniPartnerBenefitWrap');if(benefit)benefit.value='';if(wrap)wrap.hidden=true;miniPromoSequence++;state.promoValid=false;state.promoInfo=null;state.promoKey='';updateMiniDiscount();void applyPromo(false);}if(e.target.id==='miniPartnerBenefit'){if(e.target.value==='reward')el('promoInput').value='';void applyPromo(false);}});\n",
    "document.addEventListener('change',function(e){if(e.target.id==='advisorSelect')state.advisor=e.target.value});\n"
  ]
];
function undoPartnerBenefit(source){
 for(const [after,before] of PARTNER_BENEFIT_TG_HUNKS){
  assert.equal(source.split(after).length,2,'Exact partner-benefit checkout hunk');
  source=source.replace(after,()=>before);
 }
 assert.equal(gitBlob(source),'5d511f94c5539861b214375c6db2e141ea926553','Restore exact three-step Telegram shell');
 return source;
}
function undoCheckoutProgress(source){
  for(const [after,before] of CHECKOUT_PROGRESS_TG_HUNKS){
    assert.equal(source.split(after).length,2,'Exactly one reviewed checkout-progress hunk: '+after.slice(0,100));
    source=source.replace(after,()=>before);
  }
  assert.equal(gitBlob(source),'90f1065baec4f2ee526a4f782b5b2eaee33763d8','Restore exact pre-progress Telegram shell');
  return source;
}
test('Telegram uses November 27 pre-optimization shell with isolated scripts and the manual bonus addition',()=>{
  const currentHtml=undoPhoneDiscount(undoCheckoutProgress(undoPartnerBenefit(fs.readFileSync(path.join(root,'miniapp.html'),'utf8'))),'public/miniapp.html');
  assert.match(currentHtml,/src="\/payout-mode\.js\?v=20261220"/);
  assert.match(currentHtml,/src="\/point-receipts\.js\?v=1"/);
  assert.match(currentHtml,/src="\/telegram-20261127\/miniapp-work\.js\?v=point-receipts-20261225"/);
  // Reverse exactly the reviewed personal-promo checkout hunks, preserving the historical shell hash.
  const personalPromoHunks=[
  [
    "/first-purchase-promo-display.js?v=20261225-svoi15",
    "/first-purchase-promo-display.js?v=20261124-4"
  ],
  [
    "var result=window.HvostFirstPurchasePromo.isPersonalCode?.(state.promo)?await api('/api/personal-promo/validate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:state.promo,phone:phone})}):await api('/api/first-purchase-promo/validate?code='+encodeURIComponent(state.promo)+'&phone='+encodeURIComponent(phone)+'&point_id='+encodeURIComponent(state.pointId));",
    "var result=await api('/api/first-purchase-promo/validate?code='+encodeURIComponent(state.promo)+'&phone='+encodeURIComponent(phone)+'&point_id='+encodeURIComponent(state.pointId));"
  ],
  [
    "if(!state.promoValid||state.promoKey!==promoKey()||window.HvostFirstPurchasePromo.isPersonalCode?.(state.promo)){var ok=await applyPromo();",
    "if(!state.promoValid||state.promoKey!==promoKey()){var ok=await applyPromo();"
  ]
];
  let promoBaseline=currentHtml;
  for(const [after,before] of personalPromoHunks){
    assert.equal(promoBaseline.split(after).length,2,'Exactly one reviewed personal promo hunk');
    promoBaseline=promoBaseline.replace(after,()=>before);
  }
  const html=undoPayoutMode(undoReceiptChanges(promoBaseline,RECEIPT_TG_SHELL),PAYOUT_MODE_TG_SHELL);
  assert.match(html,/src="\/telegram-20261127\/miniapp-work\.js\?v=manual-bonus-20261205-stock-20261215"/);
  assert.match(html,/src="\/telegram-20261127\/partner-network-map\.js\?v=10"/);
  assert.match(html,/src="\/telegram-20261127\/miniapp-network-map\.js\?v=1"/);
  assert.doesNotMatch(html,/data-hm-lazy=|miniapp-module-loader\.js/);
  assert.match(html,/src="\/manual-bonus-admin\.js\?v=20261205"/);
  // Undo the five exact reviewed payment-retry changes first. Keep the
  // original Telegram shell hash and all unrelated rollback checks intact.
  // Undo the five exact notice-only changes before checking the immutable shell.
  // Undo the three exact saved-orders presentation/metadata changes.
  let savedOrdersBaseline=html;
  for(const [after,before] of [
  [
    "android-payment.js?v=20261224-delete-orders",
    "android-payment.js?v=20261220-retry"
  ],
  [
    "if(androidHosted)window.HvostAndroidPayment.note?.(orderCode,data);state.pendingPublicNumber=data.display_number||null;state.paymentUncertain=false;",
    "state.pendingPublicNumber=data.display_number||null;state.paymentUncertain=false;"
  ],
  [
    "    </button>\n    <button type=\"button\" data-hm-pending-orders hidden aria-haspopup=\"dialog\" style=\"display:none;align-items:center;justify-content:center;gap:8px;width:100%;margin:12px 0;padding:14px;border:1px solid #E8C379;border-radius:12px;background:#FFF4D6;color:#704600;font:700 16px system-ui;cursor:pointer\">🧾 Неоплаченные заказы <span data-hm-pending-count style=\"display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 4px;background:white;color:#744600;border-radius:12px;font-size:12px;font-weight:800\">0</span></button>\n  </header>",
    "    </button>\n  </header>"
  ]
]){
    assert.equal(savedOrdersBaseline.split(after).length,2,'Exactly one reviewed saved-orders change expected');
    savedOrdersBaseline=savedOrdersBaseline.replace(after,()=>before);
  }
  let noticeBaseline=savedOrdersBaseline;
  for(const [after,before] of [
  [
    "<div id=\"checkoutError\" class=\"error hide\"></div><p class=\"checkout-vpn-notice\" style=\"background:#FFF4D6;color:#704600;border:1px solid #E8C379;border-radius:12px;padding:12px 14px;margin:12px 0;font-size:18px;font-weight:750;line-height:1.4;text-align:center;\">⚠️ Если оплата не проходит, отключите VPN и попробуйте ещё раз.</p><button class=\"btn btn-gold\"",
    "<div id=\"checkoutError\" class=\"error hide\"></div><button class=\"btn btn-gold\""
  ],
  [
    "Если оплата уже начата",
    "При сбое оплаты проверьте интернет. Если включён VPN, попробуйте временно отключить его, если это безопасно, или сменить сеть. Если оплата уже начата"
  ],
  [
    "Связь прервалась. Проверьте статус заказа перед новой оплатой.",
    "Связь прервалась. Проверьте статус заказа перед новой оплатой. Если включён VPN, попробуйте временно отключить его, если это безопасно, или сменить сеть."
  ],
  [
    "Если создание платежа прервалось, не нажимайте оплату повторно: сначала проверьте статус этого заказа.",
    "Если создание платежа прервалось, не нажимайте оплату повторно: сначала проверьте статус этого заказа. Если включён VPN, попробуйте временно отключить его, если это безопасно, или сменить сеть."
  ],
  [
    "+'</div>'+(!paid?'<p class=\"checkout-vpn-notice\" style=\"background:#FFF4D6;color:#704600;border:1px solid #E8C379;border-radius:12px;padding:12px 14px;margin:12px 0;font-size:18px;font-weight:750;line-height:1.4;text-align:center;\">⚠️ Если оплата не проходит, отключите VPN и попробуйте ещё раз.</p>':'')+action+'</div>';",
    "+'</div>'+action+'</div>';"
  ]
]){
    assert.equal(noticeBaseline.split(after).length,2,'Exactly one reviewed VPN notice change expected');
    noticeBaseline=noticeBaseline.replace(after,()=>before);
  }
  let retryBaseline=noticeBaseline;
  for(const [after,before] of [
  [
    "<script src=\"/android-payment.js?v=20261220-retry\"></script>",
    "<script src=\"/android-payment.js?v=20261214-hosted\"></script>"
  ],
  [
    "function showResult(status,code,displayNumber,retryAvailable){",
    "function showResult(status,code,displayNumber){"
  ],
  [
    " if(paid||(failed&&!retryAvailable)){window.HvostAndroidPayment?.clear(code);state.paymentUncertain=false;if(paid)state.cart=[];}",
    " if(paid||failed){window.HvostAndroidPayment?.clear(code);state.paymentUncertain=false;if(paid)state.cart=[];}"
  ],
  [
    "   failed?((retryAvailable&&window.HvostAndroidPayment?.codeValid(code)?'<a class=\"btn btn-gold\" href=\"'+esc(window.HvostAndroidPayment.url(code))+'\">Повторить оплату</a>':'')+'<button class=\"btn btn-light\" type=\"button\" data-action=\"shop\">Вернуться в магазин</button>'):",
    "   failed?'<button class=\"btn btn-gold\" type=\"button\" data-action=\"shop\">Вернуться в магазин</button>':"
  ],
  [
    "async function checkPaymentReturn(code){if(!code||miniPaymentStatusRunning)return;miniPaymentStatusRunning=true;try{setView('result');el('resultPage').innerHTML='<div class=\"empty\" style=\"margin-top:40px\">⏳ Проверяем оплату…</div>';try{var d=await api('/api/order-payment-status/'+encodeURIComponent(code));if(d.retry_created&&window.HvostAndroidPayment?.codeValid(d.retry_order_code)){window.HvostAndroidPayment.followRetry(code,d.retry_order_code,d.return_path);return;}if(d.status==='canceled'||d.status==='cancelled')d.status='failed';state.paymentUncertain=!d.paid&&d.status!=='failed';state.pendingCode=state.paymentUncertain?code:'';showResult(d.paid?'paid':d.status==='failed'?'failed':'pending',code,d.display_number||null,!!window.HvostAndroidPayment?.codeValid(d.retry_order_code))}catch(e){state.pendingCode=code;state.paymentUncertain=true;showResult('pending',code);toast(e.message)}}finally{miniPaymentStatusRunning=false;}}",
    "async function checkPaymentReturn(code){if(!code||miniPaymentStatusRunning)return;miniPaymentStatusRunning=true;try{setView('result');el('resultPage').innerHTML='<div class=\"empty\" style=\"margin-top:40px\">⏳ Проверяем оплату…</div>';try{var d=await api('/api/order-payment-status/'+encodeURIComponent(code));if(d.status==='canceled'||d.status==='cancelled')d.status='failed';state.paymentUncertain=!d.paid&&d.status!=='failed';state.pendingCode=state.paymentUncertain?code:'';showResult(d.paid?'paid':d.status==='failed'?'failed':'pending',code,d.display_number||null)}catch(e){state.pendingCode=code;state.paymentUncertain=true;showResult('pending',code);toast(e.message)}}finally{miniPaymentStatusRunning=false;}}"
  ]
]){
    assert.equal(retryBaseline.split(after).length,2,'Exactly one reviewed payment-retry change expected');
    retryBaseline=retryBaseline.replace(after,()=>before);
  }
  // Allow only the four exact checkout changes; preserve every other byte.
  let vpnBaseline=retryBaseline.replace('manual-bonus-20261205-stock-20261215','manual-bonus-20261205');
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
  })){
    const bytes=fs.readFileSync(path.join(root,'telegram-20261127',name));
    assert.equal(gitBlob(name==='miniapp-work.js'?undoFullStock(undoPayoutMode(undoReceiptChanges(bytes.toString('utf8'),RECEIPT_TG_WORK),PAYOUT_MODE_WORK),true):bytes),sha);
  }
});
// The approved MAX founder feature has a small exact allowlist. Undo only
// these reviewed hunks before checking the previous immutable baseline.
// Telegram rollback hashes and all pre-existing MAX checks stay unchanged.
function undoMaxFounderChanges(source,changes){
  for(const [after,before] of changes){
    assert.equal(source.split(after).length,2,'Exactly one reviewed MAX founder change: '+after.slice(0,100));
    source=source.replace(after,()=>before);
  }
  return source;
}
const MAX_FOUNDER_SHELL_CHANGES=[
  [
    "<meta charset=\"UTF-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<meta name=\"theme-color\" content=\"#124D38\">\n<meta name=\"description\" content=\"ХвостМаркет в MAX: каталог, остатки и рабочие кабинеты грумеров, владельцев салонов, менеджеров, собственников ХвостМаркета и администраторов.\">\n<meta name=\"robots\" content=\"noindex,nofollow\">\n<title>ХвостМаркет · MAX</title>\n<link rel=\"icon\" href=\"/favicon.svg\" type=\"image/svg+xml\">",
    "<meta charset=\"UTF-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<meta name=\"theme-color\" content=\"#124D38\">\n<meta name=\"description\" content=\"ХвостМаркет в MAX: каталог, остатки и рабочие кабинеты грумеров, владельцев, менеджеров и администраторов.\">\n<meta name=\"robots\" content=\"noindex,nofollow\">\n<title>ХвостМаркет · MAX</title>\n<link rel=\"icon\" href=\"/favicon.svg\" type=\"image/svg+xml\">"
  ],
  [
    "<link rel=\"stylesheet\" href=\"/notification-settings.css\">\n<script>window.HvostMiniAppPlatform='max';</script>\n<script defer src=\"https://st.max.ru/js/max-web-app.js\"></script>\n<script defer src=\"/max-miniapp-identity.js?v=3\"></script>\n<script type=\"application/json\" data-hm-lazy=\"founder\" data-src=\"/miniapp-founder.js\"></script>\n<script type=\"application/json\" data-hm-lazy=\"max-rewards\" data-src=\"/max-admin-reward-reports.js?v=3\"></script>\n<script defer src=\"/miniapp-tasks.js?v=1\"></script>\n<script defer src=\"/miniapp-promos.js?v=1\"></script>",
    "<link rel=\"stylesheet\" href=\"/notification-settings.css\">\n<script>window.HvostMiniAppPlatform='max';</script>\n<script defer src=\"https://st.max.ru/js/max-web-app.js\"></script>\n<script defer src=\"/max-miniapp-identity.js?v=2\"></script>\n<script type=\"application/json\" data-hm-lazy=\"max-rewards\" data-src=\"/max-admin-reward-reports.js?v=3\"></script>\n<script defer src=\"/miniapp-tasks.js?v=1\"></script>\n<script defer src=\"/miniapp-promos.js?v=1\"></script>"
  ],
  [
    "<script defer src=\"/config.js\"></script>\n<script type=\"application/json\" data-hm-lazy=\"network-map\" data-src=\"/partner-network-map.js?v=10\"></script>\n<script defer src=\"/miniapp-module-loader.js\"></script>\n <script defer src=\"/miniapp-work.js?v=max-founder-20261217\"></script>\n<script defer src=\"/max-miniapp.js?v=20261212-vpn\"></script>\n</head>\n<body>",
    "<script defer src=\"/config.js\"></script>\n<script type=\"application/json\" data-hm-lazy=\"network-map\" data-src=\"/partner-network-map.js?v=10\"></script>\n<script defer src=\"/miniapp-module-loader.js\"></script>\n <script defer src=\"/miniapp-work.js?v=manual-bonus-20261205-perf-20261209-summary\"></script>\n<script defer src=\"/max-miniapp.js?v=20261212-vpn\"></script>\n</head>\n<body>"
  ]
];
const MAX_FOUNDER_WORK_CHANGES=[
  [
    "    if (!phoneStatus().verified) return renderAll();\n    if (!activeRole) return renderAll();\n    var c = CONFIG[activeRole];\n    if(isMaxMiniApp&&activeRole==='founder'){\n      root.innerHTML=back()+heading(c.icon+' '+c.title,'Вход только через подтверждённый аккаунт MAX.')+\n        phoneBanner()+(error?problem(error):'')+\n        (phoneRoleAvailable('founder')?'<button type=\"button\" class=\"work-primary\" data-work-action=\"role\" data-work-role=\"founder\">Войти через MAX →</button>':'')+\n        note('Если номер или привязка изменились, обратитесь к супер-администратору.');\n      return;\n    }\n    root.innerHTML = back() + heading(c.icon + ' Кабинет: ' + c.title, 'Вход по подтверждённому ' + platformLabel + ' или по логину и паролю сайта.') +\n      (identity ? phoneBanner() : '') +\n      (activeRole === 'founder' && phoneStatus().verified && !phoneRoleAvailable('founder') ? '<div class=\"work-surface\"><h2>👑 Доступ собственника ещё не подключён</h2><p class=\"work-note\">Номер Telegram подтверждён, но учётная запись собственника пока не активирована. Активировать её может только супер-администратор.</p><button type=\"button\" class=\"work-secondary\" data-work-action=\"owner-setup\">Перейти к настройкам через администратора →</button></div>' : '') +",
    "    if (!phoneStatus().verified) return renderAll();\n    if (!activeRole) return renderAll();\n    var c = CONFIG[activeRole];\n    root.innerHTML = back() + heading(c.icon + ' Кабинет: ' + c.title, 'Вход по подтверждённому ' + platformLabel + ' или по логину и паролю сайта.') +\n      (identity ? phoneBanner() : '') +\n      (activeRole === 'founder' && phoneStatus().verified && !phoneRoleAvailable('founder') ? '<div class=\"work-surface\"><h2>👑 Доступ собственника ещё не подключён</h2><p class=\"work-note\">Номер Telegram подтверждён, но учётная запись собственника пока не активирована. Активировать её может только супер-администратор.</p><button type=\"button\" class=\"work-secondary\" data-work-action=\"owner-setup\">Перейти к настройкам через администратора →</button></div>' : '') +"
  ],
  [
    "    saveRole(role);\n    var mySerial = ++serial;\n    var token = getToken(role);\n    // Always obtain a fresh MAX founder session for the current signed user.\n    // Never use another founder's remembered or Telegram/website token.\n    if(isMaxMiniApp&&role==='founder'){\n      clearToken(role);\n      renderLoading('Подтверждаем кабинет собственника через MAX…');\n      try{\n        var founderSession=await identity.session('founder');\n        if(mySerial!==serial||activeRole!==role||!phoneRoleAvailable(role))return;\n        if(!founderSession||!founderSession.token)throw new Error('Сессия собственника не получена.');\n        token=founderSession.token;\n        setToken(role,token);\n      }catch(err){\n        if(mySerial===serial&&activeRole===role)renderLogin(err.message);\n        return;\n      }\n    }\n    if (!token) {\n      if (identity && phoneRoleAvailable(role)) {\n        renderLoading('Подтверждаем кабинет по номеру ' + platformLabel + '…');",
    "    saveRole(role);\n    var mySerial = ++serial;\n    var token = getToken(role);\n    if (!token) {\n      if (identity && phoneRoleAvailable(role)) {\n        renderLoading('Подтверждаем кабинет по номеру ' + platformLabel + '…');"
  ],
  [
    "  async function login() {\n    var role = activeRole;\n    if (!role || !CONFIG[role]) return;\n    if(isMaxMiniApp&&role==='founder')return chooseRole(role);\n    var username = document.getElementById('workLogin').value.trim();\n    var password = document.getElementById('workPassword').value;\n    if (!username || !password) { renderLogin('Введите логин и пароль.'); return; }",
    "  async function login() {\n    var role = activeRole;\n    if (!role || !CONFIG[role]) return;\n    var username = document.getElementById('workLogin').value.trim();\n    var password = document.getElementById('workPassword').value;\n    if (!username || !password) { renderLogin('Введите логин и пароль.'); return; }"
  ],
  [
    "        e.target && e.target.id === 'workAdminPersonPoint') updateAdminOwnerGroomerChoices();\n  });\n  if (identity) identity.onChange(function(state) {\n    if (!state.verified || (activeRole === 'salon' && !state.combinedSalon) ||\n      (isMaxMiniApp&&activeRole==='founder'&&!phoneRoleAvailable('founder'))) return openAll();\n    if (!activeRole) return renderAll();\n    if (root.innerHTML.includes('workLoginForm') && state.verified &&\n        state.accounts.some(function(a) { return a.role === activeRole; })) {",
    "        e.target && e.target.id === 'workAdminPersonPoint') updateAdminOwnerGroomerChoices();\n  });\n  if (identity) identity.onChange(function(state) {\n    if (!state.verified || (activeRole === 'salon' && !state.combinedSalon)) return openAll();\n    if (!activeRole) return renderAll();\n    if (root.innerHTML.includes('workLoginForm') && state.verified &&\n        state.accounts.some(function(a) { return a.role === activeRole; })) {"
  ]
];

test('MAX continues loading current modules and lazy key stock; manual bonuses remain lazy',()=>{
  const saleQrMax=fs.readFileSync(path.join(root,'max-miniapp.html'),'utf8');
  assert.equal(saleQrMax.split("<script type=\"application/json\" data-hm-lazy=\"manager-sale-qr\" data-src=\"/manager-sale-qr.js?v=1\"></script>\n").length,2);
  assert.equal(saleQrMax.split('/miniapp-module-loader.js?v=manager-sale-qr-1').length,2);
  assert.equal(saleQrMax.split('/miniapp-work.js?v=manager-sale-qr-20261225').length,2);
  const liveMax=saleQrMax.replace("<script type=\"application/json\" data-hm-lazy=\"manager-sale-qr\" data-src=\"/manager-sale-qr.js?v=1\"></script>\n",'').replace('/miniapp-module-loader.js?v=manager-sale-qr-1','/miniapp-module-loader.js').replace('/miniapp-work.js?v=manager-sale-qr-20261225','/miniapp-work.js?v=personal-discounts-20261225');
  // Only the reviewed MAX report presentation/cache-bust changed to v26.
  assert.equal(liveMax.split('/max-admin-reward-reports.js?v=26').length,2);
  const currentHtml=undoPhoneDiscount(liveMax.replace('/max-admin-reward-reports.js?v=26','/max-admin-reward-reports.js?v=11'),'public/max-miniapp.html');
  assert.match(currentHtml,/src="\/payout-mode\.js\?v=20261220"/);
  assert.match(currentHtml,/src="\/point-receipts\.js\?v=1"/);
  assert.match(currentHtml,/src="\/miniapp-work\.js\?v=point-receipts-20261225"/);
  // Only the two MAX-only deposit asset versions are changed. Keep the
  // Telegram baseline and the rest of the MAX shell byte-for-byte protected.
  const depositBaseline=undoMaxFounderChanges(undoReceiptChanges(currentHtml,RECEIPT_MAX_SHELL),[
    ['/max-miniapp-identity.js?v=5','/max-miniapp-identity.js?v=3'],
    ['/max-admin-reward-reports.js?v=11','/max-admin-reward-reports.js?v=3'],
    ['/miniapp-work.js?v=settlement-20261224','/miniapp-work.js?v=payout-mode-20261220'],
  ]);
  const html=undoPayoutMode(depositBaseline,PAYOUT_MODE_MAX_SHELL);
  assert.doesNotMatch(html,/telegram-20261127|telegram-20261203/);
  assert.match(html,/miniapp-work\.js\?v=max-founder-20261217/);
  assert.match(html,/data-hm-lazy="founder"/);
  const oldShell=undoMaxFounderChanges(html,MAX_FOUNDER_SHELL_CHANGES);
  assert.match(oldShell,/miniapp-work\.js\?v=manual-bonus-20261205-perf-20261209-summary/);
  assert.equal(html.split('/max-miniapp.js?v=20261212-vpn').length,2);
  assert.equal(gitBlob(oldShell.replace('/max-miniapp.js?v=20261212-vpn','/max-miniapp.js?v=2').replace('manual-bonus-20261205-perf-20261209-summary','manual-bonus-20261205')),'cf97750b0c4d29675dda196687e29f10f19f5be3');
  assert.match(html,/data-hm-lazy="key-stock"/);
  assert.match(html,/data-hm-lazy="manual-bonuses"/);
  assert.match(html,/src="\/miniapp-work\.js/);
  // Only explicitly tested MAX optimizations may differ from the baseline.
  let saleQrWork=fs.readFileSync(path.join(root,'miniapp-work.js'),'utf8');
  for(const hunk of ["    if(isMaxMiniApp&&phoneRoleAvailable('manager'))html += surface('📱 QR-коды для продажи',\n      '<button class=\"work-primary\" type=\"button\" data-work-action=\"manager-sale-qr\">Показать QR товара</button>'+\n      '<p class=\"work-note\">Выберите свою точку и товар. Клиент сканирует код с экрана телефона.</p>');\n","    if (action === 'manager-sale-qr' && isMaxMiniApp && activeRole === 'manager' && phoneRoleAvailable('manager')) {\n      var qrToken=getToken('manager'),qrRequest=serial;\n      if(!qrToken||button.disabled)return;\n      button.disabled=true;\n      return (async function(){\n        try{\n          await ensureWorkModule('manager-sale-qr','HvostManagerSaleQr');\n          if(qrRequest!==serial||activeRole!=='manager'||!phoneRoleAvailable('manager')||getToken('manager')!==qrToken||!workStillVisible()||!root.contains(button))return;\n          var qrSerial=++serial;\n          root.innerHTML='<div id=\"workManagerSaleQr\"></div>';\n          var qrRoot=document.getElementById('workManagerSaleQr');\n          if(!qrRoot)return;\n          return await window.HvostManagerSaleQr.open({root:qrRoot,token:qrToken,\n            isValid:function(){return serial===qrSerial&&activeRole==='manager'&&phoneRoleAvailable('manager')&&getToken('manager')===qrToken&&document.getElementById('workManagerSaleQr')===qrRoot&&workStillVisible();},\n            onBack:function(){return chooseRole('manager');}});\n        }catch(error){if(qrRequest===serial&&root.contains(button))button.textContent='Не удалось загрузить QR. Повторить';}\n        finally{button.disabled=false;}\n      })();\n    }\n"]){
    assert.equal(saleQrWork.split(hunk).length,2,'Exactly one reviewed MAX sale QR hunk');
    saleQrWork=saleQrWork.replace(hunk,'');
  }
  const settlementWork=undoMaxFounderChanges(undoReceiptChanges(undoPhoneDiscount(saleQrWork,'public/miniapp-work.js'),RECEIPT_MAX_WORK),[
    ["      '<p class=\"work-note\">Ручные начисления грумерам и владельцам салонов, без создания заказа.</p>'+(isMaxMiniApp&&currentUser&&currentUser.role==='super'?'<button class=\"work-primary\" type=\"button\" data-work-action=\"max-settlements\">Центр расчётов →</button><p class=\"work-note\">Все начисления, рекомендации и оплата часов менеджеров.</p><button class=\"work-primary\" type=\"button\" data-work-action=\"max-deposits\">Депозиты и зачёт →</button><p class=\"work-note\">Авансы, задолженность и история расчётов по точкам.</p>':''));","      '<p class=\"work-note\">Ручные начисления грумерам и владельцам салонов, без создания заказа.</p>'+(isMaxMiniApp&&currentUser&&currentUser.role==='super'?'<button class=\"work-primary\" type=\"button\" data-work-action=\"max-deposits\">Депозиты и зачёт →</button><p class=\"work-note\">Авансы, задолженность и история расчётов по точкам.</p>':''));"],
    ["    if(action==='max-settlements'&&isMaxMiniApp&&adminRegisterAuthorized()&&currentUser.role==='super')\n      return openLazyAdminPanel(button,'max-rewards','HvostMaxRewardReports',function(token){\n        var request=serial;\n        return window.HvostMaxRewardReports.openSettlements({root,identity,token,isValid:function(){return request===serial&&adminRegisterAuthorized()&&currentUser.role==='super'&&getToken('admin')===token&&workStillVisible();},\n          onBack:function(){return chooseRole('admin');}});\n      });\n    if(action==='max-deposits'&&isMaxMiniApp&&adminRegisterAuthorized()&&currentUser.role==='super')","    if(action==='max-deposits'&&isMaxMiniApp&&adminRegisterAuthorized()&&currentUser.role==='super')"],
  ]);
  const depositWork=undoMaxFounderChanges(settlementWork,[
    ["    if(adminRegisterAuthorized())html += surface('💸 Вознаграждения',\n      '<button class=\"work-primary\" type=\"button\" data-work-action=\"admin-manual-bonus\">Начислить бонус от компании</button>'+\n      '<p class=\"work-note\">Ручные начисления грумерам и владельцам салонов, без создания заказа.</p>'+(isMaxMiniApp&&currentUser&&currentUser.role==='super'?'<button class=\"work-primary\" type=\"button\" data-work-action=\"max-deposits\">Депозиты и зачёт →</button><p class=\"work-note\">Авансы, задолженность и история расчётов по точкам.</p>':''));\n    if(isMaxMiniApp&&adminRegisterAuthorized())html += surface('💸 Отчёты вознаграждений',\n      '<button class=\"work-primary\" type=\"button\" data-work-action=\"max-reward-reports\">📄 Получить текстовую сводку в MAX</button>'+\n      '<p class=\"work-note\">Только в ваш личный чат с ботом. Пересылку партнёру выполняете самостоятельно.</p>');","    if(adminRegisterAuthorized())html += surface('💸 Вознаграждения',\n      '<button class=\"work-primary\" type=\"button\" data-work-action=\"admin-manual-bonus\">Начислить бонус от компании</button>'+\n      '<p class=\"work-note\">Ручные начисления грумерам и владельцам салонов, без создания заказа.</p>');\n    if(isMaxMiniApp&&adminRegisterAuthorized())html += surface('💸 Отчёты вознаграждений',\n      '<button class=\"work-primary\" type=\"button\" data-work-action=\"max-reward-reports\">📄 Получить PDF в MAX</button>'+\n      '<p class=\"work-note\">Только в ваш личный чат с ботом. Пересылку партнёру выполняете самостоятельно.</p>');"],
    ["    if(action==='max-deposits'&&isMaxMiniApp&&adminRegisterAuthorized()&&currentUser.role==='super')\n      return openLazyAdminPanel(button,'max-rewards','HvostMaxRewardReports',function(token){\n        var request=serial;\n        return window.HvostMaxRewardReports.openDeposits({root,identity,token,isValid:function(){return request===serial&&adminRegisterAuthorized()&&currentUser.role==='super'&&getToken('admin')===token&&workStillVisible();},\n          onBack:function(){return chooseRole('admin');}});\n      });\n    if(action==='max-reward-reports'&&isMaxMiniApp&&adminRegisterAuthorized())","    if(action==='max-reward-reports'&&isMaxMiniApp&&adminRegisterAuthorized())"],
  ]);
  const work=undoFullStock(undoMaxFounderChanges(undoPayoutMode(depositWork,PAYOUT_MODE_WORK),MAX_FOUNDER_WORK_CHANGES),false);
  const guard="      // A verified referrer has no salon or sales commission. Their dashboard\n      // already uses currentUser.referrals from the authenticated profile.\n      var urls=role==='partner'&&currentUser&&currentUser.partner_type==='referrer'?[]:endpoints[role];\n      var normalCalls=urls.map(function(url) { return fetchJSON(url, token); });";
  assert.ok(work.includes(guard));
  const stockNew="        // The server returns only the six requested pack types and authorized\n        // live points, with the same shared replenishment calculation.\n        var summary=await fetchJSON('/api/staff/key-treat-stock',token);\n        if(!current())return;\n        if(!Array.isArray(summary.rows)||!Array.isArray(summary.missing)||\n          !['need','needsPoints','outPoints'].every(function(key){return Number.isFinite(summary[key])&&summary[key]>=0;}))\n          throw new Error('Данные остатков пока недоступны. Обновите приложение.');\n";
  const stockOld="        var summary;\n        if(role==='manager'){\n          var stock=await fetchJSON('/api/managers/me/stock',token);\n          if(!current())return;\n          if(!Array.isArray(stock.points)||!Array.isArray(stock.key_catalog))\n            throw new Error('Данные остатков пока недоступны. Обновите приложение.');\n          summary=window.HvostKeyStock.fromManager(stock);\n        }else{\n          // Active public catalog and point directory contain the same live\n          // stock quantities used in the full admin cabinet. No cost prices\n          // are displayed, no writes or inventory jobs are started.\n          var data=await Promise.all([\n            fetchJSON('/api/points',token),\n            fetchJSON('/api/products',token),\n            fetchJSON('/api/cities',token)\n          ]);\n          if(!current())return;\n          if(!Array.isArray(data[0].points)||!Array.isArray(data[1].products)||!Array.isArray(data[2].cities))\n            throw new Error('Данные остатков пока недоступны.');\n          summary=window.HvostKeyStock.fromAdmin(data[0].points,data[1].products,data[2].cities);\n        }\n";
  assert.ok(work.includes(stockNew));
  const changes=[["      admin: ['/api/admin/miniapp-summary'].concat(currentUser && currentUser.role === 'super' ? ['/api/business-founders'] : []),","      admin: ['/api/points', '/api/orders?limit=100'].concat(currentUser && currentUser.role === 'super' ? ['/api/business-founders'] : []),"],["    var summary = data[0] || null;\n    var valid = !!summary && Array.isArray(summary.orders) &&\n      ['active_points_count','paid_orders_count','revenue'].every(function(key){\n        return Number.isFinite(summary[key]) && summary[key]>=0;\n      });\n    var allOrders = valid ? summary.orders : [];\n    var html = '<div class=\"work-stats\">' +\n      stat('Активных точек', valid ? number(summary.active_points_count) : '—', 'По всей сети') +\n      stat('Последние покупки', valid ? number(summary.paid_orders_count) : '—', 'Оплаченных среди 100 последних заказов') +\n      stat('Выручка последних заказов', valid ? rub(summary.revenue) : '—', 'Оплаченные среди 100 последних') +\n","    var allPoints = data[0] && data[0].points || [];\n    // Match the founder network counter: only current, non-hub minimarkets.\n    var points = allPoints.filter(function(p) {\n      return Number(p.active) !== 0 && Number(p.is_hub) !== 1;\n    });\n    var allOrders = data[1] && data[1].orders || [];\n    var paidOrders = allOrders.filter(function(o) {\n      return netPaidAmount(o) > 0;\n    });\n    var revenue = paidOrders.reduce(function(s, o) { return s + netPaidAmount(o); }, 0);\n    var html = '<div class=\"work-stats\">' +\n      stat('Активных точек', data[0] ? number(points.length) : '—', 'По всей сети') +\n      stat('Последние покупки', data[1] ? number(paidOrders.length) : '—', 'Оплаченных среди 100 последних заказов') +\n      stat('Выручка последних заказов', data[1] ? rub(revenue) : '—', 'Оплаченные среди 100 последних') +\n"],["      html += window.HvostBusinessFounderAdmin.render(data[1]);","      html += window.HvostBusinessFounderAdmin.render(data[2]);"],["    html += surface('Последние заказы сети', valid ? rows(allOrders.slice(0, 8).map(function(o) {","    html += surface('Последние заказы сети', rows(allOrders.slice(0, 8).map(function(o) {"],["    })) : '<p class=\"work-note\">Не удалось загрузить заказы. Обновите кабинет.</p>');\n    html += surface('Операционный контроль',","    })));\n    html += surface('Операционный контроль',"]];
  let baseline=work;
  for(const [after,before] of changes){assert.ok(baseline.includes(after));baseline=baseline.replace(after,before);}
  assert.equal(gitBlob(baseline.replace(stockNew,stockOld).replace(guard,"      var normalCalls=endpoints[role].map(function(url) { return fetchJSON(url, token); });")),'4c44fceda3149c3530b9978f057d6bec88a95c5a');
  const saleQrLoader=fs.readFileSync(path.join(root,'miniapp-module-loader.js'),'utf8');
  assert.equal(saleQrLoader.split(",\n    'manager-sale-qr':['manager-sale-qr.js','HvostManagerSaleQr']").length,2);
  const loader=undoPhoneDiscount(saleQrLoader.replace(",\n    'manager-sale-qr':['manager-sale-qr.js','HvostManagerSaleQr']",''),'public/miniapp-module-loader.js');
  assert.match(loader, /'manual-bonuses':\['manual-bonus-admin\.js','HvostManualBonuses'\]/);
  assert.equal(gitBlob(loader.replace(",\n    'manual-bonuses':['manual-bonus-admin.js','HvostManualBonuses']",'')),'b97110f5d59680d4cfcc42aa21c97aed0f503589');
});
