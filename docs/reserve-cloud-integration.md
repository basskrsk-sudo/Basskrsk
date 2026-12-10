# Reserve cloud integration (staging only)

Package index.cjs, build-emergency-payment.cjs, reserve-flow.cjs, reserve-event-journal.cjs, reserve-ydb-store.cjs and catalog.json in one function bundle. Install a pinned, integration-tested ydb-sdk version before packaging; do not enable production until verified. Entry point index.handler (rename index.cjs to index.js if required by runtime).

Set RESERVE_YDB_ENDPOINT and RESERVE_YDB_DATABASE; attach a service account with only the required database data permissions. Use metadata authentication. Create reserve_events using SCHEMA from reserve-ydb-store.cjs. Keep EMERGENCY_ENABLED=0 and EMERGENCY_EXPECT_TEST=1 during provisioning. Supply payment and Telegram credentials through protected configuration, not Git.

Validate SDK query semantics, duplicate handling, webhook behavior and timeout budget with a real staging database. Configure the payment webhook only after checking existing main-site notification settings; do not replace the main webhook. No DNS change or production activation is authorized by this document.

Journal errors must be recovered by payment reconciliation. The opt-in notification outbox requires live synthetic YDB acceptance before activation.

## Independent operator notifications

The optional MAX channel uses the current official API (https://dev.max.ru/docs-api/methods/POST/messages, GET /me and GET /chats/{chatId}). Production code retains Telegram as primary; when delivery is not confirmed it attempts MAX once, provided both EMERGENCY_MAX_BOT_TOKEN and EMERGENCY_MAX_CHAT_ID are explicitly configured. A timeout can hide a Telegram acceptance, so the same order number may appear once in each channel. Fallback itself does not create payments. The opt-in outbox can retry unconfirmed deliveries using the same stable order ID; see below.

For private staging, configure the optional GitHub repository secrets RESERVE_MAX_BOT_TOKEN and RESERVE_MAX_CHAT_ID (both required for MAX). Run reserve-cloud-bootstrap with deploy-notify-check on main. This mode no longer fetches the main-site catalog or queries the reserve database; it checks direct and inherited access before copying any notification credentials. No provider payment credentials are copied. The stage-only function expires after 90 minutes. Invoke {"action":"reserve-notify-check"} and {"action":"reserve-notify-max-check"} independently; both only check identity/recipient. For a test message use reserve-notify-max-attempt or reserve-notify-max-paid with confirmChatId equal to the exact configured chat ID as a string. Telegram tests remain Telegram-only.

If MAX reports tls_certificate, configure the official trusted CA chain for the cloud Node.js runtime and recheck; never disable TLS verification. A successful read check alone does not confirm delivery. Do not copy production MAX settings to the live payment function or deploy a new live version until the private delivery tests pass and the approved rollback version is recorded.

## Period reconciliation (private, read-only discovery)

After the private notification checks, run the existing `deploy-reconcile` mode only when an operator needs to reconcile the reserve journal. In the 30-minute IAM-private session, invoke for example:

```json
{"action":"reserve-reconcile-list","from":"2026-12-09T00:00:00Z","to":"2026-12-09T06:00:00Z"}
```

Use a completed interval in UTC, at most 24 hours, based on the provider's payment creation time (not settlement time). The report considers only successful live payments with the reserve source marker. It reads no main-store or customer contact data into its output, never creates a payment, never sends messages, and never modifies YDB or the main store. Up to two provider pages and 20 reserve candidates are allowed; on `range_too_large`, use smaller adjacent intervals. Incomplete/malformed results return an error, not a misleading zero. A `paymentRecorded` or `attemptRecorded` flag confirms key existence only, not the contents or correctness of the journal row. The `eligible` flag means validation of the provider list snapshot, not authorization for restoration. Refunds, invalid metadata and multiple payment IDs for one emergency order require manual review. `missingPaid` counts only eligible candidates whose paid key is absent. `reviewRequired` counts candidates excluded by validation.

For each eligible missing payment, use the existing exact-order `reserve-reconcile-preview`, compare the items and amount, and explicitly confirm its fresh fingerprint using `reserve-reconcile-restore` if appropriate. This step only restores the reserve YDB event; stock movements, partner rewards, receipts and main-store accounting still require reconciliation. A payment with a missing reserve source marker cannot be found by this report. Actual YDB SDK multiple-result-set behavior and provider list completeness must be verified in the private cloud session before operational use. Never deploy this operator mode as a public checkout.

## Durable notices (not enabled in live checkout)

The opt-in `RESERVE_NOTIFICATION_OUTBOX=1` path inserts a purchase event and its sanitized pending notification in one multi-row YDB INSERT. Unique claim keys allow at most three delivery attempts, with cooldowns of two and ten minutes after the preceding claim, and a durable delivered marker before removing the pending entry. The existing journal primary key and test namespace are reused; no schema change is required. Legacy events without a pending entry are not replayed. A repeated verified confirmation can retry a pending notice; delivery errors never negate a recorded purchase. Uncertain external acceptance or failed delivered-marker writes can cause duplicate messages; this is bounded best-effort delivery, not exactly-once. A retry describes the original event, not the current refund status.

Run the existing `deploy-ydb-probe` workflow on main, then invoke its private function with `{"action":"reserve-outbox-probe"}`. The probe uses a random test-only event, simulates a failed then successful notification without contacting messaging or payment providers, verifies cooldown and deduplication, and deletes only its generated keys. Real YDB INSERT, SELECT and decoding must pass before activation. Never set the live outbox flag until acceptance and rollback checks pass. A separate bounded notification worker now supports read-only inspection and opt-in draining; no cloud trigger or production activation is included.

## Independent notice worker (private audit first)

Use the new `deploy-notice-worker-audit` workflow mode on main. It creates or updates only the purpose-labelled private worker, checks direct and inherited public access, uses the existing reserve YDB identity, copies no payment or messaging secrets and attaches no trigger. It refuses to overwrite a sending version. Invoke the private function with:

```json
{"action":"reserve-notice-audit"}
```

The report scans at most ten pending keys in the live namespace, reads only the associated envelopes and claim markers, and returns counts by delivery state. It does not send, clean up, write a cursor or alter journal records. For the next page, use the returned `nextAfter` as `after`. The report is a bounded current view, not an atomic snapshot; `exhausted` means all claim slots have been consumed without a confirmed marker and may include a final delivery still in flight. Any individual read error is counted, with a partial HTTP 503 rather than silently reporting success.

The separate drain implementation is disabled by the deployed audit configuration. It requires an explicitly approved private sending version with `RESERVE_NOTICE_WORKER_MODE=send`, `RESERVE_NOTICE_SEND_ENABLED=1`, valid notification settings and no payment credentials. Its raw private action is `reserve-notice-drain`. It inspects at most ten entries and starts at most three retries per invocation, with a soft 20-second between-item time budget and 60-second function limit. It stores a namespace-scoped key cursor so exhausted/deferred jobs cannot indefinitely block later keys, and wraps at the end of the range. Concurrent passes can overlap cursor updates; unique per-event claims prevent duplicate slots and the next cycle revisits skipped entries. Uncertain provider delivery can still cause duplicates within the retry limit. No old events are reconstructed or replayed.

Before enabling a sending version or timer, verify the synthetic YDB outbox probe, audit pagination and Telegram/MAX delivery independently, record rollback settings and confirm the intended recipient. A timer-event adapter and actual schedule remain separate activation work. The suggested cadence is once per two minutes during an incident only, not a continuously running worker on Amvera. This change creates no live cloud resources until the explicit workflow is run.


## Reserve partner-club moderation ledger (synthetic acceptance only)

The separate reserve-club-moderation module supports exact paid-event lookup,
one immutable draft history per emergency order, revision-bound edits and
one terminal approval/rejection. Version rows use atomic INSERT and unique
primary keys to prevent conflicting decisions across function instances.
Only whitelisted internal order fields are retained; group IDs and text are
bound to the revision. No scans, background timers, payment API, messaging API,
or public invocation route are added. The default preview contains only a
generic sale announcement and amount; it is not a partner payout calculation.

The existing IAM-private YDB probe now accepts
`{"action":"reserve-club-moderation-probe"}`. It inserts one random
test-scoped synthetic paid event, checks deduplication, editing, stale
approval rejection and concurrent terminal decisions, then verifies removal
of its own test rows. The main-only cloud acceptance workflow runs this
after the existing synthetic outbox probe. No live order is created or read.

Before exposing any live moderation entrypoint: separately verify the current
payment/refund status using an approved read-only provider integration,
bind the authorized personal moderator and partner destinations, design an
independent authenticated MAX ingress that cannot compete with the existing
bot webhook, add durable provider-specific dispatch and explicit activation
controls, and address cross-system deduplication on Amvera recovery.
A stored approval is not delivery confirmation or authorization to change
stock or partner rewards. No retrospective publication or sending is enabled
by this change.


## Separate MAX moderation ingress (disabled; synthetic only)

The `reserve-club-max-ingress.cjs` receiver implements the same reserve
draft actions through a dedicated MAX webhook contract: a private
`/rclub ORDER` preview, explicit approval/rejection callbacks, and
`/rclubtext ORDER REVISION TEXT` editing. It verifies the webhook secret,
configured human user, dialog and bot identity, timestamps and exact draft
revision. Only a test-namespace moderation service is accepted. The fixed
MAX transport is restricted to that private dialog and callback answers.
It does not publish to partner groups or create a payment.

No route, subscription, cloud deployment, secret or timer is created by
this code change. Before activation, confirm current MAX provider event
shapes and subscription delivery semantics using private synthetic events.
The main Amvera webhook remains authoritative for existing login, stock,
support and partner-club actions. Do not register a competing subscription
until its compatibility is confirmed. A separate reserve bot, explicitly
linked to the moderator and groups, is an alternative if parallel delivery
to the existing bot cannot be guaranteed. A successful synthetic callback
is not a live payment/refund check or authorization to publish.


## IAM-private MAX synthetic session

The Reserve MAX private session workflow deploys a separate purpose-labelled
Cloud Function on main. It checks direct and inherited access before copying
the existing MAX token and binding, verifies the exact reserve YDB identity,
and confirms the actual human identity in the bound private MAX dialog.
The function uses one random synthetic order, an expiring webhook secret and
a 60-minute session. The default deploy operation only checks readiness;
it does not create a draft, send a message or attach a gateway, trigger or
MAX subscription. It never uses payment credentials.

The workflow_dispatch actions are deploy, status, preview and cleanup.
Preview explicitly creates the test-only draft and claims a unique durable
private send slot. An uncertain send is not retried. The buttons require a
separately accepted ingress route; do not invoke preview expecting working
callbacks before that route has been configured. Cleanup is available only
after expiry plus a one-minute grace period and deletes only the exact
generated test keys. Deploy reuses an active session instead of replacing it,
and cleans the prior expired session before creating another one.

The generated gateway contract describes a single POST webhook path only.
It is not installed. Ordinary bot commands remain on the existing Amvera
subscription. No partner-group publication, IAM grants, DNS changes,
new permanent scheduler or live orders are included.


## Separate HTTPS ingress smoke (no MAX subscription change)

The private session deploy now optionally provisions one purpose-labelled
API Gateway with exactly POST /api/reserve-club/max-webhook. It derives
the existing QR gateway's unique service-account identity, confirms its
folder, and verifies an existing exact functions.functionInvoker binding on
the function or inherited from its ancestors. It never writes IAM bindings;
if no grant exists, the owner can assign it on the synthetic function only. Broad public access to the function, folder, cloud
or organization remains forbidden. The existing QR gateway is read-only.
No existing gateway specification is overwritten. No production payment
credentials are copied, no DNS or MAX subscriptions are changed.

The public endpoint requires the expiring session's webhook secret.
Unrelated events, other orders and expired authenticated events are ignored
before opening YDB. Raw operator commands remain IAM-private. The normal
Amvera bot ignores reserve-only commands/callbacks. The smoke checks missing
and wrong secrets, ignored events, operator and query injection, wrong
method/path, and verifies that no test draft was created. Function and
gateway logging is disabled. A successful smoke does not establish that
MAX delivers updates simultaneously to two subscriptions. Before registering
a subscription, separately confirm its compatibility, the current deployed
Amvera version, cost limits and a rollback plan. No live sending is enabled.


## Bounded native MAX callback trial

The session workflow now has explicit preflight, trial and detach actions.
The default deploy only checks whether the primary webhook's existing
secret is available and valid; it never changes subscriptions. The primary
secret is read from the existing MAX_WEBHOOK_SECRET GitHub secret or a
separate RESERVE_MAIN_MAX_WEBHOOK_SECRET. Do not copy it into chat, source
code or logs. Preflight uses a harmless authenticated no-op and verifies
the single pinned primary URL and required event types.

Trial is manual only. It requires a fresh session, unchanged gateway,
verified primary, and an unused draft. It temporarily adds a callback-only
subscription to the exact test gateway, checks the original registration
is still present, sends one synthetic preview privately and checks for one
native decision for up to 120 seconds. Cleanup in finally verifies and
restores the original registration if the provider replaced it, and
removes only the test subscription. If execution is interrupted, the
manual detach action checks the original before removing the test.
Rollback is verified, not assumed; a failed rollback needs immediate
operator attention. No subscription compatibility is claimed until this
trial passes. No group publication or real payment is enabled.

## Main-store batch recovery (on demand)

The superadmin's reserve import dialog can discover completed live reserve
payments over a bounded 24-hour interval directly through the existing YooKassa
client. The provider list helper filters reserve source and validates historical
metadata, duplicates and refunds. Discovery distinguishes already imported paid
orders, identity conflicts and candidates; it does not write accounting data.
Up to five distinct payments can be reviewed and imported in one transaction.
Each still requires explicit historical commission and stock mode; unresolved
attribution requires separate confirmation. Exact payments are reverified outside
the transaction; all fingerprints are checked against the starting SQLite
snapshot. Orders, items, stock and recovery-log rows all commit or all roll back.
After an uncertain HTTP result, repeat discovery instead of blindly resubmitting.
This is on-demand recovery, not an always-on job. No payment creation, loyalty
bonuses, DNS, IAM or messenger subscription changes are included.

### Existing MAX primary URL (read-only classification)
The private inspector classifies exactly one registered webhook as the current
domain, legacy domain (тайга-корм.рф), or pinned Amvera origin. Unicode and
IDNA spellings are accepted only for these exact URLs. Unknown hosts, explicit
ports, extra subscriptions, query strings and credentials are rejected. The
workflow prints only a fixed origin category and flags, never the raw URL.
The explicit callback trial keeps the exact registered URL and update types
for restoration, even if it is the legacy URL; the authenticated no-op only
targets that allowlisted origin. This does not activate a second subscription,
change DNS, send messages, or prove delivery. A MAX API transport failure on the
GitHub runner still blocks the manual trial; do not disable certificate checks.

## Private MAX technical notification fallback

A separately configured private administrator destination may use the existing
MAX token and the verified reviewer from RESERVE_CLUB_BINDING: set
EMERGENCY_MAX_CHAT_ID to reviewer.chatId and additionally set
EMERGENCY_MAX_PRIVATE_USER_ID and EMERGENCY_MAX_PRIVATE_BOT_ID to the exact
reviewer.userId and reviewer.botId. Keep the token secret. Both identity
settings are mandatory as a pair; the transport revalidates the active human
dialog and exact bot before POST and checks the returned recipient. A partner
club group is not a technical notification destination. The existing explicit
group configuration is unchanged; private fallback is not automatically enabled
on live checkout. An ambiguous delivery still must not be blindly replayed.

The existing isolated private session supports notice-smoke: one fixed
synthetic technical notice, using the exact checkout transport, without a
real order, buttons, draft, group publication or subscription change. A separate
YDB claim limits the operation to one attempt per session, including uncertain
results; it does not consume the moderation preview claim. On main, an explicit
merge commit marker [reserve-private-notice-smoke] requests this one-shot
smoke only on the first workflow run attempt. Ordinary deploys remain read-only
with respect to messages. It is also available as a manual workflow action on
a fresh session. The private recipient is verified against the existing binding,
not taken from user input or the club group. A failed or ambiguous result is
reported, never treated as live delivery or permission to activate production.

### Exact private-session invocation version

A failed post-deploy readiness invocation returned an expired session even
though the control plane had verified a new active version. To remove the
reused-tag ambiguity, private raw invocations pin the specific inspected
test-function version under a separate version-ID-derived tag, verify it by
tag, and invoke only that tag. Collision, unexpected function/configuration
or incomplete listing stops execution. The per-version tag is released
after confirmed cleanup of that expired session; the stable club-session
tag and public gateway are not changed. The previous compatible build may
be reused without discarding its YDB claims. The private technical notice
does not depend on the public webhook, so its one-shot acceptance runs
after private readiness and before gateway smoke. A failed or uncertain
send is never automatically replayed.

## Consolidated read-only live rollout preflight

The Reserve live rollout preflight workflow runs automatically on changes to
its workflow or implementation on main, or manually on main. Pull requests
run tests without cloud credentials. The main job reads only the known reserve
folder, resolves the six checkout routes to their serving version, checks
inherited/direct private access, existing rollback compatibility, YDB, catalog
age and configuration, public reserve form and four synthetic QR redirects.
It checks whether live private MAX settings match the previously verified
reviewer binding. For the approved live YooKassa shop it uses only bounded
GET lists of pending and waiting_for_capture payments; only counts for the
reserve source marker and completeness flags are returned. No customer data,
payment identifiers, token, signing key, raw specification or environment is
printed. An incomplete list is not a zero result. A successful form GET is
not a payment test. No resources are created or mutated; even a complete report
is not activation authorization. Recheck the version and new payments before
any actual rollout. See https://yandex.cloud/en/docs/api-gateway/apigateway/api-ref/ApiGateway/list and https://yookassa.ru/developers/using-api/lists .

## Integrated isolated checkout candidate

The Reserve integrated checkout candidate workflow uses only the existing private disabled checkout staging function. It verifies all gateway specs do not reference staging, checks inherited access, and creates a uniquely tagged version with no YooKassa credentials, signing key or Telegram token. The live gateway currently uses $latest, so creating a version in the live function is forbidden before a separate guarded rollout pins the serving version. The candidate invokes the same checkout handler and YDB flow as the future live bundle. It uses the actual private cloud catalog and actual YDB, and revalidates the bound MAX administrator using GET only. A simulated provider exercises QR selection, price and advisor, repeated idempotency key, signed return cookie, callback confirmation, duplicate protection and a simulated outbox retry. Only random test-namespace rows are created, then removed and read back. No live or test-shop payments are created; no messages are sent. The opt-in durable-outbox checkout refuses new provider requests when an attempt cannot be recorded or recognized as a duplicate; legacy standalone checkout behavior is unchanged. Deployment does not touch the live function, gateway, provider settings, DNS or IAM. A successful candidate is a prerequisite, not proof of actual YooKassa settlement, callback subscription, scheduled retry worker or automatic domain failover.

## Initial integrated live activation

After successful isolated acceptance (run 48538190986), one main-only release workflow pins the *currently serving* reserve checkout version, modifies only the OpenAPI specification of the reserve pay gateway to use that pin, and verifies the unchanged public forms before creating any new version. It checks all other gateway/trigger references, inherited privacy, existing rollback compatibility, fresh catalog, and complete pending-payment lists. It copies only the existing approved live merchant credentials, origin/signature and Telegram pair into the new exact version, plus the verified YDB runtime, private catalog and MAX identity. The same runtime performs read-only readiness (including YooKassa from Cloud Functions). It creates one five-minute timer with an exact function tag and the existing invoker account; before switching, it requires an actual timer heartbeat stored in YDB. If permissions or any validation fail, the old checkout remains selected. It never grants roles automatically. After another pending-payment check, the reserve gateway is updated to six explicit-tag routes including /payment-notify; public root, point and product forms and QR redirects are checked. If a post-switch smoke fails, only the observed matching new spec is restored to the pinned prior spec. Never change primary domains, DNS, primary YooKassa notification subscription or the merchant. Real settlements are not exercised by deployment.

Because Basic Auth notifications are configured in the merchant console and the primary checkout has its own webhook, the new reserve route is not installed as a replacement merchant webhook. A cloud timer independently reads captured payments in bounded overlapping windows with a YDB watermark; only validated live reserve-source payments are recorded using the existing deduplicated journal/outbox. It skips already recorded payments and fully/partially refunded rows (manual review remains necessary), does not advance over an incomplete scan, and retries pending notifications. On successful timer runs it records a minimal heartbeat; no customer or provider payload is logged. Catch-up is bounded to 30 minutes per run and three missing paid rows per invocation; prolonged failures or excess volume require operator review. Trigger usage itself is free, but function executions, YDB requests and traffic may incur charges. At initial activation the existing public manual reserve site is upgraded, not the main domain's DNS. Automatic domain failover and a real purchase still require separate acceptance. Official API: https://yandex.cloud/en/docs/api-gateway/apigateway/api-ref/ApiGateway/update and https://yandex.cloud/en/docs/functions/triggers/api-ref/Trigger/create ; merchant webhook configuration: https://yookassa.ru/developers/using-api/webhooks .

### Resume existing initial activation
The initial live release at commit 380c5eccf71470e378ef201be5cc048894da95b3 was created and passed read-only readiness, and its previous checkout was pinned. The controller resumes that exact existing tag; it does not publish another runtime version. Timer readback accepts only equivalent five-minute cron expressions and documented empty/default optional invocation settings, while retaining exact function/tag/account/payload checks, no DLQ, and bounded retry policy. A real recent successful heartbeat from the exact active timer remains mandatory before switching. A paused or genuinely mismatched timer fails closed with field-level boolean diagnostics; no automatic role or unrelated resource changes.

### Diagnose timer delivery before repeated activation
A verified ACTIVE timer is not proof of execution. If its heartbeat is absent, the controller reads the exact trigger's last-hour event, access-error and invocation-error metrics, the release version's finished/error metrics, and the exact caller's existing function/folder/cloud/organization bindings. Only resource IDs, that caller's role names and aggregate metric flags/counts are reported. Missing metrics or denied monitoring access are reported as unknown, not as zero errors. Observed errors stop activation; the previously pinned checkout continues serving. No IAM, trigger replacement, synthetic heartbeat, manual fake timer event, DNS or merchant webhook change is performed by this diagnostic. A genuinely fresh successful timer heartbeat is still required. See https://yandex.cloud/ru/docs/functions/operations/trigger/trigger-monitoring and https://yandex.cloud/ru/docs/monitoring/api-ref/MetricsData/read .

### Actual timer runtime repair (r2)
The existing trigger is active and receiving events; its invoker has the required folder role. The raw invocation protocol does not interpret an HTTP response envelope as an HTTP error. The repaired runtime accepts the documented JSON event, bounded JSON/byte encodings and bounded batches of the same exact trigger, validates the folder, timestamp, payload and identity, and records only fixed stages and boolean shape checks in YDB. Raw failures throw sanitized errors; no raw events, merchant payloads, tokens or customer data are logged. The existing timer is retargeted once to a stable, source-digest-bound new version of the same private function. The previous integrated version, prior serving version, trigger identity, schedule, permissions, DNS and merchant subscription are preserved. Cutover requires the real timer's fresh successful release-bound heartbeat and matching completed trace. No synthetic invocation is used to establish timer acceptance. Reference: https://yandex.cloud/en/docs/functions/concepts/function-invoke and https://yandex.cloud/en/docs/functions/triggers/api-ref/Trigger/update .

## Domain failover readiness after successful reserve activation

Live integrated reserve activation succeeded in run 48574242480: actual timer heartbeat and six explicit routes, with prior rollback retained. Before changing either root domain, run **Reserve domain failover readiness (read only)**. It inspects the exact live release and timer heartbeat, the existing QR gateway, public authoritative DNS agreement for both domains, existing public Cloud DNS zones and exact-root certificate status. Known record parity is reported without exposing TXT values; it never claims that public lookups enumerate an entire registrar DNS zone. Obtain a complete export of each existing zone and preserve all records (including unknown subdomains, MX, TXT, CAA, delegation and validation records) before changing registrar NS. Do not use the incident-only router as the healthy main site's general reverse proxy. The automatic switch must be conditional on verified main health failure, reserve readiness, and bounded, reversible DNS changes; never replay payment POSTs. Validate recovery and DNS propagation separately. No DNS, IAM, certificate, gateway or payment writes are included in this preflight. Apex domain attachment requires Yandex Cloud DNS delegation and a valid certificate; existing primary DNS and payment webhook stay unchanged until a separately reviewed cutover. References: https://yandex.cloud/ru/docs/api-gateway/operations/api-gw-domains ; https://yandex.cloud/en/docs/dns/api-ref/DnsZone/listRecordSets .

## Failover control and MAX manual override — isolated candidate

The product acceptance requirement is at most five minutes from confirmed primary failure to reserve checkout availability, retaining existing QR codes. Do not perform incident DNS writes: REG.RU's minimum TTL is one hour. The routing controller keeps an independent immutable minute observation stream and a separately versioned manual override in the existing YDB reserve_events table. Three consecutive minute slots with confirmed failure and verified reserve readiness select reserve; six consecutive healthy minute slots (five full minutes) restore main in auto mode. Missing/uncertain samples reset counters; stale telemetry cannot authorize a new reserve redirect. The monitor must run at least once per minute and the permanent ingress must read the state with a bounded cache; test actual latency including trigger and propagation delays. This candidate implements the state machine, YDB adapter, strict QR-only routing decision, MAX command handler and cloud acceptance; it does not install a periodic monitor, reverse proxy, public command webhook or DNS changes. Before production, add real health collection using reserve-health-observer, fresh private payment-maintenance heartbeat/trace, and current catalog validity; add bounded retention for old sample rows (do not delete manual revisions), secure the real ingress and test all normal traffic, large uploads, sessions and primary MAX/TG/YooKassa webhooks. Yandex cron minimum is one minute; a separate per-request bounded check may reduce time further. API Gateway request/response limit is 2.5 MB, so full-site proxy compatibility is not assumed. Permanent ingress and cost require explicit selection; no claim of zero cost. https://yandex.cloud/ru/docs/functions/concepts/trigger/timer ; https://yandex.cloud/ru/docs/api-gateway/concepts/limits .

MAX commands /reserve_on, /reserve_off, /reserve_auto and /reserve_status use the existing verified human/bot/private-dialog binding, authenticated HTTPS secret, short-lived HMAC confirmation tied to mode revision, and atomic revision INSERT. Force-reserve requires fresh reserve readiness; force-main requires fresh healthy main; auto does not override manual mode. Do not forward arbitrary request parameters, credentials or payment POSTs to reserve; only existing allowlisted QR GET/HEAD can redirect. Existing primary MAX subscription stays unchanged; native simultaneous delivery is not assumed. Before installing a production receiver, confirm independent webhook delivery from MAX even when Amvera is unavailable, or create a separate dedicated operator bot. No actual MAX messages or payments, live routing state, public subscriptions, DNS or paid resources are modified by this candidate. The existing private disabled staging function is reused with random test namespace and exact cleanup, real YDB and read-only MAX identity verification. All simulated results must be distinguished from actual outage acceptance. https://dev.max.ru/docs-api/methods/POST/subscriptions .

## Actual minute-monitor trial after PR 454

The isolated controller passed real YDB and synthetic MAX/health acceptance in run 48622627786. The next acceptance uses actual minute trigger events, the fixed direct Amvera health endpoints, reserve public form, private catalog freshness (12 hours), and the exact payment maintenance heartbeat/trace. A trial-scoped repository never touches the production mode or payment rows. At least three consecutive real minute observations must be persisted with verified dependencies; duplicate slots and gaps do not count as consecutive. The timer has a finite explicit UTC calendar date and minute/hour list, never a recurring wildcard schedule, and the private disabled candidate expires in 25 minutes. The controller pauses the exact disposable trigger, allows in-flight invocation to finish, clears only the unique test rows, and deletes that paused trigger. No permanent monitor or paid VM/DNS is commissioned, no merchant secrets/MAX tokens, real payments, messages, live routing or subscriptions are changed. Actual function executions and YDB/Object Storage requests consume shared cloud free-tier allowances; this limited trial is not a guarantee of zero cost. For permanent ingress, use an independently reachable reverse proxy with both domain certificates and immutable primary origin, avoid unsafe POST replay, test full-site payloads and native MAX ingress separately. A measured five-minute failover remains unverified until real ingress cutover and an outage drill. References: https://yandex.cloud/ru/docs/functions/concepts/trigger/timer ; https://yandex.cloud/ru/docs/functions/triggers/api-ref/Trigger/pause .

## Manual-only fallback (2026-12-10)
The owner selected manual switching without a new paid VPS or Cloud DNS. Existing printed root-domain QR codes cannot be switched within five minutes using REG.RU DNS (minimum TTL 3600 seconds); both zones remain unchanged. The separate reserve payment URL https://pay.хвостмаркет.рф remains always available, including as one spare QR per shelf. New independent product QR links use the existing generated QR gateway with /q/p/POINT/PRODUCT, or /q for a general store link. Existing /, /p and /point always-reserve redirects remain pinned. New routes use only the explicit YDB manual mode, defaulting to main; target readiness is checked on demand at switch time, not by a recurring monitor. No payment POST replay, arbitrary parameter forwarding, new VPS, paid DNS zone, gateway, function or recurring trigger is included. Existing usage-based services may incur charges above their included free allowances. Main-only workflow Reserve manual QR switch provides explicit status/reserve/main actions. A push deploys without changing mode. The existing private MAX binding and prepared webhook support /reserve_on, /reserve_off, /reserve_status; automatic mode is disabled. Native delivery requires separate acceptance; no primary bot subscription changes or messages are performed by this release. The previous actual minute trial 48624769506 recorded a real ready-reserve observation but did not meet the three-consecutive criterion; the finite test trigger and isolated rows were cleaned up. No new recurring health trial is needed in manual-only mode. References: https://yandex.cloud/ru/docs/api-gateway/concepts/ ; https://dev.max.ru/docs-api/methods/POST/subscriptions .
