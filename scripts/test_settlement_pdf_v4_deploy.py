"""Test the pinned, additive v4 deployment without cloud calls."""
import unittest
import json
import base64
import hashlib
import urllib.parse as u
import settlement_pdf_deploy as d
import settlement_pdf_v4_deploy as v
from test_settlement_pdf_deploy import bundle, PAYLOAD, PDF, CLOUD, ORGID

VID = "d4e" + "v" * 17

def version(vid, tag, digest, n):
    return {"id": vid, "functionId": v.FID, "status": "ACTIVE", "tags": [tag],
            "runtime": "nodejs22", "entrypoint": "index.handler",
            "description": "Settlement PDF on demand v" + str(n) + "; SHA256 " + digest,
            "resources": {"memory": d.MEMORY}, "executionTimeout": d.TIMEOUT,
            "environment": d.ENV, "concurrency": "1", "logOptions": {"disabled": True}}

class Cloud:
    def __init__(self):
        self.old = version(v.V1, d.TAG, v.V1_DIGEST, 1)
        self.current = version(v.V2, v.V2_TAG, v.V2_DIGEST, 2)
        self.working = version(v.V3, v.V3_TAG, v.V3_DIGEST, 3)
        self.new = None
        self.acl = [d.BINDING]
        self.writes = []
        self.foreign = False
        self.fail_invoke = False
    def __call__(self, url, data=None, *, label=None):
        if url == d.RM + "/folders/" + d.FOLDER: return {"id": d.FOLDER, "cloudId": CLOUD}
        if url == d.RM + "/clouds/" + CLOUD: return {"id": CLOUD, "organizationId": ORGID}
        if url.endswith(":listAccessBindings?pageSize=100"):
            return {"accessBindings": self.acl if url.startswith(d.direct(v.FID)) else []}
        if url == d.direct(v.FID):
            return {"id": v.FID, "folderId": d.FOLDER, "name": d.NAME, "description": d.DESCRIPTION, "labels": d.LABELS}
        if url.startswith(d.direct(v.FID) + "/scalingPolicies?"): return {"scalingPolicies": []}
        if url == d.version_url(v.FID): return self.old
        if url == d.version_url(v.FID, v.V2_TAG): return self.current
        if url == d.version_url(v.FID, v.V3_TAG): return self.working
        if url == d.version_url(v.FID, v.TAG): return self.new
        if url.startswith(d.FUNCTIONS + "/versions?"):
            return {"versions": [self.old, self.current, self.working] + ([self.new] if self.new else []) +
                    ([{"id": "d4e"+"f"*17,"functionId": v.FID}] if self.foreign else [])}
        if url == d.FUNCTIONS + "/versions":
            assert not self.new and data["functionId"] == v.FID and data["tag"] == [v.TAG]
            self.writes.append("v4")
            self.new = {**data, "id": VID, "status": "ACTIVE", "tags": [v.TAG]}
            return {"done": True, "response": {"id": VID, "functionId": v.FID}}
        if url == "https://functions.yandexcloud.net/" + v.FID + "?" + u.urlencode({"tag": v.TAG, "integration": "raw"}):
            assert data == PAYLOAD
            self.writes.append("synthetic")
            if self.fail_invoke: raise d.CloudHTTPError(label, 503)
            return {"statusCode": 200, "body": json.dumps({"ok": True, "requestId": PAYLOAD["requestId"],
                "start": PAYLOAD["report"]["period"]["start"], "end": PAYLOAD["report"]["period"]["end"],
                "pages": 2, "bytes": len(PDF), "sha256": hashlib.sha256(PDF).hexdigest(),
                "pdfBase64": base64.b64encode(PDF).decode()})}
        raise AssertionError(url)

class V4Tests(unittest.TestCase):
    def test_create_resume_preserves_original(self):
        c = Cloud()
        before = dict(c.old)
        working = dict(c.current)
        v3 = dict(c.working)
        status, pdf = v.provision(c, bundle(), PAYLOAD)
        self.assertEqual(pdf, PDF)
        self.assertEqual(status["versionId"], VID)
        self.assertTrue(status["v1Preserved"])
        self.assertTrue(status["v2Preserved"])
        self.assertTrue(status["v3Preserved"])
        self.assertEqual(c.writes, ["v4", "synthetic"])
        c.writes.clear()
        self.assertEqual(v.provision(c, bundle(), PAYLOAD)[0], status)
        self.assertEqual(c.writes, ["synthetic"])
        self.assertEqual(c.old, before)
        self.assertEqual(c.current, working)
        self.assertEqual(c.working, v3)
    def test_missing_binding_or_changed_original_never_writes(self):
        for kind in ("acl", "old", "working", "v3", "foreign"):
            c = Cloud()
            if kind == "acl": c.acl = []
            if kind == "old": c.old["id"] = VID
            if kind == "working": c.current["description"] = "changed"
            if kind == "v3": c.working["description"] = "changed"
            if kind == "foreign": c.foreign = True
            with self.assertRaises((d.TrialError, TypeError, AttributeError)):
                v.provision(c, bundle(), PAYLOAD)
            self.assertEqual(c.writes, [])
    def test_resume_failed_synthetic_without_overwrite(self):
        c = Cloud()
        c.fail_invoke = True
        with self.assertRaises(d.CloudHTTPError): v.provision(c, bundle(), PAYLOAD)
        c.fail_invoke = False
        c.writes.clear()
        v.provision(c, bundle(), PAYLOAD)
        self.assertEqual(c.writes, ["synthetic"])
        c.new["description"] = "foreign"
        c.writes.clear()
        with self.assertRaises(d.TrialError): v.provision(c, bundle(), PAYLOAD)
        self.assertEqual(c.writes, [])

if __name__ == "__main__":
    unittest.main()
