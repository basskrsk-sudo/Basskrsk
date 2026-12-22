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

## Isolated browser bridge (still disabled by default)

The catalog and QR pages now use a same-site empty HTML frame with an
opaque sandbox origin (allow-scripts only, never allow-same-origin).
No provider SDK executes in the parent checkout or account document.
The frame has a restrictive CSP, no referrer, no forms or private DOM,
a private MessagePort, a ten-second setup limit and at most one attempt
per page. Only the fixed counter ID, scenario and allowlisted goal
parameters cross the port. No retries; consent withdrawal removes the
frame. This cannot revoke already sent events. Existing consent is not
reused across the change in architecture (v2 consent key).
The frame route has additional sandbox and frame-ancestor response headers,
and does not share the main page's execution environment. No extra DB
requests, queues, background server work, cloud functions or credentials.

The real SDK may need storage, other hosts or capabilities blocked by this
strict sandbox. Browser-engine CI runs only a synthetic SDK to verify
isolation, consent, sanitized goals and withdrawal; it does not prove
that Yandex accepts real events. Keep production off until the exact
isolated integration is tested against the actual counter using only
synthetic data and reviewed network payloads. Do not weaken the sandbox
or silently fall back to executing the provider in the payment document.
If compatibility fails, consider the documented server-side Measurement
Protocol separately (secret, consent, quotas, load and client identity).
Do not change the local visit policy or historical cutoff in this batch.

## Proposed activation gate: shadow only

Owner's screenshots on 2026-12-22 show automatic goals, Webvisor,
ecommerce, content analytics and tag manager off, restricted mode on and
additional tracking, vendor promotion, market-report sharing, surveys and
Measurement Protocol off/unavailable. No access to provider settings API;
the screenshots are the basis for this review.

This activation PR proposes mode shadow, not external. Merge only if
the real transport preflight passes in both browser engines AND all
ordinary checkout, reserve, storage and synthetic isolation tests pass.
If real transport fails, keep main off; do not bypass the gate or relax
CSP/sandbox to make it work. There is no cutover timestamp and all local
SQLite analytics remain unchanged.

The one-off CI test uses the real production counter with two synthetic,
empty shop documents at the canonical origin (all first-party requests
are fulfilled locally; no actual Amvera requests). Only the Yandex host
is contacted, after explicit simulated consent. It checks SDK download
and actual successful transport for the named product_opened goal;
private synthetic markers in attempted URLs, headers and bodies are
blocked before transmission. It does not expose raw requests or attach
browser traces. No real data, account credentials or payment actions.
The two diagnostic visits may appear in reports. This is a conservative
transport gate, not evidence that every SDK field is harmless or that
the owner's goal has been registered. No recurring live test is added.

After successful deployment, create the seven JavaScript event goals
listed above in the counter if not already present and verify actual
consented hits in reports. Assess coverage before any local write cutover.
