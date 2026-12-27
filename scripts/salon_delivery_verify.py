"""Verify live private salon photo delivery without any cloud credentials/writes.

Only public salon galleries and bounded, content-addressed signed photo
objects may be read. Never print a signed URL, raw HTTP response or key.
"""
import datetime as dt
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse as u
import urllib.request as req
from pathlib import Path
from cloud_media_auth import TrialError, require
from public_media_pilot import (FOLDER, SALONS, LOCAL_PREFIXES, MAX_FILE,
                                NoRedirect, check_source_health, transport,
                                SALON_DETAIL, POINT_ID, valid_webp)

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



# One bounded gallery-wide check, no extra runtime endpoint or credential.
MAX_GALLERY_DETAILS = 12
MAX_GALLERY_FILES = 40
MAX_GALLERY_BYTES = 10 * 1024 * 1024


def entry_for_link(point, local, link, reviewed, now):
    if not isinstance(local, str) or not isinstance(link, str):
        return None, False
    prefix = next((p for p in LOCAL_PREFIXES if local.startswith(p)), None)
    if prefix is None:
        return None, False
    name = local[len(prefix):]
    m = NAME.fullmatch(name)
    if not m or m.group(1) != point:
        return None, False
    entry = reviewed.get(name)
    if entry is not None:
        return (entry, False) if signed_link_valid(link, entry, now) else (None, False)
    # New photos may not be in the original manifest. Only the exact
    # published point's own canonical local reference and a validated
    # signed content-addressed URL may be inspected. This checks delivery
    # and the object hash, not the original local bytes/length independently.
    try:
        p = u.urlsplit(link)
        pattern = "/" + re.escape(BUCKET) + r"/salon/([a-f0-9]{64})/" + re.escape(name)
        match = re.fullmatch(pattern, p.path)
        if not match:
            return None, False
        candidate = {"name": name, "sha256": match.group(1), "bytes": MAX_FILE}
        return (candidate, True) if signed_link_valid(link, candidate, now) else (None, False)
    except (ValueError, TypeError):
        return None, False


