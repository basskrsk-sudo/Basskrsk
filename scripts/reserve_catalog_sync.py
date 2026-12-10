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
BUCKET_LIST = "https://storage.yandexcloud.net/" + BUCKET + "?list-type=2&max-keys=1"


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


def bucket_privacy_issue(bucket):
    """Check the exact bucket's documented full metadata, including omitted proto defaults."""
    if not isinstance(bucket,dict) or bucket.get("name")!=BUCKET or bucket.get("folderId")!=FOLDER:
        return "identity"
    # The REST API can omit an entire default-valued message. False is the
    # documented default for each anonymous permission, not an access grant.
    flags=bucket.get("anonymousAccessFlags",{})
    if not isinstance(flags,dict) or set(flags)-{"read","list","configRead"} or any(flags.get(k,False) is not False for k in ("read","list","configRead")):
        return "anonymous_flags"
    if bucket.get("policy") not in (None,{},"","{}"):
        return "policy"
    website=bucket.get("websiteSettings")
    if website is not None:
        if not isinstance(website,dict) or set(website)-{"index","error","redirectAllRequests","routingRules"}:
            return "website"
        if website.get("index") not in (None,"") or website.get("error") not in (None,"") or website.get("redirectAllRequests") not in (None,{}) or website.get("routingRules") not in (None,[]):
            return "website"
    acl=bucket.get("acl",{})
    if not isinstance(acl,dict) or set(acl)-{"grants"}:
        return "acl"
    grants=acl.get("grants",[])
    if not isinstance(grants,list) or any(not isinstance(g,dict) or g.get("grantType")!="GRANT_TYPE_ACCOUNT" for g in grants):
        return "acl"
    return None


def anonymous_status(method,url):
    # No IAM token, cookies, redirect, body consumption or raw response logs.
    if (method,url) not in (("GET",BUCKET_LIST),("HEAD",OBJECT)):
        raise SystemExit("Unexpected anonymous catalog probe")
    request=urllib.request.Request(url,method=method,headers={"Cache-Control":"no-cache"})
    try:
        with urllib.request.build_opener(NoRedirect()).open(request,timeout=12) as result:
            return result.status
    except urllib.error.HTTPError as error:
        return error.code
    except Exception:
        raise SystemExit("Anonymous catalog access probe unavailable") from None


def require_anonymous_denied(probe):
    listing=probe("GET",BUCKET_LIST)
    head=probe("HEAD",OBJECT)
    if listing not in (401,403) or head not in (401,403,404):
        raise SystemExit("Anonymous catalog access not confirmed denied: list="+str(listing)+", object="+str(head))
    print("Anonymous catalog access denied: list="+str(listing)+", object="+str(head),flush=True)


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


def publish_catalog(iam, folder, file, request=transport, now=None, anonymous=anonymous_status):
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
    issue=bucket_privacy_issue(bucket)
    if issue:
        raise SystemExit("Catalog metadata privacy check failed: "+issue+"; no overwrite")
    require_anonymous_denied(anonymous)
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
    require_anonymous_denied(anonymous)
    data = json.loads(raw)
    print(f"Catalog refresh confirmed: {data['createdAt']}; {len(data['points'])} points, {len(data['variants'])} variants")
    print("No function version, payment configuration, DNS or IAM changes.")
