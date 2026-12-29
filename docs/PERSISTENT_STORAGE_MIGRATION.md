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


## Finite public-media pilot
After confirmed provider recovery and CI, use the existing trusted Analytics PDF pilot workflow on main. Select only media_pilot and only after checking aggregate free-tier usage. It checks public readiness, reads the public active catalog once, selects up to five already-published product-*.webp images (at most 2 MiB each), and verifies the WebP signature and length. It creates at most one dedicated STANDARD bucket, limited to 64 MiB, with public object reading but no listing or configuration reading. It never uses the private reserve bucket, changes IAM, or transfers salon/expense/backup data. Each conditional upload is verified by an anonymous GET and SHA-256; no blind overwrite or retries. No Amvera source is modified or deleted.
The verified manifest artifact is reviewed before a later commit to server/public-media-manifest.json. The committed initial manifest is empty. A verified entry then redirects the existing image URL with 302 and no-store directly to its immutable content-addressed cloud object, without a disk stat or proxy. Unlisted files stay local. HM_PUBLIC_MEDIA_MIRROR=0 disables redirects if needed. Keep all originals during verification. Do not remove them until a separate reviewed cleanup plan verifies the serving path, independent recoverability, and absence of other local consumers. Bucket size is not a hard cap on billable requests or outgoing traffic; no automatic paid-resource use is promised.


## Consumers verified before any deletion
Public storefront and product QR-preview responses replace only the image URL with the verified immutable object address. Old and admin links continue to redirect; original DB paths, stock and price reads are unchanged. The product-announcement bot previously required a local file and synchronous stat. For a verified manifest entry it now obtains a bounded anonymous cloud GET, checks exact size, WebP signature and SHA-256, converts to JPEG in a short-lived /tmp workspace, and sends through the existing Telegram workflow and consent checks. The matching local original remains an emergency fallback during the pilot. Other routes, private documents and Telegram-native photo IDs are unchanged. The /data inventory separately lists review-photos: those files may contain user-submitted content, and require a separate access/retention review rather than copying to the public product bucket.


## Optional telemetry during storage pressure

Mini App diagnostics and the sales QR funnel share one existing optional
writer. Reject new optional events and discard queued optional events before
starting a new write when cached health indicates a SQLite/storage error,
timeout, a measured duration of at least 1.5 s, an unresolved I/O incident,
or bulk maintenance. A previously started transaction is allowed to finish.
No new timer, connection, probe, retry, disk write or cloud resource is added.
Sample QR scan/redirect behavior, real order creation, payments, stock and
financial ledgers are unchanged. Existing health polling controls recovery;
the optional writer does not treat elapsed time as proof of recovery.

A skipped event is not acknowledged as persisted (HTTP 503). These analytics
can have gaps during incidents or maintenance; skipped data is not replayed.
Financial records in orders remain authoritative. The existing private
system-health report exposes process-local pressure_rejected_events,
pressure_dropped_events and optional_writes_paused counters for the writer.
This does not delete historical rows or release already allocated SQLite
pages, and does not resolve a provider-level storage fault.

Manual console setup: if the maximum size field supports only three decimal places in GB, enter 0.063 GB. The pilot accepts only an existing dedicated bucket with an integer byte limit in the narrow range 60–65 MiB, covering decimal and binary rounding. Automatic creation still requests exactly 64 MiB. The per-run copy remains at most five images and 10 MiB, the redirect manifest retains its 64 MiB limit, and all other privacy and billing checks stay unchanged.

After the manually created bucket is present, the pilot checks its configuration before reading any Amvera images. Errors name only fixed validation fields. The API's documented empty website/logging structures and reserved `aws:` system tags are accepted, while both exact application tags, the size limit, anonymous list/config denial, and the absence of public ACLs, policies, real redirects, logging and lifecycle rules remain mandatory. The existing final check still runs before and after the conditional uploads. No raw metadata or credentials are logged.

