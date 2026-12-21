import unittest
from contextlib import ExitStack
from tempfile import TemporaryDirectory
from pathlib import Path
from unittest.mock import patch
import json

import reserve_auto_release as r
import reserve_max_help_release as h
from reserve_auto_stage import MEMORY
from reserve_integrated_deploy import RUNTIME

OLD="a"*20
NEW="b"*20
SOURCE="c"*40
PREVIOUS="d"*40
ENV={"RESERVE_MANUAL_ROUTER":"1","EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1","RESERVE_MANUAL_SECRET":"a"*64}
def v(ident,source,tags,help=False):
    return {"id":ident,"functionId":r.FID,"status":"ACTIVE","tags":tags,
            "description":r.WARM_HELP_DESC+source+" "+OLD if help else r.WARM_DESC+source,
            "environment":{**r.warm_env(ENV,source),**({"RESERVE_MAX_CUSTOMER_HELP":"1"} if help else {})},
            "runtime":"nodejs22","entrypoint":"index.handler","serviceAccountId":RUNTIME,
            "resources":{"memory":MEMORY},"executionTimeout":"60s"}

def state(source=PREVIOUS,**kw):
    return {"mode":"auto","revision":11,"target":"main","telemetryFresh":True,
            "sampleProfile":r.WARM_PROFILE,"sampleMain":"healthy","sampleReserveReady":True,
            "mainHealthy":True,"reserveReady":True,"sourceSha":source,**kw}


