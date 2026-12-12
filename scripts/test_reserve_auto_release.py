import copy
import unittest
from unittest.mock import patch
from reserve_auto_release import (authorize,every_minute,timer_kind,live_rule,staged_rule,
    observation_ready,gateway_pair,LIVE_TRIGGER,FID,LIVE_VERSION,STAGE_NAME,STAGE_PAYLOAD,LIVE_PAYLOAD,CONFIRM)
from reserve_auto_stage import STAGE_PURPOSE
from reserve_auto_prepare import digest,proposal
from reserve_manual_deploy import OLD,NEW,EXT,ANY,extend,TAG
from reserve_rollout_preflight import FOLDER
CALLER="b"*20
def timer(rule,status="PAUSED"):
    return {"id":LIVE_TRIGGER,"name":STAGE_NAME,"folderId":FOLDER,"labels":{"project":"hvostmarket","purpose":STAGE_PURPOSE},"status":status,"rule":rule}
class Tests(unittest.TestCase):
    def test_only_explicit_reviewed_manual_activation(self):
        for event in ("push","workflow_dispatch"):
            self.assertEqual(authorize({"GITHUB_EVENT_NAME":event}),"inspect")
        for event,confirmation in (("push",CONFIRM),("workflow_dispatch",""),("schedule",CONFIRM)):
            with self.assertRaises(SystemExit):authorize({"GITHUB_EVENT_NAME":event,"AUTO_QR_ACTION":"activate","AUTO_QR_CONFIRM":confirmation})
        self.assertEqual(authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"activate","AUTO_QR_CONFIRM":CONFIRM}),"activate")
        self.assertEqual(authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"rollback"}),"rollback")
    def test_exact_timer_and_partial_update_only_for_recovery(self):
        old=staged_rule(FID,CALLER,"0 0 14 12 ? 2026")
        self.assertEqual(timer_kind(timer(old),CALLER),"staged")
        r=live_rule(CALLER);self.assertEqual(timer_kind(timer(r,"ACTIVE"),CALLER),"live")
        self.assertEqual(r["timer"]["invokeFunction"],old["timer"]["invokeFunction"])
        partial=copy.deepcopy(r);partial["timer"]["payload"]=STAGE_PAYLOAD
        self.assertEqual(timer_kind(timer(partial,"ACTIVE"),CALLER),"mixed")
        for key,value in (("cronExpression","0/2 * * * ? *"),("payload","unknown")):
            x=copy.deepcopy(r);x["timer"][key]=value;self.assertEqual(timer_kind(timer(x),CALLER),"unknown")
        t=timer(r);t["id"]="z"*20;self.assertEqual(timer_kind(t,CALLER),"unknown")
        x=copy.deepcopy(r);x["timer"]["invokeFunction"]["functionTag"]="$latest";self.assertEqual(timer_kind(timer(x),CALLER),"unknown")
        for c in ("* * * * ? *","0/1 * ? * * *","* * * * ?","0-59 * * * ? *"):
            self.assertTrue(every_minute(c))
        for c in ("0/2 * * * ? *","* * * * ? 2026","* 0 * * ? *","* * 1 * ? *"):
            self.assertFalse(every_minute(c))
    def test_gateway_is_reversible_and_incident_paths_untouched(self):
        op={"responses":{"302":{"description":"Redirect"}},EXT:{"type":"cloud_functions","function_id":FID,"tag":"qr-redirect","service_account_id":CALLER,"payload_format_version":"1.0"}}
        old=extend({"openapi":"3.0.0","info":{"title":"QR","version":"1"},"paths":{p:{ANY:copy.deepcopy(op)} for p in OLD}},FID,TAG)
        after=proposal(old,FID,"auto-qr-live-v1")
        with patch("reserve_auto_release.OLD_SPEC",digest(old)),patch("reserve_auto_release.AFTER_SPEC",digest(after)):
            self.assertEqual(gateway_pair(old)[3],"manual")
            self.assertEqual(gateway_pair(after),(old,after,CALLER,"automatic"))
            wrong=copy.deepcopy(after);wrong["paths"]["/q/status"]["get"][EXT]["function_id"]="z"*20
            with self.assertRaises(SystemExit):gateway_pair(wrong)
            wrong=copy.deepcopy(after);wrong["paths"]["/q"]["get"][EXT]["tag"]="$latest"
            with self.assertRaises(SystemExit):gateway_pair(wrong)
    def test_readiness_requires_owner_revision_and_six_contiguous_healthy(self):
        status={"mode":"force_main","revision":8,"target":"main","telemetryFresh":True,"mainHealthy":True,"reserveReady":True,"healthy":6,"failures":0}
        self.assertTrue(observation_ready(status,8))
        for key,value in (("mode","auto"),("revision",9),("target","reserve"),("telemetryFresh",False),("reserveReady",False),("mainHealthy",False),("healthy",5),("failures",1)):
            self.assertFalse(observation_ready({**status,key:value},8))