## First reviewed batch — run 50785560010 (21 December 2026)

The successful manual pilot #33 verified five public product images (124,182 bytes) by an anonymous GET and SHA-256. Artifact 17430603206 was downloaded and its exact manifest reviewed before this commit. This deployment enables the five immutable object URLs only. No local originals are removed. A new pilot reads and validates the committed manifest first, skips reviewed filenames even if the previous Amvera version still advertises local URLs, and emits only the newly verified batch. Review and append that delta rather than replacing earlier entries. Combined manifest size and count remain bounded. Keep the existing rollback setting and original files until separate production verification and recoverability checks. Cloud billing allowance has not been independently verified by the workflow.

## Second verified batch and finite extension — 21 December 2026

Manual run #35 (50787805507; artifact 17430844870) verified five new public WebP objects, 82,878 bytes. The exact downloaded artifact is appended to the existing five entries: 10 images, 207,060 bytes in the manifest. No source deletion. Following the two successful five-image trials, subsequent explicitly approved runs may copy up to 20 new images, with the original 10 MiB per-run byte budget and 2 MiB per-object bound preserved. Reads are sequential; existing readiness checks run before the catalog and before each additional group of five. Reserve the full maximum response size before opening each source request. If readiness fails during collection, stop before any cloud writes. The copy function independently checks the byte limit. Bucket limits, SHA-256, anonymous access checks, no retries, manifest review and manual billing approval remain unchanged. The workflow retains its existing eight-minute time limit. No deployment, actual disk savings, or billing allowance is inferred from this batch.

## Third verified batch — 21 December 2026

Manual run #37 (50790852073; artifact 17434145352) verified 20 additional public WebP objects, 696,666 bytes. The reviewed cumulative manifest contains 30 distinct images, 903,726 bytes, matching the three downloaded artifacts. Subsequent runs report the number of eligible unreviewed local catalog references before the bounded copy and the remainder after a successful copy, based on the single catalog snapshot. This is not a count of all files on the persistent disk. All existing copy limits and safeguards remain unchanged. No source deletion, new permissions, automatic scheduling or billing verification.


## Next bounded media batch and local inventory (21 December 2026)

Run #39 (50795194356) stopped at source readiness before new image copying. The reviewed manifest contains 30 images / 903,726 bytes. After provider recovery, the next explicitly approved media_pilot run compares that manifest with one public storefront catalog snapshot and re-verifies up to 40 previous cloud objects / 10 MiB by exact anonymous GET, WebP signature, size and SHA-256. No Amvera photo bytes are reread for this audit. Unknown dedicated-bucket URLs, failed object checks or a missing reviewed bucket block new uploads; an incomplete audit is labeled. Only after a fresh readiness gate can the existing bounded copy of up to 20 new photos / 10 MiB proceed. The reviewed bucket is never recreated if missing. The targeted media-only tests replace unrelated PDF packaging for a manual media run. Mutual exclusion and first-attempt guards remain; the new delta still needs review before activation.

Private MAX /diskplan additionally reports direct local product-file metadata matching the committed manifest, logical bytes, size mismatches and, only on complete scans, files not seen. Same existing lstat and limits, no additional disk reads, timers, hashes, uploads or deletion. Matching metadata does not establish recovery or delivery. Keep all originals; evaluate recoverable backups and private expense documents separately. No assumption of free billing or actual disk savings.


## Fourth verified batch — 21 December 2026

Manual run #41 (50844307769) succeeded. Exact downloaded artifact 17454599840 (ZIP SHA-256 748885d50c5f823d059c6964f7adc38559a1257e9303472b92ad9ee9d01d89d3) contains three new verified images / 126,660 bytes. The earlier 30 cloud objects (903,726 bytes) were all reverified and the public storefront catalog referenced all 30 directly in the cloud. The resulting reviewed manifest contains 33 images / 1,030,386 bytes; zero eligible unreviewed local references remained in that catalog snapshot. This does not count unpublished/archived product images, other uploads or the whole disk. The three new direct links take effect only after the Amvera deployment. All local originals remain intact. No additional resource or timer is needed. Production delivery of the last three links, local inventory and account-level billing remain to be verified; no actual disk space savings claimed.


