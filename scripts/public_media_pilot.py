"""Copy a finite batch of already public product photos to a dedicated bucket.

No Amvera writes, no secrets or customer data, no changes to reserve checkout,
no local deletion, no automatic scheduling and no activation of redirects.
"""
import base64
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path
from cloud_media_auth import (
    CloudHTTPError, TrialError, auth, inherited_scopes, request, require,
    run_identity, wait,
)
from reserve_rollout_preflight import FOLDER

BUCKET = "hvostmarket-public-media-" + FOLDER
META_ROOT = "https://storage.api.cloud.yandex.net/storage/v1/buckets"
META = META_ROOT + "/" + BUCKET + "?view=VIEW_FULL"
ORIGIN = "https://xn--80adktilqfjfx.xn--p1ai"
HEALTH = ORIGIN + "/api/health"
CATALOG = ORIGIN + "/api/products/public-media"
SALONS = ORIGIN + "/api/salons"
SALON_DETAIL = ORIGIN + "/api/salon/"
POINT_ID = re.compile(r"[A-Za-z0-9_-]{1,100}")
MAX_SALON_DETAILS = 12
SALON_HEALTH_GROUP = 4
BASE = "https://storage.yandexcloud.net/" + BUCKET
LIST = BASE + "?list-type=2&max-keys=1"
NAME = re.compile(r"product-[a-f0-9]{16}\.webp")
SHA = re.compile(r"[a-f0-9]{64}")
MAX_FILE = 2 * 1024 * 1024
MAX_FILES = 20
MAX_BATCH_BYTES = 10 * 1024 * 1024
SOURCE_HEALTH_GROUP = 5
# Separate bounded audit of already reviewed cloud copies.
MAX_AUDIT_FILES = 40
MAX_AUDIT_BYTES = 10 * 1024 * 1024
LOCAL_PREFIXES = ("images/uploads/", "/images/uploads/", ORIGIN + "/images/uploads/",
                  "https://хвостмаркет.рф/images/uploads/")
MAX_BUCKET = 64 * 1024 * 1024
# Console accepts only three decimal places in GB. 0.063 GB may be
# represented in decimal or binary units. Keep the actual bucket capped.
MIN_CONSOLE_BUCKET = 60 * 1024 * 1024
MAX_CONSOLE_BUCKET = 65 * 1024 * 1024
TAGS = [{"key": "project", "value": "hvostmarket"},
        {"key": "purpose", "value": "public-product-media"}]

def approved(env):
    require(env.get("HM_PUBLIC_MEDIA_CONFIRMED") == "true"
            and env.get("HM_PUBLIC_MEDIA_AUDIT_CONFIRMED", "false") == "false" and all(
        env.get(k) == "false" for k in ("HM_PDF_TRIAL_CONFIRMED",
            "HM_OWNER_PDF_DEPLOY_CONFIRMED", "HM_OWNER_PDF_BIND_CONFIRMED",
            "HM_OWNER_PDF_V2_CONFIRMED")), "Select only media_pilot after verifying free capacity")
    run_identity(env)

def approved_audit(env):
    require(env.get("HM_PUBLIC_MEDIA_AUDIT_CONFIRMED") == "true"
            and env.get("HM_PUBLIC_MEDIA_CONFIRMED") == "false",
            "Select only the read-only media audit")
    run_identity(env, confirmation="HM_PUBLIC_MEDIA_AUDIT_CONFIRMED")

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

def source_url(name):
    require(isinstance(name, str) and NAME.fullmatch(name), "Not a published product image name")
    return ORIGIN + "/images/uploads/" + name

def object_url(name, digest):
    require(isinstance(name, str) and NAME.fullmatch(name) and isinstance(digest, str)
            and SHA.fullmatch(digest), "Invalid public-media object identity")
    return BASE + "/product/" + digest + "/" + name

