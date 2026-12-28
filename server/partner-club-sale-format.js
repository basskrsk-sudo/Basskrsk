'use strict';

// Only automatic Partner Club sale posts use this layout. Manual posts retain
// their Telegram entities/Markdown and do not pass through this formatter.
const { escapeTelegramHtml } = require('./telegram-formatting');

const SALE_TITLES = new Set(['🐾 Новая покупка!', '🎉 Первая продажа!']);

const REWARD_PREFIX = '💰 Вознаграждение партнёра: ';
function isRewardLine(line) { return typeof line === 'string' && line.startsWith(REWARD_PREFIX); }
const PERSONAL_DISCOUNT_LINE='🤝 Приобретено партнёром со скидкой «Своим» (15%)';
const PERSONAL_DISCOUNT_OTHER='🤝 Покупка со скидкой «Своим» (15%)';
function isPersonalDiscountLine(line){return line===PERSONAL_DISCOUNT_LINE||line===PERSONAL_DISCOUNT_OTHER;}
function saleMessage(title, venueLine, productLine, priceLine, ending, rewardLine, personalLine) {
  return [title, '', venueLine, '', productLine, priceLine, ...(rewardLine?[rewardLine]:[]), ...(isPersonalDiscountLine(personalLine)?[personalLine]:[]), '', ending].join('\n');
}

// Normalize older, already queued (but unpublished) automatic sale drafts.
// This does not modify their persisted text, nor a moderator's edited message.
function normalizedAutoSaleMessage(message) {
  const raw = String(message ?? '').replace(/\r\n?/g, '\n');
  const meaningful = raw.split('\n').map(line => line.trim()).filter(Boolean);
  if (meaningful.length < 5 || !SALE_TITLES.has(meaningful[0]) ||
      !meaningful[1].startsWith('🏪 ') ||
      !meaningful[2].startsWith('🦴 ') ||
      !meaningful[3].startsWith('💚 ')) {
    return raw;
  }
  let cursor=4;
  const rewardLine=isRewardLine(meaningful[cursor])?meaningful[cursor++]:undefined;
  const personalLine=isPersonalDiscountLine(meaningful[cursor])?meaningful[cursor++]:undefined;
  return saleMessage(
    meaningful[0], meaningful[1], meaningful[2], meaningful[3],
    meaningful.slice(cursor).join('\n'), rewardLine, personalLine
  );
}

// Replaces *only* the congratulation, preserving salon, product and price.
// Also understands older stored drafts without blank lines.
function withSaleEnding(message, ending) {
  const normalized = normalizedAutoSaleMessage(message);
  const lines = normalized.split('\n');
  let cursor=6;
  const rewardLine=isRewardLine(lines[cursor])?lines[cursor++]:undefined;
  const personalLine=isPersonalDiscountLine(lines[cursor])?lines[cursor++]:undefined;
  if (lines[0] !== '🐾 Новая покупка!' || lines[1] !== '' ||
      !lines[2]?.startsWith('🏪 ') || lines[3] !== '' ||
      !lines[4]?.startsWith('🦴 ') || !lines[5]?.startsWith('💚 ') ||
      lines[cursor] !== '' || !String(ending||'').trim()) {
    return null;
  }
  return saleMessage(lines[0], lines[2], lines[4], lines[5], String(ending), rewardLine, personalLine);
}

function saleMessageHtml(message) {
  const normalized = normalizedAutoSaleMessage(message);
  // Telegram parses HTML. Escape untrusted salon names, product titles and
  // all other text BEFORE introducing our own trusted <b>...</b> tags.
  return normalized.split('\n').map(line => {
    if (!line.startsWith('🏪 ')) return escapeTelegramHtml(line);
    const from = line.indexOf('«');
    const to = line.lastIndexOf('»');
    if (from < 0 || to <= from) return escapeTelegramHtml(line);
    return escapeTelegramHtml(line.slice(0, from)) +
      '<b>' + escapeTelegramHtml(line.slice(from, to + 1)) + '</b>' +
      escapeTelegramHtml(line.slice(to + 1));
  }).join('\n');
}

module.exports = {
  saleMessage,
  PERSONAL_DISCOUNT_LINE, PERSONAL_DISCOUNT_OTHER,
  normalizedAutoSaleMessage,
  withSaleEnding,
  saleMessageHtml,
};