## Private archive preparation — 21 December 2026

The existing bounded /diskplan distinguishes /data/reports (generated weekly PDF, Excel and other files) and observed recovery copies older than 30 days by modification time. The newest observed backup modification date is not a verified recovery point. No filenames or contents leave the inventory; no extra filesystem operations or scans. A partial scan remains partial. Weekly archive download now performs asynchronous file metadata/open and single-flight streaming with cached storage readiness and current active-admin authorization before delivery; it rejects symlinks and unsafe names, preserves the existing 100-record window and does not render or mutate reports. No private cloud bucket, credentials or uploads are authorized by this change. A measured archive size, explicitly verified independent recovery and a reviewed private storage destination are required before copying or deletion. The public media bucket and reserve infrastructure must not receive private reports, receipts or DB snapshots. No actual disk savings claimed.


## Inventory admission explanation (21 December 2026)

The blocked /diskplan response now explains the exact cached admission reason(s): missing, stale, slow, failed or timed-out SQLite/storage observations, pending two-success recovery, or active maintenance. /diskplan status displays the same cached durations and ages without scanning the disk. Authorization stays private active super-admin, including a recheck before delivery. The same pure predicate enforces the existing 1500 ms, 15-minute SQLite and 60-minute storage limits and all maintenance/recovery conditions; no probe frequency, threshold, timers, storage writes or automatic retries changed. No claim of live recovery follows from the cached explanation. Repeat /diskplan only after the gate opens. No private storage migration or deletion is authorized yet.


## Measured storage follow-up — 22 December 2026 (Krasnoyarsk)

Owner's complete /diskplan at 00:56:22: logical total 22.24 MiB, SQLite and journals 6.39 MiB, uploads 11.18 MiB / 72 files, expense documents 2.07 MiB / 17 files, weekly report archive 2.60 MiB / 12 files, no observed safety/maintenance DB backups. 33 cloud-manifest product copies (0.98 MiB) match by name and size; the remaining 39 uploads account for about 10.20 MiB, without publication or integrity proof. The measured candidate set (15.85 MiB) is not recoverable space. Do not infer a full disk or delete local files. A separate private bucket for 4.67 MiB of reports and receipts is deferred pending actual need; existing backups remain unchanged. The inventory now groups already observed upload names by type without a new read, exposes only counts/bytes, and does not infer public status. Before any salon migration, check current published gallery references, metadata and access/withdrawal policy; no private or unknown image goes into the public product bucket.

The full GD report remains local. Its renderer worker now receives a projected view of the existing report (counts rather than order arrays; only page-used scalar fields; bounded point/product/alert lists as already displayed), preserving exact page layout and the full source report for Excel/accounting. Tests compare all page commands using a real fixture report and verify exclusion of customer/order rows. This reduces structured-clone payload and prepares a later separately reviewed private rendering contract, not a claim that GD rendering has moved to Yandex or that measured CPU/RAM savings are known. No new cloud calls, resources, jobs, DB changes or payment changes.


## GD PDF vector candidate

The existing seven-page weekly management layout is factored into a pure shared composition. The original local MVG writer and archived PDF/Excel workflow remain active and preserve their drawing operations. An isolated PDFKit renderer in the existing analytics build generates a selectable-text seven-page synthetic PDF without ImageMagick, intermediate files or database access. CI verifies all sections and the final quarter. This is a build-only candidate, not an invocation endpoint or deployment package; no real weekly report is sent to Yandex, and existing pinned v1/v2/v3 remain unchanged. Before connecting it to production, review the visual result, implement a bounded exact-field contract and explicitly approved business labels (including cities and dynamic alerts), use the same private function and shared monthly quota, and protect existing archives from incomplete downloads. No changes to report access, accounting, checkout, or scheduling; no measured CPU or RAM savings claimed yet.


