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


## Confirmed report and bounded next-stage candidate — 2026-12-23

Manual run 51217230220 returned HTTP 200 / accepted at 01:19:50 UTC.
The owner's screenshot subsequently showed exactly one visit and one
pageview at /__hm_metrika_probe with the expected synthetic title. Transport
and reporting are confirmed for this artificial pageview, not real QR
traffic. Exclude the test path from business metrics.

Do not expose the Measurement Protocol token in the browser or open an
anonymous billable Cloud Function. The next candidate is an optional,
direct server-side QR pageview shadow using the existing QR request and
only after a confirmed NEW local insert. No new resource, endpoint,
database read/write, recurring task, queue or retry. It is not yet a
migration away from Amvera: a separate HTTPS call may cost more CPU and
memory than the current batched SQLite write. Measure first.

Owner-only MAX /diskplan qr shows constant-size per-process counters for
existing open, checkout and payment-created requests and observed
end-to-end enqueue durations, not CPU or actual disk timings. It adds
no new scan or probe and contains no identifiers. Use two readings over
a representative interval with no restart. If volume and actual load
do not justify the pilot, leave it off.

The separate public flag mpQrShadow remains false, mode off, cutoff empty.
Activation requires a later reviewed change setting only mpQrShadow true
and protected Amvera variables HM_METRIKA_MP_TOKEN and
HM_METRIKA_MP_SHADOW_UNTIL (exact UTC whole seconds, no more than six
hours ahead at process start). Do not copy the token into public config.
Before enabling, review current provider terms, privacy notice/consent,
resource headroom and the actual baseline. One request in flight, at
most 20 attempts per process (restarts reset this, not a global budget),
2.5-second fetch/body deadline, no replay on failure or ambiguous reply.
During existing storage pressure do not start a relay request.

The QR UI asks separately for permission, only after verified product
preview on canonical clean QR URLs. The choice is stored in browser
localStorage and applies to subsequent new opens only; no replay of the
page opened before consent. Withdraw at the same footer. The browser
never receives the token or calls the provider. The backend forwards only
new locally inserted consented open events with a random-format visit ID,
deriving a numeric pseudonym using a domain-separated HMAC. It sends a
fixed analytical page URL /__hm_qr_view, public point/product IDs and
a source label. No real URL, referrer, phone, customer, order/payment
data or device attribution. Token rotation changes pseudonyms.
Reports show synthetic QR visit identifiers, not full user/device identity.
The current SQLite reporting, checkout/payment attribution, reserves and
commission calculations remain untouched. No checkout goals in this
first pilot; verify views first before planning more. The data accepted
during a future shadow run must be compared with the original QR counts;
do not infer a complete conversion funnel. If CPU/RAM or checkout latency
increases or counts are unreliable, disable the pilot, remove its temporary
Amvera variables and retain local analytics. Actual live savings unknown.


## Owner-approved limited activation — 2026-12-23

Owner agreed to proceed with business analytics after the successful
synthetic visit in reports. This supersedes the earlier requirement to
leave the public capability flag false until another PR. The SDK remains
off, the cutoff empty, and all local QR records continue to be written.
The capability flag mpQrShadow is now true, but the live relay still
requires both protected Amvera variables (no default token or expiry).
The current GitHub Actions secret is not an Amvera runtime secret.

To start one bounded pilot, create a separate Measurement Protocol token
in the already configured counter, keep restricted mode and the other
settings unchanged, and enter it directly in protected Amvera settings
as HM_METRIKA_MP_TOKEN. Set HM_METRIKA_MP_SHADOW_UNTIL to an absolute UTC
timestamp no more than six hours in the future at process startup
(example format 2026-12-23T09:00:00Z; choose the actual future date).
Apply both changes together after the code is deployed. Never place the
token in a screenshot, chat, source or public config. No extra resources.
To disable early, remove the expiry variable (or the token) and restart;
otherwise expiry prevents future sends automatically, and the per-process
20-attempt limit remains. A restart can reset attempt counts before the
absolute expiry. The test token stored in GitHub is not read or copied.

The existing successful QR preview includes one boolean
qr_mp_pilot_available from process-local state. It is false when missing
configuration, expired or out of attempts; no extra network or SQLite
read. The optional footer is offered only for a valid clean QR preview
while the pilot is available. Previously granted permission can be
withdrawn even when the pilot is off. New consent applies to subsequent
new QR opens; no replay. Existing cached clients or an unavailable
browser storage fail closed. UI availability is a snapshot, not
authorization: server checks remain mandatory for each send.

Current Russian API documentation lists dr as optional for direct visits,
so real QR views omit it rather than invent a referrer. The documented
pageview/params format is used with a fixed analytical URL, title,
pseudonymous numeric cid and public point/product IDs. The probe already
established the base pageview transport; the first real consented views
must still confirm that the parameters appear in reports. The server
does not forward device metadata, so this pilot cannot establish an
Android/iOS breakdown or a full funnel.

After deploy and configuration, /diskplan qr should show "ограниченный
пилот"; one new QR visit after permission should increment attempted and
accepted. Open a different QR product or a fresh tab after consenting
(the existing local dedup prevents a reload from replaying a view).
Check /__hm_qr_view and visit parameters in Metrika; compare the owner
counters, including skips, with local counts. Use /diskplan qr before
and after and existing Amvera CPU/RAM metrics; do not claim relief from
the small earlier baseline (109 seconds, zero QR events). No automatic
goal, device report, checkout or purchase event in this batch.