def transport(method, url, token=None, body=None, headers=None, limit=MAX_FILE):
    # Credentials may be sent only to our exact dedicated object prefix;
    # never forward them to Amvera or any redirect/other bucket.
    source = url in (HEALTH, CATALOG, SALONS) or (
        url.startswith(SALON_DETAIL) and POINT_ID.fullmatch(url.removeprefix(SALON_DETAIL))) or (
        url.startswith(ORIGIN + "/images/uploads/") and
        NAME.fullmatch(url.removeprefix(ORIGIN + "/images/uploads/")))
    obj = url.startswith(BASE + "/product/") and re.fullmatch(
        r"[a-f0-9]{64}/product-[a-f0-9]{16}\.webp", url.removeprefix(BASE + "/product/"))
    require((source and method == "GET" and not token and body is None)
            or (obj and method == "GET" and not token and body is None)
            or (obj and method == "PUT" and token and isinstance(body, bytes) and 0 < len(body) <= MAX_FILE)
            or (url == LIST and method == "GET" and not token and body is None),
            "Unexpected public-media transport")
    hdr = {"Accept-Encoding": "identity", "Cache-Control": "no-cache", **(headers or {})}
    require(not any(k.lower() in ("authorization", "cookie") for k in hdr), "Unexpected credentials")
    if token:
        hdr["Authorization"] = "Bearer " + token
    try:
        req = urllib.request.Request(url, data=body, method=method, headers=hdr)
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=8) as response:
            raw = response.read(limit + 1)
            require(len(raw) <= limit, "Public-media response too large")
            return response.status, {k.lower(): v for k, v in response.headers.items()}, raw
    except urllib.error.HTTPError as error:
        return error.code, {}, b""
    except Exception as error:
        raise TrialError("Public-media transport failed: " + type(error).__name__) from None

def reviewed_manifest(value):
    # This file contains only previously verified public object identities.
    # Treat a malformed committed manifest as an error, never start over
    # or overwrite previous cloud objects because a list could not be read.
    require(isinstance(value, dict) and set(value) == {"version", "bucket", "files"}
            and type(value["version"]) is int and value["version"] == 1
            and value["bucket"] == BUCKET and isinstance(value["files"], list)
            and len(value["files"]) <= 300, "Invalid reviewed media manifest")
    names = set()
    total = 0
    for item in value["files"]:
        require(isinstance(item, dict) and set(item) == {"name", "sha256", "bytes"}
                and isinstance(item["name"], str) and NAME.fullmatch(item["name"])
                and item["name"] not in names
                and isinstance(item["sha256"], str) and SHA.fullmatch(item["sha256"])
                and type(item["bytes"]) is int and 12 <= item["bytes"] <= MAX_FILE,
                "Invalid reviewed media entry")
        names.add(item["name"])
        total += item["bytes"]
    require(total <= MAX_BUCKET, "Reviewed media manifest exceeds its limit")
    return names, total

def eligible_names(catalog, excluded_names=()):
    require(isinstance(catalog, dict) and isinstance(catalog.get("products"), list), "Invalid public catalog")
    names = set()
    for product in catalog["products"]:
        if not isinstance(product, dict) or not isinstance(product.get("img"), str):
            continue
        img = product["img"]
        for prefix in LOCAL_PREFIXES:
            if img.startswith(prefix) and NAME.fullmatch(img[len(prefix):]):
                names.add(img[len(prefix):])
                break
    return sorted(names.difference(excluded_names))

def candidate_names(catalog, excluded_names=()):
    return eligible_names(catalog, excluded_names)[:MAX_FILES]

def valid_webp(raw):
    return (isinstance(raw, bytes) and 12 <= len(raw) <= MAX_FILE
            and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP"
            and int.from_bytes(raw[4:8], "little") + 8 == len(raw))

def check_source_health(call):
    status, _, raw = call("GET", HEALTH)
    require(status == 200, "Amvera readiness is degraded; do not copy")
    health = json.loads(raw)
    require(isinstance(health, dict) and health.get("status") == "ok"
            and health.get("checks") == {"database": "ok", "storage": "ok"}
            and health.get("sqlite_probe_timed_out") is False
            and health.get("storage_probe_timed_out") is False,
            "Amvera storage is not verified healthy")
    for key, limit in (("sqlite_probe_age_ms", 60000), ("storage_probe_age_ms", 1800000)):
        v = health.get(key)
        require(type(v) in (int, float) and 0 <= v <= limit, "Readiness result is stale")
    for key in ("probe_sqlite_ms", "probe_storage_ms"):
        v = health.get(key)
        require(v is None or (type(v) in (int, float) and 0 <= v < 1500), "Amvera storage is slow")
