# Reserve cloud integration (staging only)

Package index.cjs, build-emergency-payment.cjs, reserve-flow.cjs, reserve-event-journal.cjs, reserve-ydb-store.cjs and catalog.json in one function bundle. Install a pinned, integration-tested ydb-sdk version before packaging; do not enable production until verified. Entry point index.handler (rename index.cjs to index.js if required by runtime).

Set RESERVE_YDB_ENDPOINT and RESERVE_YDB_DATABASE; attach a service account with only the required database data permissions. Use metadata authentication. Create reserve_events using SCHEMA from reserve-ydb-store.cjs. Keep EMERGENCY_ENABLED=0 and EMERGENCY_EXPECT_TEST=1 during provisioning. Supply payment and Telegram credentials through protected configuration, not Git.

Validate SDK query semantics, duplicate handling, webhook behavior and timeout budget with a real staging database. Configure the payment webhook only after checking existing main-site notification settings; do not replace the main webhook. No DNS change or production activation is authorized by this document.

Known gap: notification retries need a durable outbox; journal errors must be recovered by payment reconciliation. The adapter is not yet integration-tested.

## Independent operator notifications

The optional MAX channel uses the current official API (https://dev.max.ru/docs-api/methods/POST/messages, GET /me and GET /chats/{chatId}). Production code retains Telegram as primary; when delivery is not confirmed it attempts MAX once, provided both EMERGENCY_MAX_BOT_TOKEN and EMERGENCY_MAX_CHAT_ID are explicitly configured. A timeout can hide a Telegram acceptance, so the same order number may appear once in each channel. No notification retry, payment creation or journal mutation is triggered by fallback. The event journal still deduplicates checkout events; a durable notification outbox is a separate task.

For private staging, configure the optional GitHub repository secrets RESERVE_MAX_BOT_TOKEN and RESERVE_MAX_CHAT_ID (both required for MAX). Run reserve-cloud-bootstrap with deploy-notify-check on main. This mode no longer fetches the main-site catalog or queries the reserve database; it checks direct and inherited access before copying any notification credentials. No provider payment credentials are copied. The stage-only function expires after 90 minutes. Invoke {"action":"reserve-notify-check"} and {"action":"reserve-notify-max-check"} independently; both only check identity/recipient. For a test message use reserve-notify-max-attempt or reserve-notify-max-paid with confirmChatId equal to the exact configured chat ID as a string. Telegram tests remain Telegram-only.

If MAX reports tls_certificate, configure the official trusted CA chain for the cloud Node.js runtime and recheck; never disable TLS verification. A successful read check alone does not confirm delivery. Do not copy production MAX settings to the live payment function or deploy a new live version until the private delivery tests pass and the approved rollback version is recorded.

## Period reconciliation (private, read-only discovery)

After the private notification checks, run the existing `deploy-reconcile` mode only when an operator needs to reconcile the reserve journal. In the 30-minute IAM-private session, invoke for example:

```json
{"action":"reserve-reconcile-list","from":"2026-12-09T00:00:00Z","to":"2026-12-09T06:00:00Z"}
```

Use a completed interval in UTC, at most 24 hours, based on the provider's payment creation time (not settlement time). The report considers only successful live payments with the reserve source marker. It reads no main-store or customer contact data into its output, never creates a payment, never sends messages, and never modifies YDB or the main store. Up to two provider pages and 20 reserve candidates are allowed; on `range_too_large`, use smaller adjacent intervals. Incomplete/malformed results return an error, not a misleading zero. A `paymentRecorded` or `attemptRecorded` flag confirms key existence only, not the contents or correctness of the journal row. The `eligible` flag means validation of the provider list snapshot, not authorization for restoration. Refunds, invalid metadata and multiple payment IDs for one emergency order require manual review. `missingPaid` counts only eligible candidates whose paid key is absent. `reviewRequired` counts candidates excluded by validation.

For each eligible missing payment, use the existing exact-order `reserve-reconcile-preview`, compare the items and amount, and explicitly confirm its fresh fingerprint using `reserve-reconcile-restore` if appropriate. This step only restores the reserve YDB event; stock movements, partner rewards, receipts and main-store accounting still require reconciliation. A payment with a missing reserve source marker cannot be found by this report. Actual YDB SDK multiple-result-set behavior and provider list completeness must be verified in the private cloud session before operational use. Never deploy this operator mode as a public checkout.
