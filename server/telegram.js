// telegram.js — отправка уведомлений в Telegram с сервера. Здесь нет проблем
// мобильных сетей клиента — простой POST с разумным тайм-аутом, без всех
// костылей (GET/POST-фолбэк, keepalive), которые были нужны в браузере.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { escapeTelegramHtml } = require('./telegram-formatting');

const TG_TOKEN = process.env.TG_TOKEN || '';
const TG_CHAT_ID = process.env.TG_CHAT_ID || '';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function attemptSend(text, targetChatId, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: targetChatId,
        text,
        parse_mode: 'HTML',
        ...(options.reply_markup ? { reply_markup: options.reply_markup } : {}),
      }),
      signal: controller.signal,
      redirect: 'error',
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok && data?.ok === true, status: res.status, data };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    clearTimeout(timeout);
  }
}

async function sendToChatWithRetry(targetChatId, text, options = {}) {
  if (!TG_TOKEN || !targetChatId) {
    return { ok: false, skipped: true };
  }

  const startedAt = Date.now();
  let result = await attemptSend(text, targetChatId, options);
  const elapsedMs = Date.now() - startedAt;

  // Повторяем только при БЫСТРОМ сетевом сбое (запрос почти наверняка не
  // успел уйти дальше нашего сервера — DNS, обрыв соединения и т.п.).
  // Если сбой случился близко к 10-секундному тайм-ауту — сообщение могло
  // реально дойти до Telegram, просто ответ потерялся на обратном пути;
  // повтор в этом случае рискует задвоением уведомления, поэтому пропускаем.
  if (!result.ok && result.error && !options.noRetry && elapsedMs < 7000) {
    console.warn('Telegram: быстрый сетевой сбой (' + elapsedMs + ' мс), пробуем ещё раз через 2 сек —', result.error);
    await sleep(2000);
    result = await attemptSend(text, targetChatId, options);
  } else if (!result.ok && result.error) {
    console.warn('Telegram: сбой близко к тайм-ауту (' + elapsedMs + ' мс) — не повторяем, чтобы не задвоить сообщение —', result.error);
  }

  if (!result.ok) {
    console.error('Ошибка отправки в Telegram (после повтора):', result.error || JSON.stringify(result.data));
  }
  return result;
}

async function sendTelegram(text) {
  if (!TG_TOKEN || !TG_CHAT_ID) {
    console.warn('Telegram не настроен (TG_TOKEN/TG_CHAT_ID пусты) — уведомление пропущено');
    return { ok: false, skipped: true };
  }
  return sendToChatWithRetry(TG_CHAT_ID, text);
}

// Отправка сообщения ПРОИЗВОЛЬНОМУ получателю (например, клиенту по его
// telegram_chat_id) — в отличие от sendTelegram() выше, который всегда пишет
// в фиксированный служебный чат владельца/команды.
async function sendToChat(chatId, text, options = {}) {
  if (!TG_TOKEN) {
    console.warn('Telegram не настроен (TG_TOKEN пуст) — сообщение получателю пропущено');
    return { ok: false, skipped: true };
  }
  if (!chatId) return { ok: false, skipped: true, error: 'chat_id не указан' };
  return sendToChatWithRetry(chatId, text, options);
}

