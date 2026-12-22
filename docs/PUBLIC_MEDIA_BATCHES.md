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

This is product media only. Salon originals, review photos, unpublished media,
documents and backups are excluded. Cloud conversion and removal of local
duplicates require separate validated batches, and actual cloud billing is
not inferred from these checks.
