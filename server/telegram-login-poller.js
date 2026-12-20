// telegram-login-poller.js — фоновый опрос Telegram (long polling) для входа
// в личный кабинет клиента через бота. Бот не может написать клиенту первым,
// поэтому клиент сам открывает диалог по ссылке-приглашению с токеном
// (t.me/BOT?start=ТОКЕН) — это и есть подтверждение входа.
'use strict';
// Redeploy trigger: refresh Telegram /chatid group command handler (2026-10-22).


const db = require('./db');
const {mapImport:import2gisLead,taskDue,taskCreate,expense,expenseFiles,messageEdits}=require('./bot-optional-flows');
require('./bot-draft-schema').ensureEditDraftSchema(db);
const crypto = require('node:crypto');
const {
  getTaskInbox,
  getTaskPage, taskPageMessage, taskListMarkup, handleTaskListNavigation,
  handleTaskCallback,
  handleTaskStatusMessage,
  taskBotCard,
  taskButtons,
} = require('./task-bot-actions');
const {
  handleTaskDueCallback, handleTaskDueMessage, cancelTaskDueInput,
} = taskDue;
const {
  cancelTaskCreation,
  handleTaskCreateCallback,
  handleTaskCreateMessage,
  startTaskCreation,
} = taskCreate;
const {
  cancelExpenseCreation,
  handleExpenseCallback,
  handleExpenseMessage,
  startExpenseCreation,
} = expense;
const { handleExpenseAttachmentMessage,processPendingExpenseAttachments } = expenseFiles;

const TG_TOKEN = process.env.TG_TOKEN || '';
const {createPartnerReminderTick,testPrivateReminder}=require('./partner-reminder');
const reminderRecipient=()=>require('./routes-partner-club').reviewerForClub();
const sendPrivatePartnerReminder=async(chat,text)=>{
  const result=await callBotApi('sendMessage',{chat_id:chat,text});
  return Number.isInteger(result?.message_id)&&result.message_id>0;
};
const partnerReminderTick=createPartnerReminderTick({database:db,recipient:reminderRecipient,send:sendPrivatePartnerReminder});
const { createBotConfigSync } = require('./bot-config-sync');
const { recordVerifiedTelegramContact } = require('./miniapp-phone-identity');
const { bindTelegramAccount } = require('./telegram-connection-alerts');
const { commandsMenuButton, miniAppInlineKeyboard, miniAppDirectLinkMarkup } = require('./miniapp-bot-links');
const {launchProbe}=require('./miniapp-launch-probe');
// Report engines are approval-only. Parsing every SQL/CSV renderer at bot
// startup costs RAM even on days when nobody requests a report.
const lazyReport = (file, name) => (...args) => require(file)[name](...args);
const collectSalesWeekReport = lazyReport('./sales-week-report','collectSalesWeekReport');
const formatSalesWeekReport = lazyReport('./sales-week-report','formatSalesWeekReport');
const buildSalesWeekCsv = lazyReport('./sales-week-report','buildSalesWeekCsv');
const {adminCanReadSales,mayReadOwnerReport}=require('./report-access');
const currentKrasnoyarskYear = lazyReport('./business-year-report','currentKrasnoyarskYear');
const collectBusinessYearReport = lazyReport('./business-year-report','collectBusinessYearReport');
const formatBusinessYearReport = lazyReport('./business-year-report','formatBusinessYearReport');
const buildBusinessYearCsv = lazyReport('./business-year-report','buildBusinessYearCsv');
const buildBusinessPointsCsv = lazyReport('./business-year-report','buildBusinessPointsCsv');
const { sendTelegramCsvDocument } = require('./telegram-csv-upload');
const collectWarehouseStockReport = lazyReport('./warehouse-telegram-report','collectWarehouseStockReport');
const formatWarehouseStockMessages = lazyReport('./warehouse-telegram-report','formatWarehouseStockMessages');
const formatWarehouseStockSummary = lazyReport('./warehouse-telegram-report','formatWarehouseStockSummary');
const buildWarehouseStockCsv = lazyReport('./warehouse-telegram-report','buildWarehouseStockCsv');
const collectNoGroomerReport = lazyReport('./no-groomer-report','collectNoGroomerReport');
const formatNoGroomerReport = lazyReport('./no-groomer-report','formatNoGroomerReport');
const buildNoGroomerCsv = lazyReport('./no-groomer-report','buildNoGroomerCsv');
const collectPayoutBrief = lazyReport('./payout-brief','collectPayoutBrief');
const formatPayoutBriefMessage = lazyReport('./payout-brief','formatPayoutBriefMessage');
const formatRecipientPayoutMessage = lazyReport('./payout-brief','formatRecipientPayoutMessage');
const buildPayoutBriefCsv = lazyReport('./payout-brief','buildPayoutBriefCsv');
const newProductBroadcast = require('./new-product-broadcast');
const tierApprovals = require('./partner-tier-approvals');
const reportApprovals = require('./report-approvals');
const support = require('./bot-support');
let lastUpdateId = 0;
let polling = false;

const BOT_NAME = 'ХвостМаркет';
const BOT_DESCRIPTION = 'Покупайте товары для питомцев, открывайте свои кабинеты, получайте уведомления и управляйте поручениями ХвостМаркета.';
const BOT_SHORT_DESCRIPTION = 'Магазин, кабинеты и уведомления ХвостМаркета.';

async function callBotApi(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error((data && data.description) || `Telegram API: HTTP ${res.status}`);
  }
  return data.result;
}

// Telegram has separate default/private/language-scoped command lists.
// Keep a single source of truth for all scopes and for verification.
const TELEGRAM_BOT_COMMANDS = Object.freeze([
      { command: 'start', description: 'Открыть помощника ХвостМаркета' },
      { command: 'app', description: '🐾 Открыть ХвостМаркет — все возможности' },
      { command: 'phone', description: '🔐 Подтвердить свой номер для кабинета' },
      { command: 'support', description: '🆘 Написать в поддержку ХвостМаркета' },
      { command: 'tasks', description: 'Мои активные поручения' },
      { command: 'taskpdf', description: 'Свежий PDF моих поручений' },
      { command: 'ownerpdf', description: '📄 Итоги месяца для собственников' },
      { command: 'reports', description: '📊 Отчёты: сформировать после подтверждения' },
      { command: 'newtask', description: 'Создать новую задачу' },
      { command: 'expense', description: 'Добавить трату бизнеса' },
      // Legacy report commands remain callable manually; use /reports as the single entry point.

      { command: '2gis', description: '📍 Добавить заведение из 2ГИС в обзвон' },
      { command: 'contact', description: 'Контакт из Яндекс Карт или 2ГИС' },

      { command: 'tierapprovals', description: 'Согласовать изменение процента грумера' },
      { command: 'clubpost', description: 'Сообщение в Клуб партнёров' },
      { command: 'edit', description: '✏️ Изменить публикацию бота в группе' },
      { command: 'newproduct', description: '📷 Рассылка о новом товаре' },
      { command: 'cancel', description: 'Отменить текущее действие' },
      { command: 'help', description: 'Как пользоваться ботом' },
      { command: 'chatid', description: 'Показать ID текущей группы' },
]);
const TELEGRAM_COMMAND_SCOPES = Object.freeze([
  { name: 'default', options: { scope: { type: 'default' } } },
  { name: 'private', options: { scope: { type: 'all_private_chats' } } },
  { name: 'private_ru', options: { scope: { type: 'all_private_chats' }, language_code: 'ru' } },
]);
const botProfileSync = createBotConfigSync('telegram-profile', {
  token: TG_TOKEN, name: BOT_NAME, description: BOT_DESCRIPTION,
  short_description: BOT_SHORT_DESCRIPTION, menu_button: commandsMenuButton(),
  commands: TELEGRAM_BOT_COMMANDS, scopes: TELEGRAM_COMMAND_SCOPES,
});
let commandSyncInFlight = null;
let commandMenuRetryTimer = null;
let commandMenuRetryCount = 0;

async function syncTelegramBotCommands() {
  if (!TG_TOKEN) return { ok: false, skipped: true, failed: ['TG_TOKEN'] };
  if (commandSyncInFlight) return commandSyncInFlight;
  commandSyncInFlight = (async () => {
    const failed = [];
    const errors = [];
    for (const item of TELEGRAM_COMMAND_SCOPES) {
      try {
        await callBotApi('setMyCommands', { commands: TELEGRAM_BOT_COMMANDS, ...item.options });
        const actual = await callBotApi('getMyCommands', item.options);
        const expected = TELEGRAM_BOT_COMMANDS.map(command => command.command);
        const found = Array.isArray(actual) ? actual.map(command => command.command) : [];
        if (JSON.stringify(found) !== JSON.stringify(expected)) {
          throw new Error('список Telegram после публикации не совпал с кодом');
        }
      } catch (error) {
        failed.push(item.name);
        errors.push(error);
        console.warn('Telegram: меню команд не синхронизировано ('+item.name+'):',
          error.message);
      }
    }
    if (failed.length === 0) {
      console.log('Telegram: меню команд проверено (default, private, private_ru), /contact доступна');
    }
    return { ok: failed.length === 0, failed, errors };
  })();
  try { return await commandSyncInFlight; }
  finally { commandSyncInFlight = null; }
}

async function scheduleBotMenuRetry(waitMs) {
  if (!polling || commandMenuRetryTimer || commandMenuRetryCount >= 4) return;
  const delays = [60000, 300000, 900000, 1800000];
  // A Telegram 429 can demand a 20+ hour pause. Persist and honour it,
  // including across Amvera redeploys, instead of retrying every minute.
  // Reuse the already computed cooldown after check()/failed(). A manual
  // command may still need one fresh read of the durable marker.
  if(waitMs===undefined)waitMs=(await botProfileSync.check()).waitMs;
  if (!polling || commandMenuRetryTimer || commandMenuRetryCount >= 4) return;
  const delay = Math.max(delays[commandMenuRetryCount++],waitMs||0);
  commandMenuRetryTimer = setTimeout(async () => {
    commandMenuRetryTimer = null;
    if (!polling) return;
    const result = await configureBotProfile();
    if (result.ok) commandMenuRetryCount = 0;
  }, delay);
  commandMenuRetryTimer.unref?.();
}

// Отображаемое имя, описание и меню команд поддерживаем из кода, чтобы после
// очередного деплоя бот не оставался оформлен под старый бренд. Ошибка любой
// из этих косметических операций не должна останавливать вход и уведомления.
async function configureBotProfile() {
  if (!TG_TOKEN) return { ok: false, skipped: true };
  const plan = await botProfileSync.check();
  if (!plan.sync) {
    if (plan.reason === 'cooldown') await scheduleBotMenuRetry(plan.waitMs);
    return { ok: plan.reason === 'unchanged', skipped: true, reason: plan.reason };
  }
  const operations = [
    ['setMyName', { name: BOT_NAME }],
    ['setMyDescription', { description: BOT_DESCRIPTION }],
    ['setMyShortDescription', { short_description: BOT_SHORT_DESCRIPTION }],
    ['setChatMenuButton', { menu_button: commandsMenuButton() }],

  ];
  const [results, commands] = await Promise.all([
    Promise.allSettled(operations.map(([method, body]) => callBotApi(method, body))),
    syncTelegramBotCommands(),
  ]);
  const failed = results
    .map((result, index) => ({ result, method: operations[index][0] }))
    .filter(({ result }) => result.status === 'rejected');
  for (const { result, method } of failed) {
    console.warn(`Telegram: не удалось обновить ${method}:`, result.reason.message);
  }
  const failures = failed.map(({ method }) => method);
  if (!commands.ok) failures.push(...commands.failed.map(name => 'commands:' + name));
  if (failures.length) {
    const waitMs=await botProfileSync.failed([
      ...failed.map(({ result }) => result.reason),
      ...(commands.errors || []),
    ]);
    await scheduleBotMenuRetry(waitMs);
  } else {
    await botProfileSync.succeeded();
    console.log('Telegram: конфигурация сохранена; повторная настройка при обычном деплое не требуется');
  }
  return { ok: failures.length === 0, failed: failures, commands };
}

