# QR analytics migration (deliberately off until verified)

Counter 115279045 was created by the owner on 2026-12-22 for the
main domain. The ID is public, not a credential. This preparation keeps
mode off, no first cutover, no external script loading and all current
SQLite analytics.
One public non-secret config, public/analytics-settings.js, is shared by
browser and server. No new cloud function, cron, storage or paid resource.

## Stage A: shadow
1. Create or select the site's actual counter in Yandex Metrika. Confirm the
   domain, privacy notice and consent wording, disable automatic goals,
   Webvisor, click/scroll/form/link recording, ecommerce, tag manager and
   any automatic data sharing. Review actual browser network payloads.
   Reference: https://yandex.ru/support/metrica/ru/code/counter-initialize
2. Configure counterId and mode: 'shadow' in a reviewed commit. Leave
   firstCutoverUtc empty. Create JS goals hm_qr_open, hm_qr_checkout,
   minimarket_selected, product_opened, add_to_cart, buy_now_clicked,
   checkout_started. The production counter ID is now recorded; do not activate it in this preparation.
3. Test consent and withdrawal, QR open and checkout, disabled/blocked SDK,
   mobile and reserve routing. Compare consented Metrika goals to local
   QR reports over a representative period. Coverage differs: visitors
   can refuse, block the SDK, leave before it loads, or use legacy query
   links. No unique visitor equivalence or financial reconciliation is
   implied. The external SDK may collect cookies and technical browser
   data; custom goal payloads contain only allowed event names and public
   point/product IDs. No order IDs, phone, revenue or user IDs are sent as
   goal parameters. Never activate until actual payloads are reviewed.

## Stage B: cutover (separate reviewed change, only after Stage A)
Only if the owner accepts reduced visit coverage, set mode: 'external' and
firstCutoverUtc to the agreed UTC timestamp (whole seconds, Z). A valid
counter is required. After the cutoff the existing QR event endpoint
acknowledges open/checkout as not stored without any SQLite writes,
including for old cached clients. Payment-created events still use the
existing bounded writer with order validation, and all orders/payments,
sample QR scans and financial records remain local. The current admin
and weekly CSV/Telegram reports suppress local visit counts and conversion
for any period ending after the cutoff; use Metrika separately for visits
and SQLite separately for actual financial records. No historical event
export, deletion or false join of two metrics.

Rollback: change mode to 'off' (or 'shadow') and retain firstCutoverUtc
forever to mark possible historical gaps. Never erase the cutoff merely
to make a report appear complete. Optional tracking never blocks payment.
The public client remains conservative: no tracking on query URLs, hash
routes or private pages, only on the public catalog and verified QR pages
after consent. Events before consent or during SDK failure are not replayed.

## Provider settings review before shadow activation — 2026-12-22

The generated installation snippet includes clickmap, ecommerce/dataLayer,
trackLinks and the current page/referrer URL. Do not paste that snippet or
its noscript pixel. The existing consented loader is the only intended
integration path. The owner must review Settings -> Counter and leave
automatic goals, Webvisor, form analytics, ecommerce, content analytics
and tag manager off. No actual provider-side settings are verified here.

In addition, the current provider documentation describes automatic
ecommerce event recognition independent of the usual automatic-goals
and manual ecommerce settings:
https://www.yandex.ru/support/metrica/ru/general/a-commerce-autogoals
Disabling ecommerce in the init options alone does not establish that all
automatic order recognition is disabled. Confirm the provider's control
or isolate the analytics document from checkout/account UI before enabling
the SDK for production visitors. Review observed network payloads using
synthetic inputs, including the single-page catalog's checkout and account
states. Do not claim that allowlisted custom goal fields constrain all
provider SDK collection. No real phone numbers, order codes, payment URLs,
or credentials should be used in that verification. Keep mode off until
this gate is satisfied. No new cloud resources or billing changes.
