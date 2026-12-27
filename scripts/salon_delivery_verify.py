"""Verify live private salon photo delivery without any cloud credentials/writes.

Only the public salon directory and up to three immutable, previously verified
cover objects may be read. Never print a signed URL, raw HTTP response or key.
"""
import datetime as dt
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.parse as u
import urllib.request as req
from pathlib import Path
from cloud_media_auth import TrialError, require
from public_media_pilot import (FOLDER, SALONS, LOCAL_PREFIXES, MAX_FILE,
                                NoRedirect, check_source_health, transport)

BUCKET = "hvostmarket-private-salon-media-" + FOLDER
HOST = "storage.yandexcloud.net"
BASE = "https://" + HOST
NAME = re.compile(r"salon-([A-Za-z0-9_-]{1,40})-[a-f0-9]{16}\.webp")
SHA = re.compile(r"[a-f0-9]{64}")
MAX_SAMPLES = 3
TTL = 120
QUERY_KEYS = {"X-Amz-Algorithm", "X-Amz-Credential", "X-Amz-Date",
              "X-Amz-Expires", "X-Amz-SignedHeaders", "X-Amz-Signature"}


def reviewed_files(manifest):
    require(isinstance(manifest, dict) and set(manifest) == {"version", "bucket", "files"}
            and manifest["version"] == 1 and manifest["bucket"] == BUCKET
            and isinstance(manifest["files"], list) and len(manifest["files"]) <= 300,
            "Invalid salon manifest")
    files = {}
    total = 0
    for f in manifest["files"]:
        require(isinstance(f, dict) and set(f) == {"name", "sha256", "bytes"}
                and isinstance(f["name"], str) and NAME.fullmatch(f["name"])
                and isinstance(f["sha256"], str) and SHA.fullmatch(f["sha256"])
                and type(f["bytes"]) is int and 12 <= f["bytes"] <= MAX_FILE
                and f["name"] not in files, "Invalid salon entry")
        files[f["name"]] = f
        total += f["bytes"]
    require(total <= 32 * 1024 * 1024, "Invalid salon manifest size")
    return files


def object_path(entry):
    return "/" + BUCKET + "/salon/" + entry["sha256"] + "/" + entry["name"]


def known_cover(row, files):
    if not isinstance(row, dict):
        return None
    local = row.get("salon_photo_url")
    point = row.get("id")
    if not isinstance(local, str) or not isinstance(point, str):
        return None
    prefix = next((p for p in LOCAL_PREFIXES if local.startswith(p)), None)
    if prefix is None:
        return None
    name = local[len(prefix):]
    m = NAME.fullmatch(name)
    return files.get(name) if m and m.group(1) == point else None


def signed_link_valid(link, entry, now):
    if not isinstance(link, str) or len(link) > 4096 or any(ord(c) < 33 or ord(c) > 126 for c in link):
        return False
    try:
        p = u.urlsplit(link)
        if p.scheme != "https" or p.netloc != HOST or p.fragment or p.path != object_path(entry):
            return False
        pairs = u.parse_qsl(p.query, strict_parsing=True, keep_blank_values=True, max_num_fields=7)
        q = dict(pairs)
        if len(pairs) != len(q) or set(q) not in (QUERY_KEYS, QUERY_KEYS | {'X-Amz-Security-Token'}):
            return False
        if 'X-Amz-Security-Token' in q and not re.fullmatch(r'[A-Za-z0-9._~+/=-]{16,1500}', q['X-Amz-Security-Token']):
            return False
        stamp = q["X-Amz-Date"]
        if not re.fullmatch(r"\d{8}T\d{6}Z", stamp):
            return False
        issued = dt.datetime.strptime(stamp, "%Y%m%dT%H%M%SZ").replace(tzinfo=dt.timezone.utc)
        age = (now - issued).total_seconds()
        return (q["X-Amz-Algorithm"] == "AWS4-HMAC-SHA256"
                and q["X-Amz-Expires"] == str(TTL) and q["X-Amz-SignedHeaders"] == "host"
                and SHA.fullmatch(q["X-Amz-Signature"]) is not None
                and re.fullmatch(r"[A-Za-z0-9_-]{12,128}/" + stamp[:8] +
                                 r"/ru-central1/s3/aws4_request", q["X-Amz-Credential"]) is not None
                and -10 <= age < TTL)
    except (ValueError, TypeError, OverflowError):
        return False


