// order-notifications.js — персональные Telegram-уведомления после оплаты.
// Бот может написать только тому, кто хотя бы один раз сам открыл его через
// вход по Telegram. Отсутствие chat_id не считается ошибкой заказа.
'use strict';

const db = require('./db');
const {visibleOrderNumber} = require('./order-display-number');
const { sendToChat } = require('./telegram');
const { preference, DEFINITIONS } = require('./notification-preferences');

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function money(value) {
  return Math.round(Number(value) || 0).toLocaleString('ru-RU') + ' ₽';
}

function phoneLast10(value) {
  return String(value || '').replace(/\D/g, '').slice(-10);
}

function itemsText(items) {
  return items.map((item) =>
    '• ' + escapeHtml(item.name) + (item.weight ? ' (' + escapeHtml(item.weight) + ')' : '') +
    ' × ' + Number(item.qty || 0) + ' — ' + money(Number(item.price || 0) * Number(item.qty || 0))
  ).join('\n');
}

// Фолбэк нужен для людей, которые подключили Telegram до появления полей
// telegram_chat_id в partners/managers. Берём только подтверждённый токен
// соответствующей роли и сверяем телефон по последним десяти цифрам.
function connectedChatId(role, account) {
  if (!account) return null;
  if (account.telegram_chat_id) return String(account.telegram_chat_id);
  // Only accept historical tokens that were explicitly verified for this
  // role AND account. Phone-only matches can route private notices incorrectly.
  if (!Number.isSafeInteger(Number(account.id)) || Number(account.id)<1) return null;
  const token = db.prepare(`
    SELECT chat_id FROM telegram_login_tokens
    WHERE role=? AND account_id=? AND verified=1
      AND TRIM(COALESCE(chat_id,''))<>''
    ORDER BY id DESC LIMIT 1
  `).get(role,account.id);
  return token ? String(token.chat_id) : null;
}

function buildCustomerMessage(order, items) {
  const isDelivery = order.fulfillment_type === 'home_delivery';
  const destination = isDelivery
    ? '🏠 Адрес: ' + escapeHtml(order.delivery_address || '')
    : '📍 Точка: ' + escapeHtml(order.pickup_point || '');
  const bones = Number(order.bones_used || 0) > 0
    ? '\n🦴 Списано косточек: ' + money(order.bones_used)
    : '';
  const selfOrder = order.is_partner_self_order
    ? (order.promo_code && Number(order.commission_rate) === 0
      ? '\n🐾 Самозаказ со скидкой на первую покупку: комиссия грумеру не начисляется; косточки не списываются и не начисляются.'
      : '\n🐾 Самозаказ: вознаграждение по тарифу; косточки не списываются и не начисляются.')
    : '';
  const finalLine = isDelivery
    ? 'Мы сообщим, когда заказ будет передан в доставку.'
    : 'Товар можно самостоятельно забрать из минимаркета — обращаться к сотруднику не обязательно.';
  return [
    '✅ <b>Заказ оплачен — ХвостМаркет</b>',
    '',
    '📋 Заказ: ' + escapeHtml(visibleOrderNumber(order)),
    ...(order.display_number ? ['🔐 Технический код для привязки заказа: ' + escapeHtml(order.order_code)] : []),
    destination,
    '',
    itemsText(items),
    '',
    '💵 Оплачено: <b>' + money(order.total) + '</b>' + bones + selfOrder,
    '',
    '→ ' + finalLine,
  ].join('\n');
}

function buildPartnerMessage(order, items, partner) {
  const rate = Number(order.commission_rate || 0);
  const reward = Math.round(Number(order.total || 0) * rate);
  const rewardLine = rate > 0
    ? '💸 Ваше вознаграждение: <b>' + money(reward) + '</b> (' + Math.round(rate * 100) + '%)'
    : 'ℹ️ Вознаграждение по этому заказу не начисляется.';
  return [
    '💰 <b>Новая продажа у вас</b>',
    '',
    '📋 Заказ: ' + escapeHtml(visibleOrderNumber(order)),
    '📍 Точка: ' + escapeHtml(order.pickup_point || partner.point_name || ''),
    // Staff receives order details, not the customer's personal contacts.
    '',
    itemsText(items),
    '',
    '💵 Сумма продажи: <b>' + money(order.total) + '</b>',
    rewardLine,
    ...(order.is_partner_self_order ? ['🐾 Самозаказ: косточки не списываются и не начисляются.'] : []),
  ].join('\n');
}