## GD PDF private v4 opt-in

The full seven-page GD renderer can use the existing private function at the independent pinned tag owner-pdf-v4. The existing HM_OWNER_PDF_CONFIG now contains an optional weekly_pdf object (mode, approved_cities). Absence or local mode preserves existing local behaviour; a GD cloud opt-in requires current shared monthly approval and explicitly reviewed point/product/weight/city names (no addresses or personal details). Exact DTO and audited text templates reject unknown fields or labels before cloud transport. The existing shared persistent attempt counter is used, capped at 30; no retry or automatic fallback. A new archive generation uses unique filenames and a DB record selects the completed PDF/Excel pair; existing archives are never overwritten by the cloud path. The local Excel, calculations, task creation and report approval flow are preserved. No new function, credentials, timers, storage service or IAM role is required. Manual workflow owner_v4 is exclusive and publishes one pinned version plus one fixed artificial invocation only after free-budget review; preserves v1/v2/v3 and never retries creation. The new cloud path is not enabled by merging code. First confirm deployment, inspect the sample and explicitly approve labels before enabling. Actual resource savings and account-wide billing remain unmeasured. Old files are retained, so repeated generations can increase archive size; do not delete any archive without separate reviewed retention policy.


## Shared configuration for all owner PDFs

No additional Amvera environment variables are required. The deployed owner-pdf-v4 is unchanged. The existing HM_OWNER_PDF_CONFIG and separate HM_OWNER_PDF_SA_KEY_B64 remain the only cloud-report settings (plus the existing DATA_DIR). On updated Amvera, the linked active super-admin can request /ownerpdf gdlabels in a private MAX chat, optionally followed by two dates for a report period. Only two bounded local label queries are used, guarded by cached storage health and the maintenance lease. The proposed local_ value preserves previously approved labels, the lower monthly quota, cities and the existing connection. The user must review all names and the budget, then replace local_ with cloud_ and replace the existing variable. It enables GD v4 only with explicit weekly_pdf opt-in; previously configured monthly and operational PDF versions keep their pinned selection. Subsequent monthly and operational label reviews retain GD settings and previous approvals. No cloud requests, PDF generation, task creation or quota reservation in the review. Monthly counters remain in the original persistent directory; no new timers or cloud resources. A provisional standalone GD cloud setting from the prior release without the new compact section stops with a migration instruction rather than launching a heavy local fallback. Real GD delivery and billing still require verification. The local review may refuse a large label set or unsafe names rather than truncate it.


## Retirement of GD and BSC (2026-12-22)
The owner requested retirement of all PDF reports and BSC, including analytical archives. Stage 1 removes the GD generation and downloads, BSC calculations, and v4 build/deploy paths, while preserving interactive comparison, growth forecast and real financial/task records. The old weekly_pdf field in HM_OWNER_PDF_CONFIG is accepted for backwards compatibility but ignored. Existing SQLite tables and actual archived files are intentionally not dropped during checkout startup. Stage 2 removes nonfinancial PDF entry points, Stage 3 moves payout confirmation to a text message while retaining the financial snapshot and all existing payment/return paths. Stage 4 removes only explicitly identified generated report files and retired analytics tables in bounded maintenance; never delete receipts, payout ledgers, uploads, SQLite backup or historical financial records. The deployed cloud v4 version and any historical workflow artifacts are not removed by changing this repository. Do not remove shared IAM permissions or the function until all owner PDF consumers are retired. Run all existing payment and checkout checks before merging each stage. Live resource savings and deployment require independent verification.


## Baseline and next diagnostic stage — 22 December 2026

