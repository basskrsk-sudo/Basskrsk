# Automatic MAX route notices

Uses the existing three-minute Yandex QR observation and its verified private
owner dialog. Sends at most one best-effort attempt after a committed automatic
main/reserve transition. No message for mixed evidence, unchanged routes,
duplicate events or manual mode. No new timer, database keys, retries or
payment activity. If budget is too short or MAX delivery fails, routing is unchanged.

Existing workflow: Reserve automatic QR preparation.
- notice-preflight: read-only; verifies main, reserve, existing help and MAX
  subscription, checks rollback capacity.
- notice-enable: REVIEWED_BUDGET_AND_MAX_ROUTE_NOTICES after budget review
  and successful preflight if a rollback label is available.
- If preflight reports rollbackReplacementRequired, do not approve without
  understanding that the exact old pre-help rollback label is reassigned to
  the currently live customer-help version, and the original untagged version
  may become obsolete. Separate confirmation:
  REVIEWED_BUDGET_AND_REPLACE_HELP_ROLLBACK.
- notice-rollback: REVIEWED_BUDGET_AND_MAX_ROUTE_NOTICES; restores the exact
  customer-help version without disabling its commands.

Push and PR do not activate notices. Actual message delivery is verified only
on a genuine transition; do not force a live outage for testing.

## Recovery after run 106

Run 107 confirmed the original customer-help version is serving after rollback.
Use notice-resume with REVIEWED_BUDGET_AND_RESUME_MAX_NOTICES after budget review.
It accepts only the exact previously published candidate and previous version from
runs 106/107, requires the existing rollback pin and does not assemble or publish
another version. The verification accepts only the known old source while the
alias converges, requires two confirmed new-source reads, and records the exact
failed check if recovery is needed. No real payment or message is generated.