function buildManagerMessage(order, items, manager, point, partner, managerRate) {
  const hourly=require('./manager-compensation-policy').managerCommissionRateAt(order.created_at,1)===0;
  if(hourly)managerRate=null;
  const hasRate = !hourly && Number.isFinite(Number(managerRate));
  const reward = hasRate ? Math.round(Number(order.total || 0) * Number(managerRate)) : null;
  const groomerName = order.partner_name || (partner && partner.full_name) || 'не выбран';
  const lines = [
    '📈 <b>Новая продажа на вашей точке</b>',
    '',
    '📋 Заказ: ' + escapeHtml(visibleOrderNumber(order)),
    '📍 Точка: ' + escapeHtml((point && point.name) || order.pickup_point || ''),
    '✂️ Грумер: ' + escapeHtml(groomerName),
    // No personal customer data in a manager's optional sales notice.
    '',
    itemsText(items),
    '',
    '💵 Сумма продажи: <b>' + money(order.total) + '</b>',
  ];
  if (reward !== null) {
    lines.push('💸 Ваше вознаграждение: <b>' + money(reward) + '</b> (' + Math.round(Number(managerRate) * 100) + '%)');
  } else if(hourly) {
    lines.push('Оплата менеджера — по отработанным часам.');
  }
  return lines.join('\n');
}

// Reuse this indexed statement across paid-order notifications.
const customerByPhoneKey = db.prepare(
  'SELECT id,phone,telegram_chat_id FROM customers WHERE phone_last10=? LIMIT 2'
);
function findCustomer(phone) {
  const normalized = phoneLast10(phone);
  if (normalized.length !== 10) return null;
  const matches = customerByPhoneKey.all(normalized);
  // Two different customers with the same last 10 digits must never
  // cause a private receipt to reach an arbitrarily selected chat.
  return matches.length === 1 ? matches[0] : null;
}

function findPartner(order) {
  // Only the fields used for routing and the message; ambiguity needs at
  // most two rows, never every groomer or their private account details.
  if (order.partner_id) {
    return db.prepare('SELECT id,full_name,point_name,telegram_chat_id FROM partners WHERE id=? AND active=1')
      .get(order.partner_id) || null;
  }
  if (!order.point_id) return null;
  const partners = db.prepare('SELECT id,full_name,point_name,telegram_chat_id FROM partners WHERE point_id=? AND active=1 LIMIT 2')
    .all(order.point_id);
  return partners.length === 1 ? partners[0] : null;
}

