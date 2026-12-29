// max-bot.js — безопасное подтверждение номера телефона через MAX.
//
// Сайт создаёт короткоживущую сессию и передаёт её в deep link. Сам переход
// в бота НЕ подтверждает номер: бот отдельно просит пользователя поделиться
// контактом кнопкой request_contact и сверяет номер с введённым на сайте.
'use strict';

const db = require('./db');
require('./bot-draft-schema').ensureStockApprovalSchema(db);
const pointStock=()=>require('./max-point-stock');
const {mapImport:import2gisLead}=require('./bot-optional-flows');
const support = require('./bot-support');
const {
  getTaskInbox,
  handleTaskCallback,
  handleTaskStatusMessage,
  taskBotCard,
  taskButtons,
} = require('./task-bot-actions');

const MAX_BOT_TOKEN = process.env.MAX_BOT_TOKEN || '';
const MAX_API_BASE = 'https://platform-api2.max.ru';
const { createBotConfigSync } = require('./bot-config-sync');

// Official MAX slash menu and /help use the same working command definitions.
const MAX_BOT_COMMANDS = Object.freeze([
  { name: 'start', description: 'Начать работу с ХвостМаркетом' },
  { name: 'help', description: 'Все команды и быстрые действия' },
  { name: 'support', description: '🆘 Написать в поддержку ХвостМаркета' },
  { name: 'tasks', description: 'Мои поручения (для сотрудников)' },
  { name: 'stock', description: 'Остатки на точках (для сотрудников)' },
  { name: '2gis', description: 'Добавить организацию из 2ГИС в обзвон' },
  { name: 'contact', description: 'Контакт из Яндекс Карт или 2ГИС' },
  { name: 'payouts', description: 'Расчёт выплат по точкам (супер-администратор)' },
  { name: 'debts', description: 'Вся задолженность (супер-администратор)' },
  { name: 'app', description: 'Каталог и рабочие кабинеты ХвостМаркета' },
]);

function isConfigured() {
  return Boolean(
    MAX_BOT_TOKEN &&
    process.env.MAX_BOT_USERNAME &&
    process.env.MAX_WEBHOOK_SECRET
  );
}

function normalizePhone(value) {
  return String(value || '').replace(/\D/g, '').slice(-10);
}

function phoneFromVcard(vcfInfo) {
  const unfolded = String(vcfInfo || '').replace(/\r?\n[ \t]/g, '');
  const match = unfolded.match(/^TEL(?:;[^:]*)?:(.+)$/im);
  return match ? normalizePhone(match[1]) : '';
}

