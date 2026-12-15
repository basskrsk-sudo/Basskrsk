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
        self.assertEqual(tag,"$latest")
        self.assertEqual(set(d.env_for(sha)),{"RESERVE_COMBINED_DIAGNOSTIC","RESERVE_COMBINED_DIAGNOSTIC_SHA256"})

    def test_exact_version_has_no_service_account_or_credentials(self):
        sha,tag=d.identity(b"fixture")
        v={"functionId":d.FID,"id":"a"*20,"status":"ACTIVE","tags":[tag],
           "description":d.PREFIX+sha,"runtime":"nodejs22","entrypoint":"index.handler",
           "resources":{"memory":"268435456"},"executionTimeout":"60s","environment":d.env_for(sha)}
        self.assertTrue(d.exact_version(v,sha,tag))
        for key,value in (("serviceAccountId","b"*20),("secrets",[{}]),("environment",{**d.env_for(sha),"SECRET":"x"}),
                          ("description","other"),("tags",["unrelated"]),("resources",{"memory":"134217728"})):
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


    def test_existing_latest_does_not_require_spare_named_tag(self):
        from reserve_auto_prepare import tag_capacity
        rows=[{"functionId":d.FID,"id":"a"*20,"tags":["$latest",*[f"pin{i}" for i in range(9)]]}]
        cap=tag_capacity(rows,d.FID,"$latest")
        self.assertEqual(cap["total"],10)
        self.assertTrue(cap["candidateExists"])
        self.assertFalse(tag_capacity(rows,d.FID,"new-diagnostic")["freeForCandidate"])

    def test_run_reuses_latest_slot_and_checks_all_named_pins(self):
        settings={"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_CONFIRM":d.CONFIRM,"AUTO_QR_ACTION":"diagnostic"}
        raw=b"fixture"
        sha,tag=d.identity(raw)
        current={"id":d.SERIAL_VERSION,"functionId":d.FID,"tags":["$latest","auto-qr-live-v1",*[f"pin{i}" for i in range(8)]],
                 "environment":{"RESERVE_AUTO_SOURCE_SHA":d.SERIAL_SOURCE}}
        diag={"id":"b"*20,"functionId":d.FID,"status":"ACTIVE","tags":["$latest"],
              "description":d.PREFIX+sha,"runtime":"nodejs22","entrypoint":"index.handler",
              "resources":{"memory":"268435456"},"executionTimeout":"60s","environment":d.env_for(sha)}
        state={"mode":"force_main","revision":8,"target":"main","mainHealthy":True,"reserveReady":True}
        published=False
        calls=[]
        def rows(*_):
            return ([{**current,"tags":current["tags"][1:]},diag] if published else [current])
        def request(url,payload=None,**kwargs):
            nonlocal published
            self.assertEqual(url,d.FUNCTIONS+"/versions")
            self.assertNotIn("tag",payload)
            self.assertNotIn("serviceAccountId",payload)
            self.assertFalse(published)
            published=True
            calls.append(url)
            return {"id":diag["id"]}
        observation={"mainHealthy":True,"reserveFormReady":True,"combinedFallback":False}
        with patch.object(d,"inventory",return_value=({}, {}, {}, "caller","manual",{"status":"PAUSED"})), \
             patch.object(d,"digest",return_value=d.OLD_SPEC),patch.object(d,"timer_kind",return_value="staged"), \
             patch.object(d,"candidate",return_value=current),patch.object(d,"gateway_binding",return_value=None), \
             patch.object(d,"consistent_status",return_value=state),patch.object(d,"manual_status",return_value=state), \
             patch.object(d,"bundle",return_value=raw),patch.object(d,"versions",side_effect=rows), \
             patch.object(d,"version",side_effect=lambda *_:diag if published else current), \
             patch.object(d,"wait",side_effect=lambda _,result:result),patch.object(d,"write_report"), \
             patch.object(d,"invoke",return_value={}),patch.object(d,"object_body",return_value={}), \
             patch.object(d,"summarize",return_value=observation), \
             patch.object(d,"collect",side_effect=lambda probe,save:[probe() for _ in range(6)]):
            report=d.run(request,settings,Path("."),Path("unused"))
            self.assertEqual(report["stage"],"diagnostic_complete")
            self.assertEqual(report["newCloudVersionsCreated"],1)
            self.assertEqual(len(calls),1)
            reused=d.run(request,settings,Path("."),Path("unused"))
            self.assertEqual(reused["newCloudVersionsCreated"],0)
            self.assertEqual(len(calls),1)

    def test_warm_diagnostic_requires_review_and_exact_profile(self):
        good={"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_CONFIRM":d.CONFIRM,"AUTO_QR_ACTION":d.WARM_ACTION}
        d.authorize(good)
        with self.assertRaises(SystemExit):d.authorize({**good,"AUTO_QR_CONFIRM":""})
        sha,tag=d.identity(b"warm")
        v={"functionId":d.FID,"id":"a"*20,"status":"ACTIVE","tags":[tag],
           "description":d.WARM_PREFIX+sha,"runtime":"nodejs22","entrypoint":"index.handler",
           "resources":{"memory":"268435456"},"executionTimeout":"60s","environment":d.env_for(sha,True)}
        self.assertTrue(d.exact_version(v,sha,tag,True))
        self.assertFalse(d.exact_version(v,sha,tag))
        self.assertFalse(d.exact_version({**v,"tags":[tag,"auto-qr-live-v1"]},sha,tag,True))
        self.assertFalse(d.exact_version({**v,"environment":d.env_for(sha)},sha,tag,True))

    def test_warm_summary_rejects_old_runtime_and_keeps_fallback_duration(self):
        sha="a"*64
        first={name:{"state":"ok","code":"form_available" if name=="reserve" else "ok","ms":100}
               for name in d.PROBE_NAMES}
        observation={"decision":"hold","main_classification":"uncertain","confirmation":"healthy",
                     "combinedFallback":True,"dns_changed":False,"reserve_form_only":True,
                     "mode":"observe_only","first":first,"second":first,"warmFirst":True,"combinedSkipped":True}
        body={"diagnosticOnly":True,"readOnly":True,"paymentsCreated":0,"bundleSha256":sha,
              "profile":d.WARM_PROFILE,"durationMs":12000,"observation":observation}
        good=d.summarize(body,sha,True)
        self.assertEqual(good["durationMs"],12000)
        self.assertTrue(good["combinedSkipped"])
        self.assertFalse(good["mainHealthy"])
        with self.assertRaises(SystemExit):d.summarize({**body,"profile":"old"},sha,True)
        with self.assertRaises(SystemExit):d.summarize({**body,"observation":{**observation,"warmFirst":False}},sha,True)

    def test_warm_run_only_publishes_from_exact_v5_and_reuses_version(self):
        settings={"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_CONFIRM":d.CONFIRM,"AUTO_QR_ACTION":d.WARM_ACTION}
        raw=b"warm fixture";sha,tag=d.identity(raw)
        current={"id":d.WARM_BASE_ID,"functionId":d.FID,"tags":["$latest","auto-qr-live-v1"],
                 "environment":{"RESERVE_AUTO_SOURCE_SHA":d.WARM_BASE_SOURCE}}
        diag={"id":"b"*20,"functionId":d.FID,"status":"ACTIVE","tags":["$latest"],
              "description":d.WARM_PREFIX+sha,"runtime":"nodejs22","entrypoint":"index.handler",
              "resources":{"memory":"268435456"},"executionTimeout":"60s","environment":d.env_for(sha,True)}
        state={"mode":"force_main","revision":8,"target":"main","mainHealthy":True,"reserveReady":True}
        published=False
        calls=[]
        def rows(*_):
            return ([{**current,"tags":current["tags"][1:]},diag] if published else [current])
        def request(url,payload=None,**kwargs):
            nonlocal published
            self.assertEqual(url,d.FUNCTIONS+"/versions")
            self.assertNotIn("tag",payload)
            self.assertNotIn("serviceAccountId",payload)
            self.assertEqual(payload["environment"],d.env_for(sha,True))
            self.assertFalse(published)
            published=True;calls.append(url)
            return {"id":diag["id"]}
        observation={"mainHealthy":True,"reserveFormReady":True,"combinedFallback":False,"durationMs":1800}
        with patch.object(d,"inventory",return_value=({}, {}, {}, "caller","manual",{"status":"PAUSED"})), \
             patch.object(d,"digest",return_value=d.OLD_SPEC),patch.object(d,"timer_kind",return_value="staged"), \
             patch.object(d,"candidate",return_value=current),patch.object(d,"combined_source",return_value=d.WARM_BASE_SOURCE), \
             patch.object(d,"gateway_binding",return_value=None),patch.object(d,"consistent_status",return_value=state), \
             patch.object(d,"manual_status",return_value=state),patch.object(d,"bundle",return_value=raw), \
             patch.object(d,"versions",side_effect=rows),patch.object(d,"version",side_effect=lambda *_:diag if published else current), \
             patch.object(d,"wait",side_effect=lambda _,result:result),patch.object(d,"write_report"), \
             patch.object(d,"invoke",return_value={}),patch.object(d,"object_body",return_value={}), \
             patch.object(d,"summarize",return_value=observation), \
             patch.object(d,"collect",side_effect=lambda probe,save:[probe() for _ in range(6)]):
            report=d.run(request,settings,Path("."),Path("unused"))
            self.assertEqual(report["stage"],"diagnostic_complete")
            self.assertEqual(report["newCloudVersionsCreated"],1)
            self.assertTrue(report["projectionExcludesSdkAndState"])
            self.assertFalse(report["budgetAcceptanceVerified"])
            self.assertEqual(d.run(request,settings,Path("."),Path("unused"))["newCloudVersionsCreated"],0)
            self.assertEqual(len(calls),1)
            with patch.object(d,"combined_source",return_value=None):
                with self.assertRaises(SystemExit):d.run(request,settings,Path("."),Path("unused"))
