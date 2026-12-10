import datetime
import json
import unittest
from reserve_catalog_sync import FOLDER, BUCKET, META, OBJECT, BUCKET_LIST, publish_catalog, bucket_privacy_issue

NOW = datetime.datetime(2026, 12, 9, tzinfo=datetime.timezone.utc)


def snapshot(age=0):
    return json.dumps({"createdAt": (NOW - datetime.timedelta(seconds=age)).isoformat(), "points": [{"id": "a"}], "variants": [{"id": "1"}]}).encode()


class File:
    def __init__(self, raw):
        self.raw = raw

    def read_bytes(self):
        return self.raw


class CatalogSyncTests(unittest.TestCase):
    def setUp(self):
        self.meta = {"name": BUCKET, "folderId": FOLDER, "anonymousAccessFlags": {"read": False, "list": False, "configRead": False}, "acl": {"grants": []}}
        self.raw = None
        self.puts = []
        self.put_status = 200
        self.read_status = None
        self.anonymous_calls=[]
        self.anonymous_list=403
        self.anonymous_head=403

    def anonymous(self,method,url):
        self.anonymous_calls.append((method,url))
        return self.anonymous_list if url==BUCKET_LIST else self.anonymous_head

    def request(self, method, url, token, body=None, headers=None):
        self.assertEqual(token, "temporary")
        if url == META:
            self.assertEqual(method, "GET")
            return 200, {}, json.dumps(self.meta).encode()
        self.assertEqual(url, OBJECT)
        if method == "GET":
            if self.read_status:
                return self.read_status, {}, b""
            return (404, {}, b"") if self.raw is None else (200, {"ETag": '"abc"'}, self.raw)
        self.assertEqual(method, "PUT")
        self.puts.append(headers)
        if self.put_status == 200:
            self.raw = body
        return self.put_status, {}, b""

    def publish(self, raw=None):
        publish_catalog("temporary", FOLDER, File(snapshot() if raw is None else raw), self.request, NOW, self.anonymous)

    def test_initial_and_update(self):
        self.publish()
        self.assertEqual(self.puts[-1]["If-None-Match"], "*")
        self.raw = snapshot(60)
        self.publish()
        self.assertEqual(self.puts[-1]["If-Match"], '"abc"')
        self.assertEqual(self.raw, snapshot())

    def test_public_or_wrong_bucket_refused(self):
        original = self.meta.copy()
        for change in ({"folderId": "other"}, {"anonymousAccessFlags": {"read": True}}, {"policy": {"Statement": []}}, {"websiteSettings": {"index": "index.html"}}, {"acl": {"grants": [{"grantType": "GRANT_TYPE_ALL_USERS"}]}}):
            self.meta = {**original, **change}
            with self.assertRaises(SystemExit):
                self.publish()
        self.assertEqual(self.puts, [])

    def test_bad_stale_or_older_snapshot_refused(self):
        for raw in (b"{}", snapshot(1900), snapshot(-100)):
            with self.assertRaises(SystemExit):
                self.publish(raw)
        self.raw = snapshot(-1)
        with self.assertRaises(SystemExit):
            self.publish()
        self.assertEqual(self.puts, [])

    def test_read_error_and_conditional_conflict(self):
        self.read_status = 403
        with self.assertRaises(SystemExit):
            self.publish()
        self.assertEqual(self.puts, [])
        self.read_status = None
        self.raw = snapshot(60)
        self.put_status = 412
        with self.assertRaises(SystemExit):
            self.publish()
        self.assertEqual(self.raw, snapshot(60))

    def test_default_metadata_and_anonymous_denial(self):
        self.meta.pop("anonymousAccessFlags")
        self.meta.pop("acl")
        self.meta["websiteSettings"]={"index":"","error":"","redirectAllRequests":{}}
        self.publish()
        self.assertEqual(len(self.anonymous_calls),4)
        self.assertEqual(self.raw,snapshot())

    def test_anonymous_access_or_nonempty_website_stops_before_upload(self):
        self.anonymous_list=200
        with self.assertRaises(SystemExit):
            self.publish()
        self.assertEqual(self.puts,[])
        self.anonymous_list=403
        self.anonymous_head=200
        with self.assertRaises(SystemExit):
            self.publish()
        self.assertEqual(self.puts,[])
        self.anonymous_head=403
        for changes in ({"anonymousAccessFlags":None},{"anonymousAccessFlags":{"read":"false"}},{"websiteSettings":{"redirectAllRequests":{"hostName":"example.org"}}},{"acl":None}):
            meta={**self.meta,**changes}
            self.assertIsNotNone(bucket_privacy_issue(meta))