// Короткий 4-значный код — запасной способ подтвердить вход, если сайт не
// подхватил это автоматически (например, вкладка была перезагружена и
// потеряла исходный длинный token, или опрос на фронтенде просто не дошёл
// до сервера). Код привязан к тому же токену и живёт до его истечения.
function generateLoginCode() {
  return String(crypto.randomInt(1000, 10000));
}

async function replyToChat(chatId, text, replyMarkup, parseMode) {
  try {
    await callBotApi('sendMessage', {
      chat_id: chatId,
      text,
      ...(parseMode ? { parse_mode: parseMode } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  } catch (e) {
    console.warn('Не удалось ответить в Telegram-чат:', e.message);
  }
}

function buildWelcomeMessage() {
  return [
    '🐾 ХвостМаркет',
    '',
    'Одна кнопка открывает магазин и все ваши кабинеты прямо в Telegram. Я также помогу войти на сайт и буду присылать уведомления о продажах, заказах и вознаграждениях.',
    '',
    'Нажмите «🐾 Открыть ХвостМаркет» или отправьте /app. После подтверждения телефона увидите только доступные вам разделы.',
    'Нужна помощь? /support — бот запросит название точки, контактный телефон и вопрос. Переписка продолжится в этом чате до /support_close. История: /support_history.',
    '',
    'Сотрудникам: /tasks откроет список задач, /taskpdf пришлёт PDF-сводку, /newtask создаст задачу, а /expense запишет трату бизнеса.',
    'Менеджерам и администраторам: /contact ссылка — контакт из Яндекс Карт или 2ГИС с согласованием. /2gis также работает.',
    'Администраторам: /reports — единое меню из 7 разделов, отчёты создаются после подтверждения. Прежние команды /salesweek, /business, /businesspoints, /stock, /nogroomer и /payouts продолжают работать. /debts — вся задолженность за всё время. /partner10 — итоги последних 10 суток, включая сегодня, для рассылки.',
    'Супер-администратору: /ownerpdf — PDF-итоги завершённого месяца; /ownerpdf 2026-11 — выбранный месяц; /ownerpdf_archive — архив от 16.11.2026; /newproduct — рассылка новинки; /tierapprovals — заявки на снижение процента грумеров.',
    'Администраторам: ответьте /edit на сообщение бота в Клубе партнёров, затем пришлите новый текст боту лично.',
    '',
    'Для быстрого входа в Mini App подтвердите свой номер Telegram — увидите зарегистрированные кабинеты без ввода пароля. Для админки нужна предварительная привязка Telegram из аккаунта сайта.',
  ].join('\n');
}

function botActionButtons(chatId) {
  const keyboard = [...miniAppInlineKeyboard({ fresh: true }), [
    { text: '🆘 Написать в поддержку', callback_data: 'support:start' },
  ], [
    { text: '➕ Новая задача', callback_data: 'newtsk:start' },
    { text: '💳 Добавить трату', callback_data: 'expense:start' },
  ]];
  if (chatId && adminCanReadSales(chatId)) {
    // Legacy callbacks are still accepted, but a single report menu replaces
    // six visually duplicated buttons in the bot welcome keyboard.
    if (newProductBroadcast.isBroadcaster(chatId)) {
      keyboard.push([{ text: '📷 Рассылка о новинке', callback_data: 'newprod:new' }]);
    }
  }
  if (chatId && (
    adminCanReadSales(chatId) ||
    require('./routes-partner-club').isClubModerator(chatId) ||
    tierApprovals.activeSuperAdmin(chatId)
  )) {
    keyboard.push([{ text: '📊 Отчёты · 7 разделов', callback_data: 'report:menu' }]);
  }
  if (chatId && mayReadOwnerReport(chatId,chatId)) {
    keyboard.push([{ text: '📄 Итоги месяца собственникам', callback_data: 'ownerpdf:send' }]);
  }
  if (chatId && tierApprovals.activeSuperAdmin(chatId)) {
    keyboard.push([{ text: '📉 Согласования комиссий', callback_data: 'tier:list' }]);
  }
  if (chatId && require('./routes-partner-club').isClubModerator(chatId)) {
    keyboard.push([{ text: '🐾 Сообщение партнёрам', callback_data: 'club:new' }]);
  }
  return { inline_keyboard: keyboard };
}

async function replyNewProduct(chatId, result) {
  if (!result) return;
  if (result.preview) {
    const photo = await newProductBroadcast.sendProductPhoto(
      chatId, result.preview.ref, result.preview.caption,
      result.preview.reply_markup
    );
    if (!photo.ok) {
      await replyToChat(chatId,
        '⚠️ Не удалось показать фото: ' + (photo.error || 'Ошибка Telegram') +
        '\nПришлите другое фото через кнопку «📷 Заменить фото».',
        { inline_keyboard: [
          [{ text: '📷 Заменить фото', callback_data: 'newprod:photo' }],
          [{ text: '❌ Отмена', callback_data: 'newprod:cancel' }],
        ] }
      );
      return;
    }
  }
  if (result.message) await replyToChat(chatId, result.message, result.reply_markup);
}

async function sendTaskInbox(chatId) {
  const result = taskPageMessage(getTaskPage('telegram', chatId));
  await replyToChat(chatId, result.message, result.replyMarkup || undefined);
}

async function requestBotReport(chatId,type,params={}) {
  if(type==='ownerpdf'&&reportApprovals.canRequest(chatId,type)){
    try{params={month:require('./owner-month-report').resolveOwnerMonth(params.month).key};}
    catch(error){await replyToChat(chatId,error.message);return {ok:false,error:error.message};}
  }
  const result=await reportApprovals.requestReport(chatId,type,params);
  if(!result.ok)await replyToChat(chatId,'🔒 '+result.error);
  return result;
}

async function sendFreshTaskPdf(chatId) {
  const result = await require('./task-daily-digest').sendManualTaskPdf(chatId);
  if (!result.ok) await replyToChat(chatId, result.message);
}

// В списках поручений обновляем одно сообщение, не засоряя переписку.
// Для PDF-документа editMessageText неприменим — открываем одну отдельную
// страницу списка; дальше переключения страниц идут в этом же сообщении.
async function editOrReplyTaskCard(callback, result) {
  const chatId = callback.message?.chat?.id;
  const messageId = callback.message?.message_id;
  if (chatId && messageId && typeof callback.message.text === 'string') {
    try {
      await callBotApi('editMessageText', {
        chat_id: chatId, message_id: messageId,
        text: result.message,
        ...(result.replyMarkup ? { reply_markup: result.replyMarkup } :
          { reply_markup: { inline_keyboard: [] } }),
      });
      return;
    } catch (e) {
      console.warn('[tasks] Не удалось обновить карточку, отправляем новую:', e.message);
    }
  }
  if (chatId) await replyToChat(chatId, result.message, result.replyMarkup);
}

async function sendSalesWeekCsv(chatId, csvText, period) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    const filename = 'sales-week-' + period.start_utc.slice(0,10) + '_' + period.end_utc.slice(0,10) + '.csv';
    form.append('caption', 'Подробные продажи по датам и точкам · ХвостМаркет');
    form.append('document', new Blob([csvText], { type: 'text/csv;charset=utf-8' }), filename);
    const response = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendDocument`, {
      method: 'POST', body: form, signal: controller.signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.description || ('Telegram HTTP ' + response.status));
    return true;
  } finally {
    clearTimeout(timeout);
  }
}


async function sendNoGroomerReport(chatId, days) {
  if (!adminCanReadSales(chatId)) {
    await replyToChat(chatId,
      '🔒 Список заказов без грумера доступен только администраторам ХвостМаркета в личном чате.');
    return;
  }
  try {
    const report = collectNoGroomerReport(days);
    await replyToChat(chatId, formatNoGroomerReport(report));
    if (!report.orders.length) return;
    const csv = buildNoGroomerCsv(report);
    const periodSuffix = days ? '-' + days + 'days' : '-all';
    const date = report.generated_at.slice(0,10);
    try {
      await sendPayoutBriefDocument(
        chatId, csv, 'HvostMarket_no_groomer' + periodSuffix + '_' + date + '.csv',
        'Заказы без грумера: номер, дата, точка, товары, сумма и причина. ' +
          report.period.description + '.',
        'text/csv;charset=utf-8'
      );
    } catch (error) {
      console.warn('Не удалось отправить CSV заказов без грумера:', error.message);
      await replyToChat(chatId,
        '⚠️ Сводка готова, но CSV не удалось отправить. Повторите /nogroomer позднее.');
    }
  } catch (error) {
    console.error('Ошибка отчёта по заказам без грумера:', error.message);
    await replyToChat(chatId,
      '⚠️ Не удалось собрать список заказов без грумера. Проверьте журналы сервера.');
  }
}

async function sendSalesWeekReport(chatId) {
  if (!adminCanReadSales(chatId)) {
    await replyToChat(chatId, '🔒 Отчёт по продажам доступен только администраторам ХвостМаркета с подключённым Telegram.');
    return;
  }
  try {
    const report = collectSalesWeekReport();
    await replyToChat(chatId, formatSalesWeekReport(report));
    const csv = buildSalesWeekCsv(report);
    try {
      await sendSalesWeekCsv(chatId, csv, report.period);
    } catch (error) {
      console.warn('Не удалось прикрепить CSV отчёта по продажам:', error.message);
      await replyToChat(chatId, '⚠️ Сводка сформирована, но CSV не удалось отправить. Повторите /salesweek позднее.');
    }
  } catch (error) {
    console.error('Ошибка формирования отчёта по продажам:', error.message);
    await replyToChat(chatId, '⚠️ Не удалось собрать отчёт. Проверьте журналы сервера.');
  }
}


// /stock [city_id|city_name] — только для администраторов в ЛИЧНОМ чате.
// На каждом запросе перечитывается реальная складская таблица SQLite.
async function sendWarehouseStockReport(chatId, citySelector = '') {
  if (!adminCanReadSales(chatId)) {
    await replyToChat(chatId,
      '🔒 Остатки центрального склада доступны только администраторам ХвостМаркета в личном чате.');
    return;
  }

  let report;
  try {
    report = collectWarehouseStockReport(citySelector);
  } catch (error) {
    if (error.code === 'UNKNOWN_WAREHOUSE_CITY') {
      const available = (error.cities || []).map(city =>
        city.name + ' — /stock ' + city.id).join('\n');
      await replyToChat(chatId,
        'Город не найден. Доступные городские склады:\n' +
        (available || 'Складские города ещё не заведены.') +
        '\n\nИспользуйте /stock для общего отчёта.');
    } else {
      console.error('[stock-report] Ошибка формирования складского отчёта:', error);
      await replyToChat(chatId,
        '⚠️ Не удалось получить актуальные остатки склада. Подробности в журнале Amvera.');
    }
    return;
  }

  try {
    const detailed = formatWarehouseStockMessages(report);
    // Не отправляем десятки отдельных сообщений, если ассортимент вырос.
    // CSV всегда содержит все позиции без ограничений на число строк.
    const messages = detailed.length <= 7
      ? (report.cities.length > 1
        ? [formatWarehouseStockSummary(report), ...detailed] : detailed)
      : [formatWarehouseStockSummary(report) +
        '\nПолный перечень слишком длинный для сообщений; все позиции — в CSV.'];
    const csv = buildWarehouseStockCsv(report);
    let failedTextPages = 0;
    for (const text of messages) {
      try {
        await callBotApi('sendMessage', { chat_id: chatId, text });
      } catch (error) {
        // Не теряем полный CSV из-за ошибки отправки одной текстовой страницы.
        console.warn('[stock-report] Текстовая страница не доставлена:', error.message);
        failedTextPages++;
      }
      // Не отправляем несколько сообщений подряд в обход лимитов Telegram.
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
    const selectedCity = citySelector && report.cities.length === 1
      ? '-' + report.cities[0].id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)
      : '-all';
    await sendTelegramCsvDocument({
      token: TG_TOKEN, chatId, csvText: csv,
      filename: 'warehouse-stock' + selectedCity + '-' +
        report.local_date + '.csv',
      caption: 'Актуальные остатки центральных складов ХвостМаркета · ' +
        report.local_time + ' (Красноярск)',
    });
    if (failedTextPages) {
      await replyToChat(chatId,
        '⚠️ Часть текстового отчёта не доставлена, но полный список остатков отправлен в CSV.');
    }
  } catch (error) {
    console.error('[stock-report] Ошибка отправки складского отчёта:', {
      message: error.message, telegramCode: error.telegramCode || null,
      status: error.status || null, retryAfter: error.retryAfter || null,
    });
    const reason = error.telegramCode
      ? 'Telegram вернул ошибку ' + error.telegramCode + '.'
      : 'Возникла ошибка доставки.';
    await replyToChat(chatId, '⚠️ Не удалось полностью доставить отчёт об остатках. ' +
      reason + ' Повторите /stock. Подробности в журнале Amvera.');
  }
}

// /business [ГГГГ] — финансовая динамика с начала календарного года
// по Красноярску или полный выбранный прошлый год.
async function sendBusinessYearReport(chatId, requestedYear) {
  if (!adminCanReadSales(chatId)) {
    await replyToChat(chatId,
      '🔒 Финансовая статистика доступна только администраторам ХвостМаркета в личном чате.');
    return;
  }
  let report;
  try {
    report = collectBusinessYearReport(requestedYear);
    await replyToChat(chatId, formatBusinessYearReport(report));
  } catch (error) {
    if (error.code === 'INVALID_BUSINESS_YEAR') {
      await replyToChat(chatId,
        'Укажите год от 2020 до ' + currentKrasnoyarskYear() +
        '. Например: /business или /business 2025.');
    } else {
      console.error('[business-report] Не удалось сформировать отчёт:', error);
      await replyToChat(chatId, '⚠️ Не удалось собрать бизнес-статистику. Проверьте журналы сервера.');
    }
    return;
  }
  // Подготавливаем каждый документ отдельно. Раньше исключение из
  // buildBusinessPointsCsv называлось "не удалось прикрепить файл", хотя
  // обращения к Telegram могло не быть вовсе.
  const files = [
    {
      filename: 'business-' + report.year + '.csv',
      caption: 'Помесячные показатели, затраты и расчётная прибыль · ХвостМаркет ' + report.year,
      create: () => buildBusinessYearCsv(report),
    },
    {
      filename: 'business-points-' + report.year + '.csv',
      caption: 'ВСЕ точки ХвостМаркета: даты регистрации, статусы, продажи, недостающие даты · ' + report.year,
      create: () => buildBusinessPointsCsv(report),
    },
  ];
  for (const file of files) {
    let csv;
    try {
      csv = file.create();
      if (typeof csv !== 'string' || !csv.length) {
        throw new Error('CSV returned an empty or invalid value');
      }
    } catch (error) {
      console.error('[business-report] Ошибка формирования CSV ' + file.filename + ':', error);
      await replyToChat(chatId, '⚠️ Не удалось сформировать файл «' + file.filename + '». Ошибка записана в журнал Amvera.');
      continue;
    }
    // Telegram ограничивает отправку нескольких сообщений подряд в один чат.
    // Интервал плюс корректный retry_after (429) находятся под контролем.
    await new Promise(resolve => setTimeout(resolve, 1200));
    try {
      await sendTelegramCsvDocument({
        token: TG_TOKEN, chatId, csvText: csv,
        filename: file.filename, caption: file.caption,
      });
      console.log('[business-report] CSV отправлен:', file.filename, 'размер', Buffer.byteLength(csv, 'utf8'));
    } catch (error) {
      console.error('[business-report] Ошибка отправки CSV ' + file.filename + ':', {
        message: error.message, status: error.status || null,
        telegramCode: error.telegramCode || null,
        retryAfter: error.retryAfter || null,
      });
      const reason = error.telegramCode === 429
        ? 'Telegram временно ограничил частоту отправки (429).'
        : (error.telegramCode ? 'Telegram вернул ошибку ' + error.telegramCode + '.' :
          'Возникла сетевая ошибка при отправке документа.');
      await replyToChat(chatId, '⚠️ Файл «' + file.filename + '» сформирован, но не доставлен. ' + reason + ' Подробности записаны в журнал Amvera.');
    }
  }
}

// /businesspoints [ГГГГ] — отдельная выгрузка полного реестра всех точек.
// Не заставляем повторно получать годовые файлы при сбое второго вложения.
async function sendBusinessPointsOnly(chatId, requestedYear) {
  if (!adminCanReadSales(chatId)) {
    await replyToChat(chatId,
      '🔒 Финансовая статистика доступна только администраторам ХвостМаркета в личном чате.');
    return;
  }
  let report;
  let csv;
  try {
    report = collectBusinessYearReport(requestedYear);
    csv = buildBusinessPointsCsv(report);
  } catch (error) {
    if (error.code === 'INVALID_BUSINESS_YEAR') {
      await replyToChat(chatId, 'Укажите год от 2020 до ' + currentKrasnoyarskYear() +
        '. Например: /businesspoints или /businesspoints 2025.');
    } else {
      console.error('[business-points] Ошибка формирования реестра точек:', error);
      await replyToChat(chatId, '⚠️ Не удалось сформировать реестр точек. Ошибка записана в журнал Amvera.');
    }
    return;
  }
  const filename = 'business-points-' + report.year + '.csv';
  try {
    await sendTelegramCsvDocument({
      token: TG_TOKEN, chatId, csvText: csv, filename,
      caption: 'ВСЕ точки ХвостМаркета: помесячные продажи, даты регистрации и статусы · ' + report.year,
    });
    console.log('[business-points] CSV отправлен:', filename);
  } catch (error) {
    console.error('[business-points] CSV не доставлен:', {
      filename, message: error.message,
      status: error.status || null, telegramCode: error.telegramCode || null,
      retryAfter: error.retryAfter || null,
    });
    const reason = error.telegramCode === 429
      ? 'Telegram ограничил частоту отправки (429).'
      : (error.telegramCode ? 'Telegram ответил ошибкой ' + error.telegramCode + '.' :
        'Возникла сетевая ошибка.');
    await replyToChat(chatId, '⚠️ Реестр сформирован, но не доставлен. ' + reason +
      ' Подробности в журнале Amvera.');
  }
}

async function sendPayoutBriefDocument(chatId, content, filename, caption, mime, replyMarkup) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 50000);
  try {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', String(caption).slice(0, 900));
    if(replyMarkup) form.append('reply_markup',JSON.stringify(replyMarkup));
    form.append('document', new Blob([content], { type: mime }), filename);
    const response = await fetch('https://api.telegram.org/bot' + TG_TOKEN + '/sendDocument', {
      method: 'POST', body: form, signal: controller.signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.description || 'Telegram HTTP ' + response.status);
    return data.result || {};
  } finally {
    clearTimeout(timeout);
  }
}
// No PDF is generated by the summary request. Eight payees per page keeps
// the Telegram keyboard small even when the network grows to 1000+ points.
const PAYOUT_BRIEF_PAGE_SIZE = 8;
function payoutBriefMenu(report, requestedPage = 0) {
  const total = report.people.length;
  const pages = Math.max(1, Math.ceil(total / PAYOUT_BRIEF_PAGE_SIZE));
  const page = Math.max(0, Math.min(pages - 1, Math.floor(Number(requestedPage) || 0)));
  const people = report.people.slice(page * PAYOUT_BRIEF_PAGE_SIZE,
    (page + 1) * PAYOUT_BRIEF_PAGE_SIZE);
  const keyboard = people.map(person => [{
    text: String(person.name || 'Получатель').slice(0, 35) + ' · ' +
      Math.round(Number(person.total) || 0).toLocaleString('ru-RU') + ' ₽',
    callback_data: 'payout:pick:' + person.selection_key,
  }]);
  const navigation = [];
  if (page > 0) navigation.push({ text:'◀️ Назад', callback_data:'payout:page:' + (page - 1) });
  if (page + 1 < pages) navigation.push({ text:'Вперёд ▶️', callback_data:'payout:page:' + (page + 1) });
  if (navigation.length) keyboard.push(navigation);
  return {
    message: '📄 Персональные PDF-справки: выберите получателя (' +
      (page + 1) + '/' + pages + ').\n' +
      (report.period?'Расчётный период: '+report.period.label+'\n':'')+
      'После выбора нужно отдельно подтвердить формирование в Telegram.',
    reply_markup: { inline_keyboard: keyboard },
  };
}

async function sendPayoutBriefs(chatId) {
  if (!adminCanReadSales(chatId)) {
    await replyToChat(chatId, '🔒 Справки для выплат доступны только администраторам ХвостМаркета в личном Telegram.');
    return;
  }
  let report;
  try {
    report = collectPayoutBrief(new Date(),{monthly:true});
    await replyToChat(chatId, formatPayoutBriefMessage(report));
  } catch (error) {
    console.error('Ошибка расчёта справок для выплат:', error.message);
    await replyToChat(chatId, '⚠️ Не удалось рассчитать справки для выплат. Проверьте журнал сервера.');
    return;
  }
  if (!report.people.length) return;
  const date = report.generated_at.slice(0, 10);
  try {
    await sendPayoutBriefDocument(
      chatId, buildPayoutBriefCsv(report), 'HvostMarket_payouts_' + date + '.csv',
      'Общая CSV-детализация: период, даты, товары, суммы продаж, ставки и вознаграждения.',
      'text/csv;charset=utf-8'
    );
  } catch (error) {
    console.error('Не удалось отправить CSV справок для выплат:', error.message);
    await replyToChat(chatId, '⚠️ Не удалось отправить CSV с детализацией. Повторите /payouts позднее.');
  }
  const menu = payoutBriefMenu(report);
  await replyToChat(chatId, menu.message, menu.reply_markup);
}

// Operational debt snapshot: includes open-cycle accruals and bonuses.
async function sendAllTimeDebtReport(chatId) {
  if (!adminCanReadSales(chatId)) {
    const error = new Error('Отчёт доступен только подключённым администраторам в личном Telegram.');
    error.publicMessage = true;
    throw error;
  }
  const report = collectPayoutBrief(new Date(),{monthly:false});
  await replyToChat(chatId, formatPayoutBriefMessage(report,{includePersonalPdf:false}));
  await sendPayoutBriefDocument(
    chatId, buildPayoutBriefCsv(report), 'HvostMarket_debts_' + report.generated_at.slice(0,10) + '.csv',
    'Вся задолженность на дату отчёта: получатели, заказы, бонусы и корректировки.',
    'text/csv;charset=utf-8'
  );
}

async function sendIndividualPayoutPdf(chatId, params = {}) {
  if (!adminCanReadSales(chatId)) throw new Error('Нет доступа к выплатам');
  if (!/^[0-9a-f]{16}$/.test(String(params.recipientKey || ''))) throw new Error('Некорректный выбор получателя');
  const report = collectPayoutBrief(new Date(), {recipientKey:params.recipientKey,monthly:true});
  const person = report.people.find(item => item.selection_key === params.recipientKey);
  // A person could be merged into a different account or receive a payout
  // while the approval is pending. Refuse stale confirmations instead of
  // delivering a PDF for a different person or incorrect amount.
  if (!person || person.name !== params.recipientName ||
      Number(person.total) !== Number(params.expectedTotal) ||
      (params.expectedPeriod&&report.period?.key!==params.expectedPeriod)) {
    const error = new Error('Сумма или получатель изменились. Запросите новую сводку командой /payouts.');
    error.publicMessage = true;
    throw error;
  }
  const pdf = await require('./payout-brief-pdf').renderPayoutBriefPdf(report, { recipient: person });
  const fileName = 'HvostMarket_payout_' + person.selection_key + '_' +
    report.generated_at.slice(0, 10) + '.pdf';
  const confirmations=require('./payout-brief-confirmation');
  const approval=confirmations.registerPayoutBrief(chatId,person,report.generated_at);
  const document=await sendPayoutBriefDocument(chatId, pdf, fileName,
    'Справка: ' + person.name + ' · ' + person.roles_label + ' · ' +
    'период ' + (person.period?.label || 'не определён') +
    ' · к выплате ' + person.total + ' ₽', 'application/pdf',approval?.reply_markup);
  if(approval&&document.message_id){
    try{confirmations.rememberDocument(chatId,approval.id,document.message_id);}
    catch(error){console.warn('[payouts] document reference:',error.message);}
  }
  await replyToChat(chatId, formatRecipientPayoutMessage(person, report.generated_at)+
    (approval?'\n\nПосле фактического перевода нажмите «Выплачено» под PDF и подтвердите фиксацию.':
      person.total>0?'\n\nФиксация выплат доступна только в личном Telegram, привязанном к действующему администратору.':''));
}

function accountRoleText(role) {
  if (role === 'partner') return 'грумера';
  if (role === 'manager') return 'менеджера';
  if (role === 'owner') return 'владельца салона';
  if (role === 'founder') return 'собственника ХвостМаркета';
  if (role === 'admin') return 'администратора';
  if (role === 'task_assignee') return 'ответственного за поручения';
  return 'покупателя';
}

function rememberChatForAccount(record, chatId) {
  const tableByRole = {
    customer: 'customers',
    partner: 'partners',
    manager: 'managers',
    owner: 'salon_owners',
    founder: 'business_founders',
    admin: 'admins',
    task_assignee: 'task_assignees',
  };
  const table = tableByRole[record.role || 'customer'];
  if (!table) return;
  if (record.account_id) {
    bindTelegramAccount(record.role || 'customer',record.account_id,chatId);
    return;
  }
  const wantedPhone = String(record.phone || '').replace(/\D/g, '').slice(-10);
  if (!wantedPhone) return;
  let account = db.prepare(`SELECT id, phone FROM ${table}`).all()
    .find((row) => String(row.phone || '').replace(/\D/g, '').slice(-10) === wantedPhone);
  // Для покупателя бот подтверждает владение номером. Создаём минимальную
  // карточку сразу, чтобы связь с Telegram успела сохраниться даже если
  // вкладка сайта ещё не возобновила опрос после возврата из приложения.
  if (!account && table === 'customers') {
    const info = db.prepare('INSERT INTO customers (phone, orders_count, total_spent) VALUES (?, 0, 0)')
      .run(String(record.phone || '').replace(/\D/g, ''));
    account = { id: info.lastInsertRowid, phone: record.phone };
  }
  if (account) {
    bindTelegramAccount(record.role || 'customer',account.id,chatId);
  }
}


async function sendMonthlyOwnerPdf(chatId,senderId,month){
  const result=await require('./owner-month-report').sendOwnerMonthReport(chatId,senderId,month);
  await replyToChat(chatId,result.message,undefined,result.parseMode);
}
function launchMonthlyOwnerPdf(chatId,senderId,month){
  // The explicitly requested job has its own single-flight/resource gates;
  // do not hold getUpdates while SQLite and ImageMagick produce the PDF.
  void sendMonthlyOwnerPdf(chatId,senderId,month).catch(error=>
    console.warn('[ownerpdf-month] dispatch:',error.code||'unknown'));
}
async function executeApprovedReport({chatId,type,params}) {
  if(type==='ownerpdf'){
    const result=await require('./owner-month-report').sendOwnerMonthReport(chatId,chatId,params.month);
    if(!result.ok)throw Object.assign(new Error(result.message),{publicMessage:true});
    await replyToChat(chatId,result.message);
    return;
  }
  if(type==='salesweek')return sendSalesWeekReport(chatId);
  if(type==='partner10'){
    const report=require('./partner-ten-day-report');
    await replyToChat(chatId,report.formatPartnerReport(report.collectPartnerReport()));
    return;
  }
  if(type==='business')return sendBusinessYearReport(chatId,params.year);
  if(type==='businesspoints')return sendBusinessPointsOnly(chatId,params.year);
  if(type==='stock')return sendWarehouseStockReport(chatId,params.citySelector||'');
  if(type==='nogroomer')return sendNoGroomerReport(chatId,params.days);
  if(type==='payouts')return sendPayoutBriefs(chatId);
  if(type==='debts')return sendAllTimeDebtReport(chatId);
  if(type==='payoutpdf')return sendIndividualPayoutPdf(chatId,params);
  if(type==='taskpdf')return sendFreshTaskPdf(chatId);
  if(type==='qrweek'){
    const result=await require('./qr-weekly-telegram').sendWeeklyQrReport({manual:true,approved:true});
    if(!result.ok)throw Error(result.error||result.reason||'QR-отчёт не сформирован');
    await replyToChat(chatId,result.skipped?'QR-отчёт за неделю уже отправлен.':
      '✅ QR-отчёт подтверждён и отправлен в служебный Telegram.');
    return;
  }
  if(type==='gdweek'){
    const admin=db.prepare("SELECT id,login FROM admins WHERE active=1 AND telegram_chat_id=? LIMIT 1").get(String(chatId));
    if(!admin)throw Error('Аккаунт администратора отключён');
    const reports=require('./weekly-report');
    const period=params.start&&params.end?reports.customPeriod(params.start,params.end):null;
    const created=await reports.createWeeklyReport(admin,{period,skipTelegram:!!params.skipTelegram});
    await replyToChat(chatId,'✅ Отчёт ГД за '+created.report.period.start_local+' — '+
      created.report.period.end_local+' сформирован. PDF и Excel находятся в архиве админки.'+
      (created.telegram.status==='sent'?' Файлы отправлены в служебный чат.':''));
    return;
  }
  if(['clubdaily','clubweekly','clubtopweek','clubtopall','clubrecordday'].includes(type)){
    const result=await require('./routes-partner-club').generateApprovedClubReport(type,{approved:true,chatId});
    if(!result.ok)throw Object.assign(Error(result.error||'Не удалось сформировать отчёт для Клуба партнёров'),{publicMessage:true});
    if(result.recordDay){await replyToChat(chatId,result.message);return;}
    await replyToChat(chatId,result.created?
      '✅ Сводка сформирована и добавлена в очередь Клуба партнёров. Публикация по отдельному согласованию.':
      'Такая сводка уже есть в очереди Клуба партнёров.');
    return;
  }
  throw Error('Неизвестный тип отчёта');
}

async function sendSupportResultToTelegram(chatId,result){
  if(result?.ok && result.ticket){
    const sent=await support.notifyAdmins(result.ticket,result.followup?'followup':'new',result.body);
    await replyToChat(chatId,support.confirmation(result.ticket,sent,!!result.followup));
  }else if(result?.message)await replyToChat(chatId,result.message);
}

async function processUpdate(update) {
  const callback = update.callback_query;
  if (callback) {
    if (callback.data === 'ownerpdf:send') {
      const chat=callback.message && callback.message.chat;
      const ownsChat=chat && chat.type === 'private' &&
        String(chat.id) === String(callback.from && callback.from.id);
      const allowed=ownsChat && mayReadOwnerReport(chat.id,callback.from.id);
      try{
        await callBotApi('answerCallbackQuery',{
          callback_query_id:callback.id,
          text:allowed?'📄 Подготавливаем PDF':'⛔ Доступ разрешён только супер-администратору',
          show_alert:!allowed,
        });
      }catch(error){console.warn('[ownerpdf] callback acknowledgement:',error.message)}
      if (!allowed) return;
      launchMonthlyOwnerPdf(chat.id,callback.from.id);
      return;
    }
    if (callback.data === 'support:start') {
      const chat = callback.message && callback.message.chat;
      const ownPrivate = chat && chat.type === 'private' &&
        String(chat.id) === String(callback.from && callback.from.id);
      const prompt = ownPrivate
        ? support.startDraft('telegram',chat.id,callback.from.id)
        : {ok:false,message:'Обратитесь в поддержку в личном чате с ботом.'};
      try {
        await callBotApi('answerCallbackQuery',{
          callback_query_id:callback.id,
          text:prompt.ok?'✅ Укажите название точки в следующем сообщении.':'⚠️ Личный чат обязателен.',
          show_alert:!prompt.ok,
        });
      }catch(error){console.warn('[support] telegram callback:',error.message)}
      if(chat && chat.id)await replyToChat(chat.id,prompt.message);
      return;
    }

    // Only the original owner of a private chat can approve the 2GIS draft.
    if (/^dgis:(?:yes|edit|no):[0-9a-f]{18}$/.test(callback.data||'')) {
      const chat=callback.message?.chat;
      const allowed=chat?.type==='private' && String(chat.id)===String(callback.from?.id);
      const result=allowed
        ? import2gisLead.handle2gisCallback('telegram',chat.id,callback.data)
        : {ok:false,message:'Подтвердите контакт только в своём личном чате с ботом.'};
      try {
        await callBotApi('answerCallbackQuery',{
          callback_query_id:callback.id,
          text:String(result?.message||'Готово').slice(0,180),
          show_alert:!result?.ok,
        });
      } catch(error) {
        console.warn('[2GIS] Telegram callback acknowledgement:',error.message);
      }
      if(allowed){
        // Used approval buttons must not remain live after accept/edit/cancel.
        if(result?.ok && callback.message?.message_id){
          try{
            await callBotApi('editMessageReplyMarkup',{
              chat_id:chat.id,message_id:callback.message.message_id,
              reply_markup:{inline_keyboard:[]},
            });
          }catch(_){}
        }
        if(result?.message)await replyToChat(chat.id,result.message);
      }
      return;
    }

    if (/^payout:(?:paid|confirm|cancel|confirm-(?:sbp|card|bank_account|cash|mobile_balance|unknown)):[0-9a-f]{32}$/.test(callback.data||'')) {
      const chat=callback.message?.chat;
      const allowed=chat?.type==='private'&&String(chat.id)===String(callback.from?.id);
      let result;
      try{
        result=allowed?require('./payout-brief-confirmation').handlePayoutConfirmation(chat.id,callback.data):
          {ok:false,message:'Подтвердите выплату только в своём личном чате с ботом.'};
      }catch(error){
        console.error('[payouts] confirmation:',error.message);
        result={ok:false,message:'Не удалось обработать выплату. Проверьте реестр перед повтором.'};
      }
      try{await callBotApi('answerCallbackQuery',{callback_query_id:callback.id,text:result.ok?'Готово':'Проверьте сообщение',show_alert:!result.ok});}catch(_){}
      if(!allowed)return;
      if(result.clear){
        const ids=new Set([callback.message?.message_id,result.documentMessageId].filter(Boolean));
        for(const message_id of ids)try{await callBotApi('editMessageReplyMarkup',{chat_id:chat.id,message_id,reply_markup:{inline_keyboard:[]}});}catch(_){}
      }
      await replyToChat(chat.id,result.message,result.reply_markup);
      return;
    }

    if (/^payout:(?:page:[0-9]{1,4}|pick:[0-9a-f]{16})$/.test(callback.data || '')) {
      const chat=callback.message?.chat;
      const allowed=chat?.type==='private' && String(chat.id)===String(callback.from?.id)
        && adminCanReadSales(chat.id);
      try {
        await callBotApi('answerCallbackQuery',{
          callback_query_id:callback.id,
          text:allowed?'Открываем выплату':'Недостаточно прав',
          show_alert:!allowed,
        });
      }catch(error){
        console.warn('[payouts] Telegram callback:',error.message);
      }
      if(!allowed)return;
      try {
        const isPage=callback.data.startsWith('payout:page:');
        const report=collectPayoutBrief(new Date(),{monthly:true,...(isPage?{summaryOnly:true}:{recipientKey:callback.data.slice('payout:pick:'.length)})});
        if(isPage){
          const menu=payoutBriefMenu(report,Number(callback.data.slice('payout:page:'.length)));
          await replyToChat(chat.id,menu.message,menu.reply_markup);
        }else{
          const key=callback.data.slice('payout:pick:'.length);
          const person=report.people.find(item=>item.selection_key===key);
          if(!person){
            await replyToChat(chat.id,'Список начислений изменился. Запросите новую сводку /payouts.');
          }else{
            await requestBotReport(chat.id,'payoutpdf',{
              recipientKey:person.selection_key,recipientName:person.name,
              expectedTotal:person.total,expectedPeriod:report.period.key,
            });
          }
        }
      }catch(error){
        console.error('[payouts] choose recipient:',error.message);
        await replyToChat(chat.id,'Не удалось получить актуальные начисления. Повторите /payouts позже.');
      }
      return;
    }

    if (/^report:(?:menu|group:[a-z]+|new:[a-z]+|(?:yes|no):[0-9]+)$/.test(callback.data||'')) {
      const data=callback.data||'',chat=callback.message?.chat;
      const allowed=chat?.type==='private' && String(chat.id)===String(callback.from?.id);
      try {
        await callBotApi('answerCallbackQuery',{
          callback_query_id:callback.id,
          text:allowed?'Проверяем запрос':'Откройте личный чат с ботом',
          show_alert:!allowed,
        });
      } catch(error) {
        console.warn('[reports] Не удалось подтвердить нажатие:',error.message);
      }
      if(!allowed)return;
      if(data==='report:menu'){
        const menu=reportApprovals.menu(chat.id);
        await replyToChat(chat.id,menu.message,menu.reply_markup);
        return;
      }
      if(data.startsWith('report:group:')){
        const subgroup=reportApprovals.groupMenu(chat.id,data.slice('report:group:'.length));
        await replyToChat(chat.id,subgroup.message,subgroup.reply_markup);
        return;
      }
      if(data.startsWith('report:new:')){
        await requestBotReport(chat.id,data.slice('report:new:'.length));
        return;
      }
      const match=data.match(/^report:(yes|no):([0-9]+)$/);
      const decision=reportApprovals.decideReport(chat.id,match[1],match[2]);
      if(!decision.ok || decision.cancelled){
        await replyToChat(chat.id,decision.message);
        return;
      }
      const approved=decision.request;
      await replyToChat(chat.id,'⏳ Подтверждено. Формирую отчёт по актуальным данным.');
      let success=false;
      try {
        await executeApprovedReport(approved);
        success=true;
      } catch(error) {
        console.error('[reports] Ошибка формирования:',approved.type,error);
        await replyToChat(chat.id,error.publicMessage ? error.message :
          '⚠️ Не удалось сформировать отчёт. Проверьте журнал сервера и запросите новый.');
      } finally {
        reportApprovals.finishReport(approved.id,success);
      }
      return;
    }
    if (/^tier:(?:list|(?:approve|reject):\d+)$/.test(callback.data || '')) {
      const chat = callback.message?.chat;
      const allowed = chat?.type === 'private' &&
        String(chat.id) === String(callback.from?.id);
      let result;
      try {
        if (!allowed) result = { ok:false, message:'Подтвердить изменение ставки можно только в личном чате.' };
        else if (callback.data === 'tier:list') result = tierApprovals.requestCardList(chat.id);
        else {
          const match = callback.data.match(/^tier:(approve|reject):(\d+)$/);
          result = await tierApprovals.decideTierDowngrade(chat.id, match[1], match[2]);
        }
      } catch (error) {
        console.warn('[tier-approval] Callback failed:',error.message);
        result = {ok:false,message:'Не удалось обработать решение. Ставка не изменена. Повторите позднее.'};
      }
      try {
        await callBotApi('answerCallbackQuery', {
          callback_query_id:callback.id,
          text:String(result.message || 'Готово').slice(0,180),
          show_alert:!result.ok,
        });
      } catch (error) { console.warn('[tier-approval] callback acknowledgement:',error.message); }
      if (allowed) {
        if (result.message) await replyToChat(chat.id,result.message);
        for (const card of result.cards || []) {
          await replyToChat(chat.id,card.message,card.reply_markup,'HTML');
        }
      }
      return;
    }
    if (/^newprod:/.test(callback.data || '')) {
      const chat = callback.message?.chat;
      const permitted = chat?.type === 'private' &&
        String(chat.id) === String(callback.from?.id);
      const result = permitted
        ? newProductBroadcast.handleCallback(chat.id, callback.data)
        : { ok: false, message: '🔒 Доступно только в личном чате администратора.' };
      try {
        await callBotApi('answerCallbackQuery', {
          callback_query_id: callback.id,
          text: result.ok ? 'Готово' : String(result.message).slice(0, 180),
          show_alert: !result.ok,
        });
      } catch (error) {
        console.warn('[new-product] Не удалось подтвердить нажатие:', error.message);
      }
      if (permitted) await replyNewProduct(chat.id, result);
      return;
    }
    if (/^tsk:due:/.test(callback.data || '')) {
      const chat = callback.message?.chat;
      const allowed = chat?.type === 'private' &&
        String(callback.from?.id) === String(chat.id);
      const result = allowed
        ? handleTaskDueCallback('telegram', chat.id, callback.data)
        : {ok:false,message:'Изменять сроки можно только в своём личном чате.'};
      try {
        await callBotApi('answerCallbackQuery', {
          callback_query_id:callback.id,
          text:result?.ok ? 'Готово' : String(result?.message || 'Ошибка действия').slice(0,180),
          show_alert:!result?.ok,
        });
      } catch (error) {
        console.warn('[tasks] Не удалось подтвердить изменение срока:',error.message);
      }
      if (allowed && result) await editOrReplyTaskCard(callback,result);
      return;
    }
    if (/^tsk:(?:page|open|confirm):/.test(callback.data || '')) {
      if (callback.message?.chat?.type === 'private')
        cancelTaskDueInput('telegram',callback.message.chat.id);
      const chat = callback.message?.chat;
      const allowed = chat?.type === 'private' &&
        String(callback.from?.id) === String(chat.id);
      const result = allowed
        ? handleTaskListNavigation('telegram', chat.id, callback.data)
        : { ok: false, message:'Поручения доступны только в личном чате.' };
      try {
        await callBotApi('answerCallbackQuery', {
          callback_query_id: callback.id,
          text: result?.ok ? 'Готово' : String(result?.message || 'Нет доступа').slice(0,180),
          show_alert: !result?.ok,
        });
      } catch (error) {
        console.warn('[tasks] Ошибка подтверждения нажатия:', error.message);
      }
      if (allowed && result?.ok) await editOrReplyTaskCard(callback, result);
      return;
    }
    if (callback.data === 'warehouse:stock') {
      const chat = callback.message?.chat;
      const allowed = chat?.type === 'private' && adminCanReadSales(chat.id);
      await callBotApi('answerCallbackQuery', {
        callback_query_id: callback.id,
        text: allowed ? 'Собираем актуальные остатки' : 'Нет доступа',
        show_alert: !allowed,
      });
      if (allowed) await requestBotReport(chat.id,'stock');
      return;
    }
    if (callback.data === 'sales:nogroomer') {
      const chat = callback.message?.chat;
      const allowed = chat?.type === 'private' && adminCanReadSales(chat.id);
      await callBotApi('answerCallbackQuery', {
        callback_query_id: callback.id,
        text: allowed ? 'Собираем заказы без грумера' : 'Нет доступа',
        show_alert: !allowed,
      });
      if (allowed) await requestBotReport(chat.id,'nogroomer');
      return;
    }
    if (callback.data === 'payouts:prepare') {
      const chat = callback.message?.chat;
      const allowed = chat?.type === 'private' && adminCanReadSales(chat.id);
      await callBotApi('answerCallbackQuery', {
        callback_query_id: callback.id,
        text: allowed ? 'Готовим справки к выплатам' : 'Нет доступа',
        show_alert: !allowed,
      });
      if (allowed) await requestBotReport(chat.id,'payouts');
      return;
    }
    if (callback.data === 'sales:businesspoints') {
      const chat = callback.message?.chat;
      const allowed = chat?.type === 'private' && adminCanReadSales(chat.id);
      await callBotApi('answerCallbackQuery', {
        callback_query_id: callback.id,
        text: allowed ? 'Собираем реестр всех точек' : 'Нет доступа',
        show_alert: !allowed,
      });
      if (allowed) await requestBotReport(chat.id,'businesspoints');
      return;
    }
    if (callback.data === 'sales:business') {
      const chat = callback.message?.chat;
      const allowed = chat?.type === 'private' && adminCanReadSales(chat.id);
      await callBotApi('answerCallbackQuery', {
        callback_query_id: callback.id,
        text: allowed ? 'Собираем годовой отчёт' : 'Нет доступа',
        show_alert: !allowed,
      });
      if (allowed) await requestBotReport(chat.id,'business');
      return;
    }
    if (callback.data === 'sales:week') {
      const chat = callback.message?.chat;
      const allowed = chat?.type === 'private' && adminCanReadSales(chat.id);
      await callBotApi('answerCallbackQuery', {
        callback_query_id: callback.id, text: allowed ? 'Формируем отчёт' : 'Нет доступа', show_alert: !allowed,
      });
      if (allowed) await requestBotReport(chat.id,'salesweek');
      return;
    }
    if (callback.data === 'club:new') {
      const chatId = callback.message?.chat?.id;
      const result = require('./routes-partner-club').startClubPost(chatId);
      await callBotApi('answerCallbackQuery', {
        callback_query_id: callback.id,
        text: result.ok ? 'Введите текст публикации' : 'Нет доступа',
        show_alert: !result.ok,
      });
      if (chatId) await replyToChat(chatId, result.message);
      return;
    }
    if (/^club:(?:done|photosdone|cancelphotos|addphoto:\d+|clearphotos:\d+)$/.test(callback.data||'')) {
      const chat=callback.message?.chat;
      const allowed=chat?.type==='private' &&
        String(chat.id)===String(callback.from?.id);
      const club=require('./routes-partner-club');
      const result=allowed
        ? await club.handleClubPhotoCallback(chat.id,callback.data)
        : {ok:false,message:'Эти действия доступны только модератору в личном чате.'};
      try{
        await callBotApi('answerCallbackQuery',{
          callback_query_id:callback.id,
          text:String(result.message||'Готово').slice(0,180),
          show_alert:!result.ok,
        });
      }catch(error){
        console.warn('[partner-club] Не удалось подтвердить фото:',error.message);
      }
      if(allowed&&result.message)
        await replyToChat(chat.id,result.message,result.reply_markup,result.parse_mode);
      return;
    }
    if (/^club:(send|edit|reject|reroll):\d+(?::[a-f0-9]{16})?$/.test(callback.data||'')) {
      const club=require('./routes-partner-club');
      const chat=callback.message?.chat;
      if(chat?.type!=='private'||String(chat.id)!==String(callback.from?.id)){
        await callBotApi('answerCallbackQuery',{callback_query_id:callback.id,text:'Только в личном чате модератора',show_alert:true});
        return;
      }
      const result=await club.handleClubCallback(chat.id,callback.data);
      if(result?.rerolled){
        // Replace the original draft in-place, preserving its approval buttons.
        // The selected ending is already persisted before this Telegram call.
        let updated=false;
        try{
          await callBotApi('editMessageText',{
            chat_id:callback.message.chat.id,
            message_id:callback.message.message_id,
            text:result.preview_html,
            parse_mode:'HTML',
            reply_markup:result.reply_markup,
          });
          updated=true;
        }catch(error){
          console.warn('[partner-club] Не удалось обновить черновик, отправляем новый:',error.message);
        }
        try{
          await callBotApi('answerCallbackQuery',{
            callback_query_id:callback.id,
            text:String(result.message).slice(0,180),
            show_alert:false,
          });
        }catch(error){
          console.warn('[partner-club] Не удалось подтвердить смену поздравления:',error.message);
        }
        if(!updated){
          // Some older drafts can no longer be edited by Telegram.
          // Send a fresh, correctly formatted copy rather than losing the preview.
          await replyToChat(callback.message.chat.id,result.preview_html,result.reply_markup,'HTML');
        }
        return;
      }
      await callBotApi('answerCallbackQuery',{callback_query_id:callback.id,text:String(result?.message||'Готово').slice(0,180),show_alert:!result?.ok});
      if(result && !/^club:reroll:/.test(callback.data||''))
        await replyToChat(callback.message.chat.id,result.message);
      return;
    }
    const chatId = callback.message && callback.message.chat
      ? callback.message.chat.id
      : callback.from && callback.from.id;
    // Switching actions ends an unfinished custom-date entry.
    if (/^(?:newtsk:|expense:|tsk:\d+:(?:work|status|done):)/.test(callback.data || ''))
      cancelTaskDueInput('telegram',chatId);
    const expenseCallbackInGroup=String(callback.data||'').startsWith('expense:') &&
      callback.message?.chat?.type && callback.message.chat.type!=='private';
    const result = (expenseCallbackInGroup
      ? {ok:false,message:'Траты и чеки можно оформлять только в личном чате с ботом.'}
      : handleExpenseCallback('telegram', chatId, callback.data))
      || handleTaskCreateCallback('telegram', chatId, callback.data)
      || handleTaskCallback('telegram', chatId, callback.data);
    if (result) {
      try {
        await callBotApi('answerCallbackQuery', {
          callback_query_id: callback.id,
          text: result.ok ? 'Готово' : String(result.message).slice(0, 180),
          show_alert: !result.ok,
        });
      } catch (error) {
        console.warn('Не удалось подтвердить нажатие кнопки Telegram:', error.message);
      }
      if (/^tsk:\d+:(?:work|status|done):/.test(callback.data || '')) {
        await editOrReplyTaskCard(callback, {
          message: result.message,
          replyMarkup: taskListMarkup(),
        });
      } else {
        await replyToChat(chatId, result.message, result.replyMarkup);
      }
      if (result.ok && result.expenseId &&
          (callback.data === 'expense:confirm' || result.retryPending)) {
        const pending=await processPendingExpenseAttachments('telegram',chatId);
        if(pending)await replyToChat(chatId,pending.message,pending.replyMarkup);
      }
      if (result.created && result.task && result.assignee && result.assignee.telegram_chat_id) {
        await replyToChat(
          result.assignee.telegram_chat_id,
          '🆕 Вам назначена новая задача\n\n' + taskBotCard(result.task),
          taskButtons(result.task, 'telegram')
        );
      }
    }
    return;
  }

  const msg = update.message;
  if (!msg) return;
  // One-shot sandbox automatic test authorization; private superadmin only.
  const autoPayoutCommand=typeof msg.text==='string'&&msg.text.trim().match(/^\/(payoutauto|payoutautostatus|payoutautooff)(?:@\w+)?(?:\s+(\S+))?$/i);
  if(autoPayoutCommand){
    const action={payoutauto:'arm',payoutautostatus:'status',payoutautooff:'off'}[autoPayoutCommand[1].toLowerCase()];
    try{
      const result=require('./sandbox-auto-payout').command({action,selector:autoPayoutCommand[2],chatId:msg.chat?.id,senderId:msg.from?.id,chatType:msg.chat?.type});
      if(msg.chat?.type==='private')await replyToChat(msg.chat.id,result.message||'🔒 Только для личного чата привязанного суперадминистратора.');
    }catch(_){if(msg.chat?.type==='private')await replyToChat(msg.chat.id,'⚠️ Автотест не разрешён. Проверьте номер заказа.');}
    return;
  }
  // Manual order-based sandbox pilot; real payout ledgers remain untouched.
  const orderPilotCommand=typeof msg.text==='string'&&msg.text.trim().match(/^\/(payoutpreview|payoutorderstatus|payoutorder)(?:@\w+)?(?:\s+(\S+))?(?:\s+(\S+)\s+(\S+))?$/i);
  if(orderPilotCommand){
    const action=orderPilotCommand[1].toLowerCase().slice(6);
    void require('./sandbox-order-payouts').handleOrderCommand({action,selector:orderPilotCommand[2],role:orderPilotCommand[3],providerId:orderPilotCommand[4],
      chatId:msg.chat?.id,senderId:msg.from?.id,chatType:msg.chat?.type,isSuperAdmin:mayReadOwnerReport}).then(result=>{
      if(msg.chat?.type==='private')return replyToChat(msg.chat.id,result.message||'🔒 Только для личного чата привязанного суперадминистратора.');
    }).catch(()=>console.warn('[sandbox-order-payouts] command failed'));
    return;
  }
  // Sandbox payout diagnostics: explicitly requested in the superadmin's own chat.
  const pilotCommand=typeof msg.text==='string'&&msg.text.trim().match(/^\/(payoutcheck|payouttest|payoutstatus)(?:@\w+)?(?:\s+(\S+))?$/i);
  if(pilotCommand){
    const action=pilotCommand[1].toLowerCase().slice(6),arg=pilotCommand[2];
    void require('./yookassa-payout-pilot').handlePilotCommand({action,scenario:action==='test'?(arg||'success'):'success',id:arg,
      chatId:msg.chat?.id,senderId:msg.from?.id,chatType:msg.chat?.type,isSuperAdmin:mayReadOwnerReport}).then(result=>{
      if(msg.chat?.type==='private')return replyToChat(msg.chat.id,result.message||'🔒 Только для личного чата привязанного суперадминистратора.');
    }).catch(()=>console.warn('[payout-pilot] command failed'));
    return;
  }
  // The moderator can verify the exact production delivery path without sending a post.
  if(typeof msg.text==='string'&&/^\/partnerremindertest(?:@\w+)?$/i.test(msg.text.trim())){
    const result=await testPrivateReminder({chatId:msg.chat?.id,senderId:msg.from?.id,
      chatType:msg.chat?.type,recipient:reminderRecipient,send:sendPrivatePartnerReminder});
    if(result.status==='forbidden'&&msg.chat?.type==='private')
      await replyToChat(msg.chat.id,'🔒 Тест доступен только назначенному модератору Клуба партнёров в личном чате.');
    if(result.status==='unconfirmed')console.warn('[partner-reminder] manual test delivery unconfirmed');
    return;
  }
  // Customer /support has priority over any pending administrator editing flow.
  if (msg.chat?.type === 'private' && typeof msg.text === 'string' &&
      /^\/support(?:@\w+)?(?:\s|$)/i.test(msg.text.trim())) {
    const ownChat=String(msg.chat.id)===String(msg.from && msg.from.id);
    if (!ownChat) {
      await replyToChat(msg.chat.id,'🔒 Напишите в поддержку из собственного личного чата.');
      return;
    }
    const command=msg.text.trim().match(/^\/support(?:@\w+)?(?:\s+([\s\S]+))?$/i);
    const result=support.startDraft('telegram',msg.chat.id,msg.from.id,command?.[1]);
    await sendSupportResultToTelegram(msg.chat.id,result);
    return;
  }
  // While an appeal is open, plain text is an additional reply, not a new ticket.
  // Slash commands continue to work (including /support_close and /cancel).
  if (msg.chat?.type==='private' && typeof msg.text==='string' &&
      msg.text.trim() && !msg.text.trim().startsWith('/') &&
      support.getOpenTicket('telegram',msg.chat.id,msg.from?.id)) {
    const additional=support.appendToOpenTicket('telegram',msg.chat.id,msg.from.id,msg.text);
    await sendSupportResultToTelegram(msg.chat.id,additional);
    return;
  }
  if (msg.chat?.type === 'private' && typeof msg.text === 'string') {
    const edited = await messageEdits.handlePrivateMessage(msg, callBotApi);
    if (edited) {
      await replyToChat(msg.chat.id, edited.message);
      return;
    }
  }
  if (msg.contact) {
    // Bot API delivers a self-contact message even when the consent was
    // requested by Mini App WebApp.requestContact(), not a bot command.
    const result = recordVerifiedTelegramContact(msg);
    if (msg.chat && msg.chat.type === 'private') {
      if (result.verified) {
        await replyToChat(msg.chat.id,
          '✅ Номер Telegram подтверждён: ' + result.phoneMasked +
          '\nВернитесь в Mini App — ваши кабинеты появятся автоматически.',
          { remove_keyboard: true }
        );
      } else {
        await replyToChat(msg.chat.id,
          'Не удалось подтвердить номер. Нужен именно ваш контакт Telegram, отправленный кнопкой «Поделиться своим номером». ' +
          'Перешлите свой контакт через /phone, а не выбирайте номер из адресной книги.'
        );
      }
    }
    return;
  }
  // An expense upload window has priority over club photo drafts. Only its
  // original verified private chat may attach receipts to the saved expense.
  if (msg.chat?.type === 'private' &&
      (msg.document || (Array.isArray(msg.photo) && msg.photo.length))) {
    const attached=await handleExpenseAttachmentMessage('telegram',msg.chat.id,msg);
    if(attached){
      await replyToChat(msg.chat.id,attached.message,attached.replyMarkup);
      return;
    }
  }
  if (msg.chat?.type === 'private') {
    const pendingNewProduct = newProductBroadcast.messageInput(msg);
    if (pendingNewProduct) {
      await replyNewProduct(msg.chat.id, pendingNewProduct);
      return;
    }
  }
  if(msg.chat?.type==='private'&&Array.isArray(msg.photo)&&msg.photo.length){
    const received=await require('./routes-partner-club').handleClubPhotoMessage(msg);
    if(received){
      if(!received.silent&&received.message)
        await replyToChat(msg.chat.id,received.message,received.reply_markup,received.parse_mode);
      return;
    }
  }
  if (!msg.text) return;
  const text = msg.text.trim();
  if (msg.chat?.type === 'private' && /^\/support_add(?:@\w+)?(?:\s|$)/i.test(text)) {
    const match=text.match(/^\/support_add(?:@\w+)?\s+(\d{1,12})\s+([\s\S]+)$/i);
    const same=String(msg.chat.id)===String(msg.from?.id);
    const result=!same?{message:'🔒 Нужен личный чат.'}:
      !match?{message:'Формат: /support_add 123 ваше сообщение'}:
      support.clientAdd('telegram',msg.chat.id,msg.from.id,match[1],match[2]);
    await sendSupportResultToTelegram(msg.chat.id,result);
    return;
  }
  if (msg.chat?.type === 'private' && /^\/support_history(?:@\w+)?(?:\s|$)/i.test(text)) {
    const match=text.match(/^\/support_history(?:@\w+)?\s+(\d{1,12})(?:\s+(\d{1,3}))?$/i);
    const same=String(msg.chat.id)===String(msg.from?.id);
    const result=!same?{message:'🔒 Нужен личный чат.'}:
      !match?{message:'Формат: /support_history 123'}:
      support.history('telegram',msg.chat.id,msg.from.id,match[1],match[2]||1);
    await replyToChat(msg.chat.id,result.message);
    return;
  }
  if (msg.chat?.type === 'private' && /^\/support_close(?:@\w+)?(?:\s|$)/i.test(text)) {
    const match=text.match(/^\/support_close(?:@\w+)?(?:\s+(\d{1,12}))?$/i);
    const same=String(msg.chat.id)===String(msg.from?.id);
    const result=!same?{message:'🔒 Нужен личный чат.'}:
      !match?{message:'Формат: /support_close 123'}:
      await support.closeTicket('telegram',msg.chat.id,msg.from.id,match[1]||null);
    await replyToChat(msg.chat.id,result.message);
    return;
  }
  if (msg.chat?.type === 'private' && /^\/support_inbox(?:@\w+)?$/i.test(text)) {
    const same=String(msg.chat.id)===String(msg.from && msg.from.id);
    const r=same?support.inbox('telegram',msg.chat.id):{message:'🔒 Только для привязанных администраторов.'};
    await replyToChat(msg.chat.id,r.message);
    return;
  }
  if (msg.chat?.type === 'private' && /^\/support_reply(?:@\w+)?(?:\s|$)/i.test(text)) {
    const matched=text.match(/^\/support_reply(?:@\w+)?\s+(\d{1,12})\s+([\s\S]+)$/i);
    const same=String(msg.chat.id)===String(msg.from && msg.from.id);
    const result=!same?{message:'🔒 Только для привязанных администраторов.'}:
      !matched?{message:'Формат: /support_reply 123 текст ответа'}:
      await support.replyToTicket('telegram',msg.chat.id,msg.from.id,matched[1],matched[2]);
    await replyToChat(msg.chat.id,result.message);
    return;
  }
  if (msg.chat?.type === 'private') {
    const r=support.consumeDraft('telegram',msg.chat.id,msg.from && msg.from.id,
      [msg.from?.first_name,msg.from?.last_name].filter(Boolean).join(' ')||msg.from?.username||'Клиент',text);
    if(r) {
      await sendSupportResultToTelegram(msg.chat.id,r);
      return;
    }
  }
  // Opt-in launch diagnostics, restricted to linked active administrators.
  const appdiag=text.match(/^\/appdiag(?:@\w+)?(?:\s+([a-f0-9]{24}))?$/i);
  if(msg.chat.type==='private'&&appdiag){
    const admin=String(msg.from?.id)===String(msg.chat.id)&&db.prepare(
      "SELECT id FROM admins WHERE active=1 AND role IN ('super','admin') AND CAST(telegram_chat_id AS TEXT)=?"
    ).get(String(msg.chat.id));
    if(!admin){
      await replyToChat(msg.chat.id,'🔒 Диагностика доступна только привязанному администратору.');
      return;
    }
    if(appdiag[1]){
      await replyToChat(msg.chat.id,launchProbe.status(appdiag[1].toLowerCase()));
      return;
    }
    const result=launchProbe.issue();
    await replyToChat(msg.chat.id,result.message,result.reply_markup);
    return;
  }
  // Hidden diagnostics for an actively linked administrator: resync the
  // Telegram command menu without changing permissions or touching CRM data.
  if (msg.chat.type === 'private' && /^\/syncmenu(?:@\w+)?$/i.test(text)) {
    const ownChat = String(msg.from?.id) === String(msg.chat.id);
    const admin = ownChat && db.prepare(
      "SELECT id FROM admins WHERE active=1 AND role IN ('super','admin') AND CAST(telegram_chat_id AS TEXT)=?"
    ).get(String(msg.chat.id));
    if (!admin) {
      await replyToChat(msg.chat.id, '🔒 Обновлять меню бота может только привязанный администратор.');
      return;
    }
    const result = await syncTelegramBotCommands();
    if (result.ok) {
      if (commandMenuRetryTimer) clearTimeout(commandMenuRetryTimer);
      commandMenuRetryTimer = null;
      commandMenuRetryCount = 0;
      await replyToChat(msg.chat.id,
        '✅ Меню команд Telegram обновлено и проверено. Команды /contact и /ownerpdf опубликованы для личных чатов и русского языка. Закройте и откройте меню бота повторно.');
    } else {
      await scheduleBotMenuRetry();
      await replyToChat(msg.chat.id,
        '⚠️ Telegram пока не подтвердил обновление меню ('+result.failed.join(', ')+'). Запланирована повторная попытка. Команду /contact можно отправлять вручную.');
    }
    return;
  }
  if (msg.chat.type === 'private' && /^\/edit(?:@\w+)?$/i.test(text)) {
    await replyToChat(msg.chat.id,
      messageEdits.isLinkedAdmin(msg.chat.id) && String(msg.from?.id) === String(msg.chat.id)
        ? '✏️ В Клубе партнёров ответьте командой /edit на сообщение бота. Затем отправьте мне исправленный текст в личном чате.'
        : '🔒 Команда доступна только привязанным администраторам ХвостМаркета.');
    return;
  }
  if (msg.chat.type==='private' && /^\/reports(?:@\w+)?$/i.test(text)) {
    const menu=reportApprovals.menu(msg.chat.id);
    await replyToChat(msg.chat.id,menu.message,menu.reply_markup);
    return;
  }
  if (msg.chat.type === 'private' && /^\/newproduct(?:@\w+)?$/i.test(text)) {
    await replyNewProduct(msg.chat.id, newProductBroadcast.startBroadcast(msg.chat.id));
    return;
  }
  if (msg.chat.type==='private' && /^\/club(?:@\w+)?(?:\s|$)/i.test(text)){
    const rawId=text.replace(/^\/club(?:@\w+)?\s*/i,'').trim()||null;
    const result=await require('./routes-partner-club').showClubDrafts(msg.chat.id,'telegram',rawId);
    await replyToChat(msg.chat.id,result.message);
    return;
  }
  if (msg.chat.type==='private' && /^\/clubtg(?:@\w+)?(?:\s|$)/i.test(text)){
    const result=await require('./routes-partner-club').retryClubTelegram(msg.chat.id,text);
    await replyToChat(msg.chat.id,result.message);
    return;
  }
  if (msg.chat.type === 'private' && /^\/clubmax(?:@\w+)?(?:\s|$)/i.test(text)) {
    const club=require('./routes-partner-club');
    const result=await club.controlClubMax(msg.chat.id,text);
    await replyToChat(msg.chat.id,result.message);
    return;
  }
  if (msg.chat.type === 'private') {
    const create = text.match(/^\/clubpost(?:@\w+)?(?:\s+([\s\S]+))?$/i);
    if (create) {
      const club = require('./routes-partner-club');
      const started = club.startClubPost(msg.chat.id);
      if (!started.ok || !create[1]) await replyToChat(msg.chat.id, started.message);
      else {
        const startOffset=msg.text.indexOf(create[1]);
        const adjusted=(msg.entities||[]).map(e=>({...e,offset:e.offset-startOffset}));
        const result = await club.handleClubPostInput(msg.chat.id, create[1],adjusted);
        if (result) await replyToChat(msg.chat.id, result.message, result.reply_markup, result.parse_mode);
      }
      return;
    }
  }
  if(msg.chat.type==='private'&&/^\/clubtext(?:@\w+)?\s+/i.test(text)){
    const result=await require('./routes-partner-club').handleClubEdit(msg.chat.id,msg.text,msg.entities);
    if(result)await replyToChat(msg.chat.id,result.message,result.reply_markup,result.parse_mode);
    return;
  }

  // Respond to group ID requests; never run private task/account commands in groups.
  if (msg.chat.type === 'group' || msg.chat.type === 'supergroup') {
    const editResult = await messageEdits.startGroupEdit(msg, callBotApi);
    if (editResult) {
      await replyToChat(msg.chat.id, editResult.message);
      return;
    }
    if (/^\/chatid(?:@\w+)?$/i.test(text)) {
      await replyToChat(msg.chat.id, '🐾 ID этой группы: ' + String(msg.chat.id) + '\nСкопируйте число для подключения Клуба партнёров.');
    }
    return;
  }

  // Import 2GIS companies into the SAME CRM shared by manager mini-app and admin.
  // A private Telegram account must be linked to an active manager/admin.
  if (msg.chat.type === 'private') {
    const imported = await import2gisLead.handle2gisText('telegram', msg.chat.id, text);
    if (imported) {
      await replyToChat(msg.chat.id, imported.message, imported.reply_markup);
      return;
    }
  }

  if (msg.chat.type === 'private' && /^\/tierapprovals(?:@\w+)?$/i.test(text)) {
    const result = tierApprovals.requestCardList(msg.chat.id);
    await replyToChat(msg.chat.id,result.message);
    for (const card of result.cards || []) {
      await replyToChat(msg.chat.id,card.message,card.reply_markup,'HTML');
    }
    return;
  }

  // Alternative for Telegram clients without the native Mini App phone popup.
  if (msg.chat.type === 'private' && /^\/phone(?:@\w+)?$/i.test(text)) {
    await replyToChat(msg.chat.id,
      '🔐 Для входа без пароля нужно подтвердить номер телефона, который указан в ХвостМаркете. ' +
      'Нажмите кнопку ниже и разрешите Telegram отправить именно ваш номер.',
      { keyboard: [[{ text: '📱 Поделиться своим номером', request_contact: true }]],
        one_time_keyboard: true, resize_keyboard: true }
    );
    return;
  }

  // One universal launch. Keep old /shop and /cabinet commands as aliases
  // so earlier Telegram messages remain useful after this update.
  if (msg.chat.type === 'private' && /^\/(?:app|shop|cabinet)(?:@\w+)?$/i.test(text)) {
    await replyToChat(
      msg.chat.id,
      '🐾 Откройте ХвостМаркет. Подтвердите свой номер и выберите магазин или один из доступных вам кабинетов.',
      miniAppDirectLinkMarkup('app', { fresh: true })
    );
    return;
  }

  if (msg.chat.type === 'private') {
    const pending = await require('./routes-partner-club').handleClubPostInput(msg.chat.id, msg.text, msg.entities);
    if (pending) {
      await replyToChat(msg.chat.id, pending.message, pending.reply_markup, pending.parse_mode);
      return;
    }
  }

  const stockCommand = text.match(/^\/stock(?:@\w+)?(?:\s+(.+))?$/i);
  if (stockCommand) {
    const citySelector = (stockCommand[1] || '').trim();
    if (citySelector.length > 80 || /[\x00-\x1f\x7f]/.test(citySelector)) {
      await replyToChat(msg.chat.id,
        'Формат: /stock — все города, /stock krsk — склад Красноярска.');
    } else {
      await requestBotReport(msg.chat.id,'stock',{citySelector});
    }
    return;
  }
  const noGroomerCommand = text.match(/^\/nogroomer(?:@\w+)?(?:\s+(\S+))?$/i);
  if (noGroomerCommand) {
    if (noGroomerCommand[1] && !['7', '30'].includes(noGroomerCommand[1])) {
      await replyToChat(msg.chat.id,
        'Используйте /nogroomer — за всё время, /nogroomer 7 или /nogroomer 30.');
    } else {
      await requestBotReport(msg.chat.id,'nogroomer',
        noGroomerCommand[1] ? {days:Number(noGroomerCommand[1])} : {});
    }
    return;
  }
  if (/^\/(?:payouts|payoutbrief)(?:@\w+)?$/i.test(text) || /^справк[аи] (?:для |к )?выплат[аым]?$/i.test(text)) {
    await requestBotReport(msg.chat.id,'payouts');
    return;
  }
  if (/^\/debts(?:@\w+)?$/i.test(text)) {
    if (msg.chat.type === 'private') await requestBotReport(msg.chat.id,'debts');
    return;
  }
  const businessPointsCommand = text.match(/^\/businesspoints(?:@\w+)?(?:\s+(.+))?$/i);
  if (businessPointsCommand) {
    const arg = businessPointsCommand[1];
    if (arg && !/^\d{4}$/.test(arg)) {
      await replyToChat(msg.chat.id,
        'Формат: /businesspoints — текущий год, /businesspoints 2025 — выбранный год.');
    } else {
      await requestBotReport(msg.chat.id,'businesspoints',arg?{year:Number(arg)}:{});
    }
    return;
  }
  const businessCommand = text.match(/^\/business(?:@\w+)?(?:\s+(.+))?$/i);
  if (businessCommand) {
    const arg = businessCommand[1];
    if (arg && !/^\d{4}$/.test(arg)) {
      await replyToChat(msg.chat.id,
        'Формат: /business — текущий год, /business 2025 — полный выбранный год.');
    } else {
      await requestBotReport(msg.chat.id,'business',arg?{year:Number(arg)}:{});
    }
    return;
  }
  if (/^\/partner10(?:@\w+)?$/i.test(text)) {
    if(msg.chat.type==='private')await requestBotReport(msg.chat.id,'partner10');
    return;
  }
  if (/^\/(?:salesweek|sales_week)(?:@\w+)?$/i.test(text) || /^отч[её]т(?: по продажам)? за неделю$/i.test(text)) {
    await requestBotReport(msg.chat.id,'salesweek');
    return;
  }
  if (/^\/newtask(?:@\w+)?$/i.test(text) || /^новая задача$/i.test(text)) {
    cancelTaskDueInput('telegram', msg.chat.id);
    cancelExpenseCreation('telegram', msg.chat.id);
    const result = startTaskCreation('telegram', msg.chat.id);
    await replyToChat(msg.chat.id, result.message, result.replyMarkup);
    return;
  }
  if (/^\/expense(?:@\w+)?$/i.test(text) || /^добавить трату$/i.test(text)) {
    cancelTaskDueInput('telegram', msg.chat.id);
    const result = startExpenseCreation('telegram', msg.chat.id);
    await replyToChat(msg.chat.id, result.message, result.replyMarkup);
    return;
  }
  if (/^\/cancel(?:@\w+)?$/i.test(text)) {
    const createCancelled = cancelTaskCreation('telegram', msg.chat.id);
    const expenseCancelled = cancelExpenseCreation('telegram', msg.chat.id);
    const statusCancelled = db.prepare('DELETE FROM task_bot_pending_inputs WHERE channel = ? AND chat_id = ?')
      .run('telegram', String(msg.chat.id)).changes > 0;
    const dateCancelled = cancelTaskDueInput('telegram', msg.chat.id);
    const newProductCancelled = newProductBroadcast.cancelDraft(msg.chat.id);
    const clubPhotoCancelled = require('./routes-partner-club').cancelClubInput(msg.chat.id);
    const reportCancelled = reportApprovals.cancelPendingReports(msg.chat.id);
    const editCancelled = messageEdits.cancelEdit(msg.chat.id);
    const supportCancelled = support.cancelDraft('telegram',msg.chat.id);
    await replyToChat(
      msg.chat.id,
      createCancelled || expenseCancelled || statusCancelled || dateCancelled || newProductCancelled || clubPhotoCancelled || reportCancelled || editCancelled || supportCancelled ? 'Текущее действие отменено.' : 'Нет незавершённых действий.',
      botActionButtons(msg.chat.id)
    );
    return;
  }
  // Only an explicit private request creates a current report. An optional
  // YYYY-MM selects a completed calendar month in Krasnoyarsk.
  const ownerMonth=text.match(/^\/ownerpdf(?:@\w+)?(?:\s+(.+))?$/i);
  if(msg.chat.type==='private'&&ownerMonth){
    launchMonthlyOwnerPdf(msg.chat.id,msg.from?.id,ownerMonth[1]);
    return;
  }
  if(msg.chat.type==='private'&&/^\/ownerpdf_archive(?:@\w+)?$/i.test(text)){
    const result=await require('./owner-report-20261116').sendOwnerReport(msg.chat.id,msg.from?.id);
    await replyToChat(msg.chat.id,result.message);
    return;
  }
  if (/^\/taskpdf(?:@\w+)?$/i.test(text)) {
    await requestBotReport(msg.chat.id,'taskpdf');
    return;
  }
  if (/^\/tasks(?:@\w+)?$/i.test(text) || /^мои поручения$/i.test(text)) {
    cancelTaskDueInput('telegram', msg.chat.id);
    await sendTaskInbox(msg.chat.id);
    return;
  }
  const dueChange = handleTaskDueMessage('telegram', msg.chat.id, text);
  if (dueChange) {
    await replyToChat(msg.chat.id, dueChange.message, dueChange.replyMarkup);
    return;
  }
  const expenseCreation = handleExpenseMessage('telegram', msg.chat.id, text);
  if (expenseCreation) {
    await replyToChat(msg.chat.id, expenseCreation.message, expenseCreation.replyMarkup);
    return;
  }
  const taskCreation = handleTaskCreateMessage('telegram', msg.chat.id, text);
  if (taskCreation) {
    await replyToChat(msg.chat.id, taskCreation.message, taskCreation.replyMarkup);
    if (taskCreation.created && taskCreation.task && taskCreation.assignee && taskCreation.assignee.telegram_chat_id) {
      await replyToChat(
        taskCreation.assignee.telegram_chat_id,
        '🆕 Вам назначена новая задача\n\n' + taskBotCard(taskCreation.task),
        taskButtons(taskCreation.task, 'telegram')
      );
    }
    return;
  }
  const taskStatus = handleTaskStatusMessage('telegram', msg.chat.id, text);
  if (taskStatus) {
    await replyToChat(msg.chat.id, taskStatus.message);
    return;
  }
  const match = text.match(/^\/start(?:@\w+)?(?:\s+(\S+))?$/i);
  if (!match || !match[1]) {
    await replyToChat(msg.chat.id, buildWelcomeMessage(), botActionButtons(msg.chat.id));
    return;
  }

  const token = match[1];
  // Safe public mini-app invitation. /start app is an explicit app entry,
  // never a one-time website authorization token.
  if (msg.chat.type === 'private' && token === 'app') {
    await replyToChat(msg.chat.id,
      '🐾 Откройте мини-приложение ХвостМаркет кнопкой ниже. Подтвердите свой номер в Telegram и выберите кабинет грумера.',
      miniAppDirectLinkMarkup('app', { fresh: true }));
    return;
  }
  const record = db.prepare(
    "SELECT * FROM telegram_login_tokens WHERE token = ? AND verified = 0 AND expires_at > datetime('now')"
  ).get(token);

  if (!record) {
    await replyToChat(msg.chat.id, 'Ссылка для входа устарела или уже использована. Вернитесь на сайт «ХвостМаркета» и запросите новую.');
    return;
  }
  // Passwordless referrers require actual ownership of their Telegram phone.
  // A legacy /start token is merely a public link: never bind its chat or
  // verify it for a referrer. Account-scoped connect links from a previously
  // authenticated session retain their existing authorized behavior.
  if (record.role === 'partner' && !record.account_id) {
    const phoneLast10=String(record.phone||'').replace(/\D/g,'').slice(-10);
    const referrer=phoneLast10 && db.prepare(
      "SELECT id FROM partners WHERE phone_last10=? AND partner_type='referrer' AND active=1 LIMIT 1"
    ).get(phoneLast10);
    if(referrer){
      await replyToChat(msg.chat.id,
        '🤝 Для входа рекомендателя откройте мини-приложение через /start app и подтвердите собственный контакт Telegram. На сайте доступен вход через MAX.');
      return;
    }
  }

  const code = generateLoginCode();
  db.prepare('UPDATE telegram_login_tokens SET verified = 1, chat_id = ?, code = ? WHERE id = ?')
    .run(String(msg.chat.id), code, record.id);
  rememberChatForAccount(record, msg.chat.id);
  await replyToChat(
    msg.chat.id,
    '✅ Telegram для кабинета ' + accountRoleText(record.role) + ' подключён!\n\n' +
    'Вернитесь на вкладку с сайтом «ХвостМаркета» — подключение завершится автоматически.\n\n' +
    'Если через несколько секунд ничего не произошло, введите на сайте код вручную: ' + code
  );
  if (record.role === 'task_assignee') {
    await sendTaskInbox(msg.chat.id);
  }
}

const LONG_POLL_SECONDS=45;
const FALLBACK_POLL_SECONDS=25;
const MAX_POLL_RETRY_MS=20*24*60*60*1000; // below Node's maximum timer delay
async function pollOnce(timeoutSeconds=LONG_POLL_SECONDS) {
  if (!TG_TOKEN) return false;
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${TG_TOKEN}/getUpdates?offset=${lastUpdateId + 1}&timeout=${timeoutSeconds}`,
      { signal: AbortSignal.timeout((timeoutSeconds+5)*1000) }
    );
    const data = await res.json();
    if (!res.ok || !data.ok || !Array.isArray(data.result)) {
      // A revoked token, webhook conflict or Telegram rate limit can respond
      // immediately. Without backoff the loop floods the API and burns CPU.
      console.warn('Опрос Telegram: API ответил ошибкой', res.status, data.error_code || '');
      const seconds=Number(data.parameters?.retry_after);
      if((res.status===429||data.error_code===429)&&Number.isSafeInteger(seconds)&&seconds>0)
        return {ok:false,retryAfterMs:Math.min(MAX_POLL_RETRY_MS,seconds*1000)};
      return false;
    }
    for (const update of data.result) {
      lastUpdateId = Math.max(lastUpdateId, update.update_id);
      await processUpdate(update);
    }
    return {ok:true,empty:data.result.length===0};
  } catch (e) {
    // Тихо игнорируем отдельные сбои опроса (сеть моргнула и т.п.) — просто
    // попробуем снова на следующей итерации, ничего не роняем.
    // e.cause содержит настоящую причину сетевого сбоя (код вроде ENOTFOUND/
    // ECONNREFUSED/ETIMEDOUT) — без неё "fetch failed" ничего не говорит о
    // реальной причине.
    console.warn('Опрос Telegram: сбой (пробуем снова):', e.message, e.cause ? '| причина: ' + JSON.stringify({ code: e.cause.code, errno: e.cause.errno, syscall: e.cause.syscall, address: e.cause.address }) : '(без деталей)');
    return false;
  }
}

