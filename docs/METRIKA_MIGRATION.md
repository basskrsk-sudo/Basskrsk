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


## Actual isolated SDK result — 2026-12-22

PR #636 was closed without merging. Run 51081903998 recorded SDK HTTP
200, one provider request, zero measurement/goal requests, five CSP
errors, and no detected synthetic private marker. The real Chromium
test failed before real WebKit was reached. The synthetic browser and
core suites passed. Main remains off; do not weaken the sandbox.

## Alternative: single Measurement Protocol transport probe

Official documentation:
https://yandex.ru/dev/metrika/ru/data-import/measurement-upload
The owner may enable Measurement Protocol while leaving restricted mode
and all other privacy settings unchanged. If the UI requires weakening
privacy controls or upgrading to a paid plan, stop instead.
Create a dedicated token for this test and store it as the GitHub
Actions repository secret HM_METRIKA_MP_TOKEN. Never put it in a chat,
commit, browser script, screenshot, workflow input or URL.
The manual workflow "Metrika Measurement Protocol probe" on main
requires explicit confirmation of one synthetic visit. Pull request
checks use only mocked fetch. The live job sends exactly one synthetic
pageview, labeled /__hm_metrika_probe (with the required referrer parameter), through the official HTTPS
endpoint. No store requests, customer data, real orders, retries,
scheduled work, cloud functions, or production analytics activation.
Only a sanitized result is logged, not the token or request body.
HTTP 200 with the documented OK marker confirms acceptance, not that
the visit is already present in reports. Verify the test URL in Metrika
before planning a transport change; exclude this URL from business
reports. Remove the test secret and revoke its token after the probe
if no further use has been agreed.

This is not a decision to route live visits through Amvera. A future
implementation would require a consented, pseudonymous visit ID,
bounded batching, a secure relay, an assessment of quotas, actual
device attribution and checkout latency. If this adds cost or increases
load relative to existing local analytics, keep the current local system.
Do not set a historical cutoff or remove SQLite writes at this stage.
