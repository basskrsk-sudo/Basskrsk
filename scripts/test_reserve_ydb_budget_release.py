import copy
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch
import reserve_auto_release as r
import reserve_ydb_budget_release as b
from reserve_release_plan import RUNTIME, SERVING_VERSION, SERVING_SOURCE

from reserve_manual_deploy import OLD,ANY,EXT,TAG,extend
from reserve_auto_prepare import digest,proposal

def gateway_fixture():
    op={"responses":{"302":{"description":"Redirect"}},EXT:{"type":"cloud_functions","function_id":r.FID,"tag":"qr-redirect","service_account_id":"b"*20,"payload_format_version":"1.0"}}
    old=extend({"openapi":"3.0.0","info":{"title":"QR","version":"1"},"servers":[{"url":"https://"+r.QR_HOST}],"paths":{p:{ANY:copy.deepcopy(op)} for p in OLD}},r.FID,TAG)
    baseline=proposal(old,r.FID,r.LIVE_TAG)
    strict=copy.deepcopy(baseline)
    strict["paths"][r.STATUS]["x-yc-apigateway-cors"]={"origin":False}
    attached=copy.deepcopy(strict)
    attached["servers"].append({"url":"https://"+r.NEW_HOST})
    return old,baseline,strict,attached

class BudgetGatewayTests(unittest.TestCase):
    def test_exact_pins_with_verified_attached_host(self):
        old,baseline,strict,attached=gateway_fixture()
        original=copy.deepcopy(attached)
        binding=(r.NEW_HOST,"d"*20,"c"*20)
        with patch.object(r,"OLD_SPEC",digest(old)),patch.object(r,"AFTER_SPEC",digest(baseline)),patch.object(r,"ATTACHED_BUDGET_SPEC",digest(attached)):
            self.assertEqual(r.budget_gateway_pair(attached,binding),(old,attached,"b"*20,"automatic"))
            self.assertEqual(r.budget_gateway_pair(strict,None),(old,strict,"b"*20,"automatic"))
            self.assertEqual(attached,original)
            with self.assertRaises(SystemExit):r.gateway_pair(attached)
            for wrong in (None,(r.NEW_HOST,"bad","c"*20),("evil.example","d"*20,"c"*20)):
                with self.assertRaises(SystemExit):r.budget_gateway_pair(attached,wrong)

    def test_rejects_unreviewed_drift_and_wrong_cors(self):
        old,baseline,strict,attached=gateway_fixture()
        binding=(r.NEW_HOST,"d"*20,"c"*20)
        changes=[]
        v=copy.deepcopy(attached);v["paths"]["/q"]["get"][EXT]["tag"]="$latest";changes.append(v)
        v=copy.deepcopy(attached);v["paths"]["/q"]["get"][EXT]["service_account_id"]="e"*20;changes.append(v)
        v=copy.deepcopy(attached);v["paths"][r.STATUS]["x-yc-apigateway-cors"]={"origin":"*"};changes.append(v)
        v=copy.deepcopy(attached);v["paths"]["/q/status"]["get"][EXT]["function_id"]="e"*20;changes.append(v)
        v=copy.deepcopy(attached);v["servers"][1]["url"]="https://evil.example";changes.append(v)
        v=copy.deepcopy(attached);v["servers"][1]["url"]="https://"+r.NEW_HOST+"?q=1";changes.append(v)
        v=copy.deepcopy(attached);v["servers"][1]["variables"]={};changes.append(v)
        v=copy.deepcopy(attached);v["info"]["title"]="Changed";changes.append(v)
        v=copy.deepcopy(attached);v["servers"].append({"url":"https://"+r.NEW_HOST});changes.append(v)
        with patch.object(r,"OLD_SPEC",digest(old)),patch.object(r,"AFTER_SPEC",digest(baseline)),patch.object(r,"ATTACHED_BUDGET_SPEC",digest(attached)):
            for change in changes:
                with self.subTest(change=digest(change)):
                    with self.assertRaises(SystemExit):r.budget_gateway_pair(change,binding)
                    with patch.object(r,"ATTACHED_BUDGET_SPEC",digest(change)):
                        with self.assertRaises(SystemExit):r.budget_gateway_pair(change,binding)
            with self.assertRaises(SystemExit):r.budget_gateway_pair(baseline,None)

    def test_budget_dispatch_does_not_run_legacy_inventory(self):
        with tempfile.TemporaryDirectory() as td,patch.object(r,"inventory") as legacy,patch.object(b,"operate",return_value={"readOnly":True}) as op:
            result=r.release(None,{"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"budget-preflight"},Path(td)/"report.json")
            self.assertTrue(result["readOnly"])
            legacy.assert_not_called()
            op.assert_called_once()

    def test_current_uses_alias_only_inventory_and_exact_timer(self):
        _,_,_,actual=gateway_fixture()
        timer={"id":r.LIVE_TRIGGER,"status":"ACTIVE"}
        v={"id":SERVING_VERSION}
        binding=(r.NEW_HOST,"d"*20,"c"*20)
        with patch.object(r,"inventory",return_value=({},None,actual,"b"*20,"automatic",timer)) as inv,patch.object(r,"gateway_binding",return_value=binding),patch.object(r,"candidate",return_value=v),patch.object(r,"timer_kind",return_value="live3v6"),patch.object(r,"warm_source",return_value=SERVING_SOURCE):
            self.assertEqual(b.current(None),({},actual,"b"*20,timer,binding,v))
            inv.assert_called_once_with(None,budget_only=True)
            timer["status"]="PAUSED"
            with self.assertRaises(SystemExit):b.current(None)

class BudgetReleaseTests(unittest.TestCase):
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
