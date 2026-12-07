'use strict';

// Only automatic Partner Club sale posts use this layout. Manual posts retain
// their Telegram entities/Markdown and do not pass through this formatter.
const { escapeTelegramHtml } = require('./telegram-formatting');

const SALE_TITLES = new Set(['🐾 Новая покупка!', '🎉 Первая продажа!']);

const REWARD_PREFIX = '💰 Вознаграждение партнёра: ';
function isRewardLine(line) { return typeof line === 'string' && line.startsWith(REWARD_PREFIX); }
function saleMessage(title, venueLine, productLine, priceLine, ending, rewardLine) {
  return [title, '', venueLine, '', productLine, priceLine, ...(rewardLine?[rewardLine]:[]), '', ending].join('\n');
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
  const rewardLine=isRewardLine(meaningful[4])?meaningful[4]:undefined;
  return saleMessage(
    meaningful[0], meaningful[1], meaningful[2], meaningful[3],
    meaningful.slice(rewardLine?5:4).join('\n'), rewardLine
  );
}

// Replaces *only* the congratulation, preserving salon, product and price.
// Also understands older stored drafts without blank lines.
function withSaleEnding(message, ending) {
  const normalized = normalizedAutoSaleMessage(message);
  const lines = normalized.split('\n');
  const rewardLine=isRewardLine(lines[6])?lines[6]:undefined;
  if (lines[0] !== '🐾 Новая покупка!' || lines[1] !== '' ||
      !lines[2]?.startsWith('🏪 ') || lines[3] !== '' ||
      !lines[4]?.startsWith('🦴 ') || !lines[5]?.startsWith('💚 ') ||
      lines[rewardLine?7:6] !== '' || !String(ending||'').trim()) {
    return null;
  }
  return saleMessage(lines[0], lines[2], lines[4], lines[5], String(ending), rewardLine);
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
  normalizedAutoSaleMessage,
  withSaleEnding,
  saleMessageHtml,
};