def combined_reviewed_entries(catalog, entries):
    # Runtime declarations are not trusted as cloud verification: they must
    # match an exact currently published object URL and pass normal limits
    # and digest verification. No unknown URL is ever followed.
    runtime = catalog.get("runtimeFiles", [])
    reviewed_manifest({"version": 1, "bucket": BUCKET, "files": runtime})
    urls = {r.get("img") for r in catalog["products"]
            if isinstance(r, dict) and isinstance(r.get("img"), str)}
    merged = {e["name"]: e for e in entries}
    for e in runtime:
        require(object_url(e["name"], e["sha256"]) in urls,
                "Runtime media not in published catalog")
        require(e["name"] not in merged or merged[e["name"]] == e,
                "Runtime media conflicts with reviewed identity")
        merged[e["name"]] = e
    combined = list(merged.values())
    reviewed_manifest({"version": 1, "bucket": BUCKET, "files": combined})
    return combined


def reviewed_catalog_counts(catalog, entries):
    reviewed = {item["name"]: item for item in entries}
    local, cloud = set(), set()
    for product in catalog["products"]:
        img = product.get("img") if isinstance(product, dict) else None
        if not isinstance(img, str):
            continue
        if img.startswith(BASE + "/"):
            match = re.fullmatch(r"/product/([a-f0-9]{64})/(product-[a-f0-9]{16}\.webp)", img[len(BASE):])
            require(match is not None, "Unexpected dedicated media URL in public catalog")
            name = match.group(2)
            require(name in reviewed and object_url(name, reviewed[name]["sha256"]) == img,
                    "Unreviewed or mismatched dedicated media URL in public catalog")
            cloud.add(name)
        for prefix in LOCAL_PREFIXES:
            if img.startswith(prefix) and img[len(prefix):] in reviewed:
                local.add(img[len(prefix):])
                break
    return {"reviewedCatalogDirectCloud": len(cloud), "reviewedCatalogLocalReference": len(local),
            "reviewedCatalogUnreferenced": len(set(reviewed) - local - cloud),
            "reviewedCatalogMixedReference": len(local & cloud)}

def verify_reviewed_objects(call, entries):
    count = total = 0
    for item in sorted(entries, key=lambda x: x["name"]):
        size = item["bytes"]
        if count >= MAX_AUDIT_FILES or total + size > MAX_AUDIT_BYTES:
            break
        status, headers, raw = call("GET", object_url(item["name"], item["sha256"]), limit=size)
        require(status == 200 and headers.get("content-type", "").split(";")[0].lower() == "image/webp"
                and len(raw) == size and valid_webp(raw)
                and hashlib.sha256(raw).hexdigest() == item["sha256"],
                "Previously reviewed public image not confirmed; no new uploads")
        count += 1
        total += size
    return {"reviewedCloudObjectsVerified": count, "reviewedCloudBytesVerified": total,
            "reviewedCloudAuditComplete": count == len(entries)}

def read_catalog(call):
    check_source_health(call)
    status, _, raw = call("GET", CATALOG)
    require(status == 200, "Lightweight public-media inventory unavailable; verify the new Amvera release")
    catalog = json.loads(raw)
    require(isinstance(catalog, dict) and isinstance(catalog.get("products"), list)
            and len(catalog["products"]) <= 300, "Invalid or oversized media inventory")
    return catalog

def audit_public_media(call, reviewed):
    names, size = reviewed_manifest(reviewed)
    catalog = read_catalog(call)
    combined = combined_reviewed_entries(catalog, reviewed["files"])
    progress = reviewed_catalog_counts(catalog, combined)
    progress.update(verify_reviewed_objects(call, combined))
    progress.update({"reviewedManifestImages": len(names), "reviewedManifestBytes": size,
                     "runtimeManifestImages": len(combined) - len(names),
                     "runtimeManifestBytes": sum(e["bytes"] for e in combined) - size,
                     "eligibleBeforeCopy": len(eligible_names(catalog, {e["name"] for e in combined})),
                     "verifiedPublicImages": 0, "redirectsActivated": False,
                     "sourceDeletion": False, "billingVerified": False, "readOnly": True})
    return progress

