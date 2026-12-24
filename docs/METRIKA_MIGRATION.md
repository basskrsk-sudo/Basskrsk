# QR analytics retired — 2026-12-24

Owner decision: QR analytics is not used for business decisions; keep only basic optional Metrika visits, eliminate Amvera analytics load.

- New QR pages do not generate visit IDs or POST analytics events. Cached clients receive a no-op HTTP 200 on the retired event endpoint for all event types, including payment_created. This was an optional attribution row, not the order/payment ledger.
- The Metrika image counter (115279045) is loaded once per verified clean QR page only after opt-in. It sends from the browser, not Amvera; the referrer is restricted to the site origin. No provider SDK, secret, local writes, product/point/order data, retries, or additional paid services. Basic visit counts only; real provider reporting is unverified and not a deployment gate. Blocking analytics must not affect purchases.
- Product QR, QR basket, payment creation/retry/status, receipts, stock, commissions, and financial reports remain intact. Sample QR labels and redirect keep working with one read-only point lookup, no scan record. Remove the QR funnel and weekly reports from web/Telegram, and the QR load entry in MAX help.
- Historical SQLite tables and CSV files, if present, are left untouched; no DROP, DELETE, export, VACUUM, or extra disk check. New databases no longer create them. Existing analytics data remains historical; do not infer missing visits.
- After deploying this revision remove HM_METRIKA_MP_TOKEN and HM_METRIKA_MP_SHADOW_UNTIL from Amvera when convenient. They are no longer read by runtime. Revoke the obsolete test/production Measurement Protocol tokens and remove the obsolete GitHub Actions secret; never expose tokens.
- Provider reference: https://yandex.ru/support/metrica/ru/code/install-counter-csp (image counter). Check one consented synthetic visit in Metrika only if needed; don't spend time chasing blocked or filtered events.
