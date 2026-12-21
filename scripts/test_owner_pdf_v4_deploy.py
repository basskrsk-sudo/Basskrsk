import base64
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from owner_pdf_v4_deploy import (
    approved_run, deploy, fixture, FID, DIRECT, NAME, DEPLOY_RUN, BINDING, TAG, NEW_TAG,
    ENV, FUNCTIONS, MEMORY, TIMEOUT, version_url, labels_for, TrialError, CloudHTTPError,
)
from analytics_pdf_cloud_trial import REPO, WORKFLOW
from reserve_rollout_preflight import FOLDER

PDF = b"%PDF-1.4\n" + b"x"*1300
OLD = "d4e" + "a"*17
NEW = "d4e" + "b"*17
PREVIOUS = "d4e" + "c"*17
V2 = "owner-pdf-v2"
V3 = "owner-pdf-v3"
PREVIOUS3 = "d4e" + "d"*17

def version(vid, tag):
    return {"id": vid, "functionId": FID, "tags": [tag], "status": "ACTIVE", "runtime": "nodejs22",
            "entrypoint": "index.handler", "environment": ENV, "resources": {"memory": MEMORY},
            "executionTimeout": TIMEOUT, "concurrency": "1", "logOptions": {"disabled": True}}

class Cloud:
    def __init__(self):
        self.calls = []
        self.versions = {TAG: version(OLD, TAG), V2: version(PREVIOUS, V2), V3: version(PREVIOUS3, V3)}
        self.acl = [BINDING]
        self.bad_digest = self.deny_lookup = self.bad_v2 = self.retag = False

    def __call__(self, url, data=None, method=None, label=None):
        self.calls.append((url, data, method))
        if url == DIRECT:
            return {"id": FID, "name": NAME, "folderId": FOLDER, "labels": labels_for(DEPLOY_RUN)}
        if url == DIRECT + ":listAccessBindings?pageSize=100":
            return {"accessBindings": self.acl}
        for tag in (TAG, V2, V3, NEW_TAG):
            if url == version_url(tag):
                if tag in self.versions:
                    return self.versions[tag]
                raise CloudHTTPError(label, 403 if self.deny_lookup else 404)
        if url == FUNCTIONS + "/versions":
            v = version(NEW, NEW_TAG)
            if self.bad_v2:
                v["logOptions"] = {"disabled": False}
            if self.retag:
                self.versions[TAG] = v
            self.versions[NEW_TAG] = v
            return {"done": True, "response": v}
        if url.startswith("https://functions.yandexcloud.net/"):
            assert data == fixture()
            return {"statusCode": 200, "body": json.dumps({"ok": True, "synthetic": False,
                    "requestId": data["requestId"], "period": "2026-12-20", "pages": 7,
                    "bytes": len(PDF), "sha256": "bad" if self.bad_digest else hashlib.sha256(PDF).hexdigest(),
                    "pdfBase64": base64.b64encode(PDF).decode()})}
        raise AssertionError("Unexpected call: " + url)

    def mutations(self):
        return [x for x in self.calls if x[1] is not None or x[2] == "DELETE"]

class Tests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.bundle = Path(tmp.name) / "bundle.zip"
        self.bundle.write_bytes(b"fixture")
        self.output = Path(tmp.name) / "fixture.pdf"
        scope = patch("owner_pdf_v4_deploy.verify_scopes", return_value=None)
        scope.start()
        self.addCleanup(scope.stop)

    def test_explicit_manual_first_main_run(self):
        env = {"GITHUB_REPOSITORY": REPO, "GITHUB_REF": "refs/heads/main", "GITHUB_WORKFLOW_REF": WORKFLOW,
               "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_RUN_ATTEMPT": "1", "GITHUB_RUN_ID": "123",
               "HM_OWNER_PDF_V4_CONFIRMED": "true", "HM_PDF_TRIAL_CONFIRMED": "false",
               "HM_OWNER_PDF_DEPLOY_CONFIRMED": "false", "HM_OWNER_PDF_BIND_CONFIRMED": "false",
               "HM_OWNER_PDF_V2_CONFIRMED": "false", "HM_OWNER_PDF_V3_CONFIRMED": "false", "HM_PUBLIC_MEDIA_CONFIRMED": "false"}
        approved_run(env)
        for k, v in [("HM_OWNER_PDF_V4_CONFIRMED", "false"), ("HM_PDF_TRIAL_CONFIRMED", "true"),
                     ("HM_OWNER_PDF_BIND_CONFIRMED", "true"), ("HM_OWNER_PDF_DEPLOY_CONFIRMED", "true"),
                     ("HM_OWNER_PDF_V2_CONFIRMED", "true"), ("HM_OWNER_PDF_V3_CONFIRMED", "true"), ("HM_PUBLIC_MEDIA_CONFIRMED", "true"),
                     ("GITHUB_RUN_ATTEMPT", "2"), ("GITHUB_REF", "refs/heads/other")]:
            with self.assertRaises(TrialError):
                approved_run({**env, k: v})

    def test_add_only_one_version_and_one_synthetic_call(self):
        c = Cloud()
        deploy(c, self.bundle, self.output)
        self.assertEqual(self.output.read_bytes(), PDF)
        self.assertEqual(c.versions[TAG]["id"], OLD)
        self.assertEqual(c.versions[V2]["id"], PREVIOUS)
        self.assertEqual(c.versions[V3]["id"], PREVIOUS3)
        self.assertEqual(len(c.mutations()), 2)
        create = c.mutations()[0][1]
        self.assertEqual(create["functionId"], FID)
        self.assertEqual(create["tag"], [NEW_TAG])
        self.assertNotIn("serviceAccountId", create)
        self.assertFalse(any(":updateAccessBindings" in x[0] or x[2] == "DELETE" for x in c.calls))

    def test_existing_tag_bad_acl_and_unverified_absence_stop_before_writes(self):
        for mode in ("existing", "acl", "denied", "missing_v2", "missing_v3"):
            c = Cloud()
            if mode == "existing":
                c.versions[NEW_TAG] = version(NEW, NEW_TAG)
            elif mode == "acl":
                c.acl = []
            elif mode == "missing_v2":
                del c.versions[V2]
            elif mode == "missing_v3":
                del c.versions[V3]
            else:
                c.deny_lookup = True
            with self.assertRaises(TrialError):
                deploy(c, self.bundle, self.output)
            self.assertEqual(c.mutations(), [])

    def test_failed_checks_never_delete_retag_or_retry(self):
        for mode in ("bad_v2", "retag", "bad_digest"):
            c = Cloud()
            setattr(c, mode, True)
            with self.assertRaises(TrialError):
                deploy(c, self.bundle, self.output)
            self.assertEqual(len(c.mutations()), 2 if mode == "bad_digest" else 1)
            self.assertFalse(any(x[2] == "DELETE" for x in c.calls))

if __name__ == "__main__":
    unittest.main()
