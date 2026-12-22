# Retirement of generated reports

The GD/BSC, owner-month and operational PDF generators, historic owner PDF,
personal payout PDF, and task PDF generators are retired. User-facing paths
use existing text, CSV or HTML views. Payment, payout, cancellation and
accounting records and database backups are retained.

The historical workflow filename `.github/workflows/analytics-pdf-pilot.yml`
is deliberately preserved for the existing Yandex OIDC trust relationship.
It now runs only public-media verification/copy; no PDF build, deployment,
IAM binding, or synthetic invocation remains. The shared cloud request and
OIDC helper is `scripts/cloud_media_auth.py`.

Actual cloud resources and persistent storage are outside Git. Once the new
main release is verified running, remove only the retired function
`hvostmarket-owner-pdf` (ID `d4efheiubajqjon8ie24`) in Yandex Cloud.
Do not delete the folder, shared deployment identity, public-media bucket,
payment/reserve functions, backups or database. Check the dedicated
`hm-owner-pdf-invoker` account and its key for other use before revocation.
Remove only obsolete HM_OWNER_PDF_* configuration after verifying the release.

Before any archive deletion, inventory /data/reports (owner-only /diskplan).
Known generated GD artifacts are regular top-level weekly-gd-*.pdf and
weekly-gd-*.xls files. Do not delete unknown files, expense attachments,
static manuals, database files, restoration backups or payout snapshots.
No automatic deletion runs on server startup.
