import datetime as dt
import hashlib
import json
import unittest
import urllib.parse as u
from salon_delivery_verify import (BASE, BUCKET, MAX_SAMPLES, object_path,
                                   signed_link_valid, verify, verify_galleries,
                                   MAX_GALLERY_FILES, MAX_GALLERY_DETAILS)
from public_media_pilot import HEALTH, SALONS, SALON_DETAIL

NOW = dt.datetime(2026, 12, 27, 12, 0, 0, tzinfo=dt.timezone.utc)
RAW = b"RIFF" + (8).to_bytes(4, "little") + b"WEBPdata"
SHA = hashlib.sha256(RAW).hexdigest()


def entry(i):
    return {"name": "salon-point-" + str(i) + "-" + "a"*16 + ".webp",
            "sha256": SHA, "bytes": len(RAW)}


def link(e, **overrides):
    query = {"X-Amz-Algorithm": "AWS4-HMAC-SHA256",
             "X-Amz-Credential": "TESTACCESSKEY123456/20261227/ru-central1/s3/aws4_request",
             "X-Amz-Date": "20261227T120000Z", "X-Amz-Expires": "120",
             "X-Amz-SignedHeaders": "host", "X-Amz-Signature": "b"*64}
    return BASE + object_path(e) + "?" + u.urlencode({**query, **overrides})


def fixture(count=5, signed=True, cache="private, no-store"):
    entries = [entry(i) for i in range(count)]
    rows = [{"id": "point-" + str(i), "salon_photo_url": "/images/uploads/" + e["name"],
             **({"salon_photo_delivery_url": link(e)} if signed else {})}
            for i, e in enumerate(entries)]
    calls = []

    def source(method, target, **kw):
        assert method == "GET"
        if target == HEALTH:
            data = {"status": "ok", "checks": {"database": "ok", "storage": "ok"},
                    "sqlite_probe_timed_out": False, "storage_probe_timed_out": False,
                    "sqlite_probe_age_ms": 100, "storage_probe_age_ms": 100,
                    "probe_sqlite_ms": 10, "probe_storage_ms": 10}
        else:
            assert target == SALONS
            data = {"salons": rows}
        return 200, {"cache-control": cache}, json.dumps(data).encode()

    def read(method, url, e, now):
        calls.append((method, url))
        if method == "HEAD":
            assert url == BASE + object_path(e)
            return 403, {}, b""
        assert method == "GET" and signed_link_valid(url, e, now)
        return 200, {"content-type": "image/webp"}, RAW

    return {"version": 1, "bucket": BUCKET, "files": entries}, rows, calls, source, read


