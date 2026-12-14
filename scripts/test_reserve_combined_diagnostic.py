import tempfile
import unittest
import zipfile
import io
from pathlib import Path
from unittest.mock import patch
import reserve_combined_diagnostic as d


class Tests(unittest.TestCase):
    def test_only_reviewed_manual_dispatch(self):
        good={"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_CONFIRM":d.CONFIRM,"AUTO_QR_ACTION":"diagnostic"}
        d.authorize(good)
        for key,value in (("GITHUB_EVENT_NAME","push"),("GITHUB_EVENT_NAME","schedule"),
                          ("AUTO_QR_CONFIRM",""),("AUTO_QR_ACTION","activate")):
            with self.assertRaises(SystemExit):d.authorize({**good,key:value})

    def test_deterministic_minimal_bundle(self):
        root=Path(__file__).resolve().parents[1]
        a=d.bundle(root)
        self.assertEqual(a,d.bundle(root))
        with zipfile.ZipFile(io.BytesIO(a)) as z:
            self.assertEqual(set(z.namelist()),set(d.FILES))
            for name,src in d.FILES.items():
                self.assertEqual(z.read(name),(root/"scripts"/src).read_bytes())
        sha,tag=d.identity(a)
        self.assertEqual(len(sha),64)
        self.assertEqual(tag,"combined-diag-"+sha[:16])
        self.assertEqual(set(d.env_for(sha)),{"RESERVE_COMBINED_DIAGNOSTIC","RESERVE_COMBINED_DIAGNOSTIC_SHA256"})

    def test_exact_version_has_no_service_account_or_credentials(self):
        sha,tag=d.identity(b"fixture")
        v={"functionId":d.FID,"id":"a"*20,"status":"ACTIVE","tags":[tag],
           "description":d.PREFIX+sha,"runtime":"nodejs22","entrypoint":"index.handler",
           "resources":{"memory":"268435456"},"executionTimeout":"60s","environment":d.env_for(sha)}
        self.assertTrue(d.exact_version(v,sha,tag))
        for key,value in (("serviceAccountId","b"*20),("secrets",[{}]),("environment",{**d.env_for(sha),"SECRET":"x"}),
                          ("description","other"),("tags",["$latest"]),("resources",{"memory":"134217728"})):
            self.assertFalse(d.exact_version({**v,key:value},sha,tag))

    def test_six_observations_and_no_retry_on_failed_invocation(self):
        calls=[]
        saves=[]
        delays=[]
        def probe():
            calls.append(1)
            return {"mainHealthy":True}
        rows=d.collect(probe,lambda r:saves.append(len(r)),clock=lambda:0,sleep=delays.append)
        self.assertEqual(len(calls),6)
        self.assertEqual(saves,[1,2,3,4,5,6])
        self.assertEqual(delays,[75]*5)
        self.assertEqual([r["round"] for r in rows],list(range(1,7)))
        calls.clear()
        def bad():
            calls.append(1)
            raise SystemExit("transport")
        with self.assertRaises(SystemExit):
            d.collect(bad,lambda _:self.fail("unexpected save"),clock=lambda:0,sleep=lambda _:self.fail("unexpected retry"))
        self.assertEqual(len(calls),1)

    def test_summary_is_allowlisted_and_reserve_negative_evidence_survives(self):
        sha="a"*64
        first={name:{"state":"ok","code":"form_available" if name=="reserve" else "ok","ms":100,"raw":"private"}
               for name in d.PROBE_NAMES}
        observation={"decision":"keep_main","main_classification":"healthy","confirmation":None,
                     "combinedFallback":False,"dns_changed":False,"reserve_form_only":True,
                     "mode":"observe_only","first":first,"second":None}
        body={"diagnosticOnly":True,"readOnly":True,"paymentsCreated":0,"bundleSha256":sha,
              "durationMs":1000,"observation":observation}
        good=d.summarize(body,sha)
        self.assertTrue(good["mainHealthy"])
        self.assertTrue(good["reserveFormReady"])
        self.assertNotIn("private",str(good))
        failed={**first,"reserve":{"state":"down","code":"http_5xx","ms":200}}
        fallback=d.summarize({**body,"observation":{**observation,"decision":"hold","main_classification":"uncertain",
                       "combinedFallback":True,"combinedFirst":failed}},sha)
        self.assertFalse(fallback["reserveFormReady"])
        self.assertFalse(fallback["mainHealthy"])
        for bad in ({**body,"bundleSha256":"wrong"},{**body,"paymentsCreated":1},
                    {**body,"durationMs":60001},{**body,"observation":{**observation,"decision":"unexpected"}},
                    {**body,"observation":{**observation,"first":{**first,"health":{"state":"ok","code":"arbitrary","ms":10}}}}):
            with self.assertRaises(SystemExit):d.summarize(bad,sha)

    def test_unreviewed_run_has_no_cloud_calls(self):
        with self.assertRaises(SystemExit):
            d.run(lambda *a,**k:self.fail("unexpected cloud call"),{},Path("."),Path("unused"))

    def test_inventory_mismatch_stops_before_publication(self):
        settings={"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_CONFIRM":d.CONFIRM,"AUTO_QR_ACTION":"diagnostic"}
        with patch.object(d,"inventory",return_value=({}, {}, {}, "caller","automatic",{})),patch.object(d,"write_report"):
            with self.assertRaises(SystemExit):
                d.run(lambda *a,**k:self.fail("unexpected cloud call"),settings,Path("."),Path("unused"))