Manual read-only public-media audit #63 (run 51027851979) verified all 33
manifest photos (1,030,386 bytes) and 33 direct cloud references. It found
no eligible new product photos; no copy or source deletion occurred.
Billing was not verified. The owner's /diskplan at 17:11 Krasnoyarsk
reported 19.64 MiB in scanned files, including 6.39 MiB for SQLite and
journals, 0.98 MiB local copies matching the manifest by name and size,
3.37 MiB salon WebP and four other upload files totaling 6.63 MiB.
A metadata match is not a content hash. Retain all local copies and
private documents, and do not infer the purpose or publication status of
unknown files. The preceding sections describe historical rollout steps.

Reuse the existing GitHub uptime monitor (no extra probes or schedules):
each existing sweep logs a bounded timing summary for the six configured
endpoints, with allowlisted numeric readiness timings and explicit cache
flags/ages. These are external elapsed times, not proof of provider-side
latency or actual payment success. Cached measurements are not zero.
The existing /diskplan now also reports extension families and the nested
subset of other uploads using metadata already read; no names, contents,
hashes, new filesystem calls or cleanup. No additional cloud resources.
Use measured latency/CPU/RAM before choosing further migrations.

## Identify remaining uploads before any cleanup (2026-12-27)

Owner's complete metadata inventory at 22:53:30 Krasnoyarsk: 20.15 MiB logical
total, 11.18 MiB / 72 uploads, 17 expense documents / 2.07 MiB. Four JPEG
files outside the known filename families account for 6.63 MiB. The
read-only audit after confirmed release (run 52133324458) verified all
29 reviewed salon images, 3,250,964 bytes; earlier audit 52127481306
verified all 33 reviewed product images. Local copies remain.

The owner-only private MAX command /diskplan refs separately inspects
direct JPEG/WebP names absent from the two fixed reviewed manifests.
It reads only directory/file metadata (up to 300 entries, 24 candidates,
JPEG prioritized), and uses one bounded read-only SQLite worker to
match exact local references in known product, point, legacy partner
fields; it separately reports ambiguous filename/text/review mentions.
A maximum of 1,000 rows per group and 8 KiB per field, deadline,
single-flight slot shared with /diskplan, cached health guard and
10-minute cooldown limit impact. It returns sizes and aggregate
reference categories, never filenames, row content, URLs, photo
bytes or credentials. Unknown or partial matches are not orphan proof:
other database fields, external links, nested files, independent
snapshots and actual image contents are not checked. No files are
deleted, uploaded, published or transformed, and no new scheduled jobs.

## Remaining upload reference follow-up

The owner returned 10 candidates / 7.09 MiB. Two WebP files (about
0.27 MiB) are still referenced by unpublished/inactive point galleries;
four JPEG (6.63 MiB) and four WebP (0.19 MiB) had no detected reference.
The five-of-six group result was incomplete. A legacy installation may
lack partners.salon_photo_urls because only the single-photo legacy
field was migrated on old schemas. Read the available fixed columns
and report unavailable groups without exposing raw errors. Also check
the existing bounded salon-pages-backup.json inside the read-only worker
after closing the SQLite transaction. No schema writes.

The explicit owner-only /diskplan refs hash mode additionally compares
SHA-256 of candidates sharing an exact byte size (not rounded MiB).
Read no more than 8 MiB total, 2 MiB per file, in 64 KiB chunks, with
unchanged health guard, no symlinks, pre/post file identity checks,
2.5-second content-read budget and the existing shared scan slot.
Return only candidate ordinals, sizes, identical groups and distinct
inode counts. Ordinary refs mode still never reads image bytes. Equal
content does not prove equal logical purpose; repeated logical bytes
are not confirmed reclaimed storage. No deduplication, deletion,
publication, cloud writes, additional storage settings or schedules.

## Explicit four-JPEG compaction pilot

The owner confirmed four equal-size JPEGs (6.63 MiB) match SHA-256, with
four distinct inodes and 4.98 MiB redundant logical volume. All six
known reference groups and the independent salon snapshot were checked.
Two referenced unpublished WebP files remain untouched.

