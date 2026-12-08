"""Publish the validated live storefront snapshot, without touching checkout or IAM."""
import datetime
import hashlib
import json
import urllib.error
import urllib.request

FOLDER = "b1ga2ubagm7oghmjb5i1"
BUCKET = "hvostmarket-reserve-catalog-b1ga2ubagm7oghmjb5i1"
META = "https://storage.api.cloud.yandex.net/storage/v1/buckets/" + BUCKET + "?view=VIEW_FULL"
OBJECT = "https://storage.yandexcloud.net/" + BUCKET + "/catalog.json"
LIMIT = 2 * 1024 * 1024


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def transport(method, url, token, body=None, headers=None):
    if url not in (META, OBJECT):
        raise SystemExit("Unexpected catalog endpoint")
    req = urllib.request.Request(url, data=body, method=method, headers={
        "Authorization": "Bearer " + token, **(headers or {})
    })
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=20) as r:
            raw = r.read(LIMIT + 1)
            if len(raw) > LIMIT:
                raise SystemExit("Catalog response exceeds size limit")
            return r.status, dict(r.headers.items()), raw
    except urllib.error.HTTPError as e:
        return e.code, {}, b""
    except Exception:
        raise SystemExit("Catalog transport failed; inspect before retry") from None


def stamp(raw):
    try:
        data = json.loads(raw)
        if not isinstance(data, dict) or set(data) != {"createdAt", "points", "variants"} or not data["points"] or not data["variants"]:
            raise ValueError()
        ts = datetime.datetime.fromisoformat(data["createdAt"].replace("Z", "+00:00"))
        if ts.tzinfo is None:
            raise ValueError()
        return ts
    except (ValueError, KeyError, TypeError, AttributeError):
        raise SystemExit("Invalid catalog snapshot; no overwrite") from None


def publish_catalog(iam, folder, file, request=transport, now=None):
    if folder != FOLDER or not iam:
        raise SystemExit("Unexpected catalog identity")
    raw = file.read_bytes()
    if not raw or len(raw) > LIMIT:
        raise SystemExit("Unexpected snapshot size")
    ts = stamp(raw)
    now = now or datetime.datetime.now(datetime.timezone.utc)
    if not -60 <= (now - ts).total_seconds() <= 1800:
        raise SystemExit("Snapshot is not fresh; no overwrite")
    status, _, info = request("GET", META, iam)
    if status != 200:
        raise SystemExit(f"Private catalog bucket metadata: HTTP {status}; no overwrite")
    bucket = json.loads(info)
    flags = bucket.get("anonymousAccessFlags")
    grants = (bucket.get("acl") or {}).get("grants", [])
    if (bucket.get("name") != BUCKET or bucket.get("folderId") != FOLDER
            or not isinstance(flags, dict) or any(flags.get(k, False) is not False for k in ("read", "list", "configRead"))
            or bucket.get("policy") or bucket.get("websiteSettings")
            or any(g.get("grantType") != "GRANT_TYPE_ACCOUNT" for g in grants)):
        raise SystemExit("Bucket identity or private-access checks failed; no overwrite")
    status, headers, old = request("GET", OBJECT, iam)
    if status == 404:
        condition = {"If-None-Match": "*"}
    elif status == 200:
        if stamp(old) >= ts:
            raise SystemExit("New snapshot is not newer; no overwrite")
        etag = next((v for k, v in headers.items() if k.lower() == "etag"), "")
        if not etag:
            raise SystemExit("Missing current object ETag; no overwrite")
        condition = {"If-Match": etag}
    else:
        raise SystemExit(f"Read current snapshot: HTTP {status}; no overwrite")
    status, _, _ = request("PUT", OBJECT, iam, raw, {
        "Content-Type": "application/json", "Cache-Control": "no-store",
        **condition
    })
    if status != 200:
        raise SystemExit(f"Conditional catalog upload: HTTP {status}; inspect before retry")
    status, _, confirmed = request("GET", OBJECT, iam)
    if status != 200 or hashlib.sha256(confirmed).digest() != hashlib.sha256(raw).digest():
        raise SystemExit("Catalog publication not confirmed; inspect storage before retry")
    data = json.loads(raw)
    print(f"Catalog refresh confirmed: {data['createdAt']}; {len(data['points'])} points, {len(data['variants'])} variants")
    print("No function version, payment configuration, DNS or IAM changes.")