class DeliveryTests(unittest.TestCase):
    def test_exact_signed_get_and_expiry(self):
        e = entry(0)
        self.assertTrue(signed_link_valid(link(e), e, NOW))
        for invalid in [link(e).replace(BASE, "https://evil.invalid"),
                        link(e).replace(SHA, "c"*64),
                        link(e, **{"X-Amz-Expires": "600"}),
                        link(e, **{"X-Amz-Date": "20261227T110000Z"}),
                        link(e) + "&extra=secret", link(e) + "#fragment"]:
            self.assertFalse(signed_link_valid(invalid, e, NOW))
        self.assertFalse(signed_link_valid(link(e), e, NOW + dt.timedelta(seconds=120)))

    def test_read_only_sample_and_no_secrets_in_report(self):
        manifest, rows, calls, source, read = fixture()
        result = verify(manifest, source=source, read=read, clock=lambda: NOW)
        self.assertEqual(result["status"], "verified_sample")
        self.assertEqual(result["reviewedAdvertisedCovers"], len(rows))
        self.assertEqual(result["verifiedCovers"], MAX_SAMPLES)
        self.assertEqual([x[0] for x in calls], ["HEAD", "GET"] * MAX_SAMPLES)
        self.assertFalse(result["uploadsVerified"])
        text = json.dumps(result)
        for private in ["TESTACCESSKEY", "X-Amz-Signature", "point-0", SHA]:
            self.assertNotIn(private, text)

    def test_disabled_unknown_cross_point_and_unstored_links_never_download(self):
        manifest, rows, calls, source, read = fixture(1, signed=False)
        self.assertEqual(verify(manifest, source=source, read=read, clock=lambda: NOW)["status"],
                         "not_advertised")
        rows[0]["salon_photo_delivery_url"] = link(entry(0))
        rows[0]["id"] = "different-point"
        self.assertEqual(verify(manifest, source=source, read=read, clock=lambda: NOW)["status"],
                         "no_reviewed_samples")
        self.assertEqual(calls, [])
        manifest, rows, calls, source, read = fixture(1, cache="public")
        self.assertEqual(verify(manifest, source=source, read=read, clock=lambda: NOW)["invalidLinks"], 1)
        self.assertEqual(calls, [])

    def test_public_access_bad_bytes_and_transport_failure_not_confirmed(self):
        manifest, rows, calls, source, read = fixture(1)
        def public(*args):
            return 200, {}, b""
        self.assertEqual(verify(manifest, source=source, read=public, clock=lambda: NOW)["failedCovers"], 1)
        def bad(method, *args):
            if method == "HEAD":
                return 403, {}, b""
            return 200, {"content-type": "image/webp"}, b"not the verified image"
        self.assertEqual(verify(manifest, source=source, read=bad, clock=lambda: NOW)["status"],
                         "unconfirmed")
        def unavailable(*args, **kw):
            raise ValueError("must never appear in report")
        result = verify(manifest, source=unavailable, read=read, clock=lambda: NOW)
        self.assertEqual(result["status"], "source_or_manifest_unavailable")
        self.assertNotIn("must never", json.dumps(result))


class GalleryDeliveryTests(unittest.TestCase):
    def fixture_gallery(self, count=3, *, runtime=False):
        # A real, small static WebP, not a synthetic RIFF header.
        import base64
        raw = base64.b64decode("UklGRjYAAABXRUJQVlA4ICoAAACwAQCdASoCAAIAAQAeJaACdLoABQIAAP7Lt//PzP90/zv16/Fb6gZpAAA=")
        digest = hashlib.sha256(raw).hexdigest()
        entries = [{"name": "salon-point-0-" + f"{i:016x}" + ".webp",
                    "sha256": digest, "bytes": len(raw)} for i in range(count)]
        photos = ["/images/uploads/" + e["name"] for e in entries]
        row = {"id": "point-0", "salon_photo_url": photos[0], "photo_count": count}
        detail = {**row, "salon_photo_urls": photos, "salon_photo_delivery_urls": [link(e) for e in entries]}
        calls = []
        def source(method, target, **kw):
            if target == HEALTH:
                return fixture()[3](method, target, **kw)
            assert method == "GET"
            if target == SALONS:
                data = {"salons": [row]}
            elif target == SALON_DETAIL + "point-0":
                data = {"salon": detail}
            else:
                raise AssertionError("Unexpected source")
            return 200, {"cache-control": "private, no-store"}, json.dumps(data).encode()
        def read(method, url, e, now):
            calls.append(method)
            if method == "HEAD":
                self.assertEqual(url, BASE + object_path(e))
                return 403, {}, b""
            self.assertTrue(signed_link_valid(url, e, now))
            return 200, {"content-type": "image/webp"}, raw
        manifest = {"version": 1, "bucket": BUCKET, "files": entries[:-1] if runtime else entries}
        return manifest, detail, source, read, calls

    def test_entire_gallery_and_new_runtime_object(self):
        manifest, detail, source, read, calls = self.fixture_gallery(5, runtime=True)
        result = verify_galleries(manifest, source=source, read=read, clock=lambda: NOW)
        self.assertEqual(result["status"], "verified_all")
        self.assertEqual(result["verifiedReviewedPhotos"], 4)
        self.assertEqual(result["verifiedRuntimePhotos"], 1)
        self.assertEqual(calls, ["HEAD", "GET"] * 5)
        self.assertFalse(result["uploadsVerified"])
        self.assertNotIn("X-Amz-", json.dumps(result))

    def test_missing_and_foreign_links_never_download(self):
        manifest, detail, source, read, calls = self.fixture_gallery(3)
        detail["salon_photo_delivery_urls"][0] = None
        detail["salon_photo_delivery_urls"][1] = detail["salon_photo_delivery_urls"][1].replace(BASE, "https://evil.invalid")
        result = verify_galleries(manifest, source=source, read=read, clock=lambda: NOW)
        self.assertEqual(result["status"], "unconfirmed")
        self.assertEqual(result["missingLinks"], 1)
        self.assertEqual(result["invalidLinks"], 1)
        self.assertEqual(calls, ["HEAD", "GET"])

    def test_bad_bytes_or_public_read_not_verified(self):
        manifest, detail, source, read, calls = self.fixture_gallery(2)
        def exposed(method, *args):
            return 200, {}, b""
        self.assertEqual(verify_galleries(manifest, source=source, read=exposed, clock=lambda: NOW)["failedPhotos"], 2)

    def test_gallery_count_mismatch_not_confirmed(self):
        manifest, detail, source, read, calls = self.fixture_gallery(2)
        detail["salon_photo_urls"].pop()
        result = verify_galleries(manifest, source=source, read=read, clock=lambda: NOW)
        self.assertEqual(result["missingLinks"], 2)
        self.assertEqual(calls, [])