Only a private linked super-admin may explicitly run /diskplan compact
after checking free capacity and a successful normal backup of the
existing shared recovery key. Re-read all four JPEGs (maximum 2 MiB
each), recheck all known reference groups and the salon snapshot,
compatible owner/permissions and inode alias count. One encrypted
archive includes the original bytes and all four original filenames
and modes/ownership/mtimes. It uses a separate opaque fixed object
under the existing private bucket archive/v1 prefix, independent
domain-derived AES-GCM key, conditional PUT, authenticated readback
and anonymous-list/object denial. The object locator is derivable from
the previously backed-up master, no new configuration/registry. Never
overwrite a conflicting archive. No local mutation before verified
recovery. Atomically replace only matching local pathnames with hard
links; preserve every name, stop on changed data/health/access or
unsupported filesystem. Current upload routes publish by atomic
replacement, not in-place edits; future in-place writes would affect
all aliases. The archive retains original mtime metadata for rollback.
Report observed file blocks when available, never claim Amvera quota
savings from logical sizes. /diskplan compact verify confirms recovery;
explicit /diskplan compact restore restores independent files without
overwriting changed content, and may recreate missing archived paths.
No new timer, account, bucket, IAM grant or credential. Other images,
expense documents, checkout and SQLite are not modified by the pilot.

## Owner-only inspection of the four-JPEG group

The private linked super-admin can explicitly request /diskplan photo.
The existing bounded selector rechecks all four JPEGs and known references;
one original JPEG (at most 2 MiB) is sent as a file attachment to the exact
confirmed active private MAX dialog. The original bytes and metadata are
preserved, so the owner can inspect the photo. The file is not sent to
Yandex, a group, or a new website URL. MAX receives the attachment by
its existing signed file-upload protocol. No bot token at the signed
upload URL; no arbitrary filename or recipient; no retries of uncertain
sends. Recheck access and health before external steps. This uses the
shared on-demand disk scan slot, and never invokes compaction or restore.
No new keys, environment settings, background tasks or payment changes.

## Explicit removal of the reviewed old Taiga JPEG

The owner received and viewed one representative via /diskplan photo
(old Taiga dried beef lung, 20 g) and authorized archiving and removal.
Do not generalize this decision to other uploads. /diskplan archive
verifies the existing encrypted archive or creates it with the existing
backed-up key, authenticates/decrypts readback, and returns a short code
bound to its exact four original names, content digest and metadata.
No local change occurs in this step. The owner executes the specific
/diskplan archive remove <code> returned by MAX, not a generic filename
or selection index. The earlier preview was not persisted as an identity,
so the explicit archive-bound command prevents an automatic later scan
from silently removing another group.

Removal retrieves and verifies the archive again, checks all known DB
reference groups and the independent snapshot for its exact names (also
if a partial removal is resumed), validates every existing byte and
ownership/permissions/inode alias count, and proves actual local
restoration of one test copy inside a private temporary directory on
the uploads filesystem. If hardlink-based exclusive restore is not
supported or the test fails, no original is removed. Recheck references
and stat before removing any originals; stop on change, closed health
gate or error. Never remove unrelated uploads; report exact completed
count and logical bytes, and observed block totals only if confirmed.
Existing /diskplan compact restore recreates missing originals from the
verified archive without overwriting changed content. No cloud deletion,
new account, bucket, credentials or background job. Actual production
operation must be initiated by the linked owner through MAX.

## Explicit release of verified expense evidence

Owner reported all 17 documents (2.07 MiB) independently restored from the
encrypted private bucket, zero failures. The previous database snapshot
precedes the copy/restore records. Never remove the local originals on the
basis of that snapshot alone.

