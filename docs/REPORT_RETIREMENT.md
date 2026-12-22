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

## Persistent archive cleanup completed (22 December 2026)

The production MAX bot previewed 12 recognized top-level GD PDF/XLS files
(2.79 MiB logical size), and its confirmation reported 12 of 12 deleted,
zero changed or missing and zero unprocessed. The one-time cleanup command,
handler, deletion module and command-specific tests are removed after that
confirmed operation. No automatic deletion or SQL changes are introduced.
The read-only /diskplan and its storage-health safeguards remain available.
Unknown and nested files, expense attachments, static documents, database
files, financial records and restoration backups remain protected.

The former GD/BSC schema creation code was retired earlier. Existing legacy
database tables are not dropped as part of this filesystem cleanup.
Physical cloud resource deletion and removal of unused deployment
configuration require verification in the actual cloud/hosting consoles.
