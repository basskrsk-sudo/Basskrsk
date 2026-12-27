# Public media migration in bounded batches

First deploy the code with the lightweight GET /api/products/public-media
inventory. It returns only product image references from active, non-archived
products with active variants. No price, stock, review or sales-history scan.
The existing storefront, QR and checkout routes remain unchanged.

In GitHub Actions use **Public media and disk inventory** (the historical
workflow filename stays pinned to Yandex OIDC). On main, choose exactly one:
- audit_only: anonymous public GET requests only. No IAM credentials, bucket
  creation, uploads, deletes or candidate downloads. Counts the remaining
  product image references and verifies at most 40 existing objects/10 MiB.
  The same run separately inventories published salon gallery references via
  the existing public catalog and at most 12 public detail reads. It counts
  owned local WebP/JPEG/PNG references and other/external links; never downloads
  a salon image or accesses unpublished pages. Unconfirmed/incomplete galleries
  are explicitly reported. This is not a storage-byte or billing estimate.
- media_pilot: after confirming actual free-tier headroom and stable Amvera,
  audit existing objects and copy up to 20 published product WebP images and
  10 MiB. The existing dedicated bucket cap and security checks remain.
  No original or local copies are deleted; no new recurring jobs.

The copy run publishes both its original delta artifact and
verified-public-media-candidate (complete merged manifest and copy summary).
Before publishing the complete candidate as server/public-media-manifest.json,
compare baseManifestSha256 in the summary against the current committed
manifest. Reject stale, overlapping or conflicting entries; never drop a
previous entry. Review the counts and the bounded audit status. CI validates
manifest and existing payment routes before the redirect becomes active.
Rollback remains HM_PUBLIC_MEDIA_MIRROR=0 and the retained local files.

Copying is product media only. The salon inventory is read-only and does not
make salon images eligible for the existing product bucket. Salon originals,
review photos, unpublished media, documents and backups are excluded from copying. Cloud conversion and removal of local
duplicates require separate validated batches, and actual cloud billing is
not inferred from these checks.

## Private salon gallery staging

The 2026-12-27 audit (run 52097043216) verified 29 local WebP gallery
references across 9 published salons. Next, after confirming the actual
remaining free allowance, select only `salon_media_stage` on main. The job
rechecks all published galleries, caps the complete batch at 30 unique files,
2 MiB per file and 10 MiB total, and checks Amvera health between groups.
Only matching salon-owned WebP names are fetched, no redirects or originals.
The separately capped private STANDARD bucket may be created only in this
explicit manual run, after all input files and inherited access are checked.
Each object is immutable/content-addressed, checked by authenticated readback
and an anonymous access denial. No public links, database changes, runtime
proxy or removal of any source files. Keep the aggregate manifest for a later
review of controlled delivery, revocation and rollback; private staging alone
is not a completed migration or a billing guarantee. No product/reserve bucket
changes. If any quota, privacy, integrity or readiness check fails, stop and
inspect; never enable public access or rerun blindly.

## Verified private salon stage and opt-in delivery (27 December 2026)

Manual run 52103311412 / #105 verified 29 files, 3,250,964 bytes, 9 published
salons; artifact 17973907283, ZIP SHA-256
76e259e1ef9ae477c9ce329c44ffeb68292b47142d94f777a810fc2e4e1bb2a6.
The reviewed exact object identities are retained in server/salon-media-manifest.json.
Only public website responses may include optional 120-second signed GET URLs
for the exact owning point and currently selected published gallery photos.
No extra DB reads, cloud proxy, timers or writes; canonical URLs and staff
previews stay local. The browser retries the original local URL once on cloud
error/expiry. Signed URLs never enter SQLite; responses with them are no-store.
Previously issued links can remain usable for up to 120 seconds after removal.
Local access behavior is unchanged.

Delivery is disabled unless HM_SALON_MEDIA_DELIVERY=1 and a dedicated static S3
key pair is present in HM_SALON_MEDIA_S3_ACCESS_KEY_ID and
HM_SALON_MEDIA_S3_SECRET_ACCESS_KEY. Use a separate service account scoped to
this private bucket with storage.viewer; never create a static key for the
shared GitHub OIDC account or the PDF/payment accounts. Enter keys only in
Amvera secrets. Verify a signed GET and unsigned denial, then live website
rendering and fallback; do not activate without provider headroom. Set the flag
to 0 and reload the configuration to roll back. New uploads remain local until
a separate verified write-path implementation. No source deletion.

