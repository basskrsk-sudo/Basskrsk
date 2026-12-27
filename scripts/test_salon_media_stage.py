import hashlib
import json
import unittest
from unittest.mock import patch
from cloud_media_auth import REPO, WORKFLOW, TrialError
import salon_media_stage as s
from public_media_pilot import HEALTH, SALONS, SALON_DETAIL

NAME = "salon-test-" + "a"*16 + ".webp"
IMAGE = b"RIFF" + (8).to_bytes(4, "little") + b"WEBPdata"
def metadata():
    return {"name": s.BUCKET, "folderId": s.FOLDER, "defaultStorageClass": "STANDARD",
            "maxSize": str(s.MAX_BUCKET), "anonymousAccessFlags": {},
            "versioning": "VERSIONING_DISABLED",
            "tags": [{"key": k, "value": v} for k, v in s.TAGS.items()], "acl": {}}

class Tests(unittest.TestCase):
    def test_explicit_exclusive_manual_stage_only(self):
        env = {"GITHUB_REPOSITORY": REPO, "GITHUB_REF": "refs/heads/main",
               "GITHUB_WORKFLOW_REF": WORKFLOW, "GITHUB_EVENT_NAME": "workflow_dispatch",
               "GITHUB_RUN_ATTEMPT": "1", "GITHUB_RUN_ID": "123", s.CONFIRM: "true",
               "HM_PUBLIC_MEDIA_CONFIRMED": "false", "HM_PUBLIC_MEDIA_AUDIT_CONFIRMED": "false",
               "HM_SETTLEMENT_PDF_DEPLOY_CONFIRMED": "false"}
        s.approved(env)
        for key, value in ((s.CONFIRM, "false"), ("HM_PUBLIC_MEDIA_CONFIRMED", "true"),
                           ("HM_PUBLIC_MEDIA_AUDIT_CONFIRMED", "true"),
                           ("HM_SETTLEMENT_PDF_DEPLOY_CONFIRMED", "true"),
                           ("GITHUB_RUN_ATTEMPT", "2"), ("GITHUB_REF", "refs/heads/other")):
            with self.assertRaises(TrialError):
                s.approved({**env, key: value})

    def test_only_confirmed_published_owned_webp_rechecked(self):
        url = "/images/uploads/" + NAME
        refs = [url, "/images/uploads/salon-test-"+"b"*16+".jpg",
                "/images/uploads/salon-other-"+"c"*16+".webp", "https://external.test/a.webp"]
        calls = []
        def public(method, target, **kw):
            self.assertEqual(method, "GET")
            if target == HEALTH:
                payload = {"status": "ok", "checks": {"database": "ok", "storage": "ok"},
                           "sqlite_probe_timed_out": False, "storage_probe_timed_out": False,
                           "sqlite_probe_age_ms": 100, "storage_probe_age_ms": 100,
                           "probe_sqlite_ms": 10, "probe_storage_ms": 10}
            elif target == SALONS:
                payload = {"salons": [{"id": "test", "photo_count": len(refs), "salon_photo_url": refs[0]}]}
            else:
                self.assertEqual(target, SALON_DETAIL+"test")
                payload = {"salon": {"id": "test", "salon_photo_urls": refs}}
            return 200, {}, json.dumps(payload).encode()
        def image(method, target, **kw):
            calls.append((method,target))
            return 200, {"content-type": "image/webp"}, IMAGE
        images, result = s.collect(public, image)
        self.assertEqual(images, [(NAME, IMAGE)])
        self.assertEqual(calls, [("GET", s.source_url(NAME))])
        self.assertEqual(result["publishedSalons"], 1)
        def changed(method, target, **kw):
            calls.append((method,target))
            refs[0] = "/images/uploads/salon-test-" + "d"*16 + ".webp"
            return 200, {"content-type": "image/webp"}, IMAGE
        with self.assertRaisesRegex(TrialError, "gallery changed"):
            s.collect(public, changed)

    def test_private_bucket_strict(self):
        s.verify_private_bucket(metadata())
        for change in ({"anonymousAccessFlags": {"read": True}}, {"policy": {"Statement": []}},
                       {"maxSize": "0"}, {"name": "other"}, {"folderId": "foreign"},
                       {"acl": {"grants": [{"grantType": "GRANT_TYPE_ALL_USERS"}]}},
                       {"versioning": "VERSIONING_ENABLED"}, {"tags": []}):
            with self.assertRaises(TrialError):
                s.verify_private_bucket({**metadata(), **change})

    @patch("salon_media_stage.inherited_scopes", return_value="verified")
    def test_copy_conditional_readback_denial_and_fail_closed(self, scope):
        calls = []
        store = {}
        def api(url, data=None, **kw):
            self.assertEqual(url, s.META)
            self.assertIsNone(data)
            return metadata()
        def call(method, url, token=None, body=None, headers=None, **kw):
            calls.append(method)
            if method == "HEAD" or url == s.LIST:
                self.assertIsNone(token)
                return 403, {}, b""
            self.assertEqual(token, "iam")
            if method == "PUT":
                self.assertEqual(headers["If-None-Match"], "*")
                self.assertNotIn("x-amz-acl", headers)
                if url in store:
                    return 412, {}, b""
                store[url] = body
                return 200, {}, b""
            return 200, {"content-type": "image/webp"}, store[url]
        digest = hashlib.sha256(IMAGE).hexdigest()
        first = s.copy_verified([(NAME, IMAGE)], "iam", api, call)
        self.assertEqual(first, [{"name": NAME, "sha256": digest, "bytes": len(IMAGE)}])
        self.assertEqual(calls, ["GET", "HEAD", "PUT", "GET", "HEAD"])
        self.assertEqual(s.copy_verified([(NAME, IMAGE)], "iam", api, call), first)
        calls.clear()
        def public_api(url, data=None, **kw):
            return {**metadata(), "anonymousAccessFlags": {"read": True}}
        with self.assertRaises(TrialError):
            s.copy_verified([(NAME, IMAGE)], "iam", public_api, call)
        self.assertEqual(calls, [])
        def bad(method,url,*args,**kw):
            if method == "GET" and url != s.LIST:
                return 200, {"content-type": "image/webp"}, b"wrong"
            return call(method,url,*args,**kw)
        with self.assertRaisesRegex(TrialError, "integrity"):
            s.copy_verified([(NAME, IMAGE)], "iam", api, bad)
        for method,url,token in (("PUT", s.source_url(NAME), "iam"),
                ("GET", "https://external.test/a", None),
                ("GET", s.object_url(NAME, digest), None)):
            with self.assertRaises(TrialError):
                s.transport(method,url,token)

if __name__ == "__main__":
    unittest.main()