def audit_published_salons(call, *, collect_webp=None):
    """Count references only on active published galleries; never fetch image bytes."""
    check_source_health(call)
    status, _, raw = call("GET", SALONS, limit=512 * 1024)
    require(status == 200, "Public salon inventory unavailable")
    catalog = json.loads(raw)
    require(isinstance(catalog, dict) and isinstance(catalog.get("salons"), list)
            and len(catalog["salons"]) <= 1000, "Invalid public salon inventory")
    rows = catalog["salons"]
    seen = set()
    nonempty = []
    reported_refs = 0
    for row in rows:
        require(isinstance(row, dict) and isinstance(row.get("id"), str)
                and 0 < len(row["id"]) <= 100 and row["id"] not in seen
                and type(row.get("photo_count")) is int and 0 <= row["photo_count"] <= 8,
                "Invalid public salon gallery summary")
        seen.add(row["id"])
        reported_refs += row["photo_count"]
        if row["photo_count"]:
            nonempty.append(row)
    result = {
        "publishedSalons": len(rows),
        "salonsWithPhotos": len(nonempty),
        "reportedGalleryReferences": reported_refs,
        "confirmedNonemptySalons": 0,
        "unconfirmedNonemptySalons": 0,
        "notAuditedDueToLimit": max(0, len(nonempty) - MAX_SALON_DETAILS),
        "confirmedGalleryReferences": 0,
        "localSalonWebpUnique": 0,
        "localSalonOriginalUnique": 0,
        "otherLocalReferences": 0,
        "externalReferences": 0,
        "unclassifiedReferences": 0,
        "imageDownloads": 0,
        "readOnly": True,
    }
    webp, originals = set(), set()
    for i, row in enumerate(nonempty[:MAX_SALON_DETAILS]):
        if i and i % SALON_HEALTH_GROUP == 0:
            check_source_health(call)
        point_id = row["id"]
        if not POINT_ID.fullmatch(point_id):
            result["unconfirmedNonemptySalons"] += 1
            continue
        status, _, raw = call("GET", SALON_DETAIL + point_id, limit=64 * 1024)
        # A page may be unpublished between the two reads. Never access a
        # private route or treat a disappeared/changed gallery as confirmed.
        require(status in (200, 404), "Public salon gallery unavailable")
        detail = json.loads(raw) if status == 200 else {}
        salon = detail.get("salon") if isinstance(detail, dict) else None
        photos = salon.get("salon_photo_urls") if isinstance(salon, dict) else None
        if not (isinstance(salon, dict) and salon.get("id") == point_id
                and isinstance(photos, list) and len(photos) == row["photo_count"]
                and all(isinstance(p, str) and p for p in photos)
                and len(set(photos)) == len(photos)
                and photos[0] == row.get("salon_photo_url")):
            result["unconfirmedNonemptySalons"] += 1
            continue
        result["confirmedNonemptySalons"] += 1
        result["confirmedGalleryReferences"] += len(photos)
        own_name = re.compile(r"salon-" + re.escape(point_id[:40])
                              + r"-[a-f0-9]{16}\.(webp|jpg|jpeg|png)")
        for photo in photos:
            local_prefix = next((p for p in LOCAL_PREFIXES if photo.startswith(p)), None)
            if local_prefix:
                name = photo[len(local_prefix):]
                match = own_name.fullmatch(name)
                if match:
                    (webp if match.group(1) == "webp" else originals).add(name)
                    if match.group(1) == "webp" and collect_webp is not None:
                        collect_webp.add(name)
                else:
                    result["otherLocalReferences"] += 1
            elif photo.startswith(("https://", "http://")):
                result["externalReferences"] += 1
            else:
                result["unclassifiedReferences"] += 1
    result["localSalonWebpUnique"] = len(webp)
    result["localSalonOriginalUnique"] = len(originals)
    result["complete"] = (result["confirmedNonemptySalons"] == len(nonempty))
    result["status"] = "complete" if result["complete"] else "partial"
    return result

