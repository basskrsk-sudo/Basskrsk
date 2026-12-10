// routes-max-webhook.js — приём production-событий MAX через Webhook.
'use strict';

const crypto = require('node:crypto');
const { sendJson } = require('./http-utils');
const { processUpdate } = require('./max-bot');

function secretsMatch(received, expected) {
  if(typeof received!=='string'||typeof expected!=='string'||!received||!expected)return false;
  const left = Buffer.from(received, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// The existing primary secret stays valid. A separately configured strong
// recovery secret can restore the same subscription without disclosing or
// rotating the existing Amvera secret. No secret is returned or logged.
function registerMaxWebhookRoutes(router,{env=process.env,onUpdate=processUpdate}={}) {
  router.post('/api/max/webhook', (req, res, ctx) => {
    const expectedSecret = env.MAX_WEBHOOK_SECRET || '';
    if (!expectedSecret) {
      return sendJson(res, 503, { error: 'MAX webhook не настроен' });
    }
    const recovery=env.RESERVE_MAIN_MAX_WEBHOOK_SECRET;
    const validRecovery=typeof recovery==='string'&&/^[A-Za-z0-9_-]{32,128}$/.test(recovery);
    const received=req.headers['x-max-bot-api-secret'];
    const primaryMatches=secretsMatch(received,expectedSecret);
    const recoveryMatches=validRecovery&&secretsMatch(received,recovery);
    if (!primaryMatches&&!recoveryMatches) {
      return sendJson(res, 401, { error: 'MAX webhook secret mismatch' });
    }

    // Only the authenticated no-op is used to verify the recovery secret.
    // It must not reach the application's event processor.
    if(ctx.body?.update_type==='reserve_subscription_preflight_noop'){
      return sendJson(res, 200, { ok: true });
    }

    // MAX ждёт HTTP 200 не дольше 30 секунд. Подтверждаем получение сразу,
    // а сетевой ответ бота отправляем асинхронно.
    sendJson(res, 200, { ok: true });
    onUpdate(ctx.body).catch((error) => {
      console.error('Ошибка обработки MAX webhook:', error.message);
    });
  });
}

module.exports = { registerMaxWebhookRoutes, secretsMatch };