def object_read(method, url, entry, now):
    # Reject everything except an unadorned HEAD or the exact signed GET for
    # an already-reviewed object. No redirects, cookies or referrers.
    allowed = (method == "HEAD" and url == BASE + object_path(entry)) or (
        method == "GET" and signed_link_valid(url, entry, now))
    require(allowed, "Unexpected salon delivery request")
    try:
        request = req.Request(url, method=method, headers={"Accept-Encoding": "identity",
                                                           "Cache-Control": "no-store"})
        with req.build_opener(NoRedirect()).open(request, timeout=6) as response:
            raw = b"" if method == "HEAD" else response.read(entry["bytes"] + 1)
            require(len(raw) <= entry["bytes"], "Salon delivery response too large")
            return response.status, {k.lower(): v for k, v in response.headers.items()}, raw
    except urllib.error.HTTPError as error:
        return error.code, {}, b""
    except Exception:
        raise TrialError("Salon delivery transport unconfirmed") from None


def verify(manifest, *, source=transport, read=object_read,
           clock=lambda: dt.datetime.now(dt.timezone.utc)):
    report = {"status": "unconfirmed", "publishedSalons": 0, "reviewedCovers": 0,
              "advertisedCovers": 0, "reviewedAdvertisedCovers": 0, "invalidLinks": 0,
              "sampledCovers": 0, "verifiedCovers": 0, "failedCovers": 0,
              "maxSamples": MAX_SAMPLES, "readOnly": True, "uploadsVerified": False,
              "cloudWrites": 0, "sourceDeletion": False}
    try:
        files = reviewed_files(manifest)
        check_source_health(source)
        status, headers, raw = source("GET", SALONS, limit=512 * 1024)
        require(status == 200, "Salon directory unavailable")
        data = json.loads(raw)
        rows = data.get("salons") if isinstance(data, dict) else None
        require(isinstance(rows, list) and len(rows) <= 1000 and
                all(isinstance(r, dict) for r in rows), "Invalid salon directory")
        report["publishedSalons"] = len(rows)
        no_store = "no-store" in {x.strip().lower() for x in headers.get("cache-control", "").split(",")}
        samples = {}
        for row in rows:
            entry = known_cover(row, files)
            link = row.get("salon_photo_delivery_url")
            if entry:
                report["reviewedCovers"] += 1
            if not link:
                continue
            report["advertisedCovers"] += 1
            if not entry:
                continue  # never fetch or trust a new object not in the reviewed manifest
            report["reviewedAdvertisedCovers"] += 1
            if not no_store or not signed_link_valid(link, entry, clock()):
                report["invalidLinks"] += 1
                continue
            samples.setdefault(entry["name"], (entry, link))
        for entry, link in list(samples.values())[:MAX_SAMPLES]:
            report["sampledCovers"] += 1
            try:
                status, _, _ = read("HEAD", BASE + object_path(entry), entry, clock())
                require(status in (401, 403, 404), "Anonymous object access not denied")
                status, hdr, body = read("GET", link, entry, clock())
                require(status == 200 and hdr.get("content-type", "").split(";")[0].strip().lower() == "image/webp"
                        and len(body) == entry["bytes"]
                        and hashlib.sha256(body).hexdigest() == entry["sha256"],
                        "Signed GET integrity unconfirmed")
                report["verifiedCovers"] += 1
            except Exception:
                report["failedCovers"] += 1
        if report["invalidLinks"] or report["failedCovers"]:
            report["status"] = "unconfirmed"
        elif report["verifiedCovers"]:
            report["status"] = "verified_sample"
        elif report["advertisedCovers"]:
            report["status"] = "no_reviewed_samples"
        else:
            report["status"] = "not_advertised"
    except Exception:
        report["status"] = "source_or_manifest_unavailable"
    return report


def main():
    try:
        path = Path(__file__).resolve().parents[1] / "server" / "salon-media-manifest.json"
        report = verify(json.loads(path.read_text(encoding="utf-8")))
    except Exception:
        report = {"status": "source_or_manifest_unavailable", "readOnly": True,
                  "uploadsVerified": False, "cloudWrites": 0}
    print(json.dumps(report), flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
            summary.write("## Private salon delivery (read-only sample)\n\n")
            summary.write("Status: **" + report["status"] + "**. ")
            summary.write("Verified covers: " + str(report.get("verifiedCovers", 0)) +
                          ". Runtime uploads not tested. No cloud writes.\n")
    # Not yet configured is an expected rollout state, not a payment outage.
    return 0 if report["status"] in ("verified_sample", "not_advertised", "no_reviewed_samples") else 1


if __name__ == "__main__":
    sys.exit(main())
