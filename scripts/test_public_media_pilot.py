import hashlib
import json
import unittest
from unittest.mock import patch
from cloud_media_auth import REPO, WORKFLOW, TrialError, CloudHTTPError
from public_media_pilot import (
    BUCKET, FOLDER, MAX_BUCKET, MAX_FILES, MAX_FILE, MAX_BATCH_BYTES, TAGS, BASE, META, META_ROOT, HEALTH, CATALOG, LIST,
    approved, candidate_names, collect, copy_images, object_url, source_url, verify_bucket, preflight_existing_bucket, reviewed_manifest,
    reviewed_catalog_counts, verify_reviewed_objects, approved_audit, audit_public_media, merge_verified_manifest,
    combined_reviewed_entries,
    SALONS, SALON_DETAIL, audit_published_salons, safe_audit_published_salons, transport,
)
NAMES = ["product-" + str(i)*16 + ".webp" for i in range(1, 7)]
IMAGE = b"RIFF" + (8).to_bytes(4, "little") + b"WEBPdata"
def metadata():
    return {"name": BUCKET, "folderId": FOLDER, "defaultStorageClass": "STANDARD",
            "maxSize": str(MAX_BUCKET), "anonymousAccessFlags": {"read": True},
            "tags": TAGS, "versioning": "VERSIONING_DISABLED", "acl": {}}

class Cloud:
    def __init__(self):
        self.bucket = None
        self.api_calls = []
        self.calls = []
        self.objects = {}
        self.bad_digest = self.public_list = False
        self.deny_metadata = False
    def api(self, url, data=None, **kw):
        self.api_calls.append((url, data))
        if url == META:
            if self.deny_metadata:
                raise CloudHTTPError("metadata", 403)
            if self.bucket is None:
                raise CloudHTTPError("metadata", 404)
            return self.bucket
        if url == META_ROOT:
            assert data["name"] == BUCKET and data["folderId"] == FOLDER
            assert data["maxSize"] == str(MAX_BUCKET)
            assert data["anonymousAccessFlags"] == {"read": True, "list": False, "configRead": False}
            self.bucket = metadata()
            return {"done": True, "response": self.bucket}
        raise AssertionError("Unexpected management endpoint")
    def call(self, method, url, token=None, body=None, headers=None, limit=MAX_FILE):
        self.calls.append((method, url))
        if url == LIST:
            assert token is None
            return (200 if self.public_list else 403), {}, b""
        if method == "PUT":
            assert token == "test-token" and headers["If-None-Match"] == "*"
            if url in self.objects:
                return 412, {}, b""
            self.objects[url] = body
            return 200, {}, b""
        assert method == "GET" and token is None
        return 200, {"content-type": "image/webp"}, b"bad" if self.bad_digest else self.objects[url]