async function maxApi(pathname, options = {}) {
  if (!MAX_BOT_TOKEN) throw new Error('MAX_BOT_TOKEN не задан');
  const response = await fetch(MAX_API_BASE + pathname, {
    ...options,
    headers: {
      Authorization: MAX_BOT_TOKEN,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    signal: options.signal || AbortSignal.timeout(10000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || data.error || `MAX API: HTTP ${response.status}`);
    error.statusCode = response.status;
    throw error;
  }
  return data;
}


// Keep the existing webhook URL and the existing event types, adding only
// callback events. Do not delete subscriptions: those deliver login events.
const REQUIRED_WEBHOOK_UPDATES = Object.freeze([
  'bot_started', 'message_created', 'message_callback',
]);
let webhookState = Object.freeze({
  status: 'unchecked', message: 'Подписка ещё не проверена.',
  checked_at: null, callback_enabled: null, updated: false,
});
let webhookSyncInFlight = null;

function webhookStatus() { return { ...webhookState }; }
function saveWebhookState(status, message, enabled, updated = false) {
  webhookState = Object.freeze({
    status, message, checked_at: new Date().toISOString(),
    callback_enabled: enabled, updated,
  });
  return { ok: status === 'ready', updated, message };
}
function ownWebhookSubscription(subscription) {
  try {
    const url = new URL(String(subscription && subscription.url || ''));
    return url.protocol === 'https:' &&
      url.pathname === '/api/max/webhook' &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch (_) {
    return false;
  }
}

// One lightweight reconciliation at startup, with a super-admin retry button.
// No new URL is guessed; only a previously registered, unique MAX webhook is
// upgraded. Other subscriptions and event types stay untouched.
async function ensureMaxWebhookUpdates() {
  if (webhookSyncInFlight) return webhookSyncInFlight;
  webhookSyncInFlight = (async () => {
    if (!isConfigured()) return saveWebhookState(
      'unconfigured', 'Не заданы настройки бота MAX в Amvera.', false);
    try {
      const list = await maxApi('/subscriptions');
      if (!Array.isArray(list.subscriptions)) throw new Error('Invalid subscriptions response');
      const matches = list.subscriptions.filter(ownWebhookSubscription);
      if (matches.length !== 1) return saveWebhookState(
        'attention',
        matches.length === 0 ?
          'Webhook /api/max/webhook не найден среди подписок MAX. Проверьте его настройку.' :
          'Найдено несколько подписок /api/max/webhook. Требуется ручная проверка.',
        false);
      const current = matches[0];
      const existingTypes = current.update_types;
      // MAX allows no update_types filter (null / omitted / empty = all events).
      if (!Array.isArray(existingTypes) || existingTypes.length === 0 ||
          REQUIRED_WEBHOOK_UPDATES.every(type => existingTypes.includes(type))) {
        return saveWebhookState('ready',
          'Webhook MAX получает события нажатия кнопок.', true);
      }
      const allTypes = [...new Set([...existingTypes, ...REQUIRED_WEBHOOK_UPDATES])];
      const updated = await maxApi('/subscriptions', {
        method: 'POST',
        body: JSON.stringify({
          url: current.url, update_types: allTypes,
          secret: process.env.MAX_WEBHOOK_SECRET,
        }),
      });
      if (updated.success !== true) throw new Error('Subscription update rejected');
      // Do not declare success solely on POST: read the registered types back.
      const verified = await maxApi('/subscriptions');
      const registered = (verified.subscriptions || []).find(
        item => item.url === current.url);
      const newTypes = registered && registered.update_types;
      if (!registered || (Array.isArray(newTypes) && newTypes.length > 0 &&
          !REQUIRED_WEBHOOK_UPDATES.every(type => newTypes.includes(type)))) {
        return saveWebhookState('attention',
          'MAX не подтвердил обновление подписки. Повторите синхронизацию в админке.',
          false);
      }
      return saveWebhookState('ready',
        'Webhook MAX обновлён: нажатия кнопок теперь включены.', true, true);
    } catch (error) {
      console.warn('MAX webhook sync failed (HTTP):', error.statusCode || 'request failed');
      return saveWebhookState('error',
        'Не удалось проверить подписку MAX. Проверьте доступность API и повторите синхронизацию.',
        null);
    }
  })().finally(() => { webhookSyncInFlight = null; });
  return webhookSyncInFlight;
}

const maxCommandSync = createBotConfigSync('max-commands', {
  token: MAX_BOT_TOKEN, commands: MAX_BOT_COMMANDS,
});

// Update the native slash-command menu only when the command list changes.
// Do not block HTTP startup if MAX is temporarily unavailable.
async function configureMaxCommands() {
  if (!MAX_BOT_TOKEN) return { ok: false, skipped: true };
  const plan = await maxCommandSync.check();
  if (!plan.sync) return { ok: plan.reason === 'unchanged', skipped: true, reason: plan.reason };
  try {
    await maxApi('/me/commands', {
      method: 'PATCH',
      body: JSON.stringify({ commands: MAX_BOT_COMMANDS }),
    });
    await maxCommandSync.succeeded();
    console.log('MAX: меню действующих команд обновлено');
    return { ok: true };
  } catch (error) {
    await maxCommandSync.failed([error]);
    console.warn('MAX: не удалось обновить меню команд:', error.message);
    return { ok: false, error: error.message };
  }
}

async function sendMaxMessage(chatId, text, attachments) {
  if (!chatId) return { ok: false, skipped: true };
  try {
    const body = { text };
    if (attachments) body.attachments = attachments;
    return await maxApi(`/messages?chat_id=${encodeURIComponent(String(chatId))}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  } catch (error) {
    console.warn('Не удалось отправить сообщение в MAX:', error.message);
    return { ok: false, error: error.message };
  }
}

// Partner Club uses confirmed MAX message IDs, not the generic bot reply shape.
async function getClubMaxChat(chatId) {
  return maxApi('/chats/'+encodeURIComponent(String(chatId)));
}
async function postClubMaxMessage(chatId, html) {
  try {
    const response=await maxApi('/messages?chat_id='+encodeURIComponent(String(chatId)),{
      method:'POST',redirect:'error',body:JSON.stringify({text:html,format:'html'}),
    });
    const message=response?.message;
    if(message?.body?.mid && message.recipient?.chat_type==='chat' &&
      String(message.recipient.chat_id)===String(chatId))
      return {state:'sent',mid:String(message.body.mid)};
    return {state:'uncertain'};
  } catch(error) {
    // A timeout, broken connection or 5xx may hide an accepted message.
    const code=error.statusCode;
    return {state:code>=400&&code<500&&code!==408?'failed':'uncertain'};
  }
}

// Published edits reuse the existing authenticated MAX API, not a relay
// or a second sending path. Construct only on a moderator's first request.
let publishedClubEditor;
function getPublishedClubEditor(){
  const editor=require('./partner-club-max-edit');
  publishedClubEditor??=editor.createPublishedEditor({
    db,isModerator:chat=>require('./routes-partner-club').isMaxClubModerator(chat),
    currentGroup:()=>require('./partner-club-max').configured()?.chat_id,
    provider:editor.createProvider(maxApi)
  });
  return publishedClubEditor;
}

// Private previews are confirmed against the explicitly linked dialog.
async function sendClubMaxReview(chatId,html,attachments){
  try{
    const chat=await getClubMaxChat(chatId);
    if(chat?.type!=='dialog'||chat.status!=='active'||String(chat.chat_id)!==String(chatId))return {ok:false};
    const response=await maxApi('/messages?chat_id='+encodeURIComponent(String(chatId)),{
      method:'POST',redirect:'error',body:JSON.stringify({text:require('./partner-club-max').maxHtml(html),format:'html',...(attachments?{attachments}:{})})
    });
    const m=response?.message;
    return {ok:!!(m?.body?.mid&&m?.recipient?.chat_type==='dialog'&&String(m.recipient.chat_id)===String(chatId))};
  }catch{return {ok:false};}
}
async function answerMaxCallback(callbackId, text = '✅ Действие принято', removeButtons = false) {
  if (!callbackId) return { ok: false, skipped: true };
  try {
    return await maxApi(`/answers?callback_id=${encodeURIComponent(String(callbackId))}`, {
      method: 'POST',
      // MAX requires an updated message when acknowledging a callback.
      // An empty {} no longer reliably closes the loading state in clients.
      body: JSON.stringify({ message: {
        text: String(text).slice(0, 2700),
        ...(removeButtons ? { attachments: [] } : {}),
      } }),
    });
  } catch (error) {
    console.warn('Не удалось подтвердить нажатие кнопки MAX:', error.message);
    return { ok: false, error: error.message };
  }
}

async function sendTaskInbox(chatId) {
  const inbox = getTaskInbox('max', chatId);
  if (!inbox) {
    await sendMaxMessage(chatId, 'Ваш MAX ещё не связан с ответственным. Подключите его в разделе «Поручения» админки.');
    return;
  }
  if (!inbox.tasks.length) {
    await sendMaxMessage(chatId, '✅ У вас нет активных поручений.');
    return;
  }
  await sendMaxMessage(chatId, `Активные поручения: ${inbox.tasks.length}. Выберите действие под нужной задачей.`);
  for (const task of inbox.tasks) {
    await sendMaxMessage(chatId, taskBotCard(task), taskButtons(task, 'max'));
  }
}


// The open_app button opens the Mini App registered for THIS bot in MAX
// Business (it does not take an arbitrary external URL).
function maxMiniAppKeyboard() {
  const username = String(process.env.MAX_BOT_USERNAME || '').replace(/^@/, '').trim();
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(username)) return undefined;
  return [{
    type: 'inline_keyboard',
    payload: { buttons: [[{
      type: 'open_app', text: '🐾 Открыть ХвостМаркет',
      web_app: username,
      payload: 'staff_and_catalog',
    }]] },
  }];
}
async function sendMaxMiniApp(chatId) {
  if (!chatId) return;
  const keyboard = maxMiniAppKeyboard();
  await sendMaxMessage(chatId,
    '🐾 ХвостМаркет в MAX — каталог и рабочие кабинеты.\n\n' +
    'Грумеры, владельцы, менеджеры и администраторы подтверждают номер прямо в MAX. ' +
    'Затем открывается их кабинет с данными ХвостМаркета. Покупки в MAX пока отключены.\n\n' +
    (keyboard
      ? 'Нажмите кнопку, чтобы открыть мини-приложение.'
      : 'Чтобы включить запуск, настройте бота MAX и зарегистрируйте URL мини-приложения.'),
    keyboard);
}

async function buildMaxHelp(chatId,{
  read= id=>require('./report-access-reader.cjs').readMaxMenuAccess(require('node:path').resolve(db.DB_PATH),id)
}={}) {
  let access=null;
  try{access=await read(chatId);}catch{}
  return renderMaxHelp(access);
}
function renderMaxHelp(access){
  const hasTasks=access?.hasTasks===true,hasStock=access?.hasStock===true,hasOwnerTools=access?.hasOwnerTools===true;
  const lines = [
    '🐾 ХвостМаркет · команды MAX',
    '',
    ...MAX_BOT_COMMANDS.filter(command => hasOwnerTools || !['payouts','debts'].includes(command.name)).map(command => '/' + command.name + ' — ' + command.description),
    '',
    '/stock 2 — Следующая страница точек',
    '/stock код_точки — Остатки по товарам и фасовкам',
    '',
    'Для /tasks и /stock нужен привязанный MAX-аккаунт сотрудника.',
    '/contact ссылка — карточка Яндекс Карт или 2ГИС для согласования (менеджер/администратор).',
    '/app — каталог и рабочие кабинеты для зарегистрированных сотрудников.',
    '/support — создать обращение: название точки, телефон, описание.',
    '/support_history номер — история переписки; /support_close номер — закрыть обращение.',
    'Подтверждение отчёта об остатках — кнопкой в боте.',
  ];
  if(hasOwnerTools)lines.push('', '/clubhistory — история опубликованных сообщений MAX (модератор клуба); /clubedit ID — изменить текст после предпросмотра; /clubeditcheck ID — проверить результат.');
  if(hasOwnerTools)lines.push('', '/usageaudit — суммарное использование функций за всё время и 30 дней (только чтение).');
  if(hasOwnerTools)lines.push('', '/deposit ID — состояние депозита; /deposit ID on или off — режим точки.');
  if(hasOwnerTools)lines.push('', '/payouts — выплаты по точкам; /debts — вся задолженность. Следующая страница: /payouts 2 или /debts 2.');
  if(hasOwnerTools)lines.push('', '/diskplan — объём файлов /data для планирования переноса (только при нормальной работе хранилища).', '/diskplan status — причина ограничения, без нового замера диска.', '/diskplan refs — сопоставить JPEG/WebP с известными полями базы без чтения фото.', '/diskplan refs hash — дополнительно сверить контрольные суммы файлов с одинаковым точным размером.', '/diskplan media — сверить локальные копии с проверенными облачными манифестами (только чтение).', '/diskplan compact — только после бэкапа ключа и проверки лимита Яндекса: архив и уплотнение четырёх одинаковых JPEG.', '/diskplan photo — получить один исходный JPEG из четырёх одинаковых в личный чат.', '/diskplan archive — архивировать четыре проверенных JPEG без изменения файлов, затем удалить по коду архива.');
  if(hasOwnerTools)lines.push('', '/cloudstatus — настройки облачных хранилищ; /cloudstatus on — подключить существующий ключ после проверки лимита; /cloudstatus off — отключить общий режим.');
  if(hasOwnerTools)lines.push('', '/expensecloud status — состояние закрытых копий документов расходов.', '/expensecloud copy — копирование небольшой партии после проверки свободного лимита.', '/expensecloud verify — проверка восстановления из облака без выдачи файлов в чат.', '/expensecloud prepare — подготовить освобождение проверенных локальных копий; /expensecloud release — после свежего бэкапа плана; /expensecloud restore — вернуть локальные копии.');
  if(!access)lines.push('', 'Проверка прав сейчас недоступна. Показаны общие команды; повторите /help после восстановления связи.');
  const buttons = [];
  buttons.push([{ type: 'callback', text: '🆘 Написать в поддержку', payload: 'support:start' }]);
  if (hasTasks) buttons.push([{ type: 'callback', text: '📋 Мои поручения', payload: 'menu:tasks' }]);
  if (hasStock) buttons.push([{ type: 'callback', text: '📦 Остатки по точкам', payload: 'menu:stock' }]);
  const appButton = maxMiniAppKeyboard()?.[0]?.payload?.buttons?.[0]?.[0];
  if (appButton) buttons.push([appButton]);
  return {
    text: lines.join('\n'),
    attachments: buttons.length ? [{
      type: 'inline_keyboard', payload: { buttons },
    }] : undefined,
  };
}
async function sendMaxHelp(chatId) {
  if (!chatId) return;
  const help = await buildMaxHelp(chatId);
  await sendMaxMessage(chatId, help.text, help.attachments);
}
async function requestMaxStock(chatId, selection) {
  if (!chatId) return;
  const approval = pointStock().requestStockApproval(chatId, selection);
  await sendMaxMessage(chatId, approval.message, approval.ok ? approval.attachments : undefined);
}

function contactKeyboard() {
  return [{
    type: 'inline_keyboard',
    payload: {
      buttons: [[{
        type: 'request_contact',
        text: 'Поделиться номером',
      }]],
    },
  }];
}

async function handleLoginStart(chatId, token) {
  const record = db.prepare(`
    SELECT * FROM max_login_tokens
    WHERE token = ? AND verified = 0 AND datetime(expires_at) > datetime('now')
  `).get(String(token || ''));
  if (!record || !chatId) {
    if (chatId) {
      await sendMaxMessage(chatId, 'Ссылка для входа устарела. Вернитесь на сайт «ХвостМаркет» и запросите новую.');
    }
    return;
  }

  db.prepare('UPDATE max_login_tokens SET chat_id = ? WHERE id = ?')
    .run(String(chatId), record.id);
  await sendMaxMessage(
    chatId,
    'Для безопасного входа подтвердите номер телефона, привязанный к вашему аккаунту MAX.',
    contactKeyboard()
  );
}

function getContactAttachment(message) {
  const attachments = message && message.body && message.body.attachments;
  if (!Array.isArray(attachments)) return null;
  return attachments.find((item) => item && item.type === 'contact') || null;
}

async function handleContactMessage(message) {
  const chatId = message && message.recipient && message.recipient.chat_id;
  const senderId = message && message.sender && message.sender.user_id;
  const contact = getContactAttachment(message);
  if (!chatId || !senderId || !contact || !contact.payload) return false;

  const pending = db.prepare(`
    SELECT * FROM max_login_tokens
    WHERE chat_id = ? AND verified = 0 AND datetime(expires_at) > datetime('now')
    ORDER BY id DESC LIMIT 1
  `).get(String(chatId));
  if (!pending) {
    await sendMaxMessage(chatId, 'Сначала запросите вход через MAX на сайте «ХвостМаркет».');
    return true;
  }

  // request_contact возвращает контакт текущего пользователя с max_info.
  // Не принимаем произвольную или пересланную карточку другого человека.
  const contactUserId = contact.payload.max_info && contact.payload.max_info.user_id;
  if (!contactUserId || String(contactUserId) !== String(senderId)) {
    await sendMaxMessage(chatId, 'Не удалось подтвердить владельца номера. Нажмите именно кнопку «Поделиться номером» в сообщении бота.');
    return true;
  }

  const confirmedPhone = phoneFromVcard(contact.payload.vcf_info);
  if (!confirmedPhone) {
    await sendMaxMessage(chatId, 'MAX не передал номер телефона. Повторите вход с сайта и разрешите отправку контакта.');
    return true;
  }
  if (confirmedPhone !== normalizePhone(pending.phone)) {
    await sendMaxMessage(chatId, 'Этот аккаунт MAX привязан к другому номеру. Введите на сайте номер, который используется в MAX.');
    return true;
  }

  // Administrators get stock access only after MAX confirms the actual
  // sender owns the number assigned by their super-administrator.
  if (pending.role === 'admin') {
    const admin = db.prepare('SELECT COALESCE(max_phone,phone) AS phone FROM admins WHERE id=? AND active=1').get(pending.account_id);
    const raw=String(contact.payload.vcf_info||'').replace(/\r?\n[ \t]/g,'').match(/^TEL(?:;[^:]*)?:(.+)$/im)?.[1];
    const {normalizeRussianPhone}=require('./miniapp-phone-identity');
    const verified=normalizeRussianPhone(raw);
    if (!admin || !verified || !/^79\d{9}$/.test(verified) || normalizeRussianPhone(admin.phone)!==verified || normalizeRussianPhone(pending.phone)!==verified) {
      await sendMaxMessage(chatId, 'Привязка устарела: номер или доступ администратора изменён. Запросите новую ссылку.');
      return true;
    }
  }

  db.prepare(`
    UPDATE max_login_tokens
    SET verified = 1, chat_id = ?
    WHERE id = ? AND verified = 0
  `).run(String(chatId), pending.id);
  if (pending.role === 'admin') {
    // /stock works immediately, without waiting for a browser polling request.
    db.prepare('UPDATE admins SET max_chat_id = ? WHERE id = ? AND active = 1')
      .run(String(chatId), pending.account_id);
  }
  await sendMaxMessage(chatId, '✅ Номер подтверждён. Вернитесь на сайт — личный кабинет откроется автоматически.');
  if (pending.role === 'task_assignee') {
    if (pending.account_id) {
      db.prepare("UPDATE task_assignees SET max_chat_id = ?, updated_at = datetime('now') WHERE id = ? AND active = 1")
        .run(String(chatId), pending.account_id);
    } else {
      const wantedPhone = normalizePhone(pending.phone);
      const assignee = db.prepare('SELECT id, phone FROM task_assignees WHERE active = 1').all()
        .find((row) => normalizePhone(row.phone) === wantedPhone);
      if (assignee) {
        db.prepare("UPDATE task_assignees SET max_chat_id = ?, updated_at = datetime('now') WHERE id = ?")
          .run(String(chatId), assignee.id);
      }
    }
    await sendTaskInbox(chatId);
  }
  return true;
}


async function deliverApprovedStock(chatId, selection) {
  if(typeof chatId==='number'&&!Number.isSafeInteger(chatId))throw Error('Invalid stock chat');
  const source=require('node:path').resolve(db.DB_PATH),id=String(chatId);
  const {readMaxStockPage}=require('./max-payout-reader.cjs');
  const {decodeReport}=require('./max-stock-report-read.cjs');
  const allowed=()=>require('./site-health').canInspectPersistentStorage();
  if(!allowed())throw Error('Stock storage gate closed');
  const result=await readMaxStockPage(source,{kind:'report',chatId:id,selection});
  if(result?.status!=='ok')throw Error('Stock report unavailable');
  const {pages,proof}=decodeReport(result.text,selection);
  for (const message of pages) {
    if(!allowed())throw Error('Stock storage gate closed');
    const check=await readMaxStockPage(source,{kind:'verify',chatId:id,selection,proof});
    if(check?.status!=='ok'||check.text!=='authorized')throw Error('Stock access changed or unavailable');
    const sent=await sendMaxMessage(chatId,message);
    if (sent?.ok===false) throw new Error('MAX did not accept stock message');
  }
}

async function sendSupportResultToMax(chatId,result){
  if(result?.ok && result.ticket){
    const sent=await support.notifyAdmins(result.ticket,result.followup?'followup':'new',result.body);
    await sendMaxMessage(chatId,support.confirmation(result.ticket,sent,!!result.followup));
  }else if(result?.message)await sendMaxMessage(chatId,result.message);
}

async function processUpdate(update) {
  if (!update || typeof update !== 'object') return;

  if (update.update_type === 'message_callback') {
    const callback = update.callback || {};
    const message = callback.message || update.message || {};
    const payload = callback.payload || callback.data || (callback.button && callback.button.payload);
    const chatId = update.chat_id || callback.chat_id || (message.recipient && message.recipient.chat_id);

    const callbackId = callback.callback_id || update.callback_id;
    // Reserve moderation is handled only by its isolated cloud receiver.
    if(typeof payload==='string'&&payload.startsWith('rclub:'))return;
    if(require('./partner-club-max-edit').isCallback(payload)){
      const recipient=message.recipient,actor=callback.user?.user_id;
      const ownDialog=recipient?.chat_type==='dialog'&&actor!=null&&callback.user?.is_bot!==true&&
        recipient.user_id!=null&&String(actor)===String(recipient.user_id)&&
        String(recipient.chat_id)===String(chatId)&&
        (typeof actor!=='number'||Number.isSafeInteger(actor))&&
        (typeof chatId!=='number'||Number.isSafeInteger(chatId))&&
        require('./routes-partner-club').isMaxClubModerator(chatId);
      if(!ownDialog)return;
      // Acknowledge the button before the provider reads and possible edit.
      await answerMaxCallback(callbackId,'Запрос принят. Проверяю публикацию.',false);
      const result=await getPublishedClubEditor().callback(chatId,actor,payload);
      if(result?.message&&require('./routes-partner-club').isMaxClubModerator(chatId))
        await sendMaxMessage(chatId,result.message,result.attachments);
      return;
    }
    if(/^club:(?:send|edit|reject|reroll):\d+:[a-f0-9]{16}$/.test(String(payload||''))){
      const club=require('./routes-partner-club');
      const recipient=message.recipient;
      const actor=callback.user?.user_id;
      const ownDialog=recipient?.chat_type==='dialog'&&actor!=null&&callback.user?.is_bot!==true&&
        recipient.user_id!=null&&String(actor)===String(recipient.user_id)&&
        String(recipient.chat_id)===String(chatId)&&
        (typeof actor!=='number'||Number.isSafeInteger(actor))&&
        (typeof chatId!=='number'||Number.isSafeInteger(chatId))&&
        club.isMaxClubModerator(chatId);
      if(!ownDialog){
        // Do not replace the real review card on an untrusted callback.
        return;
      }
      const result=await club.handleMaxClubCallback(chatId,payload);
      await answerMaxCallback(callbackId,result?.ok?'✅ Решение обработано.':'⚠️ Проверьте состояние черновика.',true);
      if(result?.message)await sendMaxMessage(chatId,result.message);
      return;
    }
    if (payload === 'support:start') {
      const senderId = callback.user && (callback.user.user_id || callback.user.id) ||
        callback.sender && callback.sender.user_id || update.user_id;
      const result=support.startDraft('max',chatId,senderId);
      await answerMaxCallback(callbackId,result.ok?'✅ Укажите название точки следующим сообщением.':'⚠️ Откройте личный чат с ботом.');
      if(chatId)await sendMaxMessage(chatId,result.message);
      return;
    }
    if (/^dgis:(?:yes|edit|no):[0-9a-f]{18}$/.test(String(payload||''))) {
      const result=chatId
        ? import2gisLead.handle2gisCallback('max',chatId,payload)
        : {ok:false,message:'Невозможно определить личный чат для согласования.'};
      // MAX callback API closes the button spinner and invalidates the old
      // approval keyboard. Result is sent separately in the same private chat.
      await answerMaxCallback(callbackId,
        result?.ok ? '✅ Решение обработано.' : '⚠️ '+String(result?.message||'Ошибка'),true);
      if(chatId && result?.message)await sendMaxMessage(chatId,result.message);
      return;
    }

    const stockMatch=String(payload || '').match(/^stk:(yes|no):([0-9]{1,15})$/);
    if (stockMatch) {
      if (!chatId) {
        await answerMaxCallback(callbackId,'⚠️ Не удалось определить диалог. Отправьте /stock ещё раз.');
        return;
      }
      const decision=pointStock().decideStockApproval(chatId,stockMatch[1],stockMatch[2]);
      await answerMaxCallback(callbackId, !decision.ok
        ? '⚠️ '+decision.message
        : decision.cancelled
          ? '❌ Отчёт отменён.'
          : '✅ Подтверждено. Отправляю актуальные остатки отдельным сообщением…', true);
      if (!decision.ok || decision.cancelled) {
        await sendMaxMessage(chatId,decision.message);
        return;
      }
      let success=false;
      try {
        await deliverApprovedStock(chatId,decision.selection);
        success=true;
      } catch(error) {
        console.warn('[MAX stock] report failed:',error.message);
        await sendMaxMessage(chatId,'⚠️ Остатки получить не удалось. Повторите /stock или обратитесь к администратору.');
      } finally {
        pointStock().finishStockApproval(decision.id,success);
      }
      return;
    }
    if (payload === 'menu:tasks' || payload === 'menu:stock') {
      await answerMaxCallback(callbackId,'✅ Запрос принят. Отвечаю новым сообщением.');
      if (!chatId) return;
      if (payload === 'menu:tasks') await sendTaskInbox(chatId);
      else await requestMaxStock(chatId, { kind: 'summary', page: 1 });
      return;
    }
    const result = handleTaskCallback('max', chatId, payload);
    if (result) {
      await answerMaxCallback(callbackId,'✅ Действие обработано.');
      if (chatId) await sendMaxMessage(chatId, result.message);
    }
    return;
  }

  if (update.update_type === 'bot_started') {
    if (update.payload) await handleLoginStart(update.chat_id, update.payload);
    else if (update.chat_id) {
      await sendMaxHelp(update.chat_id);
    }
    return;
  }

  if (update.update_type !== 'message_created' || !update.message) return;
  if (await handleContactMessage(update.message)) return;

  const text = update.message.body && update.message.body.text;
  const chatId = update.message.recipient && update.message.recipient.chat_id;
  const cleaned = String(text || '').trim();
  // Never consume reserve review commands as a support or task response.
  if(/^\/rclub(?:text)?(?:\s|$)/i.test(cleaned))return;
  const senderId=update.message.sender && update.message.sender.user_id;
  // MAX webhook is already authenticated. Reject groups and notifications
  // without an actual sender (never treat a chat identifier as sender proof).
  const contactType=update.message.recipient && update.message.recipient.chat_type;
  if(/^\/ownerops(?:\s|$)/i.test(cleaned)){
    if(require('./report-access').maxOwnerIdentity(update.message,db))await sendMaxMessage(chatId,'Оперативные PDF-сводки удалены. Используйте кабинет собственника.');
    return;
  }
  if(/^\/deposit(?:\s|$)/i.test(cleaned)){
    await require('./max-deposit-report').handle(update.message,cleaned,sendMaxMessage);
    return;
  }
  if(/^\/(?:payouts|debts)(?:\s|$)/i.test(cleaned)){
    await require('./max-payout-report').handle(update.message,cleaned,sendMaxMessage);
    return;
  }
  if(/^\/cloudstatus(?:\s|$)/i.test(cleaned)){
    await require('./max-owner-cloud-status.cjs').handleMaxOwnerCloudStatus(update.message,cleaned,sendMaxMessage);
    return;
  }
  if(/^\/expensecloud(?:\s|$)/i.test(cleaned)){
    await require('./max-owner-expense-cloud.cjs').handleMaxOwnerExpenseCloud(update.message,cleaned,sendMaxMessage);
    return;
  }
  if(/^\/usageaudit$/i.test(cleaned)){
    await require('./feature-usage-audit').handle(update.message,sendMaxMessage);
    return;
  }
  if(/^\/diskplan(?:\s|$)/i.test(cleaned)){
    await require('./max-owner-disk-inventory.cjs').handleMaxOwnerDiskInventory(update.message,cleaned,sendMaxMessage);
    return;
  }
  if(/^\/ownerpdf\s+gdlabels(?:\s|$)/i.test(cleaned)){
    if(require('./report-access').maxOwnerIdentity(update.message,db))await sendMaxMessage(chatId,'Отчёт ГД удалён.');
    return;
  }
  if(/^\/ownerpdf(?:_archive)?(?:\s|$)/i.test(cleaned)){
    if(require('./report-access').maxOwnerIdentity(update.message,db))await sendMaxMessage(chatId,'PDF-отчёты собственников удалены. Используйте кабинет собственника.');
    return;
  }
  const ownPrivate=!!chatId && !!senderId && (!contactType ||
    contactType==='dialog' || contactType==='private');
  // Group IDs are only disclosed within the group itself; this does not bind it.
  if (contactType==='chat' && /^\/chatid$/i.test(cleaned)) {
    const id=String(chatId??'');
    if (/^-?\d{1,19}$/.test(id) && (typeof chatId!=='number'||Number.isSafeInteger(chatId)))
      await sendMaxMessage(chatId,'🐾 ID этой группы MAX: '+id+'\nСкопируйте число для подключения клуба через личный Telegram или MAX модератора.');
    return;
  }
  // Export only identity and group IDs, never a secret, and never send to
  // a group. This command makes no subscription or cloud changes.
  if(/^\/reserveclubid$/i.test(cleaned)){
    if(contactType!=='dialog'||update.message.sender?.is_bot!==false)return;
    const club=require('./routes-partner-club');
    if(!club.isMaxClubModerator(chatId))return;
    try{
      const bot=await maxApi('/me',{redirect:'error'});
      const binding=require('./reserve-club-binding').makeBinding({
        message:update.message,isModerator:club.isMaxClubModerator,settings:club.settings(),
        maxGroup:require('./partner-club-max').configured(),bot});
      if(!binding){
        await sendMaxMessage(chatId,'Резервный клуб: не удалось подтвердить личный диалог, бота или активные группы. Настройки не изменены.');
        return;
      }
      await sendMaxMessage(chatId,'Настройки резервного согласования (только идентификаторы, без токенов). Скопируйте JSON для настройки RESERVE_CLUB_BINDING:\n'+JSON.stringify(binding));
    }catch{
      await sendMaxMessage(chatId,'Резервный клуб: проверка не удалась. Настройки не изменены.');
    }
    return;
  }
  // Published-edit commands must never become task or support messages.
  if(require('./partner-club-max-edit').isCommand(cleaned)){
    if(contactType!=='dialog'||!senderId||!chatId||update.message.sender?.is_bot===true||
      (typeof chatId==='number'&&!Number.isSafeInteger(chatId))||
      (typeof senderId==='number'&&!Number.isSafeInteger(senderId)))return;
    const club=require('./routes-partner-club');
    if(!club.isMaxClubModerator(chatId))return;
    const result=await getPublishedClubEditor().command(chatId,senderId,cleaned);
    if(result?.message&&club.isMaxClubModerator(chatId))
      await sendMaxMessage(chatId,result.message,result.attachments);
    return;
  }
  // Club commands are private to the configured super-admin. Group IDs
  // are discovered with /chatid, but never used as moderator identities.
  if(/^\/(?:club|clubpost|clubtext|clubcancel|clubmax|clubtg)(?:\s|$)/i.test(cleaned)){
    if(contactType!=='dialog'||!senderId||!chatId||update.message.sender?.is_bot===true||
      (typeof chatId==='number'&&!Number.isSafeInteger(chatId))||
      (typeof senderId==='number'&&!Number.isSafeInteger(senderId)))return;
    const club=require('./routes-partner-club');
    if(!club.isMaxClubModerator(chatId)){
      await sendMaxMessage(chatId,'🔒 Команды клуба доступны только назначенному модератору. Подключите личный MAX в кабинете супер-администратора.');
      return;
    }
    let result;
    if(/^\/club(?:\s|$)/i.test(cleaned))result=await club.showClubDrafts(chatId,'max',cleaned.replace(/^\/club\s*/i,'').trim()||null);
    else if(/^\/clubmax(?:\s|$)/i.test(cleaned))result=await club.controlClubMax(chatId,cleaned,'max');
    else if(/^\/clubtg(?:\s|$)/i.test(cleaned))result=await club.retryClubTelegram(chatId,cleaned,'max');
    else if(/^\/clubtext(?:\s|$)/i.test(cleaned))result=await club.handleMaxClubEdit(chatId,cleaned);
    else if(/^\/clubcancel(?:\s|$)/i.test(cleaned))result=club.cancelMaxClubEdit(chatId);
    else{
      const body=cleaned.replace(/^\/clubpost\s*/i,'');
      result=body?await club.createMaxClubPost(chatId,body,update.message.body?.mid):{ok:false,message:'✍️ Напишите /clubpost и текст публикации одним сообщением. Черновик будет показан для согласования.'};
    }
    if(result?.message)await sendMaxMessage(chatId,result.message);
    return;
  }
  if (/^\/support(?:\s|$)/i.test(cleaned)) {
    if (!ownPrivate) {
      await sendMaxMessage(chatId,'Обратитесь в поддержку в личном чате с ботом MAX.');
      return;
    }
    const matched=cleaned.match(/^\/support(?:\s+([\s\S]+))?$/i);
    const result=support.startDraft('max',chatId,senderId,matched?.[1]);
    await sendSupportResultToMax(chatId,result);
    return;
  }
  if(/^\/support_add(?:\s|$)/i.test(cleaned)) {
    const match=cleaned.match(/^\/support_add\s+(\d{1,12})\s+([\s\S]+)$/i);
    const result=!ownPrivate?{message:'🔒 Только из личного чата.'}:
      !match?{message:'Формат: /support_add 123 ваше сообщение'}:
      support.clientAdd('max',chatId,senderId,match[1],match[2]);
    await sendSupportResultToMax(chatId,result);
    return;
  }
  if(/^\/support_history(?:\s|$)/i.test(cleaned)) {
    const match=cleaned.match(/^\/support_history\s+(\d{1,12})(?:\s+(\d{1,3}))?$/i);
    const result=!ownPrivate?{message:'🔒 Только из личного чата.'}:
      !match?{message:'Формат: /support_history 123'}:
      support.history('max',chatId,senderId,match[1],match[2]||1);
    await sendMaxMessage(chatId,result.message);
    return;
  }
  if(/^\/support_close(?:\s|$)/i.test(cleaned)) {
    const match=cleaned.match(/^\/support_close(?:\s+(\d{1,12}))?$/i);
    const result=!ownPrivate?{message:'🔒 Только из личного чата.'}:
      !match?{message:'Формат: /support_close 123'}:
      await support.closeTicket('max',chatId,senderId,match[1]||null);
    await sendMaxMessage(chatId,result.message);
    return;
  }
  if(/^\/support_inbox$/i.test(cleaned)) {
    await sendMaxMessage(chatId,ownPrivate?support.inbox('max',chatId).message:
      '🔒 Список обращений доступен только подключённым администраторам.');
    return;
  }
  if(/^\/support_reply(?:\s|$)/i.test(cleaned)) {
    const match=cleaned.match(/^\/support_reply\s+(\d{1,12})\s+([\s\S]+)$/i);
    const result=!ownPrivate?{message:'🔒 Только для подключённых администраторов.'}:
      !match?{message:'Формат: /support_reply 123 текст ответа'}:
      await support.replyToTicket('max',chatId,senderId,match[1],match[2]);
    await sendMaxMessage(chatId,result.message);
    return;
  }
  if(/^\/cancel$/i.test(cleaned)&&ownPrivate&&support.cancelDraft('max',chatId)) {
    await sendMaxMessage(chatId,'Ввод обращения отменён.');
    return;
  }
  if(ownPrivate && cleaned && !cleaned.startsWith('/') &&
      support.getOpenTicket('max',chatId,senderId)) {
    const additional=support.appendToOpenTicket('max',chatId,senderId,cleaned);
    await sendSupportResultToMax(chatId,additional);
    return;
  }
  if(ownPrivate) {
    const result=support.consumeDraft('max',chatId,senderId,
      [update.message.sender.first_name,update.message.sender.last_name].filter(Boolean).join(' ')||
        update.message.sender.name||'Клиент',cleaned);
    if(result){
      await sendSupportResultToMax(chatId,result);
      return;
    }
  }
  if (/^\/(?:start|help|commands|menu)$/i.test(cleaned) || /^команды$/i.test(cleaned)) {
    await sendMaxHelp(chatId);
    return;
  }
  if (/^\/(?:app|shop|miniapp)$/i.test(cleaned)) {
    await sendMaxMiniApp(chatId);
    return;
  }
  // MAX may share the same 2GIS URLs as Telegram. Check bot-linked staff role.
  if (chatId) {
    const imported = await import2gisLead.handle2gisText('max', chatId, cleaned);
    if (imported) {
      await sendMaxMessage(chatId, imported.message, imported.attachments);
      return;
    }
  }
  const stockCommand=/^\/stock(?:\s|$)/i.test(String(text||'').trim())
    ?pointStock().parseStockCommand(text):null;
  if (stockCommand) {
    if (!chatId) return;
    if (stockCommand.error) {
      await sendMaxMessage(chatId,stockCommand.error);
      return;
    }
    await requestMaxStock(chatId, stockCommand);
    return;
  }
  if (/^\/tasks$/i.test(String(text || '').trim()) || /^мои поручения$/i.test(String(text || '').trim())) {
    await sendTaskInbox(chatId);
    return;
  }
  const taskStatus = handleTaskStatusMessage('max', chatId, text);
  if (taskStatus) {
    await sendMaxMessage(chatId, taskStatus.message);
    return;
  }
  const match = String(text || '').match(/^\/start\s+([A-Za-z0-9_-]{1,128})$/);
  if (match) await handleLoginStart(chatId, match[1]);
}

module.exports = {
  MAX_BOT_COMMANDS, configureMaxCommands, buildMaxHelp,
  maxMiniAppKeyboard, sendMaxMiniApp,
  webhookStatus, ensureMaxWebhookUpdates,
  isConfigured,
  normalizePhone,
  phoneFromVcard,
  processUpdate,
  answerMaxCallback,
  sendMaxMessage, getClubMaxChat, postClubMaxMessage, sendClubMaxReview,
};