// Telegram returns pending updates immediately; only empty long polls wait.
// A misbehaving proxy can return a successful empty response immediately.
// Yield between these empty responses, but never slow delivery of updates.
function nextTelegramPollDelay(result,elapsedMs,previousFailures=0){
  if(result?.ok){
    return {failures:0,delayMs:result.empty?Math.max(0,1000-Math.max(0,elapsedMs)):0};
  }
  const failures=Math.min(previousFailures+1,5);
  const retryMs=Number(result?.retryAfterMs);
  const rateLimitDelay=Number.isFinite(retryMs)&&retryMs>0?Math.min(MAX_POLL_RETRY_MS,retryMs):0;
  return {failures,delayMs:Math.max(rateLimitDelay,Math.min(30000,1000*2**failures))};
}
async function runTelegramPollLoop({
  poll=pollOnce,isRunning=()=>polling,
  now=()=>require('node:perf_hooks').performance.now(),
  sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
}={}){
  let failures=0,timeoutSeconds=LONG_POLL_SECONDS;
  while(isRunning()){
    const started=now();
    const result=await poll(timeoutSeconds);
    const elapsed=now()-started;
    // A proxy with a shorter idle connection limit may cut a 45s request
    // short. Preserve the previously deployed 25s mode for this process.
    // Rate limits are handled by retry_after, not by changing the timeout.
    if(!result?.ok&&!result?.retryAfterMs&&timeoutSeconds===LONG_POLL_SECONDS&&elapsed>=20000)
      timeoutSeconds=FALLBACK_POLL_SECONDS;
    const next=nextTelegramPollDelay(result,elapsed,failures);
    failures=next.failures;
    if(isRunning()&&next.delayMs>0)await sleep(next.delayMs);
  }
}
async function startPolling() {
  if (!TG_TOKEN) {
    console.warn('Вход через Telegram выключен — не задан TG_TOKEN');
    return;
  }
  if (polling) return;
  polling = true;
  newProductBroadcast.startBroadcastWorker();
  tierApprovals.startTierApprovalNotifications();
  require('./telegram-connection-alerts').startBotConnectionAlertWorker();
  await configureBotProfile();
  console.log('Опрос Telegram для входа в личный кабинет запущен');
  await runTelegramPollLoop({poll:timeout=>{
    void partnerReminderTick();
    return pollOnce(timeout);
  }});
}

function stopPolling() {
  polling = false;
  tierApprovals.stopTierApprovalNotifications();
  require('./telegram-connection-alerts').stopBotConnectionAlertWorker();
  if (commandMenuRetryTimer) clearTimeout(commandMenuRetryTimer);
  commandMenuRetryTimer = null;
  commandMenuRetryCount = 0;
}

module.exports = { startPolling, stopPolling, processUpdate, configureBotProfile, syncTelegramBotCommands, TELEGRAM_BOT_COMMANDS, buildWelcomeMessage, payoutBriefMenu, nextTelegramPollDelay, runTelegramPollLoop, pollOnce };
