# Storage relief: inventory before migration

This plan adds no storage account, uploads or destructive cleanup. Primary checkout, stock, payments and SQLite remain on Amvera. Do not copy a live SQLite database or its WAL by ordinary file upload; never remove its journal manually.

## Measured inventory
After provider storage stabilizes and the new deployment is active, send /diskplan to the private linked super-admin MAX bot. Uses cached healthy readiness only, no new probe, only sequential file metadata, at most 600 entries / 4 seconds of scanning, and a 5-second response deadline. The actual operation retains its single-flight slot until it settles. A busy maintenance job or fresh bad storage observation stops further scanning. No filename or file content is returned. A partial result is not a total.

## Candidates in order
1. Old taiga-before-restore-*.db and .sqlite-maintenance-backups: possibly large, but retained for recovery. Identify each existing recovery copy and verified independent backups before any deletion. Pending restore and journal files are excluded.
2. Public uploads: inventory /data/uploads, including existing product/salon photos. Test Object Storage with a small subset of public assets only. Preserve stable URLs and a local fallback during verification; browser delivery should not proxy the bytes through Amvera. Verify byte sizes, hashes, content types, actual site/catalog/QR rendering, access policy, and a rollback manifest before deleting any source. Only public content belongs in a public-read bucket.
3. Private expense documents: /data/expense-documents contains actual evidence files; SQLite stores authorization metadata, names, size and SHA-256. A separate private bucket, original role checks, short-lived signed downloads and verification are mandatory. Never publish receipts or put their IDs or files in telemetry.
4. Existing nightly DB backup: already uses /tmp, streams email attachment and cleans up. Moving email alone frees no persistent disk. Keep verified backup and restore checks; measure and protect uploaded photos/documents separately.
5. Partner Club photos: Telegram file IDs, not stored photo bytes. No local image migration needed.
6. Existing static repository files live in the application image, not /data. The December 21 tree has about 8.7 MB of public assets, so they are lower priority for the persistent disk. Keep locally required checkout files.
7. Reports: existing cloud PDF uses aggregate data; other on-demand reports can move calculation/rendering gradually. This reduces transient RAM/CPU, not necessarily persistent bytes.

## Billing and rollout
Use current Yandex standard storage free-tier accounting, verify aggregate actual monthly usage (including existing reserve infrastructure) before any writes. Object Storage documentation: https://yandex.cloud/ru/docs/storage/pricing . Free tier is not a billing hard cap. Avoid new resources or paid operations until the owner checks headroom. Private files and recoverable backups are never transferred to a public bucket. Stage one reversible migration at a time; no automatic deletion, VACUUM, restore or production deploy during a provider storage incident.