// Send one or multiple Telegram-uploaded photos by file_id. Unlike a product
// image, there is no need to download or store the original on our server.
// Single images support buttons; Telegram media groups do not.
async function sendPhotosToChat(chatId, photoIds, captionHtml, options = {}) {
  if (!TG_TOKEN || !chatId) return { ok: false, skipped: true, error: 'Telegram не настроен' };
  if (!Array.isArray(photoIds) || !photoIds.length || photoIds.length > 10 ||
      !photoIds.every(id => typeof id === 'string' &&
        /^[A-Za-z0-9_-]{12,300}$/.test(id))) {
    return { ok: false, error: 'Некорректные фотографии (не больше 10)' };
  }
  const caption = String(captionHtml || '');
  if (!caption.trim() || caption.length > 1024)
    return { ok: false, error: 'Подпись к фото должна быть не длиннее 1024 символов' };
  const album = photoIds.length > 1;
  const method = album ? 'sendMediaGroup' : 'sendPhoto';
  const body = album
    ? {
      chat_id: chatId,
      media: photoIds.map((id, index) => ({
        type: 'photo', media: id,
        ...(index === 0 ? { caption, parse_mode: 'HTML' } : {}),
      })),
    }
    : {
      chat_id: chatId,
      photo: photoIds[0],
      caption,
      parse_mode: 'HTML',
      ...(options.reply_markup ? { reply_markup: options.reply_markup } : {}),
    };
  try {
    const response = await fetch('https://api.telegram.org/bot' + TG_TOKEN + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const result = await response.json().catch(() => ({}));
    return { ok: response.ok && result.ok === true, status: response.status, data: result,
      error: result.description || (!response.ok ? 'HTTP ' + response.status : undefined) };
  } catch (error) {
    // A timeout may occur after Telegram already delivered the album.
    // Never blindly retry this request.
    return { ok: false, uncertain: true, error: error.message };
  }
}

// Отправка файла в служебный Telegram-чат. Используется для управленческих
// отчётов; повтор при сетевом тайм-ауте намеренно не делаем, чтобы не
// задвоить тяжёлое вложение, если Telegram его принял, но ответ потерялся.
async function sendTelegramDocument(filePath, caption) {
  if (!TG_TOKEN || !TG_CHAT_ID) {
    console.warn('Telegram не настроен — файл отчёта сохранён, но не отправлен');
    return { ok: false, skipped: true, error: 'TG_TOKEN или TG_CHAT_ID не задан' };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    // Keep the document file-backed: Undici reads it in chunks instead of
    // retaining a full Buffer and another Blob copy in the Node process.
    const document = await fs.openAsBlob(filePath);
    const form = new FormData();
    form.append('chat_id', TG_CHAT_ID);
    if (caption) form.append('caption', String(caption).slice(0, 1024));
    form.append('document', document, path.basename(filePath));
    const response = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendDocument`, {
      method: 'POST', body: form, signal: controller.signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) console.error('Ошибка отправки файла в Telegram:', data.description || response.status);
    return { ok: response.ok, status: response.status, data };
  } catch (error) {
    console.error('Ошибка отправки файла в Telegram:', error.message);
    return { ok: false, error: error.message };
  } finally {
    clearTimeout(timeout);
  }
}

function buildOrderMessage(order, items) {
  const { visibleOrderNumber } = require('./order-display-number');
  const esc=escapeTelegramHtml;
  const itemsText = items.map((i) =>
    (i.is_custom ? '✏️ [НЕ ИЗ КАТАЛОГА] ' : '• ') + esc(i.name) + ' (' + esc(i.weight) + ') × ' + esc(i.qty) + ' — ' + (i.price * i.qty) + ' ₽'
  ).join('\n');
  const confirmedStock=order.status==='paid'?items.filter(i=>Number(i.physical_stock_added_qty)>0):[];
  const stockNote=confirmedStock.length?'📦 <b>Расхождение остатков: покупатель подтвердил наличие.</b>\n'+confirmedStock.map(i=>'• '+escapeTelegramHtml(i.name)+' ('+escapeTelegramHtml(i.weight)+') +'+Number(i.physical_stock_added_qty)+' шт., сразу списано').join('\n'):'';
  const hasCustom = items.some((i) => i.is_custom);
  const isHomeDelivery = order.fulfillment_type === 'home_delivery';
  const deliveryFlag = isHomeDelivery
    ? '🚚 <b>ДОСТАВКА НА ДОМ — курьером/своими силами!</b>\n\n'
    : (order.needs_delivery ? '🚚 <b>ТРЕБУЕТСЯ ДОВОЗ — этого веса нет на стойке!</b>\n\n' : '');
  const customFlag = hasCustom
    ? '✏️ <b>В ЗАКАЗЕ ЕСТЬ ТОВАР НЕ ИЗ КАТАЛОГА — сверьте название и цену при выдаче!</b>\n\n' : '';
  const commentLine = order.comment ? '💬 Пожелание: ' + esc(order.comment) + '\n' : '';
  const promoLine = order.promo_code ? '🏷 Промокод: ' + esc(order.promo_code) + '\n' : '';
  const bonesLine = order.bones_used > 0 ? '🦴 Оплачено косточками: ' + order.bones_used + ' ₽\n' : '';
  const deliveryFeeLine = isHomeDelivery ? '🚚 Доставка: ' + (order.delivery_fee > 0 ? order.delivery_fee + ' ₽' : 'бесплатно') + '\n' : '';
  const selfOrderLine = order.is_partner_self_order
    ? '👤 <b>САМОЗАКАЗ ГРУМЕРА</b> — ' + (order.promo_code && Number(order.commission_rate) === 0
      ? 'скидка на первую покупку, комиссия грумеру 0%.'
      : 'вознаграждение начислено по тарифу ' + Math.round(Number(order.commission_rate || 0) * 100) + '%.') + ' Косточки не списываются и не начисляются.\n'
    : '';
  const actionLine = (isHomeDelivery
    ? '→ Соберите заказ, передайте курьеру или отвезите по адресу сами, свяжитесь с клиентом для согласования времени.'
    : (order.needs_delivery
      ? '→ Привезите нужный вес на точку и свяжитесь с клиентом по телефону, когда товар будет готов к выдаче.'
      : ''));
  const customActionLine = hasCustom
    ? '→ Товар «не из каталога» — при первой возможности добавьте его в реальный каталог на сайте.'
    : '';
  const actionLines = [actionLine, customActionLine].filter(Boolean);

  const message = [
    deliveryFlag + customFlag + '💰 <b>Новая продажа — ХвостМаркет</b>',
    '',
    '📋 Заказ: ' + escapeTelegramHtml(visibleOrderNumber(order)),
    ...(order.display_number ? ['🔎 Технический код: ' + escapeTelegramHtml(order.order_code)] : []),
    '👤 ' + esc((String(order.customer_name||'') + ' ' + (order.customer_lname || '')).trim()),
    '📞 ' + esc(order.customer_phone),
    (isHomeDelivery ? '🏠 Адрес доставки: ' + esc(order.delivery_address) : '📍 Точка: ' + esc(order.pickup_point)),
    '',
    itemsText,
    ...(stockNote?['',stockNote]:[]),
    '',
    commentLine + promoLine + bonesLine + deliveryFeeLine + selfOrderLine + '💳 Оплата: ' + (
      order.payment_method === 'sbp' ? 'СБП'
        : (order.payment_method === 'bank_card' || order.payment_method === 'card') ? 'Карта (ЮKassa)'
          : 'ЮKassa'
    ),
    '💵 Сумма: ' + esc(order.total) + ' ₽',
    '🕐 ' + new Date().toLocaleString('ru-RU', { timeZone: 'Asia/Krasnoyarsk' }),
    ...(actionLines.length ? ['', ...actionLines] : []),
  ].join('\n');
  // Telegram's text limit must not silently discard a large paid cart.
  // Never truncate an HTML entity or a tag. Preserve the order and total.
  if(message.length<=3500)return message;
  return [
    deliveryFlag+customFlag+'💰 <b>Новая продажа — ХвостМаркет</b>',
    '📋 Заказ: '+esc(String(visibleOrderNumber(order)||'').slice(0,80)),
    '💵 Сумма: '+esc(order.total)+' ₽',
    'Позиций: '+items.length+'. Полный состав и данные для выдачи — в админке.',
    '🕐 '+new Date().toLocaleString('ru-RU',{timeZone:'Asia/Krasnoyarsk'})
  ].join('\n');
}

module.exports = { sendTelegram, sendToChat, sendPhotosToChat, sendTelegramDocument, buildOrderMessage };
