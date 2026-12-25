"""Offline tests for one private resource, guarded resume and synthetic acceptance."""
import base64
import hashlib
import io
import json
import unittest
import zipfile
import settlement_pdf_deploy as d
from cloud_media_auth import CloudHTTPError, TrialError

FID = "d4e" + "b" * 17
VID = "d4e" + "c" * 17
CLOUD = "b1g" + "d" * 17
ORGID = "bpf" + "e" * 17
PDF = b"%PDF-1.7\n" + b"x" * 1200
PAYLOAD = {"action": d.TAG, "requestId": "fixture",
    "report": {"recipient": "Тестовый получатель", "period": {"start": "2026-11-25", "end": "2026-12-24"}}}

def bundle():
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w") as z:
        for name in sorted(d.FILES):
            z.writestr(name, name)
    return b.getvalue()

class Cloud:
    def __init__(self):
        self.f = None
        self.v = None
        self.bindings = []
        self.ancestor = []
        self.writes = []
        self.calls = []
        self.account_missing = False
        self.account_forbidden = False
        self.grant_forbidden = False
        self.quota_full = False
        self.fail_invoke = False
        self.scaling = []
    def __call__(self, url, data=None, *, label=None):
        self.calls.append(url)
        assert d.RETIRED not in url
        done = lambda r: {"done": True, "response": r}
        if url == d.ACCOUNTS + "/" + d.SA:
            if self.account_missing: raise CloudHTTPError(label, 404)
            if self.account_forbidden: raise CloudHTTPError(label, 403)
            return {"id": d.SA, "folderId": d.FOLDER, "name": d.SA_NAME}
        if url == d.RM + "/folders/" + d.FOLDER: return {"id": d.FOLDER, "cloudId": CLOUD}
        if url == d.RM + "/clouds/" + CLOUD: return {"id": CLOUD, "organizationId": ORGID}
        if url.endswith(":listAccessBindings?pageSize=100"):
            return {"accessBindings": self.bindings if url.startswith(d.direct(FID)) else self.ancestor}
        if url.startswith(d.QUOTA + "?"):
            return {"quotaId": "serverless.functions.count", "limit": 10, "usage": 10 if self.quota_full else 4}
        if url.startswith(d.FUNCTIONS + "/functions?"): return {"functions": [self.f] if self.f else []}
        if url == d.FUNCTIONS + "/functions":
            assert not self.f and data["name"] == d.NAME and data["labels"] == d.LABELS
            self.writes.append("function")
            self.f = {**data, "id": FID}
            return done(self.f)
        if url == d.direct(FID): return self.f
        if url.startswith(d.direct(FID) + "/scalingPolicies?"): return {"scalingPolicies": self.scaling}
        if url.startswith(d.FUNCTIONS + "/versions?"): return {"versions": [self.v] if self.v else []}
        if url == d.FUNCTIONS + "/versions":
            assert not self.v and self.f and data["functionId"] == FID and data["logOptions"] == {"disabled": True}
            assert not data.get("serviceAccountId")
            self.writes.append("version")
            self.v = {**data, "id": VID, "status": "ACTIVE", "tags": data["tag"]}
            return done({"id": VID, "functionId": FID})
        if url == d.version_url(FID): return self.v
        if url == d.direct(FID) + ":updateAccessBindings":
            assert not self.bindings and data == {"accessBindingDeltas": [{"action": "ADD", "accessBinding": d.BINDING}]}
            self.writes.append("binding")
            if self.grant_forbidden: raise CloudHTTPError(label, 403)
            self.bindings = [d.BINDING]
            return done({})
        if url.startswith("https://functions.yandexcloud.net/" + FID + "?"):
            assert data == PAYLOAD and self.bindings in ([], [d.BINDING])
            self.writes.append("synthetic")
            if self.fail_invoke: raise CloudHTTPError(label, 503)
            return {"statusCode": 200, "body": json.dumps({"ok": True, "requestId": "fixture",
                "start": PAYLOAD["report"]["period"]["start"], "end": PAYLOAD["report"]["period"]["end"],
                "pages": 2, "bytes": len(PDF), "sha256": hashlib.sha256(PDF).hexdigest(),
                "pdfBase64": base64.b64encode(PDF).decode()})}
        raise AssertionError(url)

