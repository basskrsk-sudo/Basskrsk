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
        self.candidate=lambda tags:v(NEW,SOURCE,tags,True)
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
                self.assertEqual(payload["environment"],self.candidate([])["environment"])
                self.assertEqual(payload["description"],self.candidate([])["description"])
                for x in self.rows:
                    if "$latest" in x["tags"]:x["tags"].remove("$latest")
                self.rows.append(self.candidate(["$latest"]))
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
            if event["action"]=="reserve-route-notice-status":
                body={"ok":True,"customerHelpEnabled":True,"routeNoticesEnabled":x["environment"].get("RESERVE_AUTO_ROUTE_NOTICES")=="1","sourceSha":source}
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
        self.single_read=stack.enter_context(patch.object(r,"read_status",side_effect=lambda _req,tag=r.LIVE_TAG:state(version(None,r.FID,tag)["environment"]["RESERVE_AUTO_SOURCE_SHA"])))
        self.sleep=stack.enter_context(patch.object(h.time,"sleep"))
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

    def test_retired_trial_requires_expiry_exact_identity_empty_namespace_and_no_scaling_policy(self):
        import datetime as dt
        env={k:"fixture-"+k for k in ("RESERVE_YDB_ENDPOINT","RESERVE_YDB_DATABASE","RESERVE_CATALOG_BUCKET")}
        old_trial="e"*20
        rows=[v(OLD,PREVIOUS,["$latest",r.LIVE_TAG]),{"id":old_trial,"functionId":r.FID,"tags":[h.FAILED_TAG]}]
        verified={"id":old_trial,"tags":[h.FAILED_TAG]}
        checked_at=h.FAILED_START+dt.timedelta(days=2)
        def get(url):
            self.assertEqual(url,h.FUNCTIONS+"/functions/"+r.FID+"/scalingPolicies?pageSize=100")
            return {"scalingPolicies":[]}
        empty={"statusCode":200,"body":json.dumps({"ok":True,"samples":[]})}
        with patch.object(h,"verify_candidate",return_value=verified) as verify,patch.object(h,"invoke",return_value=empty) as invoke:
            self.assertEqual(h.retired_trial(None,get,env,rows,OLD,now=checked_at),old_trial)
            verify.assert_called_once()
            self.assertEqual(verify.call_args.args[2:4],(h.FAILED_TAG,h.FAILED_DESC))
            invoke.assert_called_once_with(None,r.FID,h.FAILED_TAG,{"action":"trial-status","testId":h.FAILED_TEST})
            for invalid in (
                {"nextPageToken":"more"},
                {"unexpected":"response"},
                {"scalingPolicies":[{"functionId":r.FID,"tag":h.FAILED_TAG}]},
                {"scalingPolicies":[{"functionId":"unknown","tag":"other"}]},
                {"scalingPolicies":"invalid"},
            ):
                with self.assertRaises(SystemExit):h.retired_trial(None,lambda _:invalid,env,rows,OLD,now=checked_at)
            with self.assertRaises(SystemExit):h.retired_trial(None,get,env,rows,OLD,now=h.FAILED_START)
            rows[1]["tags"].append("another-pin")
            with self.assertRaises(SystemExit):h.retired_trial(None,get,env,rows,OLD,now=checked_at)
            rows[1]["tags"].pop()
            invoke.return_value={"statusCode":200,"body":json.dumps({"ok":True,"samples":[{}]})}
            with self.assertRaises(SystemExit):h.retired_trial(None,get,env,rows,OLD,now=checked_at)

    def test_full_capacity_retirement_preflight_and_unapproved_enable_do_not_write(self):
        self.fixture()
        self.rows.append(v("z"*20,PREVIOUS,[h.FAILED_TAG]))
        self.rows.append(v("y"*20,PREVIOUS,["pin-"+str(i) for i in range(7)]))
        with patch.object(h,"retired_trial",return_value="z"*20):
            self.assertTrue(self.run_action("help-preflight")["retirementRequired"])
            self.assertEqual(self.writes,[])
            with self.assertRaisesRegex(SystemExit,"retirement confirmation"):self.run_action("help-enable")
            self.assertEqual(self.writes,[])

    def test_retirement_only_explicitly_authorized_and_then_previous_version_is_pinned(self):
        self.fixture()
        self.rows.append(v("z"*20,PREVIOUS,[h.FAILED_TAG]))
        self.rows.append(v("y"*20,PREVIOUS,["pin-"+str(i) for i in range(7)]))
        original=self.request
        def request(url,payload=None,label=""):
            if url.endswith(":removeTag"):
                self.assertEqual(url,h.FUNCTIONS+"/versions/"+"z"*20+":removeTag")
                self.assertEqual(payload,{"tag":h.FAILED_TAG})
                self.writes.append((url,payload))
                next(vv for vv in self.rows if vv["id"]=="z"*20)["tags"].remove(h.FAILED_TAG)
                return {"done":True,"response":{}}
            return original(url,payload,label)
        self.settings["AUTO_QR_CONFIRM"]=r.HELP_RETIRE_CONFIRM
        with patch.object(h,"retired_trial",return_value="z"*20) as retired:
            def save(stage,**fields):self.report.update(stage=stage,**fields)
            result=h.operate(request,lambda _:self.fail("unexpected get"),self.settings,self.bundle,"help-enable",save,self.report)
            self.assertEqual(result["stage"],"help_enabled")
            self.assertEqual(result["retirementOutcome"],"confirmed")
            self.assertEqual(retired.call_count,2)
            self.assertEqual(len(self.writes),4)
            self.assertEqual(self.writes[0][1],{"tag":h.FAILED_TAG})
            self.assertEqual(self.writes[1][1],{"tag":h.ROLLBACK_TAG})
            self.assertEqual(self.version(None,r.FID,h.ROLLBACK_TAG)["id"],OLD)
            self.assertEqual(self.version(None,r.FID,r.LIVE_TAG)["id"],NEW)

    def test_retire_confirmation_not_valid_for_rollback_or_push(self):
        for event,action in (("push","help-enable"),("workflow_dispatch","help-rollback")):
            with self.assertRaises(SystemExit):r.authorize({"GITHUB_EVENT_NAME":event,"AUTO_QR_ACTION":action,"AUTO_QR_CONFIRM":r.HELP_RETIRE_CONFIRM})
        self.assertEqual(r.authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"help-enable","AUTO_QR_CONFIRM":r.HELP_RETIRE_CONFIRM}),"help-enable")


    def notice_fixture(self,full=False):
        self.fixture()
        help_id="e"*20
        self.rows=[v(OLD,PREVIOUS,[h.ROLLBACK_TAG]),v(help_id,PREVIOUS,["$latest",r.LIVE_TAG],True)]
        def notice(tags):
            row=v(NEW,SOURCE,tags,True)
            row["description"]=r.WARM_NOTICE_DESC+SOURCE+" "+help_id
            row["environment"]["RESERVE_AUTO_ROUTE_NOTICES"]="1"
            return row
        self.candidate=notice
        self.settings["AUTO_QR_CONFIRM"]=r.NOTICE_CONFIRM
        if full:self.rows.append(v("z"*20,PREVIOUS,["pin-"+str(i) for i in range(7)]))
        def get(url):
            self.assertTrue(url.endswith("/scalingPolicies?pageSize=100"))
            return {"scalingPolicies":[]}
        def save(stage,**fields):self.report.update(stage=stage,**fields)
        self.run_action=lambda action:h.operate(self.request,get,self.settings,self.bundle,action,save,self.report)
        return help_id

    def test_notice_enable_rollback_preserves_help(self):
        help_id=self.notice_fixture()
        self.assertEqual(self.run_action("notice-preflight")["stage"],"notice_preflight_complete")
        self.assertEqual(self.writes,[])
        report=self.run_action("notice-enable")
        self.assertEqual(report["stage"],"notice_enabled")
        self.assertTrue(report["routeNoticesEnabled"])
        self.assertTrue(report["customerHelpEnabled"])
        self.assertFalse(report["realNoticeDeliveryVerified"])
        self.assertEqual(self.version(None,r.FID,h.NOTICE_PIN)["id"],help_id)
        self.assertEqual(self.version(None,r.FID,h.ROLLBACK_TAG)["id"],OLD)
        self.assertEqual(self.version(None,r.FID,r.LIVE_TAG)["id"],NEW)
        self.writes.clear()
        report=self.run_action("notice-rollback")
        self.assertEqual(report["stage"],"notice_rolled_back")
        self.assertFalse(report["routeNoticesEnabled"])
        self.assertTrue(report["customerHelpEnabled"])
        self.assertEqual(len(self.writes),1)
        self.assertEqual(self.version(None,r.FID,r.LIVE_TAG)["id"],help_id)

    def test_notice_full_capacity_requires_explicit_rotation(self):
        help_id=self.notice_fixture(full=True)
        self.assertTrue(self.run_action("notice-preflight")["rollbackReplacementRequired"])
        self.assertEqual(self.writes,[])
        with self.assertRaisesRegex(SystemExit,"replacement required"):self.run_action("notice-enable")
        self.assertEqual(self.writes,[])
        self.settings["AUTO_QR_CONFIRM"]=r.NOTICE_ROTATE_CONFIRM
        report=self.run_action("notice-enable")
        self.assertTrue(report["oldRollbackReplaced"])
        self.assertEqual(report["newCustomTagsCreated"],0)
        self.assertEqual(self.version(None,r.FID,h.ROLLBACK_TAG)["id"],help_id)
        self.assertEqual(self.version(None,r.FID,r.LIVE_TAG)["id"],NEW)

    def test_notice_exact_config_and_authorization(self):
        self.notice_fixture()
        row=self.candidate([])
        self.assertEqual(r.warm_source(row,ENV),SOURCE)
        for key in ("RESERVE_AUTO_ROUTE_NOTICES","RESERVE_MAX_CUSTOMER_HELP","RESERVE_AUTO_TRIGGER_ID","EMERGENCY_ENABLED"):
            bad={**row,"environment":{**row["environment"],key:"wrong"}}
            self.assertIsNone(r.warm_source(bad,ENV))
        for action,event,confirmation in (("notice-enable","push",r.NOTICE_CONFIRM),("notice-enable","workflow_dispatch",""),("notice-rollback","workflow_dispatch",r.NOTICE_ROTATE_CONFIRM)):
            with self.assertRaises(SystemExit):
                r.authorize({"AUTO_QR_ACTION":action,"GITHUB_EVENT_NAME":event,"AUTO_QR_CONFIRM":confirmation})



    def resume_fixture(self):
        help_id=self.notice_fixture(full=True)
        self.rows=[v(help_id,PREVIOUS,[r.LIVE_TAG,h.ROLLBACK_TAG],True),self.candidate(["$latest"]),
                   v("z"*20,PREVIOUS,["pin-"+str(i) for i in range(7)])]
        self.settings["AUTO_QR_CONFIRM"]=r.NOTICE_RESUME_CONFIRM
        self.settings["GITHUB_SHA"]="f"*40
        self.bundle=None
        for key,value in (("RESUME_PREVIOUS",help_id),("RESUME_PREVIOUS_SOURCE",PREVIOUS),
                          ("RESUME_CANDIDATE",NEW),("RESUME_SOURCE",SOURCE)):
            p=patch.object(h,key,value);p.start();self.addCleanup(p.stop)
        return help_id

    def test_resume_reuses_exact_106_candidate_and_existing_pin(self):
        help_id=self.resume_fixture()
        report=self.run_action("notice-resume")
        self.assertEqual(report["stage"],"notice_enabled")
        self.assertTrue(report["resumeExistingVersionOnly"])
        self.assertEqual(report["newCloudVersionsCreated"],0)
        self.assertEqual(report["newCustomTagsCreated"],0)
        self.assertEqual(self.writes,[(h.FUNCTIONS+"/versions/"+NEW+":setTag",{"tag":r.LIVE_TAG})])
        self.assertEqual(self.version(None,r.FID,h.ROLLBACK_TAG)["id"],help_id)

    def test_resume_refuses_changed_candidate_and_missing_candidate(self):
        help_id=self.resume_fixture()
        self.rows[1]["description"]=r.WARM_NOTICE_DESC+"f"*40+" "+help_id
        with self.assertRaises(SystemExit):self.run_action("notice-resume")
        self.assertEqual(self.writes,[])
        self.rows.pop(1)
        self.rows[0]["tags"].append("$latest")
        with self.assertRaisesRegex(SystemExit,"exact candidate"):
            self.run_action("notice-resume")
        self.assertEqual(self.writes,[])

    def test_resume_requires_exact_confirmation(self):
        self.resume_fixture()
        self.settings["AUTO_QR_CONFIRM"]=r.NOTICE_CONFIRM
        with self.assertRaises(SystemExit):self.run_action("notice-resume")
        self.assertEqual(self.writes,[])
        for event,confirmation in (("push",r.NOTICE_RESUME_CONFIRM),("workflow_dispatch",r.NOTICE_CONFIRM)):
            with self.assertRaises(SystemExit):
                r.authorize({"AUTO_QR_ACTION":"notice-resume","GITHUB_EVENT_NAME":event,"AUTO_QR_CONFIRM":confirmation})
        self.assertEqual(r.authorize({"AUTO_QR_ACTION":"notice-resume","GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_CONFIRM":r.NOTICE_RESUME_CONFIRM}),"notice-resume")

    def test_resume_tolerates_known_old_source_then_exact_new_and_never_republishes(self):
        self.resume_fixture()
        self.single_read.side_effect=[state(PREVIOUS),r.TransientPrivateStatus("http_503"),state(SOURCE),state(SOURCE),state(SOURCE)]
        report=self.run_action("notice-resume")
        self.assertEqual(report["stage"],"notice_enabled")
        self.assertEqual(len(self.writes),1)

    def test_resume_records_failing_public_check_and_verifies_rollback_convergence(self):
        help_id=self.resume_fixture()
        self.public.side_effect=[None,SystemExit("private detail not to log")]
        self.single_read.side_effect=[state(SOURCE),state(SOURCE),state(SOURCE),state(PREVIOUS),state(PREVIOUS)]
        with self.assertRaisesRegex(SystemExit,"post-release verification failed"):
            self.run_action("notice-resume")
        self.assertEqual(self.report["failedCheck"],"public_qr_routes")
        self.assertEqual(self.report["stage"],"notice_recovery_confirmed")
        self.assertEqual(self.report["aliasMoveOutcome"],"rolled_back")
        self.assertEqual(self.version(None,r.FID,r.LIVE_TAG)["id"],help_id)
        self.assertEqual(len(self.writes),2)
        self.assertNotIn("private detail",str(self.report))
