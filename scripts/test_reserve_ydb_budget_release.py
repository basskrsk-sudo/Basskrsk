import copy
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch
import reserve_auto_release as r
import reserve_ydb_budget_release as b
from reserve_release_plan import RUNTIME, SERVING_VERSION, SERVING_SOURCE
from reserve_manual_deploy import ANY, extend

class BudgetReleaseTests(unittest.TestCase):
    def audited_fixture(self):
        caller="b"*20
        op={"responses":{"302":{"description":"Redirect"}},
            r.EXT:{"type":"cloud_functions","function_id":r.FID,"tag":"qr-redirect",
                   "service_account_id":caller,"payload_format_version":"1.0"}}
        old=extend({"openapi":"3.0.0","info":{"title":"QR","version":"1"},
                    "servers":[{"url":"https://"+r.QR_HOST},{"url":"https://"+r.NEW_HOST}],
                    "paths":{p:{ANY:copy.deepcopy(op)} for p in r.OLD}},r.FID,r.MANUAL_TAG)
        after=r.proposal(old,r.FID,r.LIVE_TAG)
        after["paths"][r.STATUS]["x-yc-apigateway-cors"]={"origin":False}
        return after,caller

    def test_audited_gateway_only_in_budget_path_and_no_gateway_rollback(self):
        actual,caller=self.audited_fixture()
        with patch.object(b,"AUDITED_GATEWAY_SHA256",r.digest(actual)):
            self.assertEqual(b.budget_gateway_pair(actual),(None,actual,caller,"automatic"))
            with self.assertRaises(SystemExit):
                r.gateway_pair(actual)
            changed=copy.deepcopy(actual)
            changed["info"]["title"]="Changed"
            with self.assertRaises(SystemExit):
                b.budget_gateway_pair(changed)

    def test_audit_hash_alone_cannot_accept_changed_runtime_semantics(self):
        actual,_=self.audited_fixture()
        mutations=[
            lambda s:s["paths"][r.STATUS].update({"x-yc-apigateway-cors":{"origin":True}}),
            lambda s:s["paths"][r.STATUS]["get"][r.EXT].update({"tag":"$latest"}),
            lambda s:s["paths"]["/q"]["get"][r.EXT].update({"service_account_id":"c"*20}),
            lambda s:s["servers"][1].update({"url":"https://unknown.example"}),
            lambda s:s["paths"].update({"/unexpected":{}}),
            lambda s:s.update({"security":[{}]})
        ]
        for change in mutations:
            wrong=copy.deepcopy(actual)
            change(wrong)
            with patch.object(b,"AUDITED_GATEWAY_SHA256",r.digest(wrong)):
                with self.assertRaises(SystemExit):
                    b.budget_gateway_pair(wrong)

    def test_audited_gateway_requires_existing_domain_and_active_timer(self):
        actual,caller=self.audited_fixture()
        state=({},None,actual,caller,"automatic",{"status":"ACTIVE"})
        with patch.object(b,"AUDITED_GATEWAY_SHA256",r.digest(actual)),patch.object(r,"inventory",return_value=state) as inv,patch.object(r,"gateway_binding",return_value=None) as binding,patch.object(r,"candidate",return_value={"id":SERVING_VERSION}),patch.object(r,"timer_kind",return_value="live3v6") as kind,patch.object(r,"warm_source",return_value=SERVING_SOURCE):
            with self.assertRaises(SystemExit):b.current(None)
            binding.return_value=("attached","domain-id","cert-id")
            self.assertEqual(b.current(None)[1],actual)
            inv.assert_called_with(None,gateway_pair_fn=b.budget_gateway_pair)
            kind.return_value="staged"
            with self.assertRaises(SystemExit):b.current(None)

    def test_explicit_authorization(self):
        for action in b.ACTIONS:
            with self.assertRaises(SystemExit):
                r.authorize({"GITHUB_EVENT_NAME":"push","AUTO_QR_ACTION":action})
        self.assertEqual(r.authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"budget-preflight"}),"budget-preflight")
        for confirmation in ("",r.HOTFIX_CONFIRM):
            with self.assertRaises(SystemExit):
                r.authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"budget-enable","AUTO_QR_CONFIRM":confirmation})
        for confirmation in (b.CONFIRM,b.ROTATE_CONFIRM):
            self.assertEqual(r.authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"budget-enable","AUTO_QR_CONFIRM":confirmation}),"budget-enable")

    def test_only_two_source_changes(self):
        changed=[]
        base=Path(__file__).parent
        for path,sha in RUNTIME.items():
            name="index.js" if path.endswith("/reserve-auto-router.cjs") else Path(path).name
            if sha!=b.EXPECTED[name]:
                changed.append(name)
                self.assertEqual(b.git_blob((base/Path(path).name).read_bytes()),b.EXPECTED[name])
        self.assertEqual(set(changed),{"index.js","reserve-ydb-store.cjs"})
        self.assertEqual(len(b.EXPECTED),len(RUNTIME))

    def test_rollback_preference(self):
        old={"id":SERVING_VERSION}
        with patch.object(b,"pins",return_value={"prior":SERVING_VERSION}):
            self.assertEqual(b.rollback_plan(None,[],old,{}),("prior",False,None))
        with patch.object(b,"pins",return_value={}),patch.object(b,"tag_capacity",return_value={"freeForCandidate":True}):
            self.assertEqual(b.rollback_plan(None,[],old,{}),(b.PIN,True,None))
        with patch.object(b,"pins",return_value={"unrelated":"other"}),patch.object(b,"tag_capacity",return_value={"freeForCandidate":False}):
            with self.assertRaises(SystemExit):
                b.rollback_plan(None,[],old,{})

    def test_rollback_rotation_requires_exact_history_and_no_scaling_policy(self):
        old={"id":SERVING_VERSION}
        previous={"id":b.RESUME_CANDIDATE,"tags":[b.ROLLBACK_TAG]}
        with patch.object(b,"pins",return_value={b.ROLLBACK_TAG:b.RESUME_CANDIDATE}),patch.object(b,"tag_capacity",return_value={"freeForCandidate":False}),patch.object(b,"version",return_value=previous),patch.object(r,"notice_predecessor",side_effect=lambda v:b.RESUME_CANDIDATE if v is old else b.RESUME_PREVIOUS),patch.object(r,"warm_source",return_value=b.RESUME_SOURCE):
            self.assertEqual(b.rollback_plan(lambda url:{"scalingPolicies":[]},[],old,{}),(b.ROLLBACK_TAG,True,b.RESUME_CANDIDATE))
            with self.assertRaises(SystemExit):
                b.rollback_plan(lambda url:{"scalingPolicies":[{"functionId":r.FID,"tag":b.ROLLBACK_TAG}]},[],old,{})

    def test_bundle_rejects_unreviewed_content(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/"bundle.zip"
            with zipfile.ZipFile(path,"w") as z:
                for name in set(b.EXPECTED)|{"package.json","package-lock.json"}:
                    z.writestr(name,"not-reviewed")
            with self.assertRaises(SystemExit):
                b.verify_bundle(path)

    def test_read_only_and_rotation_refusal_do_not_write(self):
        old={"id":SERVING_VERSION,"environment":{}}
        request=lambda *a,**k:self.fail("Unexpected cloud request")
        saved=[]
        save=lambda stage,**fields:saved.append((stage,fields))
        with patch.object(b,"current",return_value=({},{},"caller",{"id":"timer","rule":{}},"binding",old)),patch.object(b,"environment",return_value={}),patch.object(b,"exact_manual"),patch.object(r,"warm_source",return_value=SERVING_SOURCE),patch.object(r,"notice_predecessor",return_value=b.RESUME_CANDIDATE),patch.object(b,"versions",return_value=[]),patch.object(b,"pins",return_value={}),patch.object(b,"version",return_value=old),patch.object(b,"rollback_plan",return_value=(b.ROLLBACK_TAG,True,b.RESUME_CANDIDATE)):
            b.operate(request,None,{"GITHUB_EVENT_NAME":"workflow_dispatch"},None,"budget-preflight",save,{})
            self.assertTrue(saved[-1][1]["readOnly"])
            self.assertTrue(saved[-1][1]["rollbackReplacementRequired"])
            with self.assertRaises(SystemExit):
                b.operate(request,None,{"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_CONFIRM":b.CONFIRM},None,"budget-enable",save,{})
            with self.assertRaises(SystemExit):
                b.operate(request,None,{"GITHUB_EVENT_NAME":"push","AUTO_QR_CONFIRM":b.ROTATE_CONFIRM},None,"budget-enable",save,{})