class Tests(unittest.TestCase):
    def setUp(self):
        scoped = patch("public_media_pilot.inherited_scopes", return_value="verified")
        scoped.start()
        self.addCleanup(scoped.stop)

    def test_only_first_explicit_manual_main_run(self):
        env = {"GITHUB_REPOSITORY": REPO, "GITHUB_REF": "refs/heads/main", "GITHUB_WORKFLOW_REF": WORKFLOW,
               "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_RUN_ATTEMPT": "1", "GITHUB_RUN_ID": "123",
               "HM_PUBLIC_MEDIA_CONFIRMED": "true", "HM_PDF_TRIAL_CONFIRMED": "false",
               "HM_OWNER_PDF_DEPLOY_CONFIRMED": "false", "HM_OWNER_PDF_BIND_CONFIRMED": "false",
               "HM_OWNER_PDF_V2_CONFIRMED": "false"}
        approved(env)
        for k, v in [("GITHUB_RUN_ATTEMPT", "2"), ("GITHUB_REF", "refs/heads/other"),
                     ("HM_PUBLIC_MEDIA_CONFIRMED", "false"), ("HM_PDF_TRIAL_CONFIRMED", "true"),
                     ("HM_OWNER_PDF_V2_CONFIRMED", "true")]:
            with self.assertRaises(TrialError):
                approved({**env, k: v})

    def test_audit_only_requires_first_manual_main_and_exclusive_mode(self):
        env = {"GITHUB_REPOSITORY": REPO, "GITHUB_REF": "refs/heads/main", "GITHUB_WORKFLOW_REF": WORKFLOW,
               "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_RUN_ATTEMPT": "1", "GITHUB_RUN_ID": "123",
               "HM_PUBLIC_MEDIA_AUDIT_CONFIRMED": "true", "HM_PUBLIC_MEDIA_CONFIRMED": "false"}
        approved_audit(env)
        for k, v in (("GITHUB_REF", "refs/heads/other"), ("GITHUB_RUN_ATTEMPT", "2"),
                     ("HM_PUBLIC_MEDIA_CONFIRMED", "true"), ("HM_PUBLIC_MEDIA_AUDIT_CONFIRMED", "false")):
            with self.assertRaises(TrialError):
                approved_audit({**env, k: v})
        with self.assertRaises(TrialError):
            approved({**env, "HM_PUBLIC_MEDIA_CONFIRMED": "true", "HM_PDF_TRIAL_CONFIRMED": "false",
                      "HM_OWNER_PDF_DEPLOY_CONFIRMED": "false", "HM_OWNER_PDF_BIND_CONFIRMED": "false",
                      "HM_OWNER_PDF_V2_CONFIRMED": "false"})

    def test_audit_uses_only_public_reads_and_never_fetches_unreviewed_photos(self):
        digest = hashlib.sha256(IMAGE).hexdigest()
        reviewed = {"version": 1, "bucket": BUCKET,
                    "files": [{"name": NAMES[0], "sha256": digest, "bytes": len(IMAGE)}]}
        calls = []
        def read(method, url, **kw):
            self.assertEqual(method, "GET")
            calls.append(url)
            if url == HEALTH:
                return 200, {}, json.dumps({
                    "status": "ok", "checks": {"database": "ok", "storage": "ok"},
                    "sqlite_probe_timed_out": False, "storage_probe_timed_out": False,
                    "sqlite_probe_age_ms": 100, "storage_probe_age_ms": 100,
                    "probe_sqlite_ms": 10, "probe_storage_ms": 10}).encode()
            if url == CATALOG:
                return 200, {}, json.dumps({"products": [{"img": object_url(NAMES[0], digest)},
                    {"img": "/images/uploads/" + NAMES[1]}]}).encode()
            self.assertEqual(url, object_url(NAMES[0], digest))
            return 200, {"content-type": "image/webp"}, IMAGE
        r = audit_public_media(read, reviewed)
        self.assertEqual(calls, [HEALTH, CATALOG, object_url(NAMES[0], digest)])
        self.assertEqual(r["eligibleBeforeCopy"], 1)
        self.assertEqual(r["reviewedCloudObjectsVerified"], 1)
        self.assertTrue(r["readOnly"])
        self.assertFalse(r["sourceDeletion"])
        self.assertFalse(r["billingVerified"])

    def test_salon_audit_counts_public_references_without_downloading_photos(self):
        own_webp = "/images/uploads/salon-point-a-" + "a"*16 + ".webp"
        own_jpg = "/images/uploads/salon-point-a-" + "b"*16 + ".jpg"
        other = "/images/uploads/salon-point-b-" + "c"*16 + ".webp"
        photos = [own_webp, own_jpg, other, "https://external.test/photo.webp"]
        rows = [{"id": "point-a", "photo_count": len(photos), "salon_photo_url": photos[0],
                 "name": "private-in-audit-output"},
                {"id": "empty", "photo_count": 0, "salon_photo_url": None}]
        healthy = {"status": "ok", "checks": {"database": "ok", "storage": "ok"},
                   "sqlite_probe_timed_out": False, "storage_probe_timed_out": False,
                   "sqlite_probe_age_ms": 100, "storage_probe_age_ms": 100,
                   "probe_sqlite_ms": 10, "probe_storage_ms": 10}
        calls = []
        def read(method, url, **kw):
            self.assertEqual(method, "GET")
            self.assertTrue(set(kw).issubset({"limit"}))
            calls.append(url)
            if url == HEALTH:
                payload = healthy
            elif url == SALONS:
                payload = {"salons": rows}
            else:
                self.assertEqual(url, SALON_DETAIL + "point-a")
                payload = {"salon": {"id": "point-a", "salon_photo_urls": photos}}
            return 200, {}, json.dumps(payload).encode()
        result = audit_published_salons(read)
        self.assertEqual(calls, [HEALTH, SALONS, SALON_DETAIL + "point-a"])
        self.assertTrue(result["complete"])
        self.assertEqual(result["publishedSalons"], 2)
        self.assertEqual(result["confirmedGalleryReferences"], 4)
        self.assertEqual(result["localSalonWebpUnique"], 1)
        self.assertEqual(result["localSalonOriginalUnique"], 1)
        self.assertEqual(result["otherLocalReferences"], 1)
        self.assertEqual(result["externalReferences"], 1)
        self.assertEqual(result["imageDownloads"], 0)
        self.assertNotIn("private-in-audit-output", json.dumps(result))
        self.assertNotIn(own_webp, json.dumps(result))
        calls.clear()
        with patch("public_media_pilot.MAX_SALON_DETAILS", 0):
            partial = audit_published_salons(read)
        self.assertEqual(calls, [HEALTH, SALONS])
        self.assertFalse(partial["complete"])
        self.assertEqual(partial["notAuditedDueToLimit"], 1)

    def test_salon_audit_never_follows_unsafe_ids_or_unpublished_pages(self):
        calls = []
        def read(method, url, **kw):
            calls.append(url)
            if url == HEALTH:
                payload = {"status": "ok", "checks": {"database": "ok", "storage": "ok"},
                           "sqlite_probe_timed_out": False, "storage_probe_timed_out": False,
                           "sqlite_probe_age_ms": 100, "storage_probe_age_ms": 100,
                           "probe_sqlite_ms": 10, "probe_storage_ms": 10}
            elif url == SALONS:
                payload = {"salons": [{"id": "../admin", "photo_count": 1},
                                      {"id": "gone", "photo_count": 1},
                                      {"id": "changed", "photo_count": 1,
                                       "salon_photo_url": "/images/uploads/old.webp"}]}
            elif url == SALON_DETAIL + "gone":
                return 404, {}, b""
            else:
                self.assertEqual(url, SALON_DETAIL + "changed")
                payload = {"salon": {"id": "changed", "salon_photo_urls": ["/images/uploads/new.webp"]}}
            return 200, {}, json.dumps(payload).encode()
        result = audit_published_salons(read)
        self.assertFalse(result["complete"])
        self.assertEqual(result["unconfirmedNonemptySalons"], 3)
        self.assertEqual(result["confirmedGalleryReferences"], 0)
        self.assertEqual(calls, [HEALTH, SALONS, SALON_DETAIL + "gone", SALON_DETAIL + "changed"])
        calls.clear()
        with patch("public_media_pilot.SALON_HEALTH_GROUP", 2):
            def blocked(method, url, **kw):
                if url == HEALTH and calls:
                    calls.append(url)
                    return 503, {}, b""
                return read(method, url, **kw)
            self.assertEqual(safe_audit_published_salons(blocked)["status"], "unavailable")
        self.assertEqual(calls, [HEALTH, SALONS, SALON_DETAIL + "gone", HEALTH])
        for method, url, token, body in (
                ("GET", SALON_DETAIL + "../admin", None, None),
                ("GET", SALON_DETAIL + "point?secret=1", None, None),
                ("GET", SALON_DETAIL + "point", "token", None),
                ("PUT", SALON_DETAIL + "point", "token", b"data")):
            with self.assertRaisesRegex(TrialError, "Unexpected public-media transport"):
                transport(method, url, token, body)

    def test_complete_candidate_retains_every_reviewed_entry_and_rejects_replacement(self):
        item = lambda n: {"name": n, "sha256": hashlib.sha256(IMAGE).hexdigest(), "bytes": len(IMAGE)}
        original = {"version": 1, "bucket": BUCKET, "files": [item(NAMES[1]), item(NAMES[0])]}
        delta = {"version": 1, "bucket": BUCKET, "files": [item(NAMES[2])]}
        merged = merge_verified_manifest(original, delta)
        self.assertEqual(merged["files"], [item(n) for n in NAMES[:3]])
        self.assertEqual(original["files"], [item(NAMES[1]), item(NAMES[0])])
        self.assertEqual(merge_verified_manifest(original, {**delta, "files": []})["files"],
                         [item(n) for n in NAMES[:2]])
        for invalid in ({**delta, "files": [item(NAMES[0])]}, {**delta, "bucket": "foreign"},
                        {**delta, "files": [{**item(NAMES[2]), "bytes": MAX_FILE+1}]}):
            with self.assertRaises(TrialError):
                merge_verified_manifest(original, invalid)

    def test_only_catalog_product_images_no_salon_private_external_or_traversal(self):
        values = ["/images/uploads/" + n for n in NAMES] + [
            "/images/uploads/salon-x-1234567890123456.webp", "/data/expense-documents/a.pdf",
            "https://elsewhere.test/images/uploads/" + NAMES[0],
            "/images/uploads/../" + NAMES[0], "/images/uploads/" + NAMES[0] + "?x=1"]
        self.assertEqual(candidate_names({"products": [{"img": x} for x in values]}), NAMES[:MAX_FILES])
        for name in ("../taiga.db", "salon-x.webp", "private.pdf", NAMES[0] + "?x=1"):
            with self.assertRaises(TrialError):
                source_url(name)

    def test_reviewed_manifest_skips_previously_verified_names_even_on_old_deploy(self):
        manifest = {"version": 1, "bucket": BUCKET, "files": [
            {"name": n, "sha256": hashlib.sha256(IMAGE).hexdigest(), "bytes": len(IMAGE)}
            for n in NAMES[:5]]}
        names, size = reviewed_manifest(manifest)
        self.assertEqual(size, 5 * len(IMAGE))
        catalog = {"products": [{"img": "/images/uploads/" + n} for n in NAMES]}
        self.assertEqual(candidate_names(catalog, names), NAMES[5:])
        requests = []
        def read(method, url):
            requests.append(url)
            if url == HEALTH:
                return 200, {}, json.dumps({
                    "status": "ok", "checks": {"database": "ok", "storage": "ok"},
                    "sqlite_probe_timed_out": False, "storage_probe_timed_out": False,
                    "sqlite_probe_age_ms": 100, "storage_probe_age_ms": 100,
                    "probe_sqlite_ms": 10, "probe_storage_ms": 10}).encode()
            if url == CATALOG:
                return 200, {}, json.dumps(catalog).encode()
            return 200, {"content-type": "image/webp"}, IMAGE
        self.assertEqual(collect(read, names), [(NAMES[5], IMAGE)])
        self.assertEqual(requests, [HEALTH, CATALOG, source_url(NAMES[5])])
        for invalid in ({**manifest, "bucket": "another"},
                        {**manifest, "files": [manifest["files"][0]] * 2},
                        {**manifest, "files": [{**manifest["files"][0], "bytes": True}]},
                        {**manifest, "files": [{**manifest["files"][0], "sha256": "bad"}]}):
            with self.assertRaises(TrialError):
                reviewed_manifest(invalid)

    def test_extended_batch_reads_sequential_groups_and_never_exceeds_twenty(self):
        names = ["product-" + format(i, "016x") + ".webp" for i in range(1, 26)]
        calls = []
        def read(method, url):
            self.assertEqual(method, "GET")
            calls.append(url)
            if url == HEALTH:
                return 200, {}, json.dumps({
                    "status": "ok", "checks": {"database": "ok", "storage": "ok"},
                    "sqlite_probe_timed_out": False, "storage_probe_timed_out": False,
                    "sqlite_probe_age_ms": 100, "storage_probe_age_ms": 100,
                    "probe_sqlite_ms": 10, "probe_storage_ms": 10}).encode()
            if url == CATALOG:
                return 200, {}, json.dumps({"products": [
                    {"img": "/images/uploads/" + n} for n in names]}).encode()
            return 200, {"content-type": "image/webp"}, IMAGE
        progress = {}
        result = collect(read, progress=progress)
        self.assertEqual(progress, {"eligibleBeforeCopy": 25, "remainingEligibleAfterCopy": 5})
        self.assertEqual(len(result), 20)
        self.assertEqual([n for n, _ in result], names[:20])
        expected = [HEALTH, CATALOG]
        for i in range(0, 20, 5):
            if i:
                expected.append(HEALTH)
            expected.extend(source_url(n) for n in names[i:i+5])
        self.assertEqual(calls, expected)
        calls.clear()
        def bad_second_group(method, url):
            if url == HEALTH and calls.count(HEALTH) == 1:
                calls.append(url)
                return 503, {}, b""
            return read(method, url)
        with self.assertRaisesRegex(TrialError, "readiness"):
            collect(bad_second_group)
        self.assertEqual(calls, expected[:8])
        calls.clear()
        large = b"RIFF" + (MAX_FILE-8).to_bytes(4, "little") + b"WEBP" + bytes(MAX_FILE-12)
        def large_read(method, url):
            response = read(method, url)
            return response if url in (HEALTH, CATALOG) else (200, {"content-type": "image/webp"}, large)
        progress = {}
        result = collect(large_read, progress=progress)
        self.assertEqual(progress, {"eligibleBeforeCopy": 25, "remainingEligibleAfterCopy": 20})
        self.assertEqual(len(result), 5)
        self.assertEqual(sum(len(raw) for _, raw in result), MAX_BATCH_BYTES)
        self.assertEqual(calls, expected[:7])
        cloud = Cloud()
        with self.assertRaisesRegex(TrialError, "batch byte limit"):
            copy_images([(n, large) for n in names[:6]], "test-token", cloud.api, cloud.call)
        self.assertFalse(cloud.api_calls)
        self.assertFalse(cloud.calls)

    def test_runtime_media_must_be_exact_current_catalog_object(self):
        digest = hashlib.sha256(IMAGE).hexdigest()
        entry = {"name": NAMES[0], "sha256": digest, "bytes": len(IMAGE)}
        catalog = {"products": [{"img": object_url(NAMES[0], digest)}], "runtimeFiles": [entry]}
        self.assertEqual(combined_reviewed_entries(catalog, []), [entry])
        self.assertEqual(combined_reviewed_entries(catalog, [entry]), [entry])
        with self.assertRaises(TrialError):
            combined_reviewed_entries({**catalog, "products": []}, [])
        with self.assertRaises(TrialError):
            combined_reviewed_entries(catalog, [{**entry, "bytes": len(IMAGE) + 1}])
        with self.assertRaises(TrialError):
            combined_reviewed_entries({**catalog, "runtimeFiles": [{**entry, "sha256": "x"}]}, [])

    def test_audit_counts_and_verifies_only_exact_cloud_objects(self):
        digest = hashlib.sha256(IMAGE).hexdigest()
        entries = [{"name": n, "sha256": digest, "bytes": len(IMAGE)} for n in NAMES[:3]]
        catalog = {"products": [{"img": object_url(NAMES[0], digest)}, {"img": "/images/uploads/" + NAMES[1]},
                                {"img": "https://хвостмаркет.рф/images/uploads/" + NAMES[0]},
                                {"img": "/images/uploads/" + NAMES[3]}]}
        self.assertEqual(reviewed_catalog_counts(catalog, entries), {
            "reviewedCatalogDirectCloud": 1, "reviewedCatalogLocalReference": 2,
            "reviewedCatalogUnreferenced": 1, "reviewedCatalogMixedReference": 1})
        c = Cloud()
        for item in entries:
            c.objects[object_url(item["name"], digest)] = IMAGE
        self.assertTrue(verify_reviewed_objects(c.call, entries)["reviewedCloudAuditComplete"])
        self.assertEqual(len(c.calls), 3)
        c.calls.clear()
        with patch("public_media_pilot.MAX_AUDIT_FILES", 2):
            r = verify_reviewed_objects(c.call, entries)
        self.assertFalse(r["reviewedCloudAuditComplete"])
        self.assertEqual(r["reviewedCloudObjectsVerified"], 2)
        c.bad_digest = True
        with self.assertRaisesRegex(TrialError, "Previously reviewed"):
            verify_reviewed_objects(c.call, entries)
        self.assertTrue(all(m == "GET" for m, _ in c.calls))
        for img in (object_url(NAMES[3], digest), object_url(NAMES[0], "a"*64), BASE + "/unexpected"):
            with self.assertRaises(TrialError):
                reviewed_catalog_counts({"products": [{"img": img}]}, entries)

    def test_audit_and_copy_use_one_catalog_and_recheck_health(self):
        digest = hashlib.sha256(IMAGE).hexdigest()
        entries = [{"name": NAMES[0], "sha256": digest, "bytes": len(IMAGE)}]
        calls = []
        def read(method, url, **kw):
            calls.append(url)
            self.assertEqual(method, "GET")
            if url == HEALTH:
                return 200, {}, json.dumps({
                    "status": "ok", "checks": {"database": "ok", "storage": "ok"},
                    "sqlite_probe_timed_out": False, "storage_probe_timed_out": False,
                    "sqlite_probe_age_ms": 100, "storage_probe_age_ms": 100,
                    "probe_sqlite_ms": 10, "probe_storage_ms": 10}).encode()
            if url == CATALOG:
                return 200, {}, json.dumps({"products": [{"img": object_url(NAMES[0], digest)},
                    {"img": "/images/uploads/" + NAMES[1]}]}).encode()
            if url.startswith(BASE):
                self.assertEqual(kw, {"limit": len(IMAGE)})
            return 200, {"content-type": "image/webp"}, IMAGE
        progress = {}
        self.assertEqual(collect(read, {NAMES[0]}, progress=progress, reviewed_entries=entries), [(NAMES[1], IMAGE)])
        self.assertEqual(calls, [HEALTH, CATALOG, object_url(NAMES[0], digest), HEALTH, source_url(NAMES[1])])
        self.assertEqual(progress["reviewedCloudObjectsVerified"], 1)
        self.assertEqual(progress["eligibleBeforeCopy"], 1)
        calls.clear()
        def bad_health(method, url, **kw):
            if url == HEALTH and HEALTH in calls:
                calls.append(url)
                return 503, {}, b""
            return read(method, url, **kw)
        with self.assertRaisesRegex(TrialError, "readiness"):
            collect(bad_health, {NAMES[0]}, reviewed_entries=entries)
        self.assertEqual(calls, [HEALTH, CATALOG, object_url(NAMES[0], digest), HEALTH])

    def test_existing_reviewed_bucket_never_recreated(self):
        c = Cloud()
        with self.assertRaisesRegex(TrialError, "Previously reviewed public bucket"):
            preflight_existing_bucket(c.api, required=True)
        with self.assertRaisesRegex(TrialError, "Previously reviewed public bucket"):
            copy_images([(NAMES[0], IMAGE)], "test-token", c.api, c.call, existing_only=True)
        self.assertFalse(any(data is not None for _, data in c.api_calls))
        self.assertFalse(c.calls)

    def test_unhealthy_source_stops_before_catalog_and_copy(self):
        calls = []
        def call(method, url):
            calls.append(url)
            return 503, {}, b""
        with self.assertRaises(TrialError):
            collect(call)
        self.assertEqual(calls, [HEALTH])

    def test_copy_one_bucket_and_exact_verified_objects_no_source_mutation(self):
        c = Cloud()
        manifest = copy_images([(NAMES[0], IMAGE), (NAMES[1], IMAGE)], "test-token", c.api, c.call)
        self.assertEqual(len(manifest["files"]), 2)
        self.assertEqual(manifest["files"][0]["sha256"], hashlib.sha256(IMAGE).hexdigest())
        self.assertEqual(len([v for _, v in c.api_calls if v is not None]), 1)
        self.assertEqual([m for m, _ in c.calls], ["GET", "PUT", "GET", "PUT", "GET"])
        again = copy_images([(NAMES[0], IMAGE)], "test-token", c.api, c.call)
        self.assertEqual(again["files"], manifest["files"][:1])
        self.assertEqual(len([v for _, v in c.api_calls if v is not None]), 1)

    def test_rounded_console_size_is_allowed_but_large_and_unlimited_buckets_are_not(self):
        for size in (63000000, 67108864, 67645734, 67645735):
            c = Cloud()
            c.bucket = {**metadata(), "maxSize": str(size)}
            verify_bucket(c.bucket)
            manifest = copy_images([(NAMES[0], IMAGE)], "test-token", c.api, c.call)
            self.assertEqual(len(manifest["files"]), 1)
            self.assertFalse(any(data is not None for _, data in c.api_calls))
        for size in ("0", "1", "62914559", "68157441", "1073741824", "-1", "0.063", None):
            c = Cloud()
            c.bucket = {**metadata(), "maxSize": size}
            with self.assertRaises(TrialError):
                copy_images([(NAMES[0], IMAGE)], "test-token", c.api, c.call)
            self.assertFalse(any(method == "PUT" for method, _ in c.calls))

    def test_documented_empty_settings_and_reserved_tags_are_safe(self):
        c = Cloud()
        c.bucket = {**metadata(),
            "tags": [*TAGS, {"key": "aws:system", "value": "managed"}],
            "websiteSettings": {"index": "", "error": "", "routingRules": [], "redirectAllRequests": {}},
            "logging": {"targetBucket": "", "targetPrefix": ""},
            "lifecycleRules": []}
        preflight_existing_bucket(c.api)
        manifest = copy_images([(NAMES[0], IMAGE)], "test-token", c.api, c.call)
        self.assertEqual(len(manifest["files"]), 1)

    def test_each_mismatch_names_only_safe_fields_and_never_uploads(self):
        cases = [
            ("project_tag", {"tags": [TAGS[1]]}),
            ("purpose_tag", {"tags": [TAGS[0]]}),
            ("extra_user_tags", {"tags": [*TAGS, {"key": "unexpected", "value": "never-log-this"}]}),
            ("tag_shape", {"tags": [*TAGS, TAGS[0]]}),
            ("tag_shape", {"tags": [None]}),
            ("max_size", {"maxSize": "0"}),
            ("private_config", {"anonymousAccessFlags": {"read": True, "configRead": True}}),
            ("acl", {"acl": {"grants": [{"grantType": "GRANT_TYPE_ALL_USERS"}]}}),
            ("policy", {"policy": {"Statement": [{"Effect": "Allow"}]}}),
            ("website", {"websiteSettings": {"redirectAllRequests": {"hostname": "never-log-this"}}}),
            ("website", {"websiteSettings": {"routingRules": [{}]}}),
            ("logging", {"logging": {"targetBucket": "never-log-this"}}),
            ("lifecycle", {"lifecycleRules": [{"enabled": True}]}),
            ("versioning", {"versioning": "VERSIONING_ENABLED"}),
        ]
        for field, update in cases:
            c = Cloud()
            c.bucket = {**metadata(), **update}
            with self.subTest(field=field):
                with self.assertRaisesRegex(TrialError, field) as caught:
                    preflight_existing_bucket(c.api)
                self.assertNotIn("never-log-this", str(caught.exception))
                self.assertFalse(c.calls)
                with self.assertRaisesRegex(TrialError, field):
                    copy_images([(NAMES[0], IMAGE)], "test-token", c.api, c.call)
                self.assertFalse(any(m == "PUT" for m, _ in c.calls))

    def test_preflight_missing_bucket_does_not_create_it_or_touch_source(self):
        c = Cloud()
        preflight_existing_bucket(c.api)
        self.assertEqual(c.api_calls, [(META, None)])
        self.assertFalse(c.calls)
        c.deny_metadata = True
        with self.assertRaisesRegex(TrialError, "HTTP 403"):
            preflight_existing_bucket(c.api)
        self.assertFalse(c.calls)

    def test_existing_unverified_bucket_or_list_permissions_stop_before_object_write(self):
        for mode in ("foreign", "bad_flags", "unlimited", "denied", "public_list"):
            c = Cloud()
            c.bucket = metadata()
            if mode == "foreign": c.bucket["folderId"] = "foreign"
            elif mode == "bad_flags": c.bucket["anonymousAccessFlags"] = {"read": True, "list": True}
            elif mode == "unlimited": c.bucket["maxSize"] = "0"
            elif mode == "denied": c.deny_metadata = True
            else: c.public_list = True
            with self.assertRaises(TrialError):
                copy_images([(NAMES[0], IMAGE)], "test-token", c.api, c.call)
            self.assertFalse(any(m == "PUT" for m, _ in c.calls))

    def test_failed_verification_never_retries_or_deletes(self):
        c = Cloud()
        c.bad_digest = True
        with self.assertRaises(TrialError):
            copy_images([(NAMES[0], IMAGE), (NAMES[1], IMAGE)], "test-token", c.api, c.call)
        self.assertEqual([m for m, _ in c.calls], ["GET", "PUT", "GET"])
        with self.assertRaises(TrialError):
            copy_images([("taiga.db", IMAGE)], "test-token", c.api, c.call)

if __name__ == "__main__":
    unittest.main()