class DeploymentTests(unittest.TestCase):
    def test_create_once_and_resume_without_duplicate_or_retag(self):
        c = Cloud()
        connection, pdf = d.provision(c, bundle(), PAYLOAD)
        self.assertEqual(pdf, PDF)
        self.assertEqual(connection["functionId"], FID)
        self.assertTrue(connection["privateVerified"])
        self.assertFalse(connection["runtimeKeyVerified"])
        self.assertTrue(connection["connectionReady"])
        self.assertTrue(connection["directBindingVerified"])
        self.assertEqual(c.writes, ["function", "version", "synthetic", "binding"])
        c.writes.clear()
        self.assertEqual(d.provision(c, bundle(), PAYLOAD)[0], connection)
        self.assertEqual(c.writes, ["synthetic"])
    def test_failed_acceptance_can_resume_existing_private_version(self):
        c = Cloud()
        c.fail_invoke = True
        with self.assertRaises(CloudHTTPError): d.provision(c, bundle(), PAYLOAD)
        c.fail_invoke = False
        c.writes.clear()
        d.provision(c, bundle(), PAYLOAD)
        self.assertEqual(c.writes, ["synthetic", "binding"])
    def test_metadata_403_stages_private_pdf_without_unverified_grant(self):
        c = Cloud()
        c.account_forbidden = True
        connection, pdf = d.provision(c, bundle(), PAYLOAD)
        self.assertEqual(pdf, PDF)
        self.assertFalse(connection["invokerIdentityRead"])
        self.assertTrue(connection["syntheticPdfVerified"])
        self.assertTrue(connection["privateVerified"])
        self.assertTrue(connection["manualBindingRequired"])
        self.assertFalse(connection["connectionReady"])
        self.assertEqual(c.writes, ["function", "version", "synthetic"])
        self.assertEqual(c.bindings, [])
        # Simulate the owner's exact function-level assignment. A subsequent
        # run verifies it without needing read/grant privileges on the account.
        c.bindings = [d.BINDING]
        c.writes.clear()
        verified, _ = d.provision(c, bundle(), PAYLOAD)
        self.assertTrue(verified["directBindingVerified"])
        self.assertTrue(verified["connectionReady"])
        self.assertFalse(verified["manualBindingRequired"])
        self.assertFalse(verified["runtimeKeyVerified"])
        self.assertEqual(c.writes, ["synthetic"])
    def test_grant_403_stages_private_pdf_and_requires_single_manual_binding(self):
        c = Cloud()
        c.grant_forbidden = True
        connection, pdf = d.provision(c, bundle(), PAYLOAD)
        self.assertEqual(pdf, PDF)
        self.assertTrue(connection["invokerIdentityRead"])
        self.assertFalse(connection["directBindingVerified"])
        self.assertTrue(connection["manualBindingRequired"])
        self.assertEqual(c.writes, ["function", "version", "synthetic", "binding"])
        self.assertEqual(c.bindings, [])
    def test_metadata_403_never_waives_ancestor_or_function_privacy(self):
        c = Cloud()
        c.account_forbidden = True
        c.ancestor = [d.BINDING]
        with self.assertRaises(TrialError): d.provision(c, bundle(), PAYLOAD)
        self.assertEqual(c.writes, [])
    def test_missing_invoker_public_scope_or_full_quota_never_create(self):
        for kind in ("missing", "public", "full", "broad"):
            c = Cloud()
            if kind == "missing": c.account_missing = True
            if kind == "public": c.ancestor = [{"roleId": "viewer", "subject": {"type": "system", "id": "allUsers"}}]
            if kind == "broad": c.ancestor = [d.BINDING]
            if kind == "full": c.quota_full = True
            with self.assertRaises(TrialError): d.provision(c, bundle(), PAYLOAD)
            self.assertEqual(c.writes, [], kind)
    def test_same_name_wrong_identity_and_unexpected_scaling_fail_closed(self):
        c = Cloud()
        c.f = {"id": FID, "folderId": d.FOLDER, "name": d.NAME, "description": d.DESCRIPTION, "labels": {}}
        with self.assertRaises(TrialError): d.provision(c, bundle(), PAYLOAD)
        self.assertEqual(c.writes, [])
        c.f["labels"] = d.LABELS
        c.scaling = [{"tag": d.TAG}]
        with self.assertRaises(TrialError): d.provision(c, bundle(), PAYLOAD)
        self.assertEqual(c.writes, [])
    def test_candidate_mismatch_and_unexpected_direct_access_never_modify(self):
        c = Cloud()
        d.provision(c, bundle(), PAYLOAD)
        c.writes.clear()
        c.v["description"] = "foreign code"
        with self.assertRaises(TrialError): d.provision(c, bundle(), PAYLOAD)
        self.assertEqual(c.writes, [])
        c.bindings.append({"roleId": "viewer", "subject": {"type": "system", "id": "allUsers"}})
        with self.assertRaises(TrialError): d.provision(c, bundle(), PAYLOAD)
        self.assertEqual(c.writes, [])
    def test_invalid_archive_or_real_data_never_auth_or_call(self):
        c = Cloud()
        with self.assertRaises(Exception): d.provision(c, b"wrong", PAYLOAD)
        with self.assertRaises(TrialError): d.provision(c, bundle(), {"action": d.TAG, "report": {"recipient": "Actual"}})
        self.assertEqual(c.calls, [])

if __name__ == "__main__":
    unittest.main()