def safe_audit_published_salons(call):
    # Keep the independent product audit result if the salon audit is blocked.
    # Do not log response content, paths, point names or identifiers.
    try:
        return audit_published_salons(call)
    except (TrialError, ValueError):
        return {"status": "unavailable", "complete": False, "readOnly": True,
                "imageDownloads": 0, "reason": "public_source_unavailable_or_invalid"}

def merge_verified_manifest(reviewed, delta):
    old_names, _ = reviewed_manifest(reviewed)
    new_names, _ = reviewed_manifest(delta)
    require(not old_names.intersection(new_names), "New manifest overlaps reviewed names; no replacement")
    merged = {"version": 1, "bucket": BUCKET,
              "files": sorted([*reviewed["files"], *delta["files"]], key=lambda x: x["name"])}
    reviewed_manifest(merged)
    return merged

def collect(call, excluded_names=(), *, progress=None, reviewed_entries=None):
    catalog = read_catalog(call)
    combined = combined_reviewed_entries(catalog, reviewed_entries or [])
    eligible = eligible_names(catalog, set(excluded_names) | {e["name"] for e in combined})
    if reviewed_entries is not None:
        audit = reviewed_catalog_counts(catalog, combined)
        audit.update(verify_reviewed_objects(call, combined))
        audit["runtimeManifestImages"] = len(combined) - len(reviewed_entries)
        audit["runtimeManifestBytes"] = sum(e["bytes"] for e in combined) - sum(e["bytes"] for e in reviewed_entries)
        if progress is not None:
            progress.update(audit)
        if eligible and reviewed_entries:
            check_source_health(call)
    names = eligible[:MAX_FILES]
    if progress is not None:
        progress["eligibleBeforeCopy"] = len(eligible)
    result = []
    total = 0
    for index, name in enumerate(names):
        # Reserve a maximum response before opening another source request.
        if total + MAX_FILE > MAX_BATCH_BYTES:
            break
        if index and index % SOURCE_HEALTH_GROUP == 0:
            check_source_health(call)
        status, headers, raw = call("GET", source_url(name))
        require(status == 200 and headers.get("content-type", "").split(";")[0].lower() == "image/webp"
                and valid_webp(raw), "Public product image unavailable or invalid")
        total += len(raw)
        result.append((name, raw))
    if progress is not None:
        progress["remainingEligibleAfterCopy"] = len(eligible) - len(result)
    return result

def valid_bucket_limit(value):
    raw = str(value)
    return (re.fullmatch(r"[1-9][0-9]{0,9}", raw) is not None
            and MIN_CONSOLE_BUCKET <= int(raw) <= MAX_CONSOLE_BUCKET)

def tag_checks(tags):
    # System-reserved aws: tags cannot be changed by the bucket owner.
    # Require both exact application tags, with no extra user-defined tags.
    if not isinstance(tags, list):
        return {"tag_shape": False, "project_tag": False, "purpose_tag": False, "extra_user_tags": False}
    valid = all(isinstance(t, dict) and set(t) == {"key", "value"}
                and isinstance(t["key"], str) and isinstance(t["value"], str)
                and bool(t["key"]) for t in tags)
    if not valid:
        return {"tag_shape": False, "project_tag": False, "purpose_tag": False, "extra_user_tags": False}
    values = {t["key"]: t["value"] for t in tags}
    expected = {t["key"]: t["value"] for t in TAGS}
    return {
        "tag_shape": len(values) == len(tags),
        "project_tag": values.get("project") == expected["project"],
        "purpose_tag": values.get("purpose") == expected["purpose"],
        "extra_user_tags": all(key in expected or key.startswith("aws:") for key in values),
    }

def inactive_website(value):
    # REST may serialize an unconfigured website as an object of empty
    # documented fields. Never accept a real redirect, page or routing rule.
    if value is None:
        return True
    return (isinstance(value, dict) and not set(value) - {
                "index", "error", "redirectAllRequests", "routingRules"}
            and value.get("index", "") == "" and value.get("error", "") == ""
            and value.get("redirectAllRequests") in (None, {})
            and value.get("routingRules") in (None, []))

