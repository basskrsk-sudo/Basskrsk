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

## Private expense evidence backup — bounded encrypted pilot

Documents are never placed in the public product bucket or the salon bucket.
Create the dedicated bucket hvostmarket-private-expenses-b1ga2ubagm7oghmjb5i1
manually, STANDARD, all three anonymous permissions disabled, versioning
disabled, initial size cap 0.032 GB; confirm the actual shared free-tier
headroom first. A separate service account scoped to this bucket needs
storage.uploader for authenticated read/write. No new role on the folder.
Set Amvera secrets HM_EXPENSE_CLOUD_ACCESS_KEY_ID and
HM_EXPENSE_CLOUD_SECRET_ACCESS_KEY. Independently generate and safely retain a
cryptographically random 32-byte key encoded as unpadded base64url (43 chars),
in HM_EXPENSE_CLOUD_ENCRYPTION_KEY. Do not send secrets to MAX, Telegram,
GitHub, or the chat. Losing this encryption key makes the encrypted copies
unrecoverable; retain a separate protected recovery copy. Do not change the
key or bucket in place after migration without a reviewed migration plan.

HM_EXPENSE_CLOUD_MODE=mirror opts in; HM_EXPENSE_CLOUD_AUTO=1 additionally
allows copying newly committed documents. Both are off by default. From a
linked active super-admin private MAX dialog use /expensecloud status,
/expensecloud copy (only after capacity review), /expensecloud verify.
No file names, hashes, object identifiers, raw documents or credentials
are returned by these commands. Copies use a deterministic opaque HMAC
object identity and independent AES-256-GCM encryption with a random IV;
the document name/size/digest identity is authenticated, and no original
filename or financial details are object metadata. Conditional PUT only,
anonymous list/object GET denial, signed readback, decryption and original
SHA-256 verification before recording verified state in SQLite. An already
existing object can be verified without overwrite. Each attempt checks
current metadata and access; no DB transaction spans I/O. No background job.

Pilot: one operation at a time; max 2 MiB/document, up to 10 documents and
6 MiB in a manual batch, 25s deadline (native filesystem calls may finish
later); 20 write attempts and 20 MiB attempted plaintext per UTC day per
process. These are safety guards, not guarantees about billing. Automatic
copies use the same limits; local attachment success is independent of
cloud success. Larger files remain local and are explicitly counted.
The existing download and deletion routes are unchanged. /verify decrypts
up to three previously verified documents without consulting local bytes,
and returns aggregate results only. The SQLite backup contains metadata
and verification markers, not the document bytes or the encryption key.
No live cloud access is claimed until configured and tested. No local or
cloud source files are deleted by this feature; after a user deletes a
document in the app, its encrypted backup may remain as a retained recovery
copy. Review retention and orphan cleanup separately before removing local
copies or implementing cloud-only reads.

## Unified activation and recovery

Do not replace an already configured working key. Check total billing-account
usage before enabling write pilots; size caps do not cap request/egress costs.
Use three separate narrowly scoped service accounts (salons, public products,
private expenses), storage.uploader on the corresponding bucket only. Keep the
existing public product and private salon buckets and their access settings.
Create only the private expenses bucket described above. For the expense
encryption key, a locally generated cryptographically random 32-byte value may
also be represented by 64 hexadecimal characters; both encodings give the same
encrypted object identities. Store a secure offline recovery copy.

One configuration restart after all code releases are verified. Add secrets
in Amvera only; do not put them in the repository or messenger. Configuration:

* Salons: HM_SALON_MEDIA_S3_ACCESS_KEY_ID / HM_SALON_MEDIA_S3_SECRET_ACCESS_KEY
  (secrets); HM_SALON_MEDIA_DELIVERY=1; HM_SALON_MEDIA_UPLOAD=1.
* Products: HM_PRODUCT_MEDIA_S3_ACCESS_KEY_ID / HM_PRODUCT_MEDIA_S3_SECRET_ACCESS_KEY
  (secrets); HM_PRODUCT_MEDIA_UPLOAD=1. Preserve existing
  HM_PUBLIC_MEDIA_MIRROR (must not be 0 for cloud delivery).
* Expenses: HM_EXPENSE_CLOUD_ACCESS_KEY_ID / HM_EXPENSE_CLOUD_SECRET_ACCESS_KEY /
  HM_EXPENSE_CLOUD_ENCRYPTION_KEY (secrets); HM_EXPENSE_CLOUD_MODE=mirror;
  HM_EXPENSE_CLOUD_AUTO=1; HM_EXPENSE_CLOUD_DOWNLOAD=1.

In the private linked super-admin MAX dialog, /cloudstatus reports only flag
and credential-format readiness, product registry readiness and existing cached
SQLite backup timings. It performs no new storage probe, network call, or
backup. It never proves IAM, billing capacity or live cloud writes. Next use
the existing GitHub audit_only workflow for salon/public product delivery;
verify one real normal upload of each photo type. /expensecloud status, copy
and verify continue to work in bounded batches.

