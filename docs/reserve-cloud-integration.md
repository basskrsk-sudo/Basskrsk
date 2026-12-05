# Reserve cloud integration (staging only)

Package index.cjs, build-emergency-payment.cjs, reserve-flow.cjs, reserve-event-journal.cjs, reserve-ydb-store.cjs and catalog.json in one function bundle. Install a pinned, integration-tested ydb-sdk version before packaging; do not enable production until verified. Entry point index.handler (rename index.cjs to index.js if required by runtime).

Set RESERVE_YDB_ENDPOINT and RESERVE_YDB_DATABASE; attach a service account with only the required database data permissions. Use metadata authentication. Create reserve_events using SCHEMA from reserve-ydb-store.cjs. Keep EMERGENCY_ENABLED=0 and EMERGENCY_EXPECT_TEST=1 during provisioning. Supply payment and Telegram credentials through protected configuration, not Git.

Validate SDK query semantics, duplicate handling, webhook behavior and timeout budget with a real staging database. Configure the payment webhook only after checking existing main-site notification settings; do not replace the main webhook. No DNS change or production activation is authorized by this document.

Known gap: notification retries need a durable outbox; journal errors must be recovered by payment reconciliation. The adapter is not yet integration-tested.