class HealthProgressTests(unittest.TestCase):
    def run_audit(self, recover):
        import base64
        raw = base64.b64decode("UklGRjYAAABXRUJQVlA4ICoAAACwAQCdASoCAAIAAQAeJaACdLoABQIAAP7Lt//PzP90/zv16/Fb6gZpAAA=")
        digest = hashlib.sha256(raw).hexdigest()
        entries = [{"name": "salon-point-" + str(i) + "-" + "a"*16 + ".webp",
                    "sha256": digest, "bytes": len(raw)} for i in range(5)]
        details, rows, calls, pauses = {}, [], [], []
        for i, e in enumerate(entries):
            row = {"id": "point-" + str(i), "salon_photo_url": "/images/uploads/" + e["name"], "photo_count": 1}
            rows.append(row)
            details[SALON_DETAIL + row["id"]] = {**row, "salon_photo_urls": [row["salon_photo_url"]],
                                                "salon_photo_delivery_urls": [link(e)]}
        checks = 0
        def source(method, target, **kw):
            nonlocal checks
            assert method == "GET"
            if target == HEALTH:
                checks += 1
                if checks == 2 or (checks > 2 and not recover):
                    return 503, {}, b""
                return fixture()[3](method, target, **kw)
            calls.append(target)
            data = {"salons": rows} if target == SALONS else {"salon": details[target]}
            return 200, {"cache-control": "private, no-store"}, json.dumps(data).encode()
        def read(method, url, e, now):
            if method == "HEAD":
                return 403, {}, b""
            return 200, {"content-type": "image/webp"}, raw
        report = verify_galleries({"version": 1, "bucket": BUCKET, "files": entries},
                                  source=source, read=read, clock=lambda: NOW, pause=pauses.append)
        return report, checks, calls, pauses

    def test_unhealthy_source_stops_with_accurate_partial_progress(self):
        report, checks, calls, pauses = self.run_audit(False)
        self.assertEqual(report["status"], "source_health_blocked")
        self.assertEqual(report["verifiedReviewedPhotos"], 4)
        self.assertEqual(report["missingReviewedPhotos"], 1)
        self.assertEqual(report["remainingPhotos"], 1)
        self.assertEqual(report["healthBlockReason"], "readiness_degraded")
        self.assertEqual(checks, 3)
        self.assertEqual(pauses, [5])
        self.assertNotIn(SALON_DETAIL + "point-4", calls)

    def test_single_successful_recheck_continues_without_weakening_gate(self):
        report, checks, calls, pauses = self.run_audit(True)
        self.assertEqual(report["status"], "verified_all")
        self.assertEqual(report["verifiedReviewedPhotos"], 5)
        self.assertEqual(report["remainingPhotos"], 0)
        self.assertEqual(checks, 3)
        self.assertEqual(pauses, [5])
        self.assertIn(SALON_DETAIL + "point-4", calls)

if __name__ == "__main__":
    unittest.main()
