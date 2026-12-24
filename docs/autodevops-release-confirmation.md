# HvostMarket AutoDevOps — release confirmation

- Existing PR checks remain the merge gate. Existing Amvera integration builds main.
- Docker stamps the content fingerprint of the actual copied application files, not a possibly newer GitHub HEAD. This is not a signed attestation or proof of the base image digest.
- Existing /api/live and /api/qr-readiness responses include the fingerprint header when a stamped build is running. Bodies remain compatible. No per-request filesystem reads or new server timers.
- At most six liveness GETs and one existing combined readiness GET after an applicable main push. If fingerprint differs or is missing, report delivery unconfirmed, not an outage. No orders, provider payment calls or payouts.
- Existing monitoring unchanged. No new cloud resources or cron. Runner usage is bounded per relevant push; included minutes depend on account billing.
- Next: separately reviewed allowlisted cloud release operations, existing notification channels, and exact-version restore paths. Do not auto-revert arbitrary commits, schema migrations, owner mode or billing approvals.

## Phase 2 — automatic QR recovery evidence
Existing reserve-auto-prepare read-only inspection on relevant main pushes now includes the automatic recovery verdict and a job summary. It correlates the exact serving runtime identity, fresh scheduled v6 observations, all public status origins, and a synthetic redirect without following it. It reports reserve and unconfirmed states separately; it never creates payments or changes aliases, timer, DNS or owner mode. No additional health probes or recurring jobs. Cloud publications still require their existing explicit approvals until a separate reviewed reversible release class is available.

## Phase 3 — private MAX release result
The existing Amvera verification workflow sends at most one concise result to the already bound private moderator dialog on the first attempt of a main push. Bot/dialog identity is verified by the existing transport. No group delivery, new secret, timer, payment call or retries on ambiguous delivery. Reruns do not resend. A delivery failure is separately reported and does not change the deployment verdict. Actual delivery requires a live run; fixture tests do not establish it.

## Phase 4 — bounded cloud release planning
The inspected QR controller is compared to the exact 13 Git source blobs accepted in cloud run 115. A source-only comparison is not an attestation of dependencies. No runtime difference means no publication is needed. A different serving version, changed non-observer code, unavailable rollback capacity, or unknown latest version requires review. Occupied tags are not treated as free slots. The report never publishes a version or replaces a tag. Existing approval gates and billing protections remain. The MAX sender also records only fixed transport-stage/status codes, without extra requests or retries.

## Phase 5 — private MAX relay over Amvera
Run 51646301784 confirmed the site but failed to connect to MAX before a message send. The existing first-attempt workflow now sends one domain-separated HMAC-signed fixed release result to Amvera. It never forwards arbitrary text or a group destination; the server additionally checks the current linked private moderator and the actual MAX bot/dialog identity. Existing strong webhook credentials are reused only as HMAC key material, not transmitted; weak or missing credentials fail closed. An exclusive per-run marker on existing persistent storage is claimed before any send, with bounded opportunistic cleanup; no retries on uncertainty, new cloud resources, background timer, payment operations or webhook subscription changes. Live delivery remains unverified until the first deployed run.

The relay rejects missing/malformed signature headers before body parsing and uses a dedicated 2 KiB request limit instead of the general upload parser.