def verify_galleries(manifest, *, source=transport, read=object_read,
                     clock=lambda: dt.datetime.now(dt.timezone.utc), pause=time.sleep):
    report = {"status": "unconfirmed", "publishedSalons": 0, "galleryReferences": 0,
              "galleriesRead": 0, "advertisedPhotos": 0, "verifiedReviewedPhotos": 0,
              "verifiedRuntimePhotos": 0, "verifiedBytes": 0, "missingLinks": 0,
              "invalidLinks": 0, "failedPhotos": 0, "limited": False,
              "missingReviewedPhotos": None, "remainingPhotos": None,
              "healthRetries": 0, "healthBlockReason": None, "phase": "manifest",
              "readOnly": True, "cloudWrites": 0,
              "sourceDeletion": False, "uploadsVerified": False}
    checked_names = set()
    verified_names = set()
    seen_points = set()
    attempted = 0
    reserved_bytes = 0
    reviewed = None
    directory_known = False

    def health_gate():
        report["phase"] = "source_health"
        while True:
            try:
                check_source_health(source)
                return True
            except Exception as error:
                # Only a single repeat of the existing readiness gate in the
                # CI runner, never a retry of an image request or a weaker
                # latency/age threshold. Do not log arbitrary exception text.
                if report["healthRetries"] == 0:
                    report["healthRetries"] = 1
                    pause(5)
                    continue
                reasons = {
                    "Amvera readiness is degraded; do not copy": "readiness_degraded",
                    "Amvera storage is not verified healthy": "storage_unhealthy",
                    "Readiness result is stale": "probe_stale",
                    "Amvera storage is slow": "probe_slow",
                }
                report["healthBlockReason"] = (reasons.get(str(error), "health_unconfirmed")
                                               if isinstance(error, TrialError) else "health_unconfirmed")
                return False

    try:
        reviewed = reviewed_files(manifest)
        if not health_gate():
            report["status"] = "source_health_blocked"
            return report
        report["phase"] = "directory"
        status, _, raw = source("GET", SALONS, limit=512 * 1024)
        require(status == 200, "Salon directory unavailable")
        data = json.loads(raw)
        rows = data.get("salons") if isinstance(data, dict) else None
        require(isinstance(rows, list) and len(rows) <= 1000, "Invalid salon directory")
        report["publishedSalons"] = len(rows)
        galleries = []
        for row in rows:
            require(isinstance(row, dict) and isinstance(row.get("id"), str)
                    and POINT_ID.fullmatch(row["id"]) and row["id"] not in seen_points
                    and type(row.get("photo_count")) is int and 0 <= row["photo_count"] <= 8,
                    "Invalid published gallery summary")
            seen_points.add(row["id"])
            report["galleryReferences"] += row["photo_count"]
            if row["photo_count"]:
                galleries.append(row)
        directory_known = True
        if len(galleries) > MAX_GALLERY_DETAILS:
            report["limited"] = True
        for index, row in enumerate(galleries[:MAX_GALLERY_DETAILS]):
            if index and index % 4 == 0 and not health_gate():
                report["status"] = "source_health_blocked"
                return report
            report["phase"] = "gallery_detail"
            point = row["id"]
            code, headers, raw = source("GET", SALON_DETAIL + point, limit=64 * 1024)
            if code != 200:
                report["missingLinks"] += row["photo_count"]
                continue
            data = json.loads(raw)
            salon = data.get("salon") if isinstance(data, dict) else None
            photos = salon.get("salon_photo_urls") if isinstance(salon, dict) else None
            links = salon.get("salon_photo_delivery_urls") if isinstance(salon, dict) else None
            if not (isinstance(salon, dict) and salon.get("id") == point
                    and isinstance(photos, list) and len(photos) == row["photo_count"]
                    and all(isinstance(p, str) and p for p in photos)
                    and len(set(photos)) == len(photos) and photos[0] == row.get("salon_photo_url")):
                report["missingLinks"] += row["photo_count"]
                continue
            report["galleriesRead"] += 1
            if not isinstance(links, list) or len(links) != len(photos):
                report["missingLinks"] += len(photos)
                continue
            no_store = "no-store" in {x.strip().lower() for x in headers.get("cache-control", "").split(",")}
            for local, link in zip(photos, links):
                if not link:
                    report["missingLinks"] += 1
                    continue
                report["advertisedPhotos"] += 1
                entry, runtime = entry_for_link(point, local, link, reviewed, clock())
                if not no_store or not entry or entry["name"] in checked_names:
                    report["invalidLinks"] += 1
                    continue
                if attempted >= MAX_GALLERY_FILES or reserved_bytes + entry["bytes"] > MAX_GALLERY_BYTES:
                    report["limited"] = True
                    continue
                checked_names.add(entry["name"])
                attempted += 1
                reserved_bytes += entry["bytes"]
                try:
                    report["phase"] = "object_read"
                    code, _, _ = read("HEAD", BASE + object_path(entry), entry, clock())
                    require(code in (401, 403, 404), "Anonymous object access not denied")
                    code, hdr, body = read("GET", link, entry, clock())
                    require(code == 200 and hdr.get("content-type", "").split(";")[0].strip().lower() == "image/webp"
                            and 12 <= len(body) <= entry["bytes"]
                            and (runtime or len(body) == entry["bytes"])
                            and valid_webp(body)
                            and hashlib.sha256(body).hexdigest() == entry["sha256"],
                            "Gallery object verification failed")
                    report["verifiedRuntimePhotos" if runtime else "verifiedReviewedPhotos"] += 1
                    verified_names.add(entry["name"])
                    report["verifiedBytes"] += len(body)
                except Exception:
                    report["failedPhotos"] += 1
        report["missingReviewedPhotos"] = len(reviewed) - len(set(reviewed).intersection(verified_names))
        verified = report["verifiedReviewedPhotos"] + report["verifiedRuntimePhotos"]
        report["phase"] = "finished"
        if report["invalidLinks"] or report["failedPhotos"]:
            report["status"] = "unconfirmed"
        elif not report["advertisedPhotos"]:
            report["status"] = "not_advertised"
        elif (verified == report["galleryReferences"] and not report["limited"]
              and not report["missingLinks"] and not report["missingReviewedPhotos"]):
            report["status"] = "verified_all"
        else:
            report["status"] = "partial"
    except Exception:
        report["status"] = "source_or_manifest_unavailable"
    finally:
        if reviewed is not None:
            report["missingReviewedPhotos"] = len(reviewed) - len(set(reviewed).intersection(verified_names))
        if directory_known:
            report["remainingPhotos"] = max(0, report["galleryReferences"] - len(verified_names))
    return report


def main():
    try:
        path = Path(__file__).resolve().parents[1] / "server" / "salon-media-manifest.json"
        report = verify_galleries(json.loads(path.read_text(encoding="utf-8")))
    except Exception:
        report = {"status": "source_or_manifest_unavailable", "readOnly": True,
                  "uploadsVerified": False, "cloudWrites": 0}
    print(json.dumps(report), flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
            summary.write("## Private salon delivery (bounded gallery-wide audit)\n\n")
            summary.write("Status: **" + report["status"] + "**. ")
            summary.write("Previously reviewed photos verified: " + str(report.get("verifiedReviewedPhotos", 0)) +
                          "; new runtime photo objects verified: " + str(report.get("verifiedRuntimePhotos", 0)) +
                          ". Runtime upload route not independently tested. No cloud writes.\n")
            if report.get("healthBlockReason"):
                summary.write("Stopped by unchanged source-health gate: " + report["healthBlockReason"] +
                              ". Remaining current photos: " + str(report.get("remainingPhotos")) + ".\n")
    # Not yet configured is an expected rollout state, not a payment outage.
    return 0 if report["status"] in ("verified_all", "partial", "not_advertised") else 1


if __name__ == "__main__":
    sys.exit(main())