def inactive_logging(value):
    if value is None:
        return True
    return (isinstance(value, dict) and not set(value) - {"targetBucket", "targetPrefix"}
            and value.get("targetBucket", "") == "" and value.get("targetPrefix", "") == "")

def verify_bucket(bucket):
    flags = bucket.get("anonymousAccessFlags", {})
    tags = bucket.get("tags", [])
    acl = bucket.get("acl", {})
    checks = {
        "name": bucket.get("name") == BUCKET,
        "folder": bucket.get("folderId") == FOLDER,
        "storage_class": bucket.get("defaultStorageClass") == "STANDARD",
        "max_size": valid_bucket_limit(bucket.get("maxSize")),
        "access_flags": isinstance(flags, dict) and not set(flags) - {"read", "list", "configRead"},
        "public_read": isinstance(flags, dict) and flags.get("read") is True,
        "private_list": isinstance(flags, dict) and flags.get("list", False) is False,
        "private_config": isinstance(flags, dict) and flags.get("configRead", False) is False,
        **tag_checks(tags),
        "versioning": bucket.get("versioning", "VERSIONING_DISABLED") == "VERSIONING_DISABLED",
        "policy": bucket.get("policy") in (None, {}, "", "{}"),
        "acl": isinstance(acl, dict) and not set(acl) - {"grants"}
               and isinstance(acl.get("grants", []), list)
               and all(isinstance(g, dict) and g.get("grantType") == "GRANT_TYPE_ACCOUNT"
                       for g in acl.get("grants", [])),
        "website": inactive_website(bucket.get("websiteSettings")),
        "logging": inactive_logging(bucket.get("logging")),
        "lifecycle": bucket.get("lifecycleRules") in (None, []),
    }
    # Report only fixed field labels; never log raw policies, identities,
    # credentials, or tag values. Fail closed before any object write.
    failed = [key for key, passed in checks.items() if not passed]
    require(not failed, "Dedicated public-media bucket settings not verified: " + ", ".join(failed) + "; no upload")

def preflight_existing_bucket(api, *, required=False):
    # After an operator creates the bucket, check its settings before asking
    # Amvera for any files. A missing bucket is still handled by the original
    # bounded creation path after source health and eligibility are proven.
    try:
        bucket = api(META, label="Read-only media inventory before source reads")
    except CloudHTTPError as error:
        require(error.status == 404, "Cannot verify the dedicated bucket before source reads: HTTP " + str(error.status))
        require(not required, "Previously reviewed public bucket is missing; no upload")
        return
    verify_bucket(bucket)
    print("Existing public-media bucket configuration verified before reading source images.", flush=True)

def copy_images(images, iam, api, call, *, existing_only=False):
    require(0 < len(images) <= MAX_FILES and len({name for name, _ in images}) == len(images),
            "Invalid bounded copy")
    # Validate all inputs before any cloud write.
    for name, raw in images:
        source_url(name)
        require(valid_webp(raw), "Invalid source image")
    require(sum(len(raw) for _, raw in images) <= MAX_BATCH_BYTES, "Public-media batch byte limit")
    get = lambda url: api(url, label="Read-only media inventory")
    inherited_scopes(get)
    try:
        bucket = get(META)
    except CloudHTTPError as error:
        require(error.status == 404, "Cannot verify absence of the dedicated bucket")
        require(not existing_only, "Previously reviewed public bucket is missing; no upload")
        created = wait(get, api(META_ROOT, {
            "name": BUCKET, "folderId": FOLDER, "defaultStorageClass": "STANDARD",
            "maxSize": str(MAX_BUCKET), "anonymousAccessFlags": {
                "read": True, "list": False, "configRead": False},
            "versioning": "VERSIONING_DISABLED", "tags": TAGS,
        }, label="Create only the dedicated public product-media bucket"))
        require(created.get("name") == BUCKET and created.get("folderId") == FOLDER,
                "Bucket creation not confirmed")
        bucket = get(META)
    verify_bucket(bucket)
    status, _, _ = call("GET", LIST)
    require(status in (401, 403), "Anonymous listing is not denied")
    manifest = {"version": 1, "bucket": BUCKET, "files": []}
    for name, raw in images:
        digest = hashlib.sha256(raw).hexdigest()
        url = object_url(name, digest)
        status, _, _ = call("PUT", url, iam, raw, {
            "Content-Type": "image/webp", "Cache-Control": "public, max-age=31536000, immutable",
            "Content-MD5": base64.b64encode(hashlib.md5(raw).digest()).decode(),
            "If-None-Match": "*",
        })
        require(status in (200, 201, 412), "Conditional public image upload not confirmed: HTTP " + str(status))
        # Public GET proves accessibility and exact bytes, even after 412
        # (an identical object may have been copied in an earlier run).
        status, headers, check = call("GET", url)
        require(status == 200 and headers.get("content-type", "").split(";")[0].lower() == "image/webp"
                and len(check) == len(raw) and hashlib.sha256(check).hexdigest() == digest,
                "Public image integrity verification failed")
        manifest["files"].append({"name": name, "sha256": digest, "bytes": len(raw)})
    verify_bucket(get(META))
    return manifest