The existing authenticated document download now has an optional cloud
fallback only for ENOENT, an exact verified document row and the original
key. It decrypts a bounded file (<=2 MiB), confirms the digest and private
access, rechecks session/owner/current metadata, and sends bytes as the same
private attachment. No public links, new local files or new endpoint.
Ordinary local downloads remain preferred. Missing verification markers,
wrong keys, permission changes and cloud failures do not expose bytes.
No automatic local cleanup is included. Verify a real private restore and
independent recovery of the encryption key before considering source removal.

The existing nightly SQLite backup already uses a single worker snapshot,
temporary workspace, streamed SMTP and cleanup. It is not replaced or
duplicated: moving its email transport alone does not free persistent disk.

## Simplified shared mode (owner request supersedes three-account setup)

Reuse the existing authorized PDF service-account key in
HM_SETTLEMENT_PDF_SA_KEY_B64 or HM_OWNER_PDF_SA_KEY_B64. The app obtains
short-lived IAM tokens on demand, never sends them to browsers, and caches
them only in memory. Keep the two existing buckets: public product photos
and private salon media. Encrypted expenses use a distinct expense/v1/
prefix in the existing private salon bucket. No new bucket or static key.
Grant the existing service account aje57ev86nf6p6fihdh3 storage.uploader
on these two buckets only, if not already granted; never widen the folder
or reserve-payment permissions. Existing explicit legacy configurations
remain supported. Existing verified markers cannot be overwritten by a
different encryption key. Do not change any anonymous permissions.

After confirming billing headroom, use /cloudstatus on in the linked
super-admin dialog. It checks bucket identity/size/privacy, authenticated
and anonymous listing, then persists only the activation flag. Failed
preflight leaves the previous configuration untouched. No Amvera restart
is required for this command. /cloudstatus off rolls back the shared mode.
Explicit legacy off flags still take precedence. An independent random
32-byte expense key is generated in a dedicated private SQLite table, not
in generic site settings, messenger, logs or Object Storage. It is included
in the existing emailed database backup. No encrypted copy is written until
the next successful backup after key creation is confirmed; preserve those
database backups as the recovery material. Existing explicitly configured
expense storage remains usable and is not silently relocated.

For private salon direct links, try a short-lived ephemeral key for the
existing identity scoped to read-only salon/*, only on demand, with a
bounded failure cooldown. No account-wide key administration grant is
performed by the app. If the provider refuses issuance, the photos remain
local for delivery; private backups still use IAM and the bucket stays
closed. Check the actual signed delivery using audit_only. No background
worker, new payment behavior, public expense access or source deletion.

## Full gallery check and actual local product fallback

The existing audit_only workflow (and its automatic read-only push audit)
now checks published gallery detail responses, up to 12 galleries / 40
objects / 10 MiB reserved response bytes. It verifies all referenced
reviewed photos when within limits, and separately checks new content-
addressed runtime photo links for the exact owning published point,
short-lived signature fields, denied anonymous access, WebP and SHA-256.
It does not compare the original local bytes of new runtime objects,
prove the upload route independently, or authorize source deletion.
No tokens, signed URLs, filenames or raw photos are emitted in logs.
No new cloud account, configuration or storage operation is needed.

Both storefront and QR retry a failed cloud product image once via
its existing canonical path with the exact query ?local=1. The original
static manifest redirect recognizes this exact retry and allows the local
file response rather than sending the browser back to the same failed
cloud object. Normal URLs, all other query strings and existing cloud
delivery stay unchanged. Local copies are deliberately retained.

## Partial health-gated audit and progressive recovery checks

The gallery audit retains exact success and remaining counts even when the
source-health gate closes mid-run. It permits one repeat of the same readiness
check after five seconds in CI, with unchanged latency, freshness and timeout
requirements. If the gate still fails, stop reading galleries and report a
fixed non-sensitive reason. Never treat a partial/blocked audit as complete.

Expense copy confirmation and the later independent recovery check are distinct
markers. /expensecloud verify now processes the next up to three previously
copied but not yet independently restored documents; the nullable restore
timestamp is stored against the exact document identity and current key.
Existing copy markers are preserved, and replacement resets the restore
marker. Repeated commands advance through the set rather than always reading
the first three. Reports show total restored/remaining and distinguish waiting
for the existing SQLite backup from missing configuration. The markers prove
past verification only, not current availability, and do not authorize any
deletion. No new timers, storage writes from the audit, account settings or
manual backup required.

## Sequence the automatic read-only gallery audit after release confirmation

Runs 52130608445 and 52132151539 overlapped application rollout; the
unchanged readiness gate stopped the gallery audit. The latter confirmed
23/29 objects with no object-integrity failures; release 52132151528
subsequently confirmed the new deployed fingerprint and readiness. Do
not relax the gate or infer that untested objects are lost.

The automatic gallery audit now uses a separate read-only workflow
triggered only by a successful main-branch Amvera release confirmation
for the same current revision. It uses no secrets or OIDC token and
checks the released commit for relevant salon media/audit changes
(normal squash merges). Unrelated releases and stale or PR results skip
the live audit. The audit keeps the existing concurrency group, limits,
integrity checks and source-health gate. The manual audit_only route
remains; its isolated read-only salon job can be retried, as can the new
read-only workflow. All cloud-writing dispatch guards remain unchanged.
No changes to production code, deployment readiness, payments,
database, storage configuration, or automatic deletion.
