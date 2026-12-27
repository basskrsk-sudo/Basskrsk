"""Explicit one-shot private staging of already published salon WebP photos.

No local writes on Amvera, no public object ACL, no runtime changes or deletes.
A verified private backup is not a switch to cloud delivery.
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
from cloud_media_auth import (CloudHTTPError, TrialError, auth, inherited_scopes,
                              request, require, run_identity, wait)
from public_media_pilot import (FOLDER, META_ROOT, ORIGIN, MAX_FILE,
                                check_source_health, audit_published_salons,
                                valid_webp, transport as public_read,
                                inactive_website, inactive_logging)

BUCKET = "hvostmarket-private-salon-media-" + FOLDER
META = META_ROOT + "/" + BUCKET + "?view=VIEW_FULL"
BASE = "https://storage.yandexcloud.net/" + BUCKET
LIST = BASE + "?list-type=2&max-keys=1"
NAME = re.compile(r"salon-[A-Za-z0-9_-]{1,40}-[a-f0-9]{16}\.webp")
OBJECT = re.compile(r"/salon/[a-f0-9]{64}/salon-[A-Za-z0-9_-]{1,40}-[a-f0-9]{16}\.webp")
MAX_FILES = 30
MAX_BATCH = 10 * 1024 * 1024
MAX_BUCKET = 32 * 1024 * 1024
TAGS = {"project": "hvostmarket", "purpose": "private-salon-media"}
CONFIRM = "HM_SALON_MEDIA_STAGE_CONFIRMED"


def approved(env):
    require(env.get(CONFIRM) == "true" and all(env.get(k) == "false" for k in (
        "HM_PUBLIC_MEDIA_CONFIRMED", "HM_PUBLIC_MEDIA_AUDIT_CONFIRMED",
        "HM_SETTLEMENT_PDF_DEPLOY_CONFIRMED")), "Select only the private salon stage after verifying free allowance")
    run_identity(env, confirmation=CONFIRM)


def verify_private_bucket(bucket):
    flags = bucket.get("anonymousAccessFlags", {})
    acl = bucket.get("acl", {})
    tags = bucket.get("tags", [])
    size = str(bucket.get("maxSize", ""))
    require(bucket.get("name") == BUCKET and bucket.get("folderId") == FOLDER
            and bucket.get("defaultStorageClass") == "STANDARD"
            and re.fullmatch(r"[1-9][0-9]{0,9}", size) is not None
            and 30 * 1024 * 1024 <= int(size) <= 33 * 1024 * 1024,
            "Private salon bucket identity or size cap not verified")
    require(isinstance(flags, dict) and not set(flags) - {"read", "list", "configRead"}
            and all(flags.get(k, False) is False for k in ("read", "list", "configRead"))
            and bucket.get("policy") in (None, {}, "", "{}")
            and isinstance(acl, dict) and not set(acl) - {"grants"}
            and isinstance(acl.get("grants", []), list)
            and all(isinstance(g, dict) and g.get("grantType") == "GRANT_TYPE_ACCOUNT"
                    for g in acl.get("grants", [])),
            "Private salon bucket access not verified")
    require(isinstance(tags, list) and all(isinstance(t, dict) and set(t) == {"key", "value"}
            and isinstance(t["key"], str) and isinstance(t["value"], str) for t in tags)
            and len({t["key"] for t in tags}) == len(tags)
            and {t["key"]: t["value"] for t in tags if not t["key"].startswith("aws:")} == TAGS
            and bucket.get("versioning", "VERSIONING_DISABLED") == "VERSIONING_DISABLED"
            and inactive_website(bucket.get("websiteSettings"))
            and inactive_logging(bucket.get("logging"))
            and bucket.get("lifecycleRules") in (None, []),
            "Private salon bucket settings not verified")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def source_url(name):
    require(isinstance(name, str) and NAME.fullmatch(name), "Invalid salon source name")
    return ORIGIN + "/images/uploads/" + name


def object_url(name, digest):
    require(isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest)
            and isinstance(name, str) and NAME.fullmatch(name), "Invalid salon object identity")
    return BASE + "/salon/" + digest + "/" + name


def transport(method, url, token=None, body=None, headers=None, limit=MAX_FILE):
    obj = url.startswith(BASE) and OBJECT.fullmatch(url.removeprefix(BASE))
    source = url.startswith(ORIGIN + "/images/uploads/") and NAME.fullmatch(
        url.removeprefix(ORIGIN + "/images/uploads/"))
    require((source and method == "GET" and not token and body is None)
            or (obj and method == "GET" and token and body is None)
            or (obj and method == "HEAD" and not token and body is None)
            or (obj and method == "PUT" and token and isinstance(body, bytes) and valid_webp(body))
            or (url == LIST and method == "GET" and not token and body is None),
            "Unexpected salon stage transport")
    hdr = {"Accept-Encoding": "identity", "Cache-Control": "no-store", **(headers or {})}
    require(not any(k.lower() in ("authorization", "cookie", "x-amz-acl") for k in hdr),
            "Unexpected salon stage headers")
    if token:
        hdr["Authorization"] = "Bearer " + token
    try:
        req = urllib.request.Request(url, data=body, method=method, headers=hdr)
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=8) as response:
            raw = b"" if method == "HEAD" else response.read(limit + 1)
            require(len(raw) <= limit, "Salon stage response too large")
            return response.status, {k.lower(): v for k, v in response.headers.items()}, raw
    except urllib.error.HTTPError as error:
        return error.code, {}, b""
    except Exception as error:
        raise TrialError("Salon stage transport failed: " + type(error).__name__) from None


def published_names(call):
    names = set()
    result = audit_published_salons(call, collect_webp=names)
    require(result["complete"], "Published salon gallery audit incomplete")
    require(len(names) <= MAX_FILES, "Published salon batch exceeds 30 images")
    return names, result


def collect(public_call, image_call):
    names, result = published_names(public_call)
    images, total = [], 0
    for i, name in enumerate(sorted(names)):
        if i and i % 5 == 0:
            check_source_health(public_call)
        status, headers, raw = image_call("GET", source_url(name), limit=MAX_FILE)
        require(status == 200 and headers.get("content-type", "").split(";")[0].lower() == "image/webp"
                and valid_webp(raw), "Published salon WebP not verified")
        total += len(raw)
        require(total <= MAX_BATCH, "Salon batch exceeds 10 MiB")
        images.append((name, raw))
    # Recheck the live published galleries before any cloud write. The
    # staged objects remain private even if a page changes during upload.
    fresh, _ = published_names(public_call)
    require(names == fresh, "Published salon gallery changed; no upload")
    return images, result


def copy_verified(images, iam, api, call):
    require(bool(images) and len(images) <= MAX_FILES
            and len({n for n, _ in images}) == len(images)
            and all(NAME.fullmatch(n) and valid_webp(raw) for n, raw in images)
            and sum(len(raw) for _, raw in images) <= MAX_BATCH, "Invalid private salon batch")
    get = lambda url: api(url, label="Read-only private salon metadata")
    inherited_scopes(get)
    try:
        bucket = get(META)
    except CloudHTTPError as error:
        require(error.status == 404, "Private salon bucket unavailable; no upload")
        created = wait(get, api(META_ROOT, {
            "name": BUCKET, "folderId": FOLDER, "defaultStorageClass": "STANDARD",
            "maxSize": str(MAX_BUCKET), "anonymousAccessFlags": {
                "read": False, "list": False, "configRead": False},
            "versioning": "VERSIONING_DISABLED",
            "tags": [{"key": k, "value": v} for k, v in TAGS.items()],
        }, label="Create only dedicated capped private salon bucket"))
        require(created.get("name") == BUCKET and created.get("folderId") == FOLDER,
                "Private salon bucket creation not confirmed")
        bucket = get(META)
    verify_private_bucket(bucket)
    require(call("GET", LIST)[0] in (401, 403), "Anonymous salon listing not denied")
    entries = []
    for name, raw in images:
        digest = hashlib.sha256(raw).hexdigest()
        url = object_url(name, digest)
        require(call("HEAD", url)[0] in (401, 403, 404), "Anonymous salon access not denied")
        status, _, _ = call("PUT", url, iam, raw, {
            "Content-Type": "image/webp", "Cache-Control": "private, no-store",
            "Content-MD5": base64.b64encode(hashlib.md5(raw).digest()).decode(),
            "If-None-Match": "*",
        })
        require(status in (200, 201, 412), "Conditional salon copy not confirmed")
        status, headers, saved = call("GET", url, iam, limit=len(raw))
        require(status == 200 and headers.get("content-type", "").split(";")[0].lower() == "image/webp"
                and len(saved) == len(raw) and hashlib.sha256(saved).hexdigest() == digest,
                "Private salon readback integrity failed")
        require(call("HEAD", url)[0] in (401, 403, 404), "Private salon object publicly accessible")
        entries.append({"name": name, "sha256": digest, "bytes": len(raw)})
    verify_private_bucket(get(META))
    return entries


def main():
    approved(os.environ)
    images, inventory = collect(public_read, transport)
    entries = []
    if images:
        check_source_health(public_read)
        iam = auth(os.environ, confirmation=CONFIRM)
        api = lambda url, data=None, **kw: request(url, iam, data, **kw)
        entries = copy_verified(images, iam, api, transport)
    report = {"version": 1, "bucket": BUCKET, "files": entries, "publishedSalons": inventory["publishedSalons"],
              "stagedImages": len(entries), "stagedBytes": sum(f["bytes"] for f in entries),
              "privateStageOnly": True, "deliveryActivated": False, "sourceDeletion": False,
              "billingVerified": False}
    (Path(os.environ["RUNNER_TEMP"]) / "salon-media-stage.json").write_text(
        json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items() if k not in ("files", "bucket")}), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("Private salon stage stopped: " + (str(error) if isinstance(error, TrialError) else type(error).__name__)
              + ". No source deletion; inspect private copies before another run.", file=sys.stderr)
        sys.exit(1)