/expensecloud prepare records a bounded (20 documents / 6 MiB) release plan
only for the current independently verified identities and existing shared
backed-up key. No filesystem mutation. Send a new normal SQLite email backup
after the plan. /expensecloud release requires the current process's actual
successful backup start after each plan timestamp, not merely a later mail
success time. If restarted without start proof, make a fresh backup.
Process at most 10 files / 6 MiB / 25 seconds per explicit operation,
reread and authenticate cloud bytes, compare local bytes and file identity,
recheck access and health before unlink, mark completed only after absence.
An interrupted planned row remains recoverable and retryable. The backed-up
plan already carries the exact verified object metadata. Documents and
expense records remain in SQLite. No cloud deletion or automatic local
eviction; new uploads keep local originals until separately planned.

Existing authenticated downloads retain ownership/role checks and use
encrypted cloud fallback only on missing local files. Open local file
descriptor before reading, so explicit unlink cannot break the opened
stream. Known released/planned files report temporary 503 if fallback
unavailable. The same health/admission protection and single active cloud
slot remain; cloud-only downloads depend on Yandex and application health.
/expensecloud restore returns exact original bytes to private local storage
using exclusive creation, never overwriting changed bytes, and clears the
plan marker only after confirmation. Block shared mode deactivation while
any release plan or released document remains. No new credentials, accounts,
buckets, timers or changes to payment.


## Reviewed media source verification after audit #157 (2026-12-28)

Owner inventory at 21:30:54 Krasnoyarsk: 11.45 MiB logical total,
SQLite and journals 6.90 MiB; uploads 4.54 MiB / 68 files, zero local
expense documents (all 18 verified and released). Audit #157 / run
52317392113 reverified 33 public product objects (1,030,386 bytes)
and actual signed delivery of 29 published salon objects (3,250,964
bytes, 9 galleries). No runtime gallery objects or new upload tests
were observed. The audit was read-only; it does not prove billing
headroom, local source digests, availability of unpublished uploads,
or uninterrupted delivery.

The new private linked-super-admin /diskplan media command compares
only exact reviewed product and salon manifest names, expected lengths
and SHA-256 against direct local upload files. Bounded async read-only
operations: at most 80 files, 2 MiB per file, 8 MiB reserved total,
64 KiB chunks, four-second deadline, no symlinks, fixed directory and
file identity checks, existing cached health admission and shared
inventory slot, no DB scan, network, automatic scheduling or mutation.
Separate products/salons scopes permit a smaller repeat; each has the
existing ten-minute cooldown. Report aggregate matches, missing,
different and unconfirmed files, not paths or hashes. A cold/expired
shared salon signer in /cloudstatus is distinguished from missing
configuration; live gallery delivery is still checked separately.

The existing 62 local fallbacks remain essential during cloud failure
or expired signing credentials. No source removal is authorized by
this verification. Unknown/archived product images and unpublished
salon photos remain local; never publish them to the product bucket.
Before any source release, separately review independent recovery and
fallback policy, actual consumer coverage, and budget. Keep SQLite and
checkout on Amvera. Do not add a new account, key, bucket or paid
operation, change the existing cloud mode, or disable released expense
downloads.


## First isolation of MAX owner read authorization (2026-12-29)

Production storage incident evidence: SQLite synchronous `sqlite_all`
at `report-access.js:34` took 7607 ms in an event-loop stall, with
almost no process CPU and a fast /tmp probe. This identifies a blocking
operation, not the underlying cause of Amvera storage latency. Product
and salon media source verification after release confirmed 62/62
matching SHA-256; no local image removal is authorized.

Only `/cloudstatus` and the read-only `/diskplan`, status, qr, refs,
refs hash and media (all/products/salons) commands now resolve MAX
super-admin authority using one on-demand, read-only SQLite worker.
The worker uses the same fixed active/role/unique-dialog query, no
app boot, no provider credentials, no writes, and no cached grants.
It opens the live database rather than a potentially stale copy.
Private-dialog and sender validation are unchanged; authority and
binding are checked afresh immediately before a reply. Failure, timeout,
ambiguity or contention denies access; the caller can retry. The
2.5-second caller deadline never releases a stalled worker's single-flight
slot until actual exit. Late results do not authorize any future request.
No new background schedule or cloud resource is introduced.

