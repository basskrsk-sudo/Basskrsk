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