## Automatic new salon photos — opt-in dual-copy pilot

After signed delivery is verified, use one dedicated runtime account, separate
from GitHub OIDC and financial accounts, scoped only to the salon bucket.
For delivery alone grant storage.viewer; for both delivery and new uploads
use storage.uploader instead (no deletion or bucket configuration). The same
S3 key pair stays in Amvera secrets; HM_SALON_MEDIA_UPLOAD=1 additionally
allows bounded synchronous-on-request mirroring for active published salons.
Both flags default off. Conversion uses the existing /tmp workspace with
metadata stripped; only validated static WebP <=2 MiB is mirrored, never a
failed conversion's original or an unpublished gallery. Keep local copy for
rollback. No persistent reread, new worker, queue or retry. At most 20 attempts
and 10 MiB per UTC day per process (restarts reset this guard, not a billing
cap). Each PUT is conditional, followed by authenticated exact readback and
anonymous access checks. Existing 32 MiB bucket cap remains; quota failures
fall back to local delivery. Verified identities are retained in the same
point update and its insurance snapshot, never signed URLs or secrets. Gallery
edits prune the registry. A failed/abandoned upload can leave an unreferenced
private object; nothing is automatically deleted. After enabling and verifying
one real upload, review quota and recovery before removing any local files or
moving processing fully off Amvera. This pilot does not relocate product uploads.

## Live delivery verification — no production change

The existing audit_only workflow also checks the public salon directory and at
most three previously staged covers. An isolated read-only check runs once when
the audit scripts are merged to main. It validates the exact bucket/object
identity, 120-second GET signature fields, no-store API response, anonymous
access denial and SHA-256 from the reviewed private manifest. No IAM tokens,
object creation, uploads, credentials, raw URLs, point identifiers or photo
bytes are written to logs or artifacts. A missing signed URL is reported as
not_advertised, not as proof that the new configuration is active. New uploads
still require separate real-upload verification; neither this audit nor a
successful release check proves the runtime write path. Product photos remain
in the separate public bucket and only published product references are
eligible; do not copy product drafts or grant the salon account wider access
merely to reuse its key. No Amvera restart is needed for these audit scripts.

## Automatic published product photo mirror (opt-in)

Product draft uploads remain local. The canonical create/edit/restore/variant
activation routes attempt copying only after the saved product is active,
not archived, has an active variant, and the current image is a local generated
product WebP. The actor must still be active and authorized. No buyer request
or timer performs a copy. New locally converted product images are stripped of
metadata while this pilot is enabled. Only validated static WebP <=1 MiB is
eligible. Conditional PUT, denied anonymous listing and exact public GET
readback are required. The source stays local; failure preserves normal product
save response. Runtime verified identities are written to SQLite and loaded
into a bounded in-memory registry at startup. No extra reads on QR or storefront
requests. For new runtime images, local static paths are never redirected;
website and QR image error handlers may retry the local path once. The existing
reviewed static manifest and redirects are unchanged. Audits validate current
runtime entries and exact checksums; manual copies exclude known runtime names.

Use a separate runtime service account scoped to the existing public product
bucket with storage.uploader. Do not grant the private salon account additional
rights or reuse financial credentials. Set HM_PRODUCT_MEDIA_S3_ACCESS_KEY_ID
and HM_PRODUCT_MEDIA_S3_SECRET_ACCESS_KEY as Amvera secrets and
HM_PRODUCT_MEDIA_UPLOAD=1 only after checking free-tier headroom and the existing
64 MiB bucket cap. Per-process pilot limits: 10 attempts and 5 MiB/day, one active
copy, no retry; restarts reset this guard, not a billing cap. HM_PUBLIC_MEDIA_MIRROR=0
retains local delivery and disables all new runtime copying; HM_PRODUCT_MEDIA_UPLOAD=0
stops new copies without disabling previously verified runtime delivery. Previously
published public objects may remain public after a product is archived, just as
for the static product manifest. No automatic deletion. This is a dual-copy pilot,
not direct-to-cloud-only upload or removal of ImageMagick. Verify one real upload,
public GET, QR fallback and restore before cleanup. Salon credentials and private
expense files remain separate.
