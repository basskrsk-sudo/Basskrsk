# HvostMarket AutoDevOps — release confirmation

- Existing PR checks remain the merge gate. Existing Amvera integration builds main.
- Docker stamps the content fingerprint of the actual copied application files, not a possibly newer GitHub HEAD. This is not a signed attestation or proof of the base image digest.
- Existing /api/live and /api/qr-readiness responses include the fingerprint header when a stamped build is running. Bodies remain compatible. No per-request filesystem reads or new server timers.
- At most six liveness GETs and one existing combined readiness GET after an applicable main push. If fingerprint differs or is missing, report delivery unconfirmed, not an outage. No orders, provider payment calls or payouts.
- Existing monitoring unchanged. No new cloud resources or cron. Runner usage is bounded per relevant push; included minutes depend on account billing.
- Next: separately reviewed allowlisted cloud release operations, existing notification channels, and exact-version restore paths. Do not auto-revert arbitrary commits, schema migrations, owner mode or billing approvals.
