import unittest
import json
from unittest.mock import patch
from pathlib import Path
import reserve_auto_release as r
import reserve_health_hotfix as h

class HealthHotfixTests(unittest.TestCase):
    def test_explicit_manual_authorization(self):
        for event,confirmation in (("push",r.HOTFIX_CONFIRM),("workflow_dispatch",""),("workflow_dispatch",r.NOTICE_CONFIRM)):
            with self.assertRaises(SystemExit):
                r.authorize({"GITHUB_EVENT_NAME":event,"AUTO_QR_ACTION":"health-hotfix-enable","AUTO_QR_CONFIRM":confirmation})
        for confirmation in (r.HOTFIX_CONFIRM,r.HOTFIX_ROTATE_CONFIRM):
            self.assertEqual(r.authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"health-hotfix-enable","AUTO_QR_CONFIRM":confirmation}),"health-hotfix-enable")
        self.assertEqual(r.authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"health-hotfix-preflight"}),"health-hotfix-preflight")

    def test_exact_runtime_files(self):
        base=Path(__file__).parent
        for name in h.BLOBS:
            raw=(base/("reserve-auto-router.cjs" if name=="index.js" else name)).read_bytes()
            # Performance releases must not widen the exact historical hotfix allowlist.
            if name in ("index.js","reserve-ydb-store.cjs"):
                reviews=json.loads((base/"fixtures/reserve-ydb-budget-review.json").read_text(encoding="utf-8"))
                review=reviews[name]
                self.assertEqual(h.git_blob(raw),review["after"])
                with self.assertRaises(SystemExit):h.verify_runtime(name,raw)
                for after,before in review["hunks"]:
                    after=after.encode("utf-8");before=before.encode("utf-8")
                    self.assertEqual(raw.count(after),1)
                    raw=raw.replace(after,before,1)
                self.assertEqual(h.git_blob(raw),review["before"])
            if name=="build-emergency-payment.cjs":
                # Ordinary future release, not the old incident hotfix.
                review=json.loads((base/"fixtures/reserve-checkout-progress-review.json").read_text(encoding="utf-8"))
                self.assertEqual(review["before"],h.BLOBS[name])
                self.assertEqual(h.git_blob(raw),review["after"])
                with self.assertRaises(SystemExit):h.verify_runtime(name,raw)
                for after,before in review["hunks"]:
                    after=after.encode("utf-8");before=before.encode("utf-8")
                    self.assertEqual(raw.count(after),1)
                    raw=raw.replace(after,before,1)
                self.assertEqual(h.git_blob(raw),review["before"])
            h.verify_runtime(name,raw)
            with self.assertRaises(SystemExit):h.verify_runtime(name,raw+b"\n")

    def test_reserve_not_blocked_by_old_main_probe(self):
        s=dict(mode="auto",target="reserve",telemetryFresh=True,sampleProfile=r.WARM_PROFILE,
               reserveReady=True,sampleReserveReady=True,mainHealthy=False)
        self.assertTrue(h.ready(s))
        for key,value in (("mode","force_reserve"),("telemetryFresh",False),("reserveReady",False),("sampleReserveReady",False),("target","hold"),("target","main")):
            self.assertFalse(h.ready({**s,key:value}))
        self.assertTrue(h.ready({**s,"target":"main","mainHealthy":True}))

    def test_no_arbitrary_tag_rotation(self):
        with patch.object(h,"pins",return_value={"other":"old"}),patch.object(h,"tag_capacity",return_value={"freeForCandidate":False}):
            with self.assertRaises(SystemExit):h.rollback_plan(None,[],{"id":"live"},{})
        with patch.object(h,"pins",return_value={"existing":"live"}):
            self.assertEqual(h.rollback_plan(None,[],{"id":"live"},{}),("existing",False,None))
        with patch.object(h,"pins",return_value={}),patch.object(h,"tag_capacity",return_value={"freeForCandidate":True}):
            self.assertEqual(h.rollback_plan(None,[],{"id":"live"},{}),(h.HOTFIX_PIN,True,None))