def main():
    audit_only = os.environ.get("HM_PUBLIC_MEDIA_AUDIT_CONFIRMED") == "true"
    if audit_only:
        approved_audit(os.environ)
    else:
        approved(os.environ)
    manifest_path = Path(__file__).resolve().parents[1] / "server" / "public-media-manifest.json"
    base_bytes = manifest_path.read_bytes()
    reviewed = json.loads(base_bytes)
    reviewed_names, reviewed_bytes = reviewed_manifest(reviewed)
    base_digest = hashlib.sha256(base_bytes).hexdigest()
    output_dir = Path(os.environ["RUNNER_TEMP"])
    if audit_only:
        progress = audit_public_media(transport, reviewed)
        progress["salonInventory"] = safe_audit_published_salons(transport)
        progress["baseManifestSha256"] = base_digest
        (output_dir / "public-media-audit.json").write_text(json.dumps(progress, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(progress), flush=True)
        return
    iam = auth(os.environ)
    api = lambda url, data=None, **kw: request(url, iam, data, **kw)
    preflight_existing_bucket(api, required=bool(reviewed_names))
    progress = {}
    images = collect(transport, reviewed_names, progress=progress, reviewed_entries=reviewed["files"])
    require(len(reviewed_names) + progress.get("runtimeManifestImages", 0) + len(images) <= 300 and
            reviewed_bytes + progress.get("runtimeManifestBytes", 0) + sum(len(raw) for _, raw in images) <= MAX_BUCKET,
            "Combined reviewed and new images exceed the manifest limit")
    if not images:
        print("No eligible published product images; no bucket or objects created.", flush=True)
        manifest = {"version": 1, "bucket": BUCKET, "files": []}
    else:
        check_source_health(transport)
        manifest = copy_images(images, iam, api, transport, existing_only=bool(reviewed_names))
    candidate = merge_verified_manifest(reviewed, manifest)
    _, candidate_bytes = reviewed_manifest(candidate)
    # Keep the original delta artifact for compatibility. The complete candidate
    # eliminates manual merging, but must be reviewed against the base SHA.
    (output_dir / "public-media-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    (output_dir / "public-media-candidate.json").write_text(json.dumps(candidate, indent=2) + "\n", encoding="utf-8")
    summary = {**progress, "baseManifestSha256": base_digest,
               "reviewedManifestImages": len(reviewed_names), "reviewedManifestBytes": reviewed_bytes,
               "verifiedPublicImages": len(manifest["files"]),
               "verifiedBytes": sum(f["bytes"] for f in manifest["files"]),
               "candidateImages": len(candidate["files"]), "candidateBytes": candidate_bytes,
               "bucketLimitUpperBoundBytes": MAX_CONSOLE_BUCKET, "redirectsActivated": False,
               "sourceDeletion": False, "billingVerified": False}
    (output_dir / "public-media-copy-summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary), flush=True)

if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Never log IAM tokens, source data, request bodies or raw cloud errors.
        print("Public media pilot stopped: " + (str(error) if isinstance(error, TrialError) else type(error).__name__)
              + ". No source deletion or automatic retries; inspect if a copy was attempted.", file=sys.stderr)
        sys.exit(1)