The existing synchronous guards for archive/restore/remove, file
attachments, settings changes, financial mutations and other commands
remain unchanged. Do not use the read-only access helper to replace
those transaction-adjacent checks. This is a bounded first step, not
a fix for every synchronous SQLite call or a guarantee of checkout
availability during provider storage incidents. Full CI includes real
read-only SQLite tests, simulated stall and late exit, role revocation,
ambiguous binding and handler-level pre-reply revalidation. Production
memory and actual timings require observation after a controlled release.


## Follow-up: usage audit authorization (2026-12-29)

The existing on-demand /usageaudit already calculates its aggregate report
in a separate read-only SQLite worker. Move its initial authorization and
pre-reply revalidation to the same current-permission reader introduced by
PR #744. This covers the normal report, busy/cooldown messages, closed
health gate and failure messages. Do not start a report if authorization
is denied or unconfirmed; discard a completed report when the account
is revoked, ambiguous or the final authorization cannot be verified.
Preserve the existing one-minute cooldown, single-flight report worker,
health guard, exact aggregate queries and private MAX delivery. No new
worker pool, background task, database mutation, public route or cloud
resource. The shared access reader's single active worker and 2.5-second
deadline remain unchanged. Other synchronous calls (help menu, mutations
and payment processing) remain outside this limited stage.


## Follow-up: MAX help menu access snapshot (2026-12-29)

The live /help, /menu and ordinary /start menu no longer performs its
task, stock and owner capability queries on the main event loop.
Reuse the existing on-demand authorization worker and its exact single
active slot, 2.5-second caller deadline and actual-exit lifecycle. Read
the three menu flags in one read-only SQLite connection and transaction;
return only booleans, no names, phone numbers, scopes or record IDs.
The stock resolver is extracted verbatim into a pure database-argument
helper used by the existing stock approval/report logic and the menu.
The current legacy phone and role checks are preserved; no grant cache.
On failure, invalid dialog identifier or contention render generic help
with support/app controls only and an explicit temporary-unavailable
notice. The menu is not an authorization token: all actual stock,
task, owner, financial and mutation handlers keep their own checks.
No new background job, cloud resource, storage write or schema change.
This isolates the menu-building reads, not all other support or task
dispatch paths. CI covers ordinary role-specific buttons, revocation,
scope equivalence and shared worker timeout/late-result behavior.


## Follow-up: compact MAX payout summaries and access reader telemetry (2026-12-29)

MAX /payouts and /debts require totals by point and role, not the
historical line items used in individual reports. Collect an explicit
point-only projection using the existing identical order/commission,
refund, bonus, recipient grouping and point aggregation logic. Skip
all order_items queries and sale line formatting for this projection;
do not include confirmation keys or personal report periods. Full
reports, PDFs, CSV, payout confirmations and mutations keep their
existing path. Tests compare the actual formatted MAX pages for both
monthly and all-time reports on the real fixture with returns, bonuses
and multiple roles and verify that no order_items query is issued.
MAX read-only report authorization uses the shared bounded read
worker before calculation and immediately before sending. The financial
aggregation itself is still synchronous; do not claim complete
isolation or measured production speedup.

Add RAM-only counters to the existing shared access reader:
native starts/exits, modes, busy, timeout, failure, confirmed and
unconfirmed results, bounded caller durations, and active-slot state.
A late native exit is counted but cannot replace a caller timeout or
authorize a request. No extra timer, worker, disk write or sensitive
identity information is collected. Expose counters only in the
existing authenticated admin system health and monitoring page.
These are per-process metrics, not a measure of SQLite native I/O
completion time or peak RAM. Observe them together with existing
container memory and event-loop history before increasing worker use.
