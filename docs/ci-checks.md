# CI checks and release policy

Every PR runs critical authentication, checkout, stock, accounting, backup,
SQLite and reserve payment/import tests. Checkout latency stress runs in parallel.
The existing Reserve checkout tests workflow remains unchanged.

Only explicitly allowlisted reserve import, reserve cloud and uptime-monitor
changes are eligible for fast CI. A shared admin HTML change is eligible only
when it changes the reserve-import script version alone. Unknown, mixed, deleted,
shared, PDF, Docker and workflow changes run full CI. An unavailable diff also
runs full CI. The original full suite is retained and split into parallel jobs.

Use a manual run of Telegram Mini App checks before a planned release; all jobs
must pass. Nightly full validation is scheduled for 20:17 UTC (03:17 Krasnoyarsk).
PDF installation is bounded by network and command timeouts; failures stay visible.
A skipped full job is not a passed full regression suite. Amvera's external
automatic deployment and GitHub branch protection are not changed; the manual
pre-release full run is an operating rule, not an enforced deployment gate.

Extend scopes only after mapping affected dependencies and tests. Unknown changes
must always default to full. Never remove a critical check to make a run green.