function findManagerAndPoint(order) {
  if (!order.point_id) return { manager: null, point: null, rate: null };
  // Resolve the explicit assignment, active manager and current rate in
  // one read. Keep the assigned ID even when the account is inactive:
  // an inactive assignment must never fall back to another manager.
  const row=db.prepare(`
    SELECT p.id AS point_id,p.name AS point_name,p.manager_id AS assigned_manager_id,p.active AS point_active,
      m.id AS manager_id,m.full_name AS manager_name,m.telegram_chat_id,m.active AS manager_active,
      (SELECT mp.commission_rate FROM manager_points mp
       WHERE mp.manager_id=m.id AND mp.point_id=p.id AND mp.active=1 LIMIT 1) AS rate
    FROM points p LEFT JOIN managers m ON m.id=p.manager_id AND m.active=1
    WHERE p.id=?
  `).get(order.point_id);
  if(!row)return {manager:null,point:null,rate:null};
  const point={id:row.point_id,name:row.point_name,manager_id:row.assigned_manager_id,active:row.point_active};
  if(point.manager_id!=null){
    const manager=row.manager_id==null?null:{
      id:row.manager_id,full_name:row.manager_name,telegram_chat_id:row.telegram_chat_id,active:row.manager_active,
    };
    return {manager,point,rate:manager?row.rate:null};
  }
  // Legacy links still require exactly one distinct active manager.
  // Preserve the existing duplicate-link rate selection and do not
  // retrieve unrelated account fields such as password hashes.
  const candidates=db.prepare(`
    SELECT m.id,m.full_name,m.telegram_chat_id,m.active,mp.commission_rate AS point_commission_rate
    FROM manager_points mp JOIN managers m ON m.id=mp.manager_id
    WHERE mp.point_id=? AND mp.active=1 AND m.active=1
  `).all(point.id);
  const unique=new Map(candidates.map(row=>[row.id,row]));
  if(unique.size!==1)return {manager:null,point,rate:null};
  const manager=[...unique.values()][0];
  return {manager,point,rate:manager.point_commission_rate};
}

function buildMinimalSaleNotice(order, items, kind) {
  return [
    '🐾 <b>' + escapeHtml(kind) + '</b>',
    '',
    '🏪 ' + escapeHtml(order.pickup_point || 'Партнёрская точка'),
    '📋 Заказ: ' + escapeHtml(visibleOrderNumber(order)),
    itemsText(items),
    '',
    '💚 <b>' + money(order.total) + '</b>',
  ].join('\n');
}

// Optional owner/admin/founder sales are OFF by default. Join only explicit
// opt-ins to active accounts; one SQL read replaces three account lists plus
// a separate preference lookup per account. No cross-order recipient cache.
// Preserve role priority and same-chat deduplication in the delivery layer.
const OPTED_IN_SALE_SUBSCRIBERS_SQL =
  "SELECT 'owner' AS role,o.id,o.telegram_chat_id,1 AS priority "+
  "FROM salon_owners o JOIN notification_preferences n "+
  "ON n.recipient_role='owner' AND n.recipient_id=o.id AND n.notification_key='sales' AND n.enabled=1 "+
  "WHERE o.point_id=? AND o.active=1 AND o.telegram_chat_id IS NOT NULL "+
  "UNION ALL SELECT 'admin',a.id,a.telegram_chat_id,2 "+
  "FROM admins a JOIN notification_preferences n "+
  "ON n.recipient_role='admin' AND n.recipient_id=a.id AND n.notification_key='sales' AND n.enabled=1 "+
  "WHERE a.active=1 AND a.telegram_chat_id IS NOT NULL AND COALESCE(a.role,'')<>'super' "+
  "UNION ALL SELECT 'founder',f.id,f.telegram_chat_id,3 "+
  "FROM business_founders f JOIN notification_preferences n "+
  "ON n.recipient_role='founder' AND n.recipient_id=f.id AND n.notification_key='sales' AND n.enabled=1 "+
  "WHERE f.active=1 AND f.telegram_chat_id IS NOT NULL "+
  "ORDER BY priority,id";

function optedInSaleSubscribers(order) {
  if (!order.point_id) return [];
  return db.prepare(OPTED_IN_SALE_SUBSCRIBERS_SQL).all(order.point_id)
    .map(({role,id,telegram_chat_id})=>({role,account:{id,telegram_chat_id}}));
}