class Tests(unittest.TestCase):
    def fixture(self):
        stack=ExitStack()
        self.addCleanup(stack.close)
        self.rows=[v(OLD,PREVIOUS,["$latest",r.LIVE_TAG])]
        self.writes=[]
        self.report={}
        self.settings={"GITHUB_EVENT_NAME":"workflow_dispatch","GITHUB_SHA":SOURCE,"AUTO_QR_CONFIRM":r.HELP_CONFIRM}
        def version(_get,_fid,tag):
            matches=[x for x in self.rows if tag in x["tags"]]
            self.assertEqual(len(matches),1)
            return matches[0]
        self.version=version
        def current(get):
            return ({},{"paths":{}},"caller",{"id":"timer","rule":{}},"binding",version(None,r.FID,r.LIVE_TAG))
        def status(_request,_get,ident):
            self.assertEqual(version(None,r.FID,r.LIVE_TAG)["id"],ident)
            return state(version(None,r.FID,r.LIVE_TAG)["environment"]["RESERVE_AUTO_SOURCE_SHA"])
        def request(url,payload=None,label=""):
            self.writes.append((url,payload))
            if url==h.FUNCTIONS+"/versions":
                self.assertNotIn("tag",payload)
                self.assertEqual(payload["environment"],v(NEW,SOURCE,[],True)["environment"])
                for x in self.rows:
                    if "$latest" in x["tags"]:x["tags"].remove("$latest")
                self.rows.append(v(NEW,SOURCE,["$latest"],True))
                return {"done":True,"response":{"id":NEW}}
            self.assertRegex(url,r"/versions/[a-z0-9]{20}:setTag$")
            ident=url.split("/")[-1].split(":")[0]
            tag=payload["tag"]
            for x in self.rows:
                if tag in x["tags"]:x["tags"].remove(tag)
            next(x for x in self.rows if x["id"]==ident)["tags"].append(tag)
            return {"done":True,"response":{}}
        self.request=request
        def invoke(_req,_fid,tag,event):
            if event.get("httpMethod"):return {"statusCode":401,"body":"{}"}
            x=version(None,r.FID,tag)
            source=x["environment"]["RESERVE_AUTO_SOURCE_SHA"]
            body=({"ok":True,"customerHelpEnabled":True,"sourceSha":source}
                if event["action"]=="reserve-customer-help-status" else {"ok":True,"status":state(source)})
            return {"statusCode":200,"body":json.dumps(body)}
        self.primary=stack.enter_context(patch.object(h,"primary_guard"))
        self.max=stack.enter_context(patch.object(h,"max_guard"))
        self.public=stack.enter_context(patch.object(h,"public_verify"))
        self.noop=stack.enter_context(patch.object(h,"cloud_noop",return_value=True))
        self.invoke=stack.enter_context(patch.object(h,"invoke",side_effect=invoke))
        for name,value in (("current",current),("versions",lambda *a:self.rows),("version",version),("environment",lambda *a:ENV),("exact_manual",lambda *a:None)):
            stack.enter_context(patch.object(h,name,side_effect=value))
        self.status=stack.enter_context(patch.object(r,"consistent_status",side_effect=status))
        self.read=stack.enter_context(patch.object(r,"read_status_retry",side_effect=lambda _req,tag=r.LIVE_TAG:state(version(None,r.FID,tag)["environment"]["RESERVE_AUTO_SOURCE_SHA"])))
        d=stack.enter_context(TemporaryDirectory())
        self.bundle=Path(d)/"bundle.zip"
        self.bundle.write_bytes(b"fixture")
        def save(stage,**fields):self.report.update(stage=stage,**fields)
        self.run_action=lambda action:h.operate(self.request,lambda u:self.fail("unexpected get"),self.settings,self.bundle,action,save,self.report)

    def test_preflight_has_no_writes(self):
        self.fixture()
        report=self.run_action("help-preflight")
        self.assertEqual(report["stage"],"help_preflight_complete")
        self.assertTrue(report["rollbackPinNeedsCreation"])
        self.assertEqual(self.writes,[])
        self.noop.assert_not_called()

    def test_explicit_enable_and_rollback_only_existing_alias(self):
        self.fixture()
        report=self.run_action("help-enable")
        self.assertEqual(report["stage"],"help_enabled")
        self.assertTrue(report["customerHelpEnabled"])
        self.assertFalse(report["realCustomerDeliveryVerified"])
        self.assertEqual(report["newCloudVersionsCreated"],1)
        self.assertEqual(report["newCustomTagsCreated"],1)
        self.assertEqual(len(self.writes),3)
        self.assertEqual(self.version(None,r.FID,h.ROLLBACK_TAG)["id"],OLD)
        self.assertEqual(self.version(None,r.FID,r.LIVE_TAG)["id"],NEW)
        self.writes.clear()
        self.assertEqual(self.run_action("help-rollback")["stage"],"help_rolled_back")
        self.assertEqual(len(self.writes),1)
        self.assertEqual(self.writes[0][1],{"tag":r.LIVE_TAG})
        self.assertEqual(self.version(None,r.FID,r.LIVE_TAG)["id"],OLD)

    def test_blocked_primary_and_full_tag_inventory(self):
        self.fixture()
        self.primary.side_effect=SystemExit("old Amvera guard")
        with self.assertRaisesRegex(SystemExit,"old Amvera"):self.run_action("help-enable")
        self.assertEqual(self.writes,[])
        self.primary.side_effect=None
        self.rows.append(v("z"*20,PREVIOUS,["pin-"+str(i) for i in range(8)]))
        with self.assertRaisesRegex(SystemExit,"No free rollback tag capacity"):self.run_action("help-enable")
        self.assertEqual(self.writes,[])

    def test_existing_pin_and_previously_published_exact_version_reused(self):
        self.fixture()
        self.rows[0]["tags"]=[r.LIVE_TAG,"existing-pin"]
        self.rows.append(v(NEW,SOURCE,["$latest"],True))
        self.assertEqual(self.run_action("help-enable")["stage"],"help_enabled")
        self.assertEqual(len(self.writes),1)
        self.assertEqual(self.writes[0][1],{"tag":r.LIVE_TAG})

    def test_unsigned_candidate_is_rejected_before_alias_move(self):
        self.fixture()
        original=self.invoke.side_effect
        self.invoke.side_effect=lambda *a:{"statusCode":200,"body":"{}"} if a[-1].get("httpMethod") else original(*a)
        with self.assertRaisesRegex(SystemExit,"Unsigned MAX event accepted"):self.run_action("help-enable")
        self.assertEqual(len(self.writes),2)
        self.assertEqual(self.version(None,r.FID,r.LIVE_TAG)["id"],OLD)

    def test_failed_public_noop_restores_previous_alias(self):
        self.fixture()
        self.noop.return_value=False
        with self.assertRaisesRegex(SystemExit,"post-release verification failed"):self.run_action("help-enable")
        self.assertEqual(self.report["stage"],"help_recovery_confirmed")
        self.assertEqual(len(self.writes),4)
        self.assertEqual(self.version(None,r.FID,r.LIVE_TAG)["id"],OLD)

    def test_unknown_latest_and_unhealthy_state_fail_closed(self):
        self.fixture()
        self.rows[0]["tags"].remove("$latest")
        self.rows.append(v("z"*20,PREVIOUS,["$latest"]))
        with self.assertRaisesRegex(SystemExit,"Unexpected latest"):self.run_action("help-enable")
        self.assertEqual(self.writes,[])
        self.status.side_effect=None
        self.status.return_value=state(reserveReady=False)
        with self.assertRaisesRegex(SystemExit,"Healthy automatic"):self.run_action("help-enable")
        self.assertEqual(self.writes,[])

    def test_authorization_and_exact_runtime_environment(self):
        for action in ("help-enable","help-rollback"):
            for event,confirmation in (("push",r.HELP_CONFIRM),("workflow_dispatch","")):
                with self.assertRaises(SystemExit):r.authorize({"AUTO_QR_ACTION":action,"GITHUB_EVENT_NAME":event,"AUTO_QR_CONFIRM":confirmation})
            self.assertEqual(r.authorize({"AUTO_QR_ACTION":action,"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_CONFIRM":r.HELP_CONFIRM}),action)
        new=v(NEW,SOURCE,["$latest"],True)
        self.assertEqual(r.warm_source(new,ENV),SOURCE)
        self.assertEqual(r.help_predecessor(new),OLD)
        for key in ("RESERVE_MAX_CUSTOMER_HELP","RESERVE_AUTO_TRIGGER_ID","EMERGENCY_ENABLED"):
            bad={**new,"environment":{**new["environment"],key:"wrong"}}
            self.assertIsNone(r.warm_source(bad,ENV))
