# Telegram ingress migration — stage 1: private transport preflight

The current Telegram bot processes authentication, contact binding, payment
approval buttons, tasks, expenses, support and moderated publications through
one sequential long-poll loop. The idle reminder is also tied to that loop.
Do not replace it with a concurrent, unacknowledged webhook.

This batch adds a disabled-by-default synthetic endpoint on the main server
and a private Yandex function that forwards ONLY a three-field probe.
It does not accept a Telegram Update, call Telegram, store data or change
subscriptions. No recurring trigger, new token, DB schema or polling change.
Merging this code does not deploy or enable the Yandex function.

## Optional private preflight, only after actual budget check

- Verify Amvera has deployed this batch, that the main domain points to the
  actual Amvera service (not reserve routing), and that there is sufficient
  free-tier headroom for a private one-time call. No cloud deployment is
  required to keep the current bot working.
- Configure HM_TG_PREFLIGHT_MODE=probe, HM_TG_PREFLIGHT_UNTIL (UTC whole
  seconds, Z; no more than six hours from now) and HM_TG_PREFLIGHT_KEY
  (fresh 32 random bytes, 64 lowercase hex characters) in secret settings
  on Amvera and the dedicated function. Never reuse bot/payment credentials.
- Function hvostmarket-telegram-webhook-preflight: private IAM only;
  Node.js 22, index.handler, 128 MiB, 8 s, no execution service account,
  trigger, public permission or storage. Upload only
  cloud/telegram-webhook-preflight/index.js. Verify actual runtime and
  inherited IAM permissions. Do NOT make the function public.
- Invoke privately with an HTTPS JSON POST using the authorized invoker,
  and a fresh random 32-character lowercase hex nonce. Payload keys:
  version: 1, probe: "telegram-webhook-preflight", nonce: "<random hex>".
  The expected result is stage: "transport_verified", the identical nonce,
  and telegramUpdatesEnabled: false. This proves only a private no-op
  round trip; it does not prove Telegram ingress, authentication flows,
  actual budget, or end-to-end availability. No live update is accepted.
- Disable/remove the three temporary settings and delete only this test
  function after assessment. Do not touch the reserve or payment resources.

## Production cutover gates (not implemented or authorized by this batch)

Official Telegram Bot API:
https://core.telegram.org/bots/api#setwebhook
Official Cloud Functions HTTPS invocation:
https://yandex.cloud/en/docs/functions/concepts/function-invoke

Prefer direct webhook delivery if Telegram can reliably reach Amvera;
it avoids a second provider call and public cloud invocation costs. For a
cloud receiver, Telegram does not present Yandex IAM credentials, so a
public entry point would be required. An application secret alone cannot
prevent billing from unauthenticated invocations. Do not enable one
without provider-side budget/rate controls and privacy review.

Before replacing long polling, design and test a durable update receipt,
bounded storage and concurrency, explicit treatment of ambiguous crashes,
no replay of financial or approval operations, preserved per-chat ordering,
and separate scheduling of existing reminder/worker duties. Test against a
separate test bot, including login, callbacks, all roles, support, tasks,
attachments, and payout approval; verify no secrets or payloads are logged.
No automatic registration. Telegram getUpdates and webhook are mutually
exclusive. During an eventual quiet, supervised switch, read the current
webhook state, drain outstanding polling and acknowledge its offset, keep
pending updates, use a unique secret and max_connections=1, and verify
readback. Never use drop_pending_updates to simplify migration. Define
rollback (remove only the new webhook, preserve pending events, then restore
polling without replaying already claimed updates).

Outgoing Telegram API calls and local SQLite-dependent bot commands would
still need Amvera. Do not claim that a private relay alone provides
autonomous operation or measurable memory savings.