// Both staff roles use a single fresh indexed read for preferences and any
// verified legacy Telegram binding. Never cache consent or chat identity.
function staffPaidSaleChats(partner,manager){
  const accounts=[['partner',partner],['manager',manager]].filter(([,account])=>account);
  if(!accounts.length)return {};
  const values=accounts.map(()=>'(?,?,?,?)').join(',');
  const parameters=accounts.flatMap(([role,account])=>[
    role,account.id,account.telegram_chat_id?String(account.telegram_chat_id):null,
    DEFINITIONS[role].find(x=>x.key==='sales')?.default?1:0
  ]);
  const rows=db.prepare(
    'WITH staff(role,account_id,direct_chat,default_enabled) AS (VALUES '+values+') '+
    'SELECT s.role, CASE WHEN COALESCE(n.enabled,s.default_enabled)=1 THEN '+
    'COALESCE(s.direct_chat,(SELECT t.chat_id FROM telegram_login_tokens t '+
    'WHERE t.role=s.role AND t.account_id=s.account_id AND t.verified=1 '+
    "AND TRIM(COALESCE(t.chat_id,''))<>'' ORDER BY t.id DESC LIMIT 1)) "+
    'ELSE NULL END AS chat_id FROM staff s LEFT JOIN notification_preferences n '+
    "ON n.recipient_role=s.role AND n.recipient_id=s.account_id AND n.notification_key='sales'"
  ).all(...parameters);
  return Object.fromEntries(rows.map(row=>[row.role,row.chat_id==null?null:String(row.chat_id)]));
}

async function sendPaidOrderNotifications(order, items) {
  const customer = findCustomer(order.customer_phone);
  const partner = findPartner(order);
  const { manager, point, rate } = findManagerAndPoint(order);
  // One PRIVATE notice per Telegram chat and order, even when the person
  // holds several roles. Prefer payment receipt, then groomer, manager,
  // salon owner and explicitly subscribed network roles.
  const byChat=new Map();
  function add(role,chat,text){
    const id=String(chat||'').trim();
    if(!/^[0-9]{1,20}$/.test(id))return;
    if(!byChat.has(id))byChat.set(id,{role,chat:id,text});
  }
  const customerChatId=connectedChatId('customer',customer);
  if(customerChatId && preference('customer',customer.id,'purchase'))
    add('customer',customerChatId,buildCustomerMessage(order,items));
  const staffChats=staffPaidSaleChats(partner,manager);
  if(staffChats.partner)
    add('partner',staffChats.partner,buildPartnerMessage(order,items,partner));
  if(staffChats.manager)
    add('manager',staffChats.manager,buildManagerMessage(order,items,manager,point,partner,rate));
  // These two message types are identical for recipients of the same kind.
  // Build them lazily only if a distinct valid chat actually needs them.
  let ownerText,networkText;
  for(const {role,account} of optedInSaleSubscribers(order)){
    // The service chat already receives its own full paid-order notification.
    // An admin/founder who opted into personal sales should not get a duplicate
    // copy in that same Telegram chat.
    if((role==='admin'||role==='founder') &&
       String(account.telegram_chat_id)===String(process.env.TG_CHAT_ID||''))continue;
    const chat=String(account.telegram_chat_id||'').trim();
    if(!/^[0-9]{1,20}$/.test(chat)||byChat.has(chat))continue;
    add(role,chat,role==='owner'
      ? (ownerText ??= buildMinimalSaleNotice(order,items,'Новая продажа вашего салона'))
      : (networkText ??= buildMinimalSaleNotice(order,items,'Новая продажа ХвостМаркета')));
  }
  const deliveries=[...byChat.values()];
  const settled=await Promise.allSettled(deliveries.map(item=>sendToChat(item.chat,item.text)));
  settled.forEach((result, index) => {
    if(result.status==='rejected'||result.value?.ok!==true){
      console.warn('[paid-order] Личная доставка Telegram не подтверждена:',deliveries[index].role,
        'order_id='+order.id,result.status==='rejected'?'exception':result.value?.skipped?'not_configured':Number(result.value?.status)||'unconfirmed');
    }
  });
  return {
    attempted: deliveries.map((item) => item.role),
    missing: ['customer', 'partner', 'manager'].filter((role) => !deliveries.some((item) => item.role === role)),
  };
}

module.exports = {
  sendPaidOrderNotifications,
  buildCustomerMessage,
  buildPartnerMessage,
  buildManagerMessage,
  connectedChatId,
  staffPaidSaleChats,
  findManagerAndPoint,
  findCustomer,
};
